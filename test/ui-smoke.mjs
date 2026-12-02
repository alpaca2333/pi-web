/**
 * DOM-level smoke test for the web UI.
 *
 * Boots a real pi-web server + real `pi` RPC process, loads index.html into
 * jsdom, runs web/app.js against it, and drives the UI: send a prompt, wait for
 * streaming to finish, check markdown/tool rendering, copy a code block, start
 * a new chat and switch back to the old session.
 *
 * Run: node test/ui-smoke.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const PORT = 4411;
const BASE = `http://127.0.0.1:${PORT}`;

const errors = [];
let clipboardText = "";

function trackErrors(target, label) {
	process.on("unhandledRejection", (reason) => errors.push(`${label} unhandledRejection: ${reason?.stack || reason}`));
	process.on("uncaughtException", (err) => errors.push(`${label} uncaughtException: ${err.stack || err}`));
}

async function waitFor(fn, { timeout = 30000, interval = 100, label = "condition" } = {}) {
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
	constructor(url, init) {
		this.url = new URL(url, BASE).toString();
		this.onopen = null;
		this.onerror = null;
		this.onmessage = null;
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
					if (data && this.onmessage) this.onmessage({ data });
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

async function main() {
	trackErrors(process, "test");

	// 会话写进临时目录：测试绝不能在真实 ~/.pi/agent/sessions 里留下会话，
	// 否则每次冒烟测试都会往用户侧边栏塞一条无关对话。
	const sessionRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-smoke-"));
	// pi 自己也要写到这个临时目录（--session-dir），否则文件落在真实会话目录里，
	// 而 server 只会在 sessionRoot 里找，侧边栏永远是空的
	const sessionDir = path.join(sessionRoot, `--${projectRoot.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`);
	await mkdir(sessionDir, { recursive: true });

	const server = spawn(process.execPath, ["server.js", "--port", String(PORT), "--cwd", projectRoot], {
		cwd: projectRoot,
		env: { ...process.env, PI_WEB_SESSION_DIR: sessionRoot, PI_WEB_PI_ARGS: `--session-dir ${sessionDir}` },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const serverLog = [];
	server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
	server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

	try {
		await waitFor(
			async () => {
				const res = await fetch(`${BASE}/api/info`);
				return res.ok;
			},
			{ timeout: 15000, label: "server boot" },
		);

		const html = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");
		const dom = new JSDOM(html, { url: `${BASE}/`, pretendToBeVisual: true });
		const { window } = dom;

		window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));
		window.addEventListener("unhandledrejection", (event) =>
			errors.push(`window rejection: ${event.reason?.message || event.reason}`),
		);

		globalThis.window = window;
		globalThis.document = window.document;
		globalThis.sessionStorage = window.sessionStorage;
		globalThis.localStorage = window.localStorage;
		globalThis.HTMLElement = window.HTMLElement;
		globalThis.Event = window.Event;
		globalThis.KeyboardEvent = window.KeyboardEvent;
		globalThis.Node = window.Node;
		globalThis.EventSource = EventSourceStub;
		const nodeFetch = globalThis.fetch;
		globalThis.fetch = (input, init) => {
			const url = typeof input === "string" ? new URL(input, BASE).toString() : input;
			return nodeFetch(url, init);
		};
		Object.defineProperty(window.navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text) => {
					clipboardText = text;
				},
			},
		});
		Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

		await import(path.join(projectRoot, "web", "app.js"));

		const $ = (id) => window.document.getElementById(id);

		// 1. initial load: model list + conversation state
		await waitFor(() => $("model-list").querySelectorAll(".model-item").length > 0, { label: "model list" });
		assert.ok($("model-list").querySelectorAll(".model-item").length > 0, "model select should be populated");
		await waitFor(() => $("session-title").textContent.length > 0, { label: "session title" });

		// 2. send a prompt that must use the bash tool and produce markdown
		const prompt = "必须用 bash 工具执行 `echo pi-web-ok`，然后用 markdown 总结：输出 5 条要点，包含一个加粗词和一个 bash 代码块。";
		const input = $("input");
		input.value = prompt;
		$("composer").dispatchEvent(new window.Event("submit", { cancelable: true, bubbles: true }));

		await waitFor(() => window.document.querySelectorAll(".msg.user").length === 1, { label: "user bubble" });

		// Sample the assistant text while the run is live: more than one distinct
		// length means the reply is rendered incrementally, not all at once.
		const lengths = new Set();
		const sampleStart = Date.now();
		let settled = false;
		while (Date.now() - sampleStart < 180000) {
			const length = [...window.document.querySelectorAll(".msg.assistant .md")]
				.map((node) => node.textContent)
				.join("")
				.length;
			if (length > 0) lengths.add(length);
			if ($("composer-action").getAttribute("aria-label") === "发送" && $("status-text").textContent === "") {
				settled = true;
				break;
			}
			await delay(60);
		}
		assert.ok(settled, "run should settle");
		assert.ok(lengths.size >= 2, `assistant text should stream incrementally, saw ${lengths.size} distinct lengths`);

		const assistantText = [...window.document.querySelectorAll(".msg.assistant .md")].map((el) => el.textContent).join("\n");
		assert.ok(assistantText.trim().length > 0, "assistant should render text");
		assert.ok(window.document.querySelectorAll(".msg.assistant").length >= 1, "assistant bubble exists");

		const toolCards = [...window.document.querySelectorAll(".tool")];
		assert.ok(toolCards.length >= 1, "a tool card should be rendered");
		const toolStatus = toolCards[0].querySelector(".tool-status").className;
		assert.ok(toolStatus.includes("ok"), `tool should finish ok, got "${toolStatus}"`);
		assert.ok(
			toolCards[0].textContent.includes("pi-web-ok"),
			`tool card should show command output, got: ${toolCards[0].textContent.slice(0, 200)}`,
		);

		const codeBlocks = window.document.querySelectorAll(".codeblock");
		// 模型不一定会按格式输出代码块（同一个 prompt 在不同轮次结果不同），
		// 没输出时降级为警告，避免冒烟测试因模型波动误报。
		if (codeBlocks.length >= 1) {
			const copyButton = codeBlocks[0].querySelector("[data-copy]");
			assert.ok(copyButton, "code block should have a copy button");
			const codeText = codeBlocks[0].querySelector("code").textContent;
			copyButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			await waitFor(() => clipboardText === codeText, { timeout: 5000, label: "clipboard copy" });
			assert.equal(clipboardText, codeText, "clipboard should receive the code text");
		} else {
			console.warn("  ! 本轮回复没有 fenced code block，跳过 Copy 按钮断言（模型输出波动）");
		}

		// 3. new chat clears the conversation
		$("new-chat").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await waitFor(() => window.document.querySelectorAll(".msg").length === 0, { timeout: 30000, label: "new chat clears" });
		assert.ok($("empty-state"), "empty state should be shown after new chat");

		// 4. switch back to the previous session from the sidebar
		await waitFor(() => $("session-list").querySelectorAll(".session-item").length >= 1, {
			timeout: 30000,
			label: "session list",
		});
		const items = [...$("session-list").querySelectorAll(".session-item")];
		const previous = items.find((item) => item.textContent.includes("bash")) || items[0];
		previous.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await waitFor(() => window.document.querySelectorAll(".msg").length > 0, { timeout: 60000, label: "history restore" });
		const restored = window.document.querySelectorAll(".msg.user").length;
		assert.ok(restored >= 1, "history should include the earlier user message");

		assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
		console.log("UI smoke test passed");
		console.log(`  assistant text: ${assistantText.replace(/\s+/g, " ").slice(0, 120)}…`);
		console.log(`  tool cards: ${toolCards.length}, code blocks: ${codeBlocks.length}, restored messages: ${window.document.querySelectorAll(".msg").length}`);
	} catch (err) {
		console.error("UI smoke test failed:", err.message);
		console.error("--- server log ---\n" + serverLog.join(""));
		process.exitCode = 1;
	} finally {
		server.kill("SIGTERM");
		await delay(1200);
		server.kill("SIGKILL");
		await rm(sessionRoot, { recursive: true, force: true });
	}
}

await main();
