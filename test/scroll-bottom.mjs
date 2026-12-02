/**
 * 「进入长历史会话停在半山腰」的回归测试（不需要真实 pi / 不需要浏览器）。
 *
 * 长会话在 .messages.dense 下用 content-visibility 跳过屏外消息的布局，屏外高度
 * 只是 contain-intrinsic-size 的估算值。于是「滚到底」并不是一次赋值能完成的：
 *   滚到底 → 新一批消息进入视口、拿到真实高度 → scrollHeight 变大
 *   → 上一次写进去的 scrollTop 现在停在会话中间。
 * 老实现只补了一帧就放弃（`if (nearBottom()) ...`），用户打开长会话就落在半山腰。
 *
 * 这里用一个假的滚动几何模拟这个过程：scrollHeight 一开始只是估算值，每次写
 * scrollTop 都会有更多消息「完成布局」，总高度跟着变大；只有完整布局（摘掉
 * dense）时才直接给出真实高度。
 *
 * Run: node test/scroll-bottom.mjs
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

const SESSION_A = "/tmp/pi-web-scroll-a.jsonl";
const SESSION_B = "/tmp/pi-web-scroll-b.jsonl";
const MESSAGE_COUNT = 80;

const CLIENT_HEIGHT = 600; // 一屏
const REAL_HEIGHT = 9600; // 整段会话真实高度：估算值的五倍多

function messagesFor(label) {
	const messages = [];
	for (let i = 0; i < MESSAGE_COUNT / 2; i++) {
		messages.push({ role: "user", content: [{ type: "text", text: `${label} 问题 ${i + 1}` }], timestamp: Date.now() });
		messages.push({
			role: "assistant",
			content: [{ type: "text", text: `${label} 回答 ${i + 1}：` + "内容".repeat(20) }],
			stopReason: "stop",
			timestamp: Date.now(),
		});
	}
	return messages;
}

const MESSAGES = { [SESSION_A]: messagesFor("A"), [SESSION_B]: messagesFor("B") };

let currentSession = SESSION_A;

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

	const sessions = [SESSION_A, SESSION_B].map((file, index) => ({
		path: file,
		file: path.basename(file),
		title: `长会话 ${index + 1}`,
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
				data = { model: null, sessionFile: currentSession, sessionName: "stub", thinkingLevel: "off", isStreaming: false };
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

	const messagesEl = window.document.getElementById("messages");

	// ---- 假的滚动几何（jsdom 没有布局）----
	// "estimate"：浏览器用 contain-intrinsic-size 估出来的总高度。
	// 每写一次 scrollTop，就有更多消息完成布局，估算高度往真实高度爬。
	let estimate = 0;
	let growth = 0; // 每次滚动能「涨」多少
	let scrollTop = 0;
	let reads = 0;
	let fullLayouts = 0;

	const resetGeometry = ({ start = 1500, step = 900 } = {}) => {
		estimate = start;
		growth = step;
		scrollTop = 0;
	};

	Object.defineProperty(messagesEl, "clientHeight", { configurable: true, get: () => CLIENT_HEIGHT });
	Object.defineProperty(messagesEl, "scrollHeight", {
		configurable: true,
		get() {
			reads += 1;
			// 摘掉 dense = 完整布局一次：这时高度是真的
			if (!messagesEl.classList.contains("dense")) {
				fullLayouts += 1;
				estimate = REAL_HEIGHT;
			}
			return estimate;
		},
	});
	Object.defineProperty(messagesEl, "scrollTop", {
		configurable: true,
		get: () => scrollTop,
		set(value) {
			scrollTop = Math.max(0, Math.min(value, estimate - CLIENT_HEIGHT));
			if (estimate < REAL_HEIGHT) estimate = Math.min(REAL_HEIGHT, estimate + growth);
		},
	});

	const atBottom = () => Math.abs(scrollTop - (REAL_HEIGHT - CLIENT_HEIGHT)) <= 1;

	resetGeometry({ start: 1500, step: 900 });

	await import(path.join(projectRoot, "web", "app.js"));
	assert.ok(events.length >= 1, "app should open an EventSource");

	const msgCount = () => window.document.querySelectorAll("#messages .msg").length;

	// 1) 首屏进入长会话：必须停在真正的底部，而不是估算高度的「半山腰」
	await waitFor(() => msgCount() === MESSAGE_COUNT, { label: "initial history rendered" });
	await waitFor(atBottom, { label: "initial history pinned to the bottom" });
	assert.ok(messagesEl.classList.contains("dense"), "long history should stay in the dense rendering mode");
	assert.ok(
		reads <= 40,
		`pinning a ${MESSAGE_COUNT}-message history should read layout a bounded number of times, got ${reads}`,
	);
	console.log(`✓ 首屏长会话     停在底部，布局读取 ${reads} 次`);

	// 2) 估算和真实高度差得太多（十几帧都追不上）时，兜底做一次完整布局也要到底
	await waitFor(
		() => [...window.document.querySelectorAll(".session-item")].some((item) => item.dataset.path === SESSION_B),
		{ label: "sidebar sessions listed" },
	);
	const before = { reads, fullLayouts };
	resetGeometry({ start: 1200, step: 120 });
	const target = [...window.document.querySelectorAll(".session-item")].find((item) => item.dataset.path === SESSION_B);
	target.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

	await waitFor(
		() => msgCount() === MESSAGE_COUNT && window.document.querySelector(".session-item.active")?.dataset.path === SESSION_B,
		{ label: "switched to the other session" },
	);
	await waitFor(atBottom, { label: "switched history pinned to the bottom" });
	await delay(60);
	assert.ok(atBottom(), `after the switch the view should sit at the bottom, got ${scrollTop}`);
	assert.ok(fullLayouts > before.fullLayouts, "a hopeless estimate should fall back to one full layout");
	assert.ok(messagesEl.classList.contains("dense"), "the fallback should put the dense mode back");
	const switchReads = reads - before.reads;
	assert.ok(
		switchReads <= 40,
		`switching a ${MESSAGE_COUNT}-message history should read layout a bounded number of times, got ${switchReads}`,
	);
	console.log(`✓ 切换长会话     停在底部，布局读取 ${switchReads} 次（含兜底完整布局 ${fullLayouts - before.fullLayouts} 次）`);

	// 3) 用户自己往上滚就立刻停手：不再被拽回底部
	messagesEl.dispatchEvent(new window.Event("wheel"));
	scrollTop = 300;
	window.document.getElementById("jump-latest").dispatchEvent(new window.MouseEvent("click"));
	await waitFor(atBottom, { label: "jump button still works" });
	console.log("✓ 回到最新按钮   仍然可以主动跳回底部");

	// 4) 按钮显隐：离开底部才出现，回到底部就消失。
	// 反过来的写法（底部显示 / 往上翻消失）用户永远等不到它。
	const jump = window.document.getElementById("jump-latest");
	await waitFor(() => jump.classList.contains("hidden"), { label: "jump button hidden at the bottom" });
	messagesEl.dispatchEvent(new window.Event("wheel"));
	scrollTop = 300;
	messagesEl.dispatchEvent(new window.Event("scroll"));
	assert.equal(jump.classList.contains("hidden"), false, "离开底部后应显示「回到最新」");
	jump.dispatchEvent(new window.MouseEvent("click"));
	await waitFor(atBottom, { label: "back to the bottom" });
	await waitFor(() => jump.classList.contains("hidden"), { label: "jump button hidden again" });
	console.log("✓ 按钮显隐       底部隐藏 / 往上翻显示");

	// 5) 内容根本没溢出（没有可滚动的历史）时也不该冒出来
	estimate = CLIENT_HEIGHT;
	scrollTop = 0;
	messagesEl.dispatchEvent(new window.Event("scroll"));
	assert.ok(jump.classList.contains("hidden"), "内容不需要滚动时不应显示「回到最新」");
	console.log("✓ 不可滚动       不显示按钮");

	assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
	console.log("Scroll bottom test passed");
}

try {
	await main();
} catch (err) {
	console.error("Scroll bottom test failed:", err.message);
	process.exitCode = 1;
}
