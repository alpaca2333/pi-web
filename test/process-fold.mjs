/**
 * 「过程」折叠测试（不需要真实 pi）。
 *
 * 期望的行为：模型每给出一次正文，就把这次正文之前（上一条正文之后）的
 * 思考和工具调用收进一个可点击展开的「过程」块里，正文始终可见。
 *
 * 用 jsdom 加载 index.html + web/app.js，fetch / EventSource 全换成桩，
 * 手工灌 pi 的事件，验证：
 *   1. 一轮里多条 assistant 消息渲染在同一个气泡里；
 *   2. 还没输出正文时，跨消息的思考和工具调用一直往同一个「过程…」块里装
 *      （pi 每跑一次工具调用就新起一条消息，不能每条消息各开一个折叠块）；
 *   3. 正文开始输出时「过程」自动折叠（label 变「过程」），正文排在它后面；
 *   4. 只有出现过正文之后，再有思考和工具调用才开一个新的「过程」块；
 *   5. 点 summary 能展开 / 收起，用户展开状态在流式重绘中保留；
 *   6. 一轮结束（agent_settled）时未展开过的过程块全部收起；
 *   7. 历史消息渲染时过程块默认折叠，正文和工具卡内容都还在；
 *   8. 回到一个还在跑的会话（isStreaming）时，历史里最后一段「过程」保持展开并标「处理中」；
 *   9. 正在输出正文时回来：正文可见，「过程」仍然折叠；
 *  10. 断线期间 run 跑完了：快照一到就把「处理中」收起来。
 *
 * Run: node test/process-fold.mjs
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
	const groups = () => $$(".msg.assistant .process");
	const groupInfo = (el) => ({
		open: el.open,
		label: el.querySelector(".process-label").textContent,
		meta: el.querySelector(".process-meta").textContent,
		live: el.classList.contains("live"),
		thinking: el.querySelectorAll(".thinking").length,
		tools: el.querySelectorAll(".tool").length,
	});
	const textOf = (el) => el.querySelector(".thinking-body").textContent;

	const thinking = (index, text) => [
		{ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: index } },
		{ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: index, delta: text } },
	];
	const toolCall = (index, id, command, name = "bash") => [
		{ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: index, id, toolName: name } },
		{
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: index, delta: JSON.stringify({ command }) },
		},
		{
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: index,
				toolCall: { type: "toolCall", id, name, arguments: { command } },
			},
		},
	];
	const text = (index, value) => [
		{ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: index } },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: index, delta: value } },
	];
	const toolResult = (id, output) => ({
		type: "message_end",
		message: { role: "toolResult", toolCallId: id, toolName: "bash", content: output },
	});

	const THOUGHT_1 = "先看看项目结构";
	const THOUGHT_2 = "再确认一下 server.js";
	const THOUGHT_3 = "最后总结一下";
	const TEXT_1 = "目录里有 a.js 和 b.js。";
	const TEXT_2 = "已经加上删除会话的接口了。";

	// 1. 第一条 assistant 消息：思考 + 工具调用
	push({ type: "message_start", message: { role: "assistant", content: [] } });
	for (const event of [...thinking(0, THOUGHT_1), ...toolCall(1, "t1", "ls")]) push(event);
	await delay(140);

	assert.equal(groups().length, 1, "应只有一个「过程」块");
	let first = groupInfo(groups()[0]);
	assert.equal(first.open, true, "流式中的过程块应展开");
	assert.equal(first.label, "处理中", "流式中 label 应为「处理中」");
	assert.equal(first.live, true, "流式中的过程块带 live 样式");
	assert.equal(first.thinking, 1, "过程块里应有 1 段思考");
	assert.equal(first.tools, 1, "过程块里应有 1 张工具卡");
	assert.equal(first.meta, "1 段思考 · 1 次工具调用", `统计信息不对：${first.meta}`);
	console.log(`✓ 流式中展开          label=${first.label} meta="${first.meta}"`);

	// 工具执行：卡片仍留在同一个过程块里
	push({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
	push({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: "a.js b.js", isError: false, durationMs: 12 });
	await delay(60);
	assert.equal(groups().length, 1, "工具执行不应另起一个过程块");
	assert.ok(groups()[0].textContent.includes("a.js b.js"), "工具输出应写进同一张卡");
	// 展开后还要能看到这次调用的命令本身
	const cmdEl = groups()[0].querySelector(".tool-cmd");
	assert.ok(cmdEl, "工具卡应有命令区");
	assert.equal(cmdEl.textContent, "$ ls", "展开信息应显示 bash 命令");
	assert.equal(cmdEl.hidden, false, "有命令时命令区应可见");
	console.log(`✓ 展开显示命令        cmd="${cmdEl.textContent}"`);

	// 2. 还没有正文：下一条 assistant 消息（第二次工具调用）继续装进同一个过程块
	const msg1 = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: THOUGHT_1 },
			{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
		],
	};
	push({ type: "message_end", message: msg1 });
	push(toolResult("t1", "a.js b.js"));
	// 这条消息定格之后的过程块，就是接下来那条消息该接续的同一个节点
	const groupEl = groups()[0];
	push({ type: "message_start", message: { role: "assistant", content: [] } });
	for (const event of [...thinking(0, THOUGHT_2), ...toolCall(1, "t2", "cat server.js", "read")]) push(event);
	await delay(140);

	assert.equal(groups().length, 1, "还没输出正文时，不该每条消息各开一个过程块");
	assert.equal(groups()[0], groupEl, "应继续用同一个 DOM 过程块");
	first = groupInfo(groups()[0]);
	assert.equal(first.thinking, 2, "两段思考应在同一个过程块里");
	assert.equal(first.tools, 2, "两次工具调用应在同一个过程块里");
	assert.equal(first.meta, "2 段思考 · 2 次工具调用", `统计信息不对：${first.meta}`);
	console.log(`✓ 跨消息合并          meta="${first.meta}"`);

	push({ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: { command: "cat server.js" } });
	push({ type: "tool_execution_end", toolCallId: "t2", toolName: "read", result: "…", isError: false, durationMs: 3 });
	await delay(60);

	// 失败的工具调用：状态点标红，但卡片默认不展开，错误输出点了才看
	push({ type: "tool_execution_start", toolCallId: "t3", toolName: "bash", args: { command: "cat missing.js" } });
	push({
		type: "tool_execution_end",
		toolCallId: "t3",
		toolName: "bash",
		result: "cat: missing.js: No such file or directory",
		isError: true,
		durationMs: 5,
	});
	await delay(60);
	const failed = window.document.querySelector('.tool[data-tool-id="t3"]');
	assert.ok(failed, "失败的工具调用也应有卡片");
	assert.equal(failed.querySelector(".tool-status").classList.contains("error"), true, "失败的工具卡状态点应为 error");
	assert.equal(failed.classList.contains("open"), false, "失败的工具卡默认不应展开");
	assert.ok(failed.querySelector("pre").textContent.includes("No such file"), "错误输出仍写进了卡片");
	failed.querySelector(".tool-head").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	assert.equal(failed.classList.contains("open"), true, "点击后可以展开看错误输出");
	failed.classList.remove("open");
	console.log("✓ 失败的工具卡默认折叠");

	// 3. 正文出现：同一块过程折叠，正文排在它后面
	for (const event of text(2, TEXT_1)) push(event);
	await delay(140);

	first = groupInfo(groups()[0]);
	assert.equal(first.open, false, "正文开始输出后过程块应折叠");
	assert.equal(first.label, "过程", "折叠后 label 应为「过程」");
	assert.equal(first.live, false, "折叠后不应再有 live 样式");
	// 折叠的过程块在视图上不显示「过程」二字，只剩统计行（标签仍留在 DOM 里保证语义）
	const css = await readFile(path.join(projectRoot, "web", "styles.css"), "utf8");
	assert.match(
		css,
		/\.process:not\(\[open\]\):not\(\.live\) \.process-label\s*\{[^}]*display:\s*none/,
		"折叠（且非流式）的过程块应隐藏「过程」标签",
	);
	assert.doesNotMatch(first.meta, /过程/, "过程统计行里不应再带「过程」前缀");
	const order = [...window.document.querySelector(".msg.assistant .assistant-body").children].map((el) =>
		el.classList.contains("process") ? "process" : "text",
	);
	assert.deepEqual(order, ["process", "text"], `正文应排在过程块后面，实际：${order.join(" > ")}`);
	console.log(`✓ 正文出现后折叠      open=${first.open} 顺序=${order.join(" > ")}`);

	// 4. 第一条正文之后：新的思考应该开一个新的过程块
	const msg2 = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: THOUGHT_2 },
			{ type: "text", text: TEXT_1 },
		],
	};
	push({ type: "message_end", message: msg2 });
	push({ type: "message_start", message: { role: "assistant", content: [] } });
	for (const event of thinking(0, THOUGHT_3)) push(event);
	await delay(140);

	assert.equal($$(".msg.assistant").length, 1, "同一轮的多条消息应渲染在同一个气泡里");
	assert.equal(groups().length, 2, "正文之后又出现思考，应开一个新的过程块");
	let second = groupInfo(groups()[1]);
	assert.equal(second.open, true, "新一轮思考的过程块应展开");
	assert.equal(second.meta, "1 段思考", `新过程块统计不对：${second.meta}`);
	assert.equal(groupInfo(groups()[0]).open, false, "上一段过程块保持折叠");

	// 5. 点 summary 可以展开 / 收起
	const summary = groups()[1].querySelector("summary");
	summary.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	await delay(20);
	assert.equal(groups()[1].open, false, "点击 summary 应收起过程块");
	summary.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	await delay(20);
	assert.equal(groups()[1].open, true, "再次点击应展开过程块");
	console.log(`✓ 点击展开 / 收起      open=${groups()[1].open}`);

	// 用户手动展开过，被下一帧重绘保留
	for (const event of thinking(0, "\n还有 test 目录")) push({ ...event, assistantMessageEvent: { ...event.assistantMessageEvent, contentIndex: 0 } });
	await delay(140);
	assert.equal(groups().length, 2, "重绘不应多出过程块");
	assert.equal(groups()[1].open, true, "用户手动展开的状态应被重绘保留");
	assert.equal(
		textOf(groups()[1]).includes("test 目录"),
		true,
		`增量应继续追加到同一个思考块，实际：${textOf(groups()[1])}`,
	);

	// 6. 第二段正文出现：新的过程块也折叠
	for (const event of text(1, TEXT_2)) push(event);
	await delay(140);

	second = groupInfo(groups()[1]);
	assert.equal(second.open, false, "正文出现后新的过程块也应折叠");
	const texts = $$(".msg.assistant .md").map((el) => el.textContent);
	assert.deepEqual(texts, [TEXT_1, TEXT_2], `正文顺序不对：${JSON.stringify(texts)}`);
	console.log(`✓ 第二段正文          顺序=${JSON.stringify(texts)}`);

	const msg3 = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: THOUGHT_3 },
			{ type: "text", text: TEXT_2 },
		],
	};
	push({ type: "message_end", message: msg3 });

	// 7. 一轮结束：过程块都收起，正文一直可见
	push({ type: "agent_settled" });
	await delay(60);
	assert.equal(groups().length, 2, "结束后过程块仍然在，只是折叠");
	assert.ok(groups().every((el) => el.open === false), `结束后所有过程块都应折叠，实际：${groups().map((el) => el.open).join(",")}`);
	assert.equal($$(".msg.assistant .md").length, 2, "正文应一直可见");
	console.log("✓ 一轮结束后全折叠");

	// 8. 历史消息：同样的结构，过程默认折叠，内容都在
	RPC.get_messages = {
		messages: [
			{ role: "user", content: [{ type: "text", text: "看看项目" }] },
			msg1,
			{ role: "toolResult", toolCallId: "t1", toolName: "bash", content: "a.js b.js" },
			msg2,
			msg3,
		],
	};
	source.onopen(); // 触发 syncConversation
	await delay(220);

	const historyGroups = groups();
	assert.equal(historyGroups.length, 2, "历史消息应还原两个过程块");
	assert.ok(historyGroups.every((el) => el.open === false), "历史消息里的过程块默认折叠");
	assert.equal(historyGroups[0].querySelectorAll(".tool").length, 1, "历史里的工具卡还在");
	assert.ok(historyGroups[0].textContent.includes("a.js b.js"), "历史里的工具输出还在");
	assert.equal(
		$$(".msg.assistant .md").map((el) => el.textContent).join(""),
		`${TEXT_1}${TEXT_2}`,
		"历史消息的正文应完整保留",
	);
	assert.equal($$(".msg.assistant").length, 1, "历史消息里同一轮仍是一个气泡");
	console.log("✓ 历史消息折叠        正文与工具输出都在");

	// 8b) 历史里没有任何正文的一轮（只跑了思考/工具，或被中止）：
	//     以前也会被折叠，整轮只剩一行「▸ 过程 46 段思考 · 68 次工具调用」，
	//     打开历史会话看起来像是什么都没加载出来。这种轮次必须保持展开。
	RPC.get_messages = {
		messages: [
			{ role: "user", content: [{ type: "text", text: "跑一下测试" }] },
			msg1,
			{ role: "toolResult", toolCallId: "t1", toolName: "bash", content: "a.js b.js" },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "t9", name: "bash", arguments: { command: "npm test" } }],
				stopReason: "aborted",
			},
		],
	};
	source.onopen(); // 重新同步历史
	await delay(240);

	const textless = groups();
	assert.equal(textless.length, 1, "没有正文的一轮应只有一个过程块");
	assert.equal(textless[0].open, true, "没有正文时过程块应保持展开（否则历史看起来是空的）");
	assert.ok(textless[0].querySelectorAll(".thinking").length >= 1, "展开后能看到思考");
	assert.ok(textless[0].querySelectorAll(".tool").length >= 1, "展开后能看到工具卡");
	assert.equal($$(".msg.assistant .md").length, 0, "这一轮确实没有正文");
	console.log("✓ 无正文的历史轮次      过程保持展开");

	// 9. 回到一个还在跑的会话（刷新 / 重连 / 接管进程）：
	//    历史里最后一段「过程」就是这次 run 正在做的事，应该展开而不是折叠。
	//    此刻 pi 正在跑工具，get_messages 里只有「思考 + 工具调用」的已完成消息，
	//    快照的 message 是 null（message_end 之后就没在半截消息了）。
	RPC.get_state = { ...RPC.get_state, isStreaming: true };
	RPC.get_messages = {
		messages: [
			{ role: "user", content: [{ type: "text", text: "看看项目" }] },
			msg1,
			{ role: "toolResult", toolCallId: "t1", toolName: "bash", content: "a.js b.js" },
		],
	};
	source.onopen(); // 重连 / 重开页面触发 syncConversation
	await delay(240);

	const resumed = groups();
	assert.equal(resumed.length, 1, "运行中的会话回放时只应有一个过程块");
	assert.equal(resumed[0].open, true, "运行中的会话回放时最近一段过程应保持展开");
	assert.equal(resumed[0].classList.contains("live"), true, "展开的过程块应带 live 样式");
	assert.equal(
		resumed[0].querySelector(".process-label").textContent,
		"处理中",
		"展开的过程块 label 应为「处理中」",
	);
	assert.equal(resumed[0].querySelectorAll(".thinking").length, 1, "展开的过程块里应能看到思考");
	assert.equal(resumed[0].querySelectorAll(".tool").length, 1, "展开的过程块里应能看到工具卡");
	console.log("✓ 回到运行中的会话      最近一段过程保持展开（处理中）");

	// 正在输出正文时回来：正文可见，「过程」仍然折叠（那段过程已经结束了）
	push({
		type: "bridge_snapshot",
		running: true,
		queued: 0,
		message: { role: "assistant", content: [{ type: "text", text: TEXT_1 }], stopReason: "pending" },
	});
	await delay(140);
	assert.equal(groups()[0].open, false, "正在输出正文时过程块仍应折叠");
	assert.ok(
		$$(".msg.assistant .md").some((el) => el.textContent === TEXT_1),
		"回放的半截正文应可见",
	);
	console.log("✓ 正在输出正文时回来      正文可见、过程仍折叠");
	push({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: TEXT_1 }], stopReason: "stop" } });
	await delay(60);

	// 断线期间 run 自己跑完了（agent_settled 丢了）：快照说没在跑，就得收起来
	push({ type: "bridge_snapshot", running: false, queued: 0, message: null });
	await delay(60);
	assert.equal(groups()[0].open, false, "快照显示 run 已结束时应收起「处理中」");
	assert.equal(groups()[0].querySelector(".process-label").textContent, "过程", "收起后 label 应恢复「过程」");
	assert.equal(
		window.document.getElementById("composer-action").classList.contains("stop"),
		false,
		"run 结束后应退出生成中状态",
	);
	console.log("✓ 断线期间跑完          回来后不再停「处理中」");

	// run 结束后再进来：恢复成历史，折叠
	RPC.get_state = { ...RPC.get_state, isStreaming: false };
	source.onopen();
	await delay(240);
	assert.equal(groups()[0].open, false, "run 结束后的历史回放应折叠过程块");
	assert.equal(groups()[0].querySelector(".process-label").textContent, "过程", "折叠后 label 应为「过程」");
	console.log("✓ run 结束后再进来        过程块恢复折叠");

	assert.deepEqual(errors, [], `不应有运行时错误:\n${errors.join("\n")}`);
	console.log("\n过程折叠测试通过");
}

await main();
