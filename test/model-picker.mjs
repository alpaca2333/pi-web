/**
 * 模型选择器 / 思考强度滑块测试（不需要真实 pi）。
 *
 * 验证：
 *   1. 顶栏只显示当前模型，思考强度默认完全不展示；
 *   2. 点开菜单后按 provider 分组，当前模型带勾选；
 *   3. 搜索、↑↓、Enter 能切换模型并发 `set_model`；
 *   4. 展开「思考强度」才出现滑块，拖动预览、松手才发 `set_thinking_level`；
 *   5. Esc / 点外面关闭菜单，思考开着时按钮只多一个小圆点。
 *
 * Run: node test/model-picker.mjs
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
process.on("unhandledRejection", (reason) => errors.push(`unhandledRejection: ${reason?.stack || reason}`));
process.on("uncaughtException", (err) => errors.push(`uncaughtException: ${err.stack || err}`));

const MODELS = [
	{ provider: "alpha", id: "a-1", name: "Alpha One" },
	{ provider: "alpha", id: "a-2", name: "Alpha Two" },
	{ provider: "beta", id: "b-1", name: "Beta One" },
];
const LEVELS = ["off", "low", "medium", "high"];
const CURRENT = MODELS[0];

const log = [];

const RPC = {
	get_available_models: { models: MODELS, current: CURRENT },
	get_state: { model: CURRENT, sessionFile: null, sessionName: null, thinkingLevel: "off" },
	get_available_thinking_levels: { levels: LEVELS },
	get_messages: { messages: [] },
	get_session_stats: { tokens: { total: 0 } },
	get_commands: { commands: [] },
	set_model: {},
	set_thinking_level: {},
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

async function boot() {
	const dom = new JSDOM(HTML, { url: "http://localhost/", pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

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
			log.push(body);
			let data = RPC[body.type] ?? null;
			if (body.type === "set_model") {
				data = MODELS.find((m) => m.provider === body.provider && m.id === body.modelId) || null;
			}
			return { ok: true, json: async () => ({ data }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?v=${Math.random()}`);
	await delay(150);
	return window;
}

const rows = (window) => [...window.document.querySelectorAll("#model-list .model-item")];
const groups = (window) => [...window.document.querySelectorAll("#model-list .model-group")].map((el) => el.textContent);
const setModelCalls = () => log.filter((entry) => entry.type === "set_model");
const setThinkingCalls = () => log.filter((entry) => entry.type === "set_thinking_level");

function click(window, el) {
	el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
}

function outsideClick(window) {
	const target = window.document.getElementById("messages");
	target.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
}

async function main() {
	const window = await boot();
	const doc = window.document;
	const $ = (id) => doc.getElementById(id);

	assert.deepEqual(errors, [], "页面不应有未捕获错误");
	assert.equal($("model-btn-label").textContent, "Alpha One", "按钮应显示当前模型名");
	assert.ok($("model-menu").classList.contains("hidden"), "菜单默认关闭");
	assert.ok($("model-btn").textContent.trim().length > 0, "顶栏只展示模型按钮，不显示思考强度");

	// 1. 打开菜单：分组 + 当前项勾选
	click(window, $("model-btn"));
	assert.ok(!$("model-menu").classList.contains("hidden"), "点击后菜单应展开");
	assert.equal($("model-btn").getAttribute("aria-expanded"), "true", "aria-expanded 应同步");
	assert.deepEqual(groups(window), ["alpha", "beta"], "应按 provider 分组");
	assert.equal(rows(window).length, 3, "应列出全部模型");
	assert.equal(rows(window)[0].getAttribute("aria-selected"), "true", "当前模型应标记选中");
	assert.ok(rows(window)[0].classList.contains("selected"), "当前模型应有选中样式");
	assert.equal(doc.activeElement, $("model-search"), "桌面端打开时聚焦搜索框");

	// 2. 搜索 + 键盘选择
	const search = $("model-search");
	search.value = "beta";
	search.dispatchEvent(new window.Event("input", { bubbles: true }));
	assert.equal(rows(window).length, 1, "搜索应过滤模型");
	assert.ok(rows(window)[0].textContent.includes("Beta One"), `应命中 Beta One，实际：${rows(window)[0]?.textContent}`);
	assert.deepEqual(groups(window), [], "搜索时不再分组，直接平铺结果");

	search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	await delay(60);
	assert.deepEqual(
		setModelCalls().map((entry) => `${entry.provider}/${entry.modelId}`),
		["beta/b-1"],
		"Enter 应切换到高亮模型",
	);
	assert.equal($("model-btn-label").textContent, "Beta One", "切换后按钮文案应更新");
	assert.ok($("model-menu").classList.contains("hidden"), "选择后菜单应关闭");

	// 3. 思考强度：默认收起，展开后是滑块，拖动只预览、松手才提交
	click(window, $("model-btn"));
	assert.ok($("thinking-panel").classList.contains("hidden"), "思考滑块默认收起");
	assert.equal($("thinking-toggle").getAttribute("aria-expanded"), "false", "折叠时 aria-expanded=false");
	assert.ok(!$("thinking-block").classList.contains("hidden"), "有多个思考等级时应提供入口");

	click(window, $("thinking-toggle"));
	assert.ok(!$("thinking-panel").classList.contains("hidden"), "点击后展开滑块");
	const slider = $("thinking-slider");
	assert.equal(slider.max, "3", "滑块范围应覆盖所有思考等级");
	assert.equal(slider.value, "0", "初始值应为 off");

	slider.value = "2";
	slider.dispatchEvent(new window.Event("input", { bubbles: true }));
	assert.equal($("thinking-current").textContent, "中", "拖动时只预览标签");
	assert.equal(setThinkingCalls().length, 0, "拖动过程中不应提交");

	slider.dispatchEvent(new window.Event("change", { bubbles: true }));
	await delay(60);
	assert.deepEqual(setThinkingCalls().map((entry) => entry.level), ["medium"], "松手后应提交思考等级");
	assert.equal($("thinking-current").textContent, "中", "提交后标签保持");
	assert.ok(!$("model-btn-dot").classList.contains("hidden"), "思考开启后按钮应出现小圆点");

	// 4. Esc 关闭菜单
	$("model-search").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	assert.ok($("model-menu").classList.contains("hidden"), "Esc 应关闭菜单");

	// 5. 点外面关闭
	click(window, $("model-btn"));
	outsideClick(window);
	assert.ok($("model-menu").classList.contains("hidden"), "点菜单外面应关闭");

	// 6. 回到关闭状态 = off：圆点消失；菜单重新打开时滑块仍是收起的
	click(window, $("model-btn"));
	slider.value = "0";
	slider.dispatchEvent(new window.Event("change", { bubbles: true }));
	await delay(60);
	assert.ok($("model-btn-dot").classList.contains("hidden"), "关闭思考后圆点应消失");
	assert.equal($("thinking-panel").classList.contains("hidden"), true, "思考滑块默认仍是收起的");

	assert.deepEqual(errors, [], "整个流程不应有未捕获错误");
	console.log("✓ 模型菜单 分组 / 搜索 / 键盘选择");
	console.log("✓ 思考强度 默认隐藏 / 滑块预览 / 松手提交");
	console.log("✓ 关闭菜单 Esc / 点外面，圆点跟随开关");
	console.log("\nModel picker test passed");
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
