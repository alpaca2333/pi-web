/**
 * 思考块渲染测试（不需要真实 pi）。
 *
 * 用 jsdom 加载 index.html + web/app.js，把 fetch / EventSource 全部替换成
 * 桩，然后手工灌入 pi 的 message/thinking 事件，验证：
 *   1. 流式输出中的思考块默认展开，label 是「思考中」；
 *   2. thinking_end 之后立刻折叠，且 summary 里显示内容的第一行；
 *   3. 同一轮里第二个思考块重新开始输出时再次展开；
 *   4. message_end 之后（以及历史消息）一律折叠，预览保留第一行。
 *
 * Run: node test/thinking-render.mjs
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

let events = [];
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
	const thinkingEls = () => [...window.document.querySelectorAll(".msg.assistant .thinking")];
	const summary = (el) => ({
		label: el.querySelector(".thinking-label").textContent,
		preview: el.querySelector(".thinking-preview").textContent,
		body: el.querySelector(".thinking-body").textContent,
		open: el.open,
	});

	const THOUGHT_1 = "先确认一下项目结构\n然后跑一下 smoke 测试";
	const THOUGHT_2 = "再补一个边界用例就行";

	// 1. 流式思考：默认展开
	push({ type: "message_start", message: { role: "assistant", content: [] } });
	push({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
	push({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: THOUGHT_1 } });
	await delay(140);

	assert.equal(thinkingEls().length, 1, "应渲染出一个思考块");
	assert.equal(
		window.document.querySelectorAll(".msg.assistant .assistant-head").length,
		0,
		"助手气泡不应再带「pi + 模型名」头部",
	);
	let el = thinkingEls()[0];
	assert.equal(el.open, true, "正在输出的思考块应默认展开");
	assert.equal(summary(el).label, "思考中", "流式期间 label 应为「思考中」");
	assert.equal(summary(el).body, THOUGHT_1, "展开时正文应为完整思考内容");
	console.log(`✓ 流式中展开          open=${el.open} label=${summary(el).label}`);

	// 2. thinking_end：折叠 + 第一行预览
	push({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: THOUGHT_1 } });
	await delay(140);

	el = thinkingEls()[0];
	assert.equal(el.open, false, "思考结束后应折叠");
	assert.equal(summary(el).label, "思考过程", "结束后 label 应回到「思考过程」");
	assert.equal(summary(el).preview, "先确认一下项目结构", "折叠时应显示内容第一行");
	assert.equal(summary(el).body, THOUGHT_1, "折叠时正文仍在 DOM 里");
	console.log(`✓ 结束后折叠          open=${el.open} preview="${summary(el).preview}"`);

	// 2b. 折叠缩略视图不再显示「思考过程」标签（靠 CSS 隐藏，语义仍在 DOM 里）
	const css = await readFile(path.join(projectRoot, "web", "styles.css"), "utf8");
	assert.match(
		css,
		/\.thinking:not\(\[open\]\):not\(\.live\) \.thinking-label\s*\{[^}]*display:\s*none/,
		"折叠（且非流式）的思考块应隐藏「思考过程」标签",
	);
	assert.doesNotMatch(summary(el).preview, /思考过程/, "折叠预览里不应再带「思考过程」前缀");
	console.log("✓ 缩略视图无标签前缀");

	// 3. 同一轮里第二个思考块再次展开
	push({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 2 } });
	push({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 2, delta: THOUGHT_2 } });
	await delay(140);

	assert.equal(thinkingEls().length, 2, "应有两个思考块");
	assert.equal(thinkingEls()[0].open, false, "已结束的思考块保持折叠");
	assert.equal(thinkingEls()[1].open, true, "新一轮思考块应展开");
	console.log(`✓ 第二轮展开          块数=${thinkingEls().length} 第一块open=${thinkingEls()[0].open} 第二块open=${thinkingEls()[1].open}`);

	// 4. message_end：全部折叠，预览都在
	const finalMessage = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: THOUGHT_1 },
			{ type: "text", text: "好的。" },
			{ type: "thinking", thinking: THOUGHT_2 },
		],
	};
	push({ type: "message_end", message: finalMessage });
	await delay(140);

	const final = thinkingEls();
	assert.equal(final.length, 2, "message_end 后仍有两个思考块");
	assert.ok(
		final.every((node) => node.open === false),
		"message_end 后所有思考块都应折叠",
	);
	assert.equal(final[0].querySelector(".thinking-preview").textContent, "先确认一下项目结构");
	assert.equal(final[1].querySelector(".thinking-preview").textContent, THOUGHT_2);
	console.log(`✓ message_end 全折叠  open=${final.map((n) => n.open).join(",")}`);

	// 5. 历史消息渲染同样折叠
	RPC.get_messages = { messages: [finalMessage] };
	source.onopen(); // 触发 syncConversation
	await delay(200);
	const history = thinkingEls();
	assert.equal(history.length, 2, "历史消息应渲染两个思考块");
	assert.ok(history.every((node) => !node.open), "历史消息里的思考块默认折叠");
	assert.equal(history[0].querySelector(".thinking-preview").textContent, "先确认一下项目结构");
	console.log("✓ 历史消息折叠        预览保留第一行");

	assert.deepEqual(errors, [], `不应有运行时错误:\n${errors.join("\n")}`);
	console.log("\n思考块渲染测试通过");
}

await main();
