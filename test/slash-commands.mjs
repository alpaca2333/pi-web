/**
 * /指令 与输入补全测试（不需要真实 pi）。
 *
 * 用 jsdom 加载 index.html + web/app.js，fetch / EventSource 全部走桩，验证：
 *   1. 输入 `/` 弹出补全菜单，包含 Web 内置指令和 pi `get_commands` 返回的指令；
 *   2. 输入 `/mo` + Enter 补全成 `/model `，再选模型会发 `set_model`；
 *   3. 扩展 / 模板指令（如 `/fix-tests`）原样作为 `prompt` 发给 pi；
 *   4. `/compact` 的说明文字作为 `customInstructions` 传给 pi；
 *   5. `/new` 走本地 `new_session`；
 *   6. Esc 关闭菜单后，Enter 发送原始文本。
 *
 * Run: node test/slash-commands.mjs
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

const MODEL = { provider: "fake", id: "fake-1", name: "Fake Model" };
const COMMANDS = [
	{ name: "fix-tests", description: "Fix failing tests", source: "prompt" },
	{ name: "skill:review", description: "Review the diff", source: "skill" },
	{ name: "deploy", description: "Deploy the app", source: "extension" },
];

const log = [];

const RPC = {
	get_available_models: { models: [MODEL], current: MODEL },
	get_state: { model: MODEL, sessionFile: null, sessionName: null, thinkingLevel: "off" },
	get_available_thinking_levels: { levels: ["off", "high"] },
	get_messages: { messages: [] },
	get_session_stats: { tokens: { total: 0 } },
	get_commands: { commands: COMMANDS },
	set_model: MODEL,
	set_thinking_level: {},
	compact: { tokensBefore: 12000, estimatedTokensAfter: 3000 },
	new_session: { cancelled: false },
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
			return { ok: true, json: async () => ({ data: RPC[body.type] ?? null }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?v=${Math.random()}`);
	await delay(120);
	return window;
}

function type(window, value) {
	const input = window.document.getElementById("input");
	input.value = value;
	input.setSelectionRange(value.length, value.length);
	input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function press(window, key) {
	const input = window.document.getElementById("input");
	input.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
}

const menu = (window) => window.document.getElementById("command-menu");
const rows = (window) => [...menu(window).querySelectorAll(".command-item")];
const labels = (window) => rows(window).map((row) => row.querySelector(".command-name")?.textContent || "");

async function main() {
	const window = await boot();
	const doc = window.document;
	assert.deepEqual(errors, [], "页面不应有未捕获错误");
	assert.equal(doc.getElementById("model-list").querySelectorAll(".model-item").length, 1, "模型列表应加载");
	assert.ok(log.some((entry) => entry.type === "get_commands"), "启动时应拉取 get_commands");

	// 0. / 入口按钮默认可见
	const slashButton = doc.getElementById("slash-btn");
	assert.ok(slashButton, "应有 / 指令按钮");
	assert.ok(!slashButton.classList.contains("hidden"), "默认应显示 / 按钮");

	// 1. 输入 / 弹出完整菜单
	type(window, "/");
	assert.ok(!menu(window).classList.contains("hidden"), "输入 / 后应显示补全菜单");
	assert.ok(slashButton.classList.contains("hidden"), "输入 / 后应隐藏按钮");
	assert.equal(doc.getElementById("input").getAttribute("aria-expanded"), "true", "aria-expanded 应为 true");
	const all = labels(window);
	assert.ok(all.includes("/new"), "应包含 Web 内置 /new");
	assert.ok(all.includes("/fix-tests"), "应包含 pi 的提示模板");
	assert.ok(all.includes("/skill:review"), "应包含技能指令");
	assert.ok(all.includes("/deploy"), "应包含扩展指令");
	console.log(`✓ 输入 / 列出指令      ${all.length} 项`);

	// 2. 过滤 + Enter 补全成需要参数的指令
	type(window, "/mo");
	assert.deepEqual(labels(window), ["/model"], "应只匹配 /model");
	press(window, "Enter");
	assert.equal(doc.getElementById("input").value, "/model ", "Enter 应补全参数前缀");
	assert.deepEqual(labels(window), ["Fake Model"], "补全后应展示模型候选");

	// 3. 选择模型 → set_model
	press(window, "Enter");
	await delay(40);
	const setModel = log.find((entry) => entry.type === "set_model");
	assert.deepEqual(setModel, { type: "set_model", provider: "fake", modelId: "fake-1" }, "应发送 set_model");
	assert.equal(menu(window).classList.contains("hidden"), true, "执行后菜单应收起");
	console.log("✓ /model 补全并切换   fake/fake-1");

	// 4. /compact 的参数传给 customInstructions
	log.length = 0;
	type(window, "/compact 保留代码改动");
	press(window, "Enter");
	await delay(60);
	const compact = log.find((entry) => entry.type === "compact");
	assert.deepEqual(compact, { type: "compact", customInstructions: "保留代码改动" }, "压缩说明应透传");
	console.log("✓ /compact 参数       customInstructions 透传");

	// 5. /new 走本地 new_session
	log.length = 0;
	type(window, "/new");
	press(window, "Enter");
	await delay(60);
	assert.ok(log.some((entry) => entry.type === "new_session"), "应发送 new_session");
	assert.equal(doc.getElementById("input").value, "", "执行后输入框应清空");
	console.log("✓ /new                本地执行");

	// 6. 提示模板原样作为 prompt 发给 pi
	log.length = 0;
	type(window, "/fix");
	assert.deepEqual(labels(window), ["/fix-tests"], "应匹配提示模板");
	press(window, "Enter");
	assert.equal(doc.getElementById("input").value, "/fix-tests", "第一次 Enter 只补全");
	press(window, "Enter");
	await delay(40);
	const prompt = log.find((entry) => entry.type === "prompt");
	assert.equal(prompt?.message, "/fix-tests", "扩展 / 模板指令应作为 prompt 发送");
	console.log("✓ 提示模板透传        prompt=/fix-tests");

	// 7. 触屏：按下不立刻选中，滑动滚菜单也不误选
	log.length = 0;
	type(window, "/fix");
	let row = rows(window)[0];
	assert.ok(row, "应展示 /fix-tests 候选");
	row.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10 }));
	assert.equal(doc.getElementById("input").value, "/fix", "pointerdown 不应立刻选中");
	row.dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true, clientX: 10, clientY: 42 }));
	row.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	assert.equal(doc.getElementById("input").value, "/fix", "滑动后的 click 不应选中");
	assert.equal(log.filter((entry) => entry.type === "prompt").length, 0, "滑动不应发送指令");
	row = rows(window)[0];
	row.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10 }));
	row.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	await delay(40);
	assert.equal(doc.getElementById("input").value, "", "正常点击后应执行并清空输入");
	assert.equal(log.find((entry) => entry.type === "prompt")?.message, "/fix-tests", "点击候选应执行指令");
	console.log("✓ 触屏滚动不误选");

	// 8. Esc 关闭菜单后 Enter 发送原始文本（未知指令也交给 pi）
	log.length = 0;
	type(window, "/nope");
	press(window, "Escape");
	assert.ok(menu(window).classList.contains("hidden"), "Esc 应关闭菜单");
	assert.equal(doc.getElementById("input").getAttribute("aria-expanded"), "false");
	press(window, "Enter");
	await delay(40);
	const unknown = log.find((entry) => entry.type === "prompt");
	assert.equal(unknown?.message, "/nope", "未知指令仍作为 prompt 发送给 pi");
	console.log("✓ Esc 关闭并直接发送");

	// 8. / 按钮：带草稿打开完整列表；选中指令后按钮隐藏
	type(window, "draft text");
	assert.ok(!slashButton.classList.contains("hidden"), "普通输入时 / 按钮可见");
	slashButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	assert.ok(!menu(window).classList.contains("hidden"), "点击 / 按钮应打开指令列表");
	assert.equal(doc.getElementById("input").value, "draft text", "打开列表不应吞掉草稿");
	press(window, "Escape");
	assert.ok(menu(window).classList.contains("hidden"), "Esc 应关闭由按钮打开的列表");
	assert.equal(doc.getElementById("input").value, "draft text", "Esc 后草稿仍在");
	slashButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	press(window, "Enter");
	assert.equal(doc.getElementById("input").value, "/new", "应选中第一条指令");
	assert.ok(slashButton.classList.contains("hidden"), "选中指令后 / 按钮应隐藏");
	type(window, "");
	assert.ok(!slashButton.classList.contains("hidden"), "清空输入后 / 按钮恢复");
	console.log("✓ / 按钮            打开列表 / 选中后隐藏");

	// 9. 没装 pi-agent-goal 时 /goal 不假扮成面板：只提示扩展缺失，不发 prompt
	log.length = 0;
	type(window, "/goal");
	press(window, "Enter");
	await delay(60);
	assert.ok(doc.getElementById("toasts").textContent.includes("pi-agent-goal"), "应提示缺少 pi-agent-goal 扩展");
	assert.equal(log.filter((entry) => entry.type === "prompt").length, 0, "没有目标扩展时不应乱发 prompt");
	assert.ok(doc.getElementById("goal-modal").classList.contains("hidden"), "没有目标扩展时不弹面板");
	console.log("✓ /goal 缺扩展       提示而不发 prompt");

	assert.deepEqual(errors, [], "页面不应有未捕获错误");
	console.log("\nSlash command test passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
