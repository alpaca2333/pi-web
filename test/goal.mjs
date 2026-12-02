/**
 * /goal（pi-agent-goal 扩展）的 Web 端测试。
 *
 * 用真实 server + 假 pi（FAKE_PI_GOAL=1）。覆盖用户反馈的「选了 goal 只弹一个
 * toast」问题：
 *
 *   1. 输入 /goal 打开目标面板（新建表单），不再把用法说明丢进 toast，也不发 prompt；
 *   2. 面板里填目标 → 以 `/goal <objective>` 交给 pi 起草；目标条出现（进行中）；
 *   3. 目标条上的暂停 / 继续按钮 → `/goal pause` / `/goal resume`，状态跟着刷新；
 *   4. /goal status 只打开面板（读 get_entries），不打扰 pi；
 *   5. 详情面板渲染验收标准，按钮可以开始 / 完成 / 清除。
 *
 * Run: node test/goal.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const PORT = 4421;
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT = "goal-client-000001";

const errors = [];
process.on("unhandledRejection", (reason) => errors.push(`unhandledRejection: ${reason?.stack || reason}`));
process.on("uncaughtException", (err) => errors.push(`uncaughtException: ${err.stack || err}`));

async function waitFor(fn, { timeout = 15000, interval = 50, label = "condition" } = {}) {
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

class EventSourceStub {
	constructor(url) {
		this.url = new URL(url, BASE).toString();
		this.closed = false;
		this.connect();
	}

	async connect() {
		try {
			const res = await fetch(this.url, { headers: { accept: "text/event-stream" } });
			if (!res.ok) throw new Error(`SSE HTTP ${res.status}`);
			this.onopen?.();
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			while (!this.closed) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let index;
				while ((index = buffer.indexOf("\n\n")) !== -1) {
					const chunk = buffer.slice(0, index);
					buffer = buffer.slice(index + 2);
					const data = chunk
						.split("\n")
						.filter((line) => line.startsWith("data:"))
						.map((line) => line.slice(5).trim())
						.join("\n");
					if (data) this.onmessage?.({ data });
				}
			}
			this.onerror?.(new Error("stream ended"));
		} catch (err) {
			this.onerror?.(err);
		}
	}

	close() {
		this.closed = true;
	}
}

async function openPage() {
	const html = await fs.readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	const dom = new JSDOM(html, { url: `${BASE}/`, pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));
	window.localStorage.setItem("pi-web-client-id", CLIENT);

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.localStorage = window.localStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Event = window.Event;
	globalThis.KeyboardEvent = window.KeyboardEvent;
	globalThis.Node = window.Node;
	globalThis.EventSource = EventSourceStub;
	globalThis.BroadcastChannel = undefined;
	const nodeFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const url = typeof input === "string" ? new URL(input, BASE).toString() : input;
		return nodeFetch(url, init);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?page=${Math.random()}`);
	const $ = (id) => window.document.getElementById(id);
	const key = (target, keyName, extra = {}) =>
		target.dispatchEvent(new window.KeyboardEvent("keydown", { key: keyName, bubbles: true, ...extra }));
	return {
		window,
		$,
		key,
		type: (value) => {
			const input = $("input");
			input.value = value;
			input.setSelectionRange(value.length, value.length);
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
		},
		press: (keyName) => key($("input"), keyName),
		goalModalOpen: () => !$("goal-modal").classList.contains("hidden"),
		goalBarVisible: () => !$("goal-bar").classList.contains("hidden"),
		goalBarText: () => $("goal-bar").textContent || "",
		modalText: () => $("goal-body").textContent || "",
		uiOpen: () => !$("ui-modal").classList.contains("hidden"),
		uiTitle: () => $("ui-title").textContent || "",
		uiMessage: () => $("ui-message").textContent || "",
		uiOptions: () => [...window.document.querySelectorAll("#ui-options .ui-option")].map((node) => node.textContent),
		assistantText: () =>
			[...window.document.querySelectorAll(".msg.assistant .md")].map((node) => node.textContent).join(""),
		button: (root, label) =>
			[...root.querySelectorAll("button")].find(
				(node) => node.textContent.trim() === label || node.getAttribute("aria-label") === label,
			) || null,
		click: (root, label) => {
			const button = [...root.querySelectorAll("button")].find(
				(node) => node.textContent.trim() === label || node.getAttribute("aria-label") === label,
			);
			assert.ok(button, `找不到按钮：${label}（现有：${[...root.querySelectorAll("button")].map((n) => n.textContent.trim())}）`);
			button.click();
		},
	};
}

async function readLog(logPath) {
	const raw = await fs.readFile(logPath, "utf8");
	return raw
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

const prompts = (entries) =>
	entries.filter((entry) => entry.type === "prompt").map((entry) => String(entry.message || ""));

async function main() {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-goal-"));
	const logPath = path.join(tmpDir, "commands.jsonl");
	const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
	await fs.chmod(fakePi, 0o755);
	await fs.writeFile(logPath, "");

	const server = spawn(process.execPath, ["server.js", "--port", String(PORT), "--cwd", projectRoot, "--pi", fakePi], {
		cwd: projectRoot,
		env: { ...process.env, FAKE_PI_LOG: logPath, FAKE_PI_GOAL: "1", PI_WEB_PREWARM: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const serverLog = [];
	server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
	server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

	try {
		await waitFor(async () => (await fetch(`${BASE}/api/info`)).ok, { timeout: 15000, label: "server boot" });

		const page = await openPage();
		await waitFor(() => page.$("model-list").querySelectorAll(".model-item").length > 0, { label: "model list" });
		await waitFor(async () => (await readLog(logPath)).some((entry) => entry.type === "get_entries"), {
			label: "goal state loaded on boot",
		});
		assert.ok(!page.goalBarVisible(), "没有目标时不应显示目标条");

		// ---------------------------------------------------- /goal 打开面板
		page.type("/goal");
		await waitFor(() => page.$("command-menu").textContent.includes("/goal"), { label: "goal in command menu" });
		const before = prompts(await readLog(logPath)).length;
		page.press("Enter");
		await waitFor(() => page.goalModalOpen(), { label: "goal modal" });
		await waitFor(() => page.$("goal-objective"), { label: "goal objective input" });
		assert.equal(prompts(await readLog(logPath)).length, before, "打开目标面板不应给 pi 发 prompt");
		assert.ok(!page.$("toasts").textContent.includes("Usage:"), "不应再把 /goal 用法丢进 toast");
		console.log("✓ /goal 打开目标面板（不发 prompt、不弹用法 toast）");

		// ---------------------------------------------------- 起草目标
		const area = page.$("goal-objective");
		area.value = "让全部测试通过";
		area.dispatchEvent(new page.window.Event("input", { bubbles: true }));
		page.click(page.$("goal-body"), "起草目标");
		await waitFor(async () => prompts(await readLog(logPath)).includes("/goal 让全部测试通过"), {
			label: "objective forwarded to pi",
		});
		assert.ok(!page.goalModalOpen(), "提交后目标面板应关闭");
		await waitFor(() => page.goalBarVisible() && page.goalBarText().includes("让全部测试通过"), {
			label: "goal bar with objective",
		});
		// 先显示扩展推来的 widget，再换成 get_entries 读到的结构化状态
		await waitFor(() => page.goalBarText().includes("进行中") && page.goalBarText().includes("验收 3"), {
			label: "structured goal bar",
		});
		console.log("✓ 目标条出现（进行中 / 验收 3）");

		// ---------------------------------------------------- 暂停 / 继续
		page.click(page.$("goal-bar"), "暂停");
		await waitFor(async () => prompts(await readLog(logPath)).includes("/goal pause"), { label: "/goal pause" });
		await waitFor(() => page.goalBarText().includes("已暂停"), { label: "paused chip" });
		page.click(page.$("goal-bar"), "继续");
		await waitFor(async () => prompts(await readLog(logPath)).includes("/goal resume"), { label: "/goal resume" });
		await waitFor(() => page.goalBarText().includes("进行中"), { label: "resumed chip" });
		console.log("✓ 暂停 / 继续走 pi，目标条跟着刷新");

		// ---------------------------------------------------- /goal status 只看面板
		const beforeStatus = prompts(await readLog(logPath)).length;
		page.type("/goal status");
		page.$("input").dispatchEvent(new page.window.Event("input", { bubbles: true }));
		page.press("Enter");
		await waitFor(() => page.goalModalOpen(), { label: "status modal" });
		assert.ok(page.modalText().includes("跑通全部测试"), "详情应列出验收标准");
		assert.ok(page.modalText().includes("让全部测试通过"), "详情应显示目标");
		assert.equal(prompts(await readLog(logPath)).length, beforeStatus, "/goal status 只看本地读到的状态");
		console.log("✓ /goal status 渲染验收标准（不打扰 pi）");

		// ---------------------------------------------------- 开始 / 完成 / 清除
		page.click(page.$("goal-body"), "开始执行");
		await waitFor(async () => prompts(await readLog(logPath)).includes("/goal start"), { label: "/goal start" });
		await waitFor(() => page.$("toasts").textContent.includes("Goal start queued."), { label: "start notice" });

		page.type("/goal status");
		page.$("input").dispatchEvent(new page.window.Event("input", { bubbles: true }));
		page.press("Enter");
		await waitFor(() => page.goalModalOpen(), { label: "status modal again" });
		page.click(page.$("goal-body"), "标记完成");
		await waitFor(async () => prompts(await readLog(logPath)).includes("/goal complete"), { label: "/goal complete" });
		await waitFor(() => page.goalBarVisible() && page.goalBarText().includes("已完成"), { label: "complete chip" });
		assert.ok(!page.$("goal-bar").textContent.includes("暂停"), "已完成的目标条不再显示暂停");

		page.click(page.$("goal-bar"), "详情");
		await waitFor(() => page.goalModalOpen(), { label: "detail modal" });
		assert.ok(page.modalText().includes("已完成"), "详情应显示已完成");
		assert.ok(page.modalText().includes("跑通全部测试"), "已完成目标应列出完成项");
		page.click(page.$("goal-body"), "清除");
		await waitFor(async () => prompts(await readLog(logPath)).includes("/goal clear"), { label: "/goal clear" });
		await waitFor(() => !page.goalBarVisible(), { label: "goal bar hidden after clear" });
		console.log("✓ 开始 / 完成 / 清除");

		// ---------------------------------------------------- 目标草案评审对话框能看到正文
		// 扩展的 select 只给标题；目标 + 验收标准在 propose_goal_draft 的参数里，
		// 对话框盖住对话区时必须自己把正文展示出来。
		page.type("draft-goal");
		page.press("Enter");
		await waitFor(() => page.uiOpen() && /goal/i.test(page.uiTitle()), { label: "goal review dialog" });
		assert.deepEqual(page.uiOptions(), ["Start", "Edit", "Cancel"], "评审选项应为 Start / Edit / Cancel");
		const review = page.uiMessage();
		assert.ok(review.includes("把目标面板做成可用的"), "评审对话框应显示目标");
		assert.ok(review.includes("评审时能看到验收标准"), "评审对话框应显示验收标准");
		page.click(page.$("ui-modal"), "Cancel");
		await waitFor(() => !page.uiOpen(), { label: "review cancelled" });
		await waitFor(() => page.assistantText().includes("GOAL_DRAFT"), { label: "draft turn finished" });
		console.log("✓ 目标评审对话框显示草案正文");

		assert.deepEqual(errors, [], "页面不应有未捕获错误");
		console.log("\nGoal test passed");
	} finally {
		server.kill("SIGTERM");
		await delay(200);
		if (serverLog.length && errors.length) console.error(serverLog.join("").slice(-4000));
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
