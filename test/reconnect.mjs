/**
 * 刷新 / 重开页面后恢复运行中会话（不需要真实 pi / 模型）。
 *
 * 场景：pi 正在流式生成，用户在手机上把页面刷新或切走再打开。
 * 期望：
 *   1. 新页面立刻显示「生成中」（停止按钮可见、发送按钮变「排队发送」）；
 *   2. pi 之前已经发出的半截回复被回放出来（而不是从空开始）；
 *   3. 之后的新增量继续追加，不重复、不丢；
 *   4. 生成结束后状态恢复正常。
 *
 * 实现依赖 server.js 里的 bridge_snapshot：pi 的 get_messages 只包含已完成
 * 消息，message_update 又只有增量，所以由 server 重建当前 assistant 消息。
 *
 * Run: node test/reconnect.mjs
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
const PORT = 4413;
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT = "reconnect-client-01";

const errors = [];
process.on("unhandledRejection", (reason) => errors.push(`unhandledRejection: ${reason?.stack || reason}`));
process.on("uncaughtException", (err) => errors.push(`uncaughtException: ${err.stack || err}`));

async function waitFor(fn, { timeout = 15000, interval = 60, label = "condition" } = {}) {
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

/**
 * 模拟一次「打开页面」：新建 jsdom、清空模块缓存里的全局，复用同一个
 * sessionStorage client id（浏览器刷新时就是这个行为）。
 */
async function openPage(importId) {
	const html = await fs.readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	const dom = new JSDOM(html, { url: `${BASE}/`, pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));
	window.sessionStorage.setItem("pi-web-client-id", CLIENT);

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.localStorage = window.localStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Event = window.Event;
	globalThis.KeyboardEvent = window.KeyboardEvent;
	globalThis.Node = window.Node;
	globalThis.EventSource = EventSourceStub;
	// 这个测试模拟的是「同一个标签页刷新」：jsdom 里没有跨标签页通道，
	// 关掉 BroadcastChannel 才不会让上一个页面的实例把 client id 抢掉。
	globalThis.BroadcastChannel = undefined;
	const nodeFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const url = typeof input === "string" ? new URL(input, BASE).toString() : input;
		return nodeFetch(url, init);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?page=${importId}`);
	const $ = (id) => window.document.getElementById(id);
	return {
		window,
		$,
		assistantText: () =>
			[...window.document.querySelectorAll(".msg.assistant .md")].map((node) => node.textContent).join(""),
		sendLabel: () => $("composer-action").getAttribute("aria-label"),
		sendDisabled: () => $("composer-action").disabled,
		busy: () => $("composer-action").classList.contains("stop"),
	};
}

async function main() {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-reconnect-"));
	const logPath = path.join(tmpDir, "commands.jsonl");
	const continuePath = path.join(tmpDir, "continue");
	const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
	await fs.chmod(fakePi, 0o755);
	await fs.writeFile(logPath, "");

	const server = spawn(process.execPath, ["server.js", "--port", String(PORT), "--cwd", projectRoot, "--pi", fakePi], {
		cwd: projectRoot,
		env: {
			...process.env,
			FAKE_PI_LOG: logPath,
			FAKE_PI_STREAM: "1",
			FAKE_PI_CONTINUE: continuePath,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const serverLog = [];
	server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
	server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

	try {
		await waitFor(
			async () => (await fetch(`${BASE}/api/info`)).ok,
			{ timeout: 15000, label: "server boot" },
		);

		// ---- 第一个页面：发一条消息，等 pi 输出第一段
		const page1 = await openPage(1);
		await waitFor(() => page1.$("model-list").querySelectorAll(".model-item").length > 0, { label: "model list" });

		page1.$("input").value = "写点东西";
		page1.$("composer").dispatchEvent(new page1.window.Event("submit", { cancelable: true, bubbles: true }));

		await waitFor(() => page1.assistantText().includes("第一段"), { timeout: 10000, label: "page1 partial text" });
		assert.ok(page1.busy(), "page1 应显示生成中");
		console.log(`✓ 第一个页面流式输出   "${page1.assistantText()}"`);

		// ---- 模拟刷新：新页面、同一个 client id
		const page2 = await openPage(2);
		await waitFor(() => page2.assistantText().includes("第一段"), {
			timeout: 10000,
			label: "page2 snapshot replay",
		});
		assert.equal(page2.assistantText(), "第一段。", "回放的半截回复应与服务端一致，且不能重复");
		assert.ok(page2.busy(), "刷新后应显示「生成中」");
		assert.equal(page2.sendLabel(), "停止生成", "生成中且输入为空时按钮应是「停止生成」");
		// 一有文字，同一个按钮就变成排队发送
		page2.$("input").value = "补充一句";
		page2.$("input").dispatchEvent(new page2.window.Event("input"));
		assert.equal(page2.sendLabel(), "排队发送", "生成中且有内容时按钮应是「排队发送」");
		page2.$("input").value = "";
		page2.$("input").dispatchEvent(new page2.window.Event("input"));
		assert.equal(page2.sendLabel(), "停止生成", "清空输入后应退回「停止生成」");
		console.log(`✓ 刷新后回放半截回复   "${page2.assistantText()}"`);

		// ---- 放行剩余输出：新页面应继续追加
		await fs.writeFile(continuePath, "go");
		await waitFor(() => page2.assistantText().includes("第二段"), { timeout: 10000, label: "page2 remaining text" });
		assert.equal(page2.assistantText(), "第一段。第二段", "后续增量应追加到回放内容后面，不重复");
		await waitFor(() => !page2.busy(), { timeout: 10000, label: "page2 settle" });
		assert.equal(page2.sendLabel(), "发送", "结束后按钮应恢复为「发送」");
		assert.ok(page2.sendDisabled(), "空闲且没有内容时发送按钮应禁用");
		console.log(`✓ 后续增量继续追加     "${page2.assistantText()}"`);

		// ---- 生成结束后再开一个页面：只应看到完整历史，不能还显示「生成中」
		const page3 = await openPage(3);
		await waitFor(() => page3.assistantText().includes("第二段"), { timeout: 10000, label: "page3 history" });
		assert.equal(page3.assistantText(), "第一段。第二段", "历史回显不应与快照重复");
		assert.ok(!page3.busy(), "run 已结束时不应显示生成中");
		assert.equal(page3.sendLabel(), "发送", "空闲时按钮应为「发送」");
		assert.ok(page3.sendDisabled(), "空闲且没有内容时发送按钮应禁用");
		console.log("✓ 结束后重开页面        无残留进度态");

		assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
		console.log("Reconnect test passed");
	} catch (err) {
		console.error("Reconnect test failed:", err.message);
		console.error("--- server log ---\n" + serverLog.join(""));
		process.exitCode = 1;
	} finally {
		server.kill("SIGTERM");
		await delay(800);
		server.kill("SIGKILL");
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
}

await main();
