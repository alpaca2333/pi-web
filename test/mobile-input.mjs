/**
 * 移动端输入 / 软键盘视口测试（不需要真实 pi）。
 *
 * 复现并守护「点输入框弹出键盘但没有光标、打不了字」这类问题：
 *   1. viewport meta 带 interactive-widget=resizes-content；
 *   2. visualViewport 变矮（键盘弹出）且输入框聚焦时，--app-height 跟随可视高度；
 *   3. 失焦后恢复 100dvh；
 *   4. 双指缩放（可视高度变化但非键盘）不应改动布局高度；
 *   5. 点 composer 空白区域会聚焦输入框，点按钮不会；
 *   6. 浏览器自己做了 resizes-content 时也能判出键盘（不拿 innerHeight 当基准）；
 *   7. 可视高度没变就不重写 --app-height（不只是省事：反复重排会把安卓的
 *      输入法连接晃断，表现就是「键盘弹着但没光标、打不了字」）；
 *   8. 点按走 pointerdown 立即聚焦，光标落在末尾；
 *   9. 焦点被别的东西悄悄抢走时，下一帧抢回来。
 *
 * Run: node test/mobile-input.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const errors = [];
process.on("unhandledRejection", (reason) => {
	errors.push(`unhandledRejection: ${reason?.stack || reason}`);
	process.exitCode = 1;
});
process.on("uncaughtException", (err) => {
	errors.push(`uncaughtException: ${err.stack || err}`);
	process.exitCode = 1;
});

const RPC = {
	get_available_models: { models: [] },
	get_state: { model: null, sessionFile: null, sessionName: null, thinkingLevel: "off" },
	get_available_thinking_levels: { levels: ["off"] },
	get_messages: { messages: [] },
	get_session_stats: null,
};

class EventSourceStub {
	constructor() {
		this.onopen = null;
		this.onerror = null;
		this.onmessage = null;
		setTimeout(() => this.onopen?.(), 0);
	}
	close() {}
}

async function main() {
	const html = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	const css = await readFile(path.join(projectRoot, "web", "styles.css"), "utf8");

	// 1. viewport meta
	const meta = html.match(/<meta name="viewport" content="([^"]+)"/);
	assert.ok(meta, "index.html should declare a viewport meta");
	assert.match(meta[1], /interactive-widget=resizes-content/, "viewport 应声明 interactive-widget=resizes-content");
	console.log(`✓ viewport meta        ${meta[1]}`);

	const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

	// 模拟手机：800px 高的布局视口 + 可变的视觉视口
	Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
	const vv = new window.EventTarget();
	vv.height = 800;
	Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.localStorage = window.localStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Event = window.Event;
	globalThis.KeyboardEvent = window.KeyboardEvent;
	globalThis.Node = window.Node;
	globalThis.EventSource = EventSourceStub;
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		if (url.startsWith("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/project" }) };
		if (url.startsWith("/api/sessions")) return { ok: true, json: async () => ({ sessions: [] }) };
		if (url.startsWith("/api/command")) {
			const body = JSON.parse(init.body || "{}");
			return { ok: true, json: async () => ({ data: RPC[body.type] ?? null }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?v=${Math.random()}`);
	await delay(120);

	const doc = window.document;
	const input = doc.getElementById("input");
	const composer = doc.getElementById("composer");
	const appHeight = () => doc.documentElement.style.getPropertyValue("--app-height");

	// 2. 键盘弹出：输入框聚焦 + 可视高度变矮
	input.focus();
	vv.height = 400;
	vv.dispatchEvent(new window.Event("resize"));
	await delay(20);
	assert.equal(appHeight(), "400px", "键盘弹出时应把布局高度压到可视高度");
	console.log(`✓ 键盘弹出            --app-height=${appHeight()}`);

	// 3. 失焦后恢复
	input.blur();
	vv.height = 800;
	vv.dispatchEvent(new window.Event("resize"));
	await delay(20);
	assert.equal(appHeight(), "", "键盘收起后应恢复 100dvh");
	console.log("✓ 键盘收起            恢复默认高度");

	// 4. 只是双指缩放（没有聚焦输入框）不应改布局
	vv.height = 500;
	vv.dispatchEvent(new window.Event("resize"));
	await delay(20);
	assert.equal(appHeight(), "", "非键盘场景（缩放/旋转）不应压缩布局");
	console.log("✓ 缩放不改布局");

	// 5. 点 composer 空白 / 输入框都会聚焦；点发送按钮不会抢焦点
	composer.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	assert.equal(doc.activeElement, input, "点击 composer 空白处应聚焦输入框");
	doc.getElementById("composer-action").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	assert.equal(doc.activeElement, input, "点击发送按钮不应让输入框失焦");
	console.log("✓ composer 点按聚焦");

	// 6. 浏览器自己做了 resizes-content（innerHeight 跟着缩）时也要判出键盘：
	//    拿 innerHeight 当基准会永远判成「没键盘」，结果键盘刚弹出来就去改视口。
	vv.height = 800;
	vv.dispatchEvent(new window.Event("resize"));
	await delay(20);
	Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 });
	input.focus();
	vv.height = 400;
	vv.dispatchEvent(new window.Event("resize"));
	await delay(20);
	assert.equal(appHeight(), "400px", "浏览器自己缩了 innerHeight 时也要认出键盘");
	console.log("✓ 键盘判断           不依赖 innerHeight");

	// 7. 高度没变就别反复写样式（键盘动画/滚动时一帧一个 resize，反复写会重排）
	const writes = [];
	const observer = new window.MutationObserver((records) => {
		for (const record of records) if (record.attributeName === "style") writes.push(record);
	});
	observer.observe(doc.documentElement, { attributes: true, attributeFilter: ["style"] });
	for (let i = 0; i < 5; i += 1) vv.dispatchEvent(new window.Event("resize"));
	await delay(60);
	observer.disconnect();
	assert.equal(writes.length, 0, "可视高度没变时不应重写 --app-height");
	console.log("✓ 视口同步           高度没变不重排");

	// 8. 点按用 pointerdown 就聚焦（不等 click，少一截和软键盘动画抢的时间）
	Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
	input.blur();
	vv.height = 800;
	vv.dispatchEvent(new window.Event("resize"));
	await delay(20);
	assert.equal(doc.activeElement, doc.body, "先让输入框失焦");
	composer.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
	assert.equal(doc.activeElement, input, "pointerdown 点到 composer 空白就应聚焦输入框");
	assert.equal(input.selectionStart, input.value.length, "补的光标应在末尾");
	console.log("✓ pointerdown 聚焦");

	// 9. 焦点被别的东西悄悄抢走时，下一帧抢回来（别留一个「键盘弹着但打不了字」）
	doc.getElementById("open-settings").focus();
	await delay(60);
	assert.equal(doc.activeElement, input, "焦点被抢走后应自动恢复到输入框");
	console.log("✓ 焦点自愈          被抢走会抢回来");

	// 10. 输入框不再有提示文字（手机上一行放不下）
	assert.equal(input.getAttribute("placeholder"), null, "输入框不应再有会换行的提示文字");

	// 11. 关键布局规则仍然在（防止键盘再次把输入框盖住）
	assert.match(css, /height: var\(--app-height, 100dvh\)/, ".layout 应使用 --app-height 兜底 100dvh");
	assert.match(css, /\.messages \{[^}]*overflow-x: hidden/, ".messages 应禁止横向滚动");
	assert.match(css, /\.toasts \{[^}]*top: var\(--toasts-top/, ".toasts 应从右上角弹出（top 跟着顶栏高度走）");
	assert.match(css, /\.toasts \{[^}]*pointer-events: none/, ".toasts 容器不应拦截点击");
	assert.match(css, /\.composer \{[^}]*flex: 0 0 auto/, ".composer 不应被 flex 压扁");
	console.log("✓ 移动端布局规则");

	assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
	console.log("Mobile input test passed");
}

try {
	await main();
} catch (err) {
	console.error("Test failed:", err?.stack || err);
	process.exitCode = 1;
}
