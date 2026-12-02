/**
 * 设置面板 / 字号滑轨测试（不需要真实 pi）。
 *
 * 用 jsdom 加载 index.html + web/app.js，fetch / EventSource 全部走桩，验证：
 *   1. 默认字号 15px 写入 --font-size；
 *   2. 拖动滑轨实时改字号、更新数值、写入 localStorage；
 *   3. 重新加载后沿用上次的字号；
 *   4. 恢复默认；
 *   5. 面板可以打开 / 关闭，Esc 能关。
 *
 * Run: node test/settings-font.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const HTML = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");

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

/** 启动一个隔离的 jsdom 环境并加载 app.js。 */
async function boot(storage) {
	const dom = new JSDOM(HTML, { url: "http://localhost/", pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));
	if (storage) {
		for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
	}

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
		if (url.startsWith("/api/settings/keys")) {
			return {
				ok: true,
				json: async () => ({
					providers: { deepseek: { provider: "deepseek", envVar: "DEEPSEEK_API_KEY", configured: false, source: null, masked: "" } },
				}),
			};
		}
		if (url.startsWith("/api/command")) {
			const body = JSON.parse(init.body || "{}");
			return { ok: true, json: async () => ({ data: RPC[body.type] ?? null }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?v=${Math.random()}`);
	await delay(120);
	return window;
}

/** 根字号：DPI 缩放就是改 html 的 font-size，所以 CSS 里全部用 rem */
function rootFontSize(window) {
	return Number.parseFloat(window.getComputedStyle(window.document.documentElement).fontSize);
}

function setSlider(window, percent) {
	const slider = window.document.getElementById("scale-slider");
	slider.value = String(percent);
	slider.dispatchEvent(new window.Event("input", { bubbles: true }));
}

async function main() {
	// 1. 默认 100%：根字号 16px
	const window = await boot();
	const doc = window.document;
	assert.equal(doc.getElementById("session-meta"), null, "顶栏不应再显示会话文件名（.jsonl）");
	assert.equal(rootFontSize(window), 16, "默认缩放应为 100%（根字号 16px）");
	assert.equal(doc.getElementById("scale-value").textContent, "100%", "数值标签应显示 100%");
	assert.equal(doc.getElementById("scale-slider").value, "100", "滑轨初始值应为 100");
	console.log(`✓ 默认缩放            ${rootFontSize(window)}px root`);

	// 2. 打开设置面板
	doc.getElementById("open-settings").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	assert.ok(!doc.getElementById("settings-modal").classList.contains("hidden"), "设置面板应打开");
	assert.equal(doc.activeElement, doc.getElementById("scale-slider"), "打开后焦点应落在滑轨上");
	console.log("✓ 打开设置面板");

	// 3. 拖动滑轨：根字号跟着放大，整页 rem 尺寸一起缩放
	setSlider(window, 150);
	await delay(20);
	assert.equal(rootFontSize(window), 24, "150% 应把根字号设为 24px");
	assert.equal(doc.getElementById("scale-value").textContent, "150%", "数值标签应更新");
	const stored = JSON.parse(window.localStorage.getItem("pi-web-settings"));
	assert.equal(stored.scale, 1.5, "缩放比例应写入 localStorage");
	console.log(`✓ 调整缩放            ${rootFontSize(window)}px root (stored=${stored.scale})`);

	// 3b. 全局性：关键尺寸都是 rem，才会跟着根字号一起缩放
	const css = await readFile(path.join(projectRoot, "web", "styles.css"), "utf8");
	assert.match(css, /body \{[^}]*font-size: 0\.9375rem/, "正文字号应用 rem（跟随 DPI 缩放）");
	assert.match(css, /\.sidebar \{[^}]*width: min\(17\.25rem/, "侧栏宽度应用 rem");
	assert.match(css, /\.composer textarea \{[^}]*min-height: [\d.]+rem/, "输入框尺寸应用 rem");
	console.log("✓ 全局 rem 尺寸");

	// 4. 越界值被夹紧
	setSlider(window, 500);
	await delay(20);
	assert.equal(rootFontSize(window), 32, "超过上限应夹到 200%");
	setSlider(window, 10);
	await delay(20);
	assert.equal(rootFontSize(window), 12.8, "低于下限应夹到 80%");
	console.log(`✓ 上下限夹紧          ${rootFontSize(window)}px root`);

	setSlider(window, 125);

	// 5. 重新加载沿用上次缩放
	const reloaded = await boot({ "pi-web-settings": window.localStorage.getItem("pi-web-settings") });
	assert.equal(rootFontSize(reloaded), 20, "重新加载应沿用 125%");
	assert.equal(reloaded.document.getElementById("scale-slider").value, "125", "重载后滑轨值也应同步");
	console.log(`✓ 重载后沿用          ${rootFontSize(reloaded)}px root`);

	// 6. 恢复默认
	reloaded.document.getElementById("open-settings").dispatchEvent(new reloaded.MouseEvent("click", { bubbles: true }));
	reloaded.document.getElementById("scale-reset").dispatchEvent(new reloaded.MouseEvent("click", { bubbles: true }));
	await delay(20);
	assert.equal(rootFontSize(reloaded), 16, "恢复默认应为 100%");
	assert.equal(JSON.parse(reloaded.localStorage.getItem("pi-web-settings")).scale, 1, "默认值也应持久化");
	console.log(`✓ 恢复默认            ${rootFontSize(reloaded)}px root`);

	// 7. Esc 关闭面板；关闭按钮也能关
	reloaded.document.dispatchEvent(new reloaded.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	assert.ok(
		reloaded.document.getElementById("settings-modal").classList.contains("hidden"),
		"Esc 应关闭设置面板",
	);
	reloaded.document.getElementById("open-settings").dispatchEvent(new reloaded.MouseEvent("click", { bubbles: true }));
	reloaded.document.getElementById("settings-close").dispatchEvent(new reloaded.MouseEvent("click", { bubbles: true }));
	assert.ok(
		reloaded.document.getElementById("settings-modal").classList.contains("hidden"),
		"关闭按钮应关闭设置面板",
	);
	console.log("✓ 关闭面板");

	// 8. 旧版 { fontSize: 22 } 自动迁移成 22/15 ≈ 147%（比例保留两位小数）
	const migrated = await boot({ "pi-web-settings": JSON.stringify({ fontSize: 22 }) });
	assert.equal(rootFontSize(migrated), 23.52, "旧版字号设置应迁移成缩放比例");
	assert.equal(JSON.parse(migrated.localStorage.getItem("pi-web-settings")).scale, 1.47, "迁移后的比例应写回存储");
	console.log(`✓ 旧设置迁移          ${rootFontSize(migrated)}px root`);

	assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
	console.log("Settings DPI-scale test passed");
}

try {
	await main();
} catch (err) {
	console.error("Test failed:", err?.stack || err);
	process.exitCode = 1;
}
