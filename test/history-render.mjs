/**
 * 历史会话渲染性能测试（不需要真实 pi）。
 *
 * 切到长会话时，旧实现每渲染一条消息就读一次 scrollHeight（`scrollToBottom`
 * 里的 `nearBottom`），N 条消息就是 N 次同步重排；手机上打开长历史会卡好几秒。
 * 现在整段重绘包在批量模式里，只允许最后一次滚动读布局。
 *
 * 这里用 jsdom + 桩数据渲染 120 条消息，统计 #messages.scrollHeight 的读取次数。
 *
 * Run: node test/history-render.mjs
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

const SESSION_A = "/tmp/pi-web-history-a.jsonl";
const SESSION_B = "/tmp/pi-web-history-b.jsonl";
const SESSION_EMPTY = "/tmp/pi-web-history-empty.jsonl";
const MESSAGE_COUNT = 120;

function messagesFor(label) {
	const messages = [];
	for (let i = 0; i < MESSAGE_COUNT / 2; i++) {
		messages.push({ role: "user", content: [{ type: "text", text: `${label} 问题 ${i + 1}` }], timestamp: Date.now() });
		messages.push({
			role: "assistant",
			content: [{ type: "text", text: `${label} 回答 ${i + 1}：` + "内容".repeat(40) }],
			stopReason: "stop",
			timestamp: Date.now(),
		});
	}
	return messages;
}

const MESSAGES = {
	[SESSION_A]: messagesFor("A"),
	[SESSION_B]: messagesFor("B"),
	[SESSION_EMPTY]: [],
};

let currentSession = SESSION_A;
// 模拟「后台同步的 get_messages 晚到」：抓住下一次查询的响应，等测试手动放行
let holdNextGetMessages = false;
let releaseHeldGetMessages = null;
// 模拟「get_messages 与 get_state 读到不同瞬间」：一次返回空，但 state 里还有消息
let forceEmptyGetMessages = false;

const events = [];
class EventSourceStub {
	constructor(url) {
		this.url = url;
		this.onopen = null;
		this.onerror = null;
		this.onmessage = null;
		events.push(this);
		setTimeout(() => this.onopen?.(), 0);
	}
	close() {}
}

async function waitFor(fn, { timeout = 8000, interval = 20, label = "condition" } = {}) {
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
	globalThis.EventSource = EventSourceStub;

	const sessions = [SESSION_A, SESSION_B, SESSION_EMPTY].map((file, index) => ({
		path: file,
		file: path.basename(file),
		title: `历史会话 ${index + 1}`,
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
					isStreaming: false,
					messageCount: (MESSAGES[sessionFile] || []).length,
				};
			} else if (body.type === "get_messages") {
				// 响应在发命令时就取好了：晚到时它仍然是旧会话的内容
				let messages = MESSAGES[currentSession] || [];
				if (forceEmptyGetMessages) {
					forceEmptyGetMessages = false;
					messages = [];
				}
				if (holdNextGetMessages) {
					holdNextGetMessages = false;
					await new Promise((resolve) => {
						releaseHeldGetMessages = resolve;
					});
				}
				data = { messages };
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
	assert.ok(events.length >= 1, "app should open an EventSource");

	const $ = (id) => window.document.getElementById(id);
	const msgCount = () => window.document.querySelectorAll("#messages .msg").length;

	await waitFor(() => msgCount() === MESSAGE_COUNT, { label: "initial history rendered" });
	assert.ok($("messages").classList.contains("dense"), "long history should switch to the dense rendering mode");
	console.log(`✓ 初始渲染           ${msgCount()} 条消息，dense 生效`);

	// 从这里开始统计切会话期间的布局读取
	const messagesEl = $("messages");
	let layoutReads = 0;
	Object.defineProperty(messagesEl, "scrollHeight", {
		configurable: true,
		get() {
			layoutReads += 1;
			return 20000;
		},
	});

	await waitFor(
		() =>
			[...window.document.querySelectorAll(".session-item")].some(
				(item) => item.dataset.path === SESSION_B,
			),
		{ label: "sidebar sessions listed" },
	);
	const target = [...window.document.querySelectorAll(".session-item")].find(
		(item) => item.dataset.path === SESSION_B,
	);
	target.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

	await waitFor(
		() =>
			msgCount() === MESSAGE_COUNT &&
			window.document.querySelector(".session-item.active")?.dataset.path === SESSION_B,
		{ label: "switched to the other session" },
	);
	await delay(80); // 让 endBatchRender 的 rAF 校正跑完

	assert.ok(
		window.document.querySelector("#messages .msg.user").textContent.includes("B 问题"),
		"the switched session content should be rendered",
	);
	assert.ok(
		layoutReads <= 8,
		`switching a ${MESSAGE_COUNT}-message history should only read layout a few times, got ${layoutReads}`,
	);
	console.log(`✓ 切换长会话         ${msgCount()} 条消息，布局读取 ${layoutReads} 次（批量前约 ${MESSAGE_COUNT * 2} 次）`);

	// 4) 后台同步带着旧会话（空）的 get_messages 晚到：不能把刚切出来的历史抹掉。
	//    pi 的 RPC 命令并发处理，SSE 重连 / 回到前台的同步可能比切会话晚返回。
	const clickSession = (sessionPath) => {
		const item = [...window.document.querySelectorAll(".session-item")].find(
			(entry) => entry.dataset.path === sessionPath,
		);
		assert.ok(item, `sidebar should list ${sessionPath}`);
		item.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	};
	const activePath = () => window.document.querySelector(".session-item.active")?.dataset.path;

	clickSession(SESSION_EMPTY);
	await waitFor(() => activePath() === SESSION_EMPTY && msgCount() === 0, { label: "empty session shown" });

	holdNextGetMessages = true;
	events[0].onopen(); // 等价于事件流重连后自动发起一次后台同步
	await waitFor(() => releaseHeldGetMessages != null, { label: "background sync holds get_messages" });

	clickSession(SESSION_B);
	await waitFor(
		() => msgCount() === MESSAGE_COUNT && activePath() === SESSION_B,
		{ label: "history rendered before the stale response" },
	);
	releaseHeldGetMessages();
	await delay(200);

	assert.equal(msgCount(), MESSAGE_COUNT, "stale background sync must not wipe the opened history");
	assert.equal(activePath(), SESSION_B, "stale background sync must not change the active session");
	assert.ok(
		window.document.querySelector("#messages .msg.user").textContent.includes("B 问题"),
		"the historical session should still be the one on screen",
	);
	console.log(`✓ 晚到的旧同步      历史保持在 ${msgCount()} 条消息`);

	// 5) get_messages 与 get_state 读到不同瞬间（返回空、但 state 有 messageCount）：
	//    自动补一次同步，历史会话不会停在空状态。
	const firstUserText = () => window.document.querySelector("#messages .msg.user")?.textContent || "";
	forceEmptyGetMessages = true;
	clickSession(SESSION_A);
	// 切换前 DOM 里还是 B 的历史：要等内容真的换成 A（而不是只看高亮），
	// 顺便验证空 get_messages 之后补的那次同步把历史读了回来。
	await waitFor(
		() => msgCount() === MESSAGE_COUNT && firstUserText().includes("A 问题"),
		{ label: "empty get_messages recovered by a follow-up sync" },
	);
	assert.equal(activePath(), SESSION_A, "active session should be A");
	console.log(`✓ 空消息自恢复      ${msgCount()} 条消息`);

	assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
	console.log("History render test passed");
}

try {
	await main();
} catch (err) {
	console.error("History render test failed:", err.message);
	process.exitCode = 1;
}
