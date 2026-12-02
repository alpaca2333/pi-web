/**
 * 被中止的 Bash 工具卡（不需要真实 pi）。
 *
 * 场景：模型正在流式输出一次 bash 调用的参数，用户点了中止；或者进程被杀 / 请求出错。
 * pi 最后给出的 assistant 消息里只剩 `arguments: {}` + `argumentsError`
 * （原文里带着已经收到的半截 JSON）。以前前端会渲染成：
 *
 *   ● bash  …… 运行中     展开后：什么都没有
 *
 * 既看不到命令，也永远停不到「已中止」。这里验证修复后的行为：
 *   1. 流式中被中止：卡片标「已中止」，缩略行/展开区都能看到收到的半截命令；
 *   2. 历史里同样被中止的消息（重新打开会话）：同样显示，且不再是「运行中」；
 *   3. 事件丢失（没有 tool_execution_end 也没有 message_end）：一轮结束时兜底标已中止；
 *   4. 正常完成的工具调用不受影响（状态、耗时、命令都还在）。
 *
 * Run: node test/tool-abort.mjs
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

// ---------------------------------------------------------------- stubs

const RPC = {
	get_available_models: { models: [] },
	get_state: { model: null, sessionFile: "/tmp/x.json", sessionName: "stub", thinkingLevel: "off" },
	get_available_thinking_levels: { levels: ["off"], current: "off" },
	get_messages: { messages: [] },
	get_session_stats: null,
};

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
	globalThis.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input.url;
		if (url.startsWith("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/project" }) };
		if (url.startsWith("/api/sessions")) return { ok: true, json: async () => ({ sessions: [] }) };
		if (url.startsWith("/api/command")) {
			const body = JSON.parse(init.body);
			const data = RPC[body.type] ?? null;
			return { ok: true, json: async () => ({ data }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(path.join(projectRoot, "web", "app.js"));
	await delay(150); // 等 boot() 的初始拉取跑完
	assert.ok(events.length >= 1, "app should open an EventSource");

	const source = events[0];
	const push = (record) => source.onmessage({ data: JSON.stringify(record) });
	const $$ = (selector) => [...window.document.querySelectorAll(selector)];
	const card = (id) => window.document.querySelector(`.tool[data-tool-id="${id}"]`);
	const info = (id) => {
		const el = card(id);
		assert.ok(el, `工具卡 ${id} 应存在`);
		return {
			status: el.querySelector(".tool-status").className,
			arg: el.querySelector(".tool-arg").textContent,
			cmd: el.querySelector(".tool-cmd").textContent,
			cmdHidden: el.querySelector(".tool-cmd").hidden,
			meta: el.querySelector(".tool-meta").textContent,
		};
	};

	// ------------------------------------------------------------ 1. 流式中被中止
	const PARTIAL = '{"command": "cd /tmp && npm run build -- --watch';
	push({ type: "message_start", message: { role: "assistant", content: [] } });
	push({
		type: "message_update",
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "a1", toolName: "bash" },
	});
	push({
		type: "message_update",
		assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: '{"command"' },
	});
	push({
		type: "message_update",
		assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: ': "cd /tmp && npm run build -- --watch' },
	});
	await delay(140);

	// 中止：pi 的消息里参数没解析成功，只剩下 argumentsError
	const aborted = {
		role: "assistant",
		stopReason: "aborted",
		errorMessage: "Request was aborted",
		content: [
			{
				type: "toolCall",
				id: "a1",
				name: "bash",
				arguments: {},
				argumentsError: `Unterminated string in JSON at position 44\n\nReceived arguments:\n${PARTIAL}`,
			},
		],
	};
	push({ type: "message_end", message: aborted });
	push({ type: "agent_settled" });
	await delay(80);

	let got = info("a1");
	assert.match(got.status, /aborted/, `中止的工具卡状态点应为 aborted，实际：${got.status}`);
	assert.equal(got.meta, "已中止", `中止的工具卡应标「已中止」，实际：${got.meta}`);
	assert.ok(got.arg.includes("cd /tmp && npm run build"), `缩略行应显示收到的半截命令，实际：${got.arg}`);
	assert.equal(got.cmdHidden, false, "展开区应能显示半截命令");
	assert.ok(got.cmd.startsWith("$ cd /tmp && npm run build"), `展开区应为命令，实际：${got.cmd}`);
	assert.ok(got.cmd.includes("已中止"), `展开区应说明参数没收到完整，实际：${got.cmd}`);
	console.log(`✓ 流式中被中止          meta="${got.meta}" arg="${got.arg}"`);

	// ------------------------------------------------------------ 2. 历史里的中止调用
	RPC.get_messages = {
		messages: [{ role: "user", content: [{ type: "text", text: "构建一下" }] }, aborted],
	};
	source.onopen(); // 重新打开会话（触发历史重绘）
	await delay(260);

	got = info("a1");
	assert.match(got.status, /aborted/, `历史里的中止卡片也应是 aborted，实际：${got.status}`);
	assert.equal(got.meta, "已中止", `历史里的中止卡片不该显示「运行中」，实际：${got.meta}`);
	assert.ok(got.arg.includes("npm run build"), `历史回放也要能看见半截命令，实际：${got.arg}`);
	assert.ok(got.cmd.includes("npm run build"), "历史回放展开后也要能看见半截命令");
	console.log(`✓ 历史回放中止卡        meta="${got.meta}"`);

	// ------------------------------------------------------------ 3. 事件丢失的兜底
	RPC.get_state = { ...RPC.get_state, isStreaming: true };
	RPC.get_messages = {
		messages: [
			{ role: "user", content: [{ type: "text", text: "跑一下测试" }] },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "npm test" } }],
			},
		],
	};
	source.onopen();
	await delay(260);
	assert.equal(info("b1").meta, "运行中", "运行中的会话里，还没有结果的工具卡应是「运行中」");
	push({ type: "agent_settled" }); // 事件丢了：没有 tool_execution_end，也没有 message_end
	await delay(60);
	assert.equal(info("b1").meta, "已中止", `一轮结束后不该还停在「运行中」，实际：${info("b1").meta}`);
	assert.match(info("b1").status, /aborted/);
	console.log("✓ 事件丢失兜底          运行中 → 已中止");

	// ------------------------------------------------------------ 4. 正常完成的调用不受影响
	RPC.get_state = { ...RPC.get_state, isStreaming: false };
	RPC.get_messages = {
		messages: [
			{ role: "user", content: [{ type: "text", text: "看看项目" }] },
			{
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls -la" } }],
			},
			{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: "a.js b.js" },
		],
	};
	source.onopen();
	await delay(260);

	got = info("c1");
	assert.match(got.status, /ok/, `完成的工具卡状态点应为 ok，实际：${got.status}`);
	assert.equal(got.arg, "ls -la", `完成的工具卡应显示命令，实际：${got.arg}`);
	assert.equal(got.meta, "", "没有 durationMs 时 meta 应为空，而不是「已中止」");
	assert.ok(got.cmd.includes("$ ls -la"), "完成的工具卡展开后应显示命令");
	assert.ok(card("c1").querySelector("pre").textContent.includes("a.js b.js"), "输出还在");
	console.log(`✓ 正常调用不受影响      status=ok arg="${got.arg}"`);

	assert.deepEqual(errors, [], `页面不应报错：\n${errors.join("\n")}`);
	console.log("\nall tool-abort checks passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
