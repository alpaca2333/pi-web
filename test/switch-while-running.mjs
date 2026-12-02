/**
 * 有对话正在生成时切到历史会话的回归。
 *
 * 生成中切会话不能 abort 当前 run，而是换一个新的 client / pi 进程去打开目标
 * 会话。这条路径会重建 EventSource。如果代码在 `await connectEvents()` 上等
 * 「连接打开」，一旦事件流迟迟不 open（连接数打满、代理卡顿、被冻结……），
 * 切会话就永远走不到 switch_session + syncConversation，页面只剩空白。
 *
 * 这里让 EventSource 永远不触发 onopen，模拟这种事件流卡住的情况：
 * 切历史会话仍必须在有限时间内渲染出历史。
 *
 * Run: node test/switch-while-running.mjs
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
process.on("unhandledRejection", (reason) => errors.push(`unhandledRejection: ${reason?.stack || reason}`));
process.on("uncaughtException", (err) => errors.push(`uncaughtException: ${err.stack || err}`));

const SESSION_RUNNING = "/tmp/pi-web-switch-running.jsonl";
const SESSION_HISTORY = "/tmp/pi-web-switch-history.jsonl";

const MESSAGES = {
	[SESSION_RUNNING]: [
		{ role: "user", content: [{ type: "text", text: "正在跑的问题" }] },
		{ role: "assistant", content: [{ type: "text", text: "正在跑的回答" }], stopReason: "stop" },
	],
	[SESSION_HISTORY]: [
		{ role: "user", content: [{ type: "text", text: "历史问题 1" }] },
		{ role: "assistant", content: [{ type: "text", text: "历史回答 1" }], stopReason: "stop" },
		{ role: "user", content: [{ type: "text", text: "历史问题 2" }] },
		{ role: "assistant", content: [{ type: "text", text: "历史回答 2" }], stopReason: "stop" },
	],
};

let currentSession = SESSION_RUNNING;

const events = [];
/** 故意永远不触发 onopen：事件流卡住时，切会话也不能跟着卡死 */
class StalledEventSource {
	constructor(url) {
		this.url = url;
		this.onopen = null;
		this.onerror = null;
		this.onmessage = null;
		events.push(this);
	}
	close() {}
}

async function waitFor(fn, { timeout = 9000, interval = 30, label = "condition" } = {}) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		if (fn()) return;
		await delay(interval);
	}
	throw new Error(`timeout waiting for ${label}`);
}

async function main() {
	const html = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.localStorage = window.localStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Event = window.Event;
	globalThis.Node = window.Node;
	globalThis.EventSource = StalledEventSource;

	const sessions = [SESSION_RUNNING, SESSION_HISTORY].map((file, index) => ({
		path: file,
		file: path.basename(file),
		title: `会话 ${index + 1}`,
		updatedAt: Date.now() - index * 1000,
		size: 1024,
		running: false,
	}));

	globalThis.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input.url;
		if (url.startsWith("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/project" }) };
		if (url.startsWith("/api/sessions")) return { ok: true, json: async () => ({ sessions }) };
		if (url.startsWith("/api/command")) {
			const body = JSON.parse(init.body);
			let data = null;
			if (body.type === "get_state") {
				const sessionFile = currentSession;
				data = {
					model: null,
					sessionFile,
					sessionName: "stub",
					thinkingLevel: "off",
					// 一直有 run 在跑：点击历史会话会走「换新进程」的分支
					isStreaming: true,
					messageCount: (MESSAGES[sessionFile] || []).length,
				};
			} else if (body.type === "get_messages") {
				data = { messages: MESSAGES[currentSession] || [] };
			} else if (body.type === "get_available_thinking_levels") {
				data = { levels: ["off"], current: "off" };
			} else if (body.type === "switch_session") {
				currentSession = body.sessionPath;
				data = { cancelled: false };
			}
			return { ok: true, json: async () => ({ data }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(path.join(projectRoot, "web", "app.js"));
	const msgCount = () => window.document.querySelectorAll("#messages .msg").length;
	const activePath = () => window.document.querySelector(".session-item.active")?.dataset.path;

	await waitFor(() => msgCount() === MESSAGES[SESSION_RUNNING].length, { label: "initial running session rendered" });
	assert.ok(events.length >= 1, "app should open an EventSource");
	await waitFor(
		() => activePath() === SESSION_RUNNING && window.document.querySelectorAll(".session-item").length === 2,
		{ label: "sidebar lists sessions" },
	);

	// 生成中点历史会话：走 switchToClient（新 client id）
	const target = [...window.document.querySelectorAll(".session-item")].find(
		(item) => item.dataset.path === SESSION_HISTORY,
	);
	assert.ok(target, "history session should be listed");
	target.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

	await waitFor(
		() =>
			msgCount() === MESSAGES[SESSION_HISTORY].length &&
			activePath() === SESSION_HISTORY &&
			window.document.querySelector("#messages .msg.user")?.textContent.includes("历史问题"),
		{ label: "history rendered although the event stream never opened" },
	);
	console.log("✓ 事件流卡住时切会话  历史仍然渲染出来");
	assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
}

try {
	await main();
	console.log("Switch while running test passed");
} catch (err) {
	console.error("Switch while running test failed:", err.message);
	process.exitCode = 1;
}
