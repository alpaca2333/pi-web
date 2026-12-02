/**
 * 底部状态栏测试（不需要真实 pi）。
 *
 * 验证：
 *   1. 会话累计 tokens / 花费 / 上下文百分比来自 get_session_stats；
 *   2. 上下文只显示环形进度条 + 百分比，没有「上下文」字样，
 *      环的 dashoffset 与百分比一致，高占用会变色；
 *   3. 流式期间显示估算的 t/s，message_end 后用 usage 换成实测值；
 *   4. 缓存命中率 = cacheRead /（input + cacheRead + cacheWrite）。
 *
 * Run: node test/stats-bar.mjs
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

const STATS = {
	tokens: { input: 900, output: 400, cacheRead: 11000, cacheWrite: 0, total: 12300 },
	cost: 0.0123,
	contextUsage: { tokens: 50000, contextWindow: 200000, percent: 25 },
};

const RPC = {
	get_available_models: { models: [] },
	get_state: { model: null, sessionFile: "/tmp/x.json", sessionName: "stub", thinkingLevel: "off" },
	get_available_thinking_levels: { levels: ["off"], current: "off" },
	get_messages: { messages: [] },
	get_session_stats: STATS,
};

const events = [];
class EventSourceStub {
	constructor(url) {
		this.url = url;
		this.onopen = null;
		this.onerror = null;
		this.onmessage = null;
		this.closed = false;
		events.push(this);
		setTimeout(() => this.onopen?.(), 0);
	}
	close() {
		this.closed = true;
	}
}

async function waitFor(fn, { timeout = 5000, interval = 50, label = "condition" } = {}) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		try {
			const value = await fn();
			if (value) return value;
		} catch {
			/* keep polling */
		}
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
	globalThis.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input.url;
		if (url.startsWith("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/project" }) };
		if (url.startsWith("/api/sessions")) return { ok: true, json: async () => ({ sessions: [] }) };
		if (url.startsWith("/api/command")) {
			const body = JSON.parse(init.body);
			return { ok: true, json: async () => ({ data: RPC[body.type] ?? null }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(path.join(projectRoot, "web", "app.js"));
	await waitFor(() => events.length >= 1, { label: "EventSource" });

	const $ = (id) => window.document.getElementById(id);
	const statsEl = $("stats");
	const hidden = (el) => el.classList.contains("hidden");
	const ringLength = 2 * Math.PI * 8;

	// 1. 会话累计数据
	await waitFor(() => $("stat-tokens").textContent, { label: "stats paint" });
	assert.equal($("stat-tokens").textContent, "12.3k tokens", "会话总 tokens");
	assert.equal($("stat-cost").textContent, "$0.012", "会话累计花费");
	console.log(`✓ 累计数据            ${$("stat-tokens").textContent} ${$("stat-cost").textContent}`);

	// 2. 上下文环形图：只有百分比，没有「上下文」文字
	const ctx = $("stat-ctx");
	assert.ok(!hidden(ctx), "有上下文数据时应显示环形图");
	assert.equal($("stat-ctx-pct").textContent, "25%", "环形图旁的百分比");
	assert.ok(!statsEl.textContent.includes("上下文"), "状态栏里不应出现「上下文」字样");
	assert.ok(ctx.getAttribute("aria-label").includes("上下文占用 25.0%"), "环形图应有可读的 aria-label");
	const offset = Number($("ctx-ring-fill").style.strokeDashoffset);
	assert.ok(Math.abs(offset - ringLength * 0.75) < 0.01, `25% 时 dashoffset 应为 3/4 周长，实际 ${offset}`);
	assert.ok(!/warn|danger/.test(ctx.className), "低占用不应告警");
	console.log(`✓ 上下文环形图        25% offset=${offset.toFixed(2)}`);

	// 3. 流式：先有实时估算的 t/s
	const source = events[0];
	const push = (record) => source.onmessage({ data: JSON.stringify(record) });

	assert.ok(hidden($("stat-tps")), "还没有输出时不显示 t/s");
	push({ type: "message_start", message: { role: "assistant", content: [] } });
	push({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "第一段" } });
	await delay(400);
	push({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "。" } });
	await waitFor(() => !hidden($("stat-tps")), { label: "live tps" });
	assert.match($("stat-tps").textContent, /^\d+(\.\d)? t\/s$/, "流式期间应显示估算速度");
	assert.ok($("stat-tps").classList.contains("live"), "估算值应标记为 live");
	console.log(`✓ 流式估算速度        ${$("stat-tps").textContent}`);

	// 4. message_end：实测 t/s + 缓存命中率
	push({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "第一段。" }],
			stopReason: "stop",
			usage: { input: 900, output: 400, cacheRead: 11000, cacheWrite: 0, total: 12300, cost: { total: 0 } },
		},
	});
	await waitFor(() => !hidden($("stat-cache")), { label: "cache hit" });
	assert.equal($("stat-cache").textContent, "缓存 92%", "缓存命中率应为 11000/11900");
	assert.match($("stat-tps").textContent, /^\d+(\.\d)? t\/s$/, "结束后应显示实测速度");
	assert.ok(!$("stat-tps").classList.contains("live"), "实测值不应再标记 live");
	console.log(`✓ 实测速度 / 缓存     ${$("stat-tps").textContent} ${$("stat-cache").textContent}`);

	// 5. 上下文占用变高：刷新后环变色
	STATS.contextUsage = { tokens: 170000, contextWindow: 200000, percent: 85 };
	push({ type: "agent_settled", aborted: false });
	await waitFor(() => ctx.classList.contains("danger"), { label: "danger ring" });
	assert.equal($("stat-ctx-pct").textContent, "85%");
	const highOffset = Number($("ctx-ring-fill").style.strokeDashoffset);
	assert.ok(Math.abs(highOffset - ringLength * 0.15) < 0.01, "85% 时 dashoffset 应为 15% 周长");
	console.log(`✓ 高占用变色          85% offset=${highOffset.toFixed(2)}`);

	assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
	console.log("Stats bar test passed");
}

await main();
