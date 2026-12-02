/**
 * 关掉页面再打开后，运行中的会话必须仍然是「运行中」（不需要真实 pi / 模型）。
 *
 * 场景：pi 正在流式生成，用户把浏览器标签页关掉（sessionStorage 被清空），
 * 过一会儿又打开 pi-web。
 * 期望：
 *   1. 新页面接回原来那个还在跑的 pi 进程，而不是新建进程；
 *   2. 页面立刻显示「生成中」并回放半截回复，后续增量继续追加；
 *   3. 侧边栏把该会话标成「运行中」（/api/sessions 的 running 标记）；
 *   4. 另一个浏览器（不同 client id）点这个运行中的会话时，接管那个进程；
 *   5. run 结束后「运行中」标记消失。
 *
 * Run: node test/reopen.mjs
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
const PORT = 4414;
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT_KEY = "pi-web-client-id";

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

/** 记录所有 EventSource 实例，方便模拟「关掉标签页」 */
const stubRegistry = [];
const pages = [];

/**
 * 真正 BroadcastChannel 的替身：同一个名字的实例互相收消息（不投递给自己），
 * 关掉的实例不再参与——这样才能模拟「标签页关掉后，它的 client id 就没人占了」。
 */
const channelRegistry = [];
const channelRooms = new Map();
class PageChannel {
	constructor(name) {
		this.name = name;
		this.onmessage = null;
		this.closed = false;
		if (!channelRooms.has(name)) channelRooms.set(name, new Set());
		channelRooms.get(name).add(this);
		channelRegistry.push(this);
	}

	postMessage(data) {
		if (this.closed) return;
		for (const peer of channelRooms.get(this.name) || []) {
			if (peer === this || peer.closed) continue;
			setTimeout(() => peer.onmessage?.({ data }), 0);
		}
	}

	close() {
		this.closed = true;
		channelRooms.get(this.name)?.delete(this);
	}
}

class EventSourceStub {
	constructor(url) {
		this.url = new URL(url, BASE).toString();
		this.closed = false;
		stubRegistry.push(this);
		this.connect();
	}

	async connect() {
		try {
			const res = await fetch(this.url, { headers: { accept: "text/event-stream" } });
			if (!res.ok) throw new Error(`SSE HTTP ${res.status}`);
			if (this.closed) return;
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
 * 模拟一次「打开页面」。
 * - localClientId：浏览器 localStorage 里的 client id（关掉页面后仍然保留）
 * - sessionClientId：标签页 sessionStorage 里的值（关掉标签页就没了）
 */
async function openPage({ importId, localClientId = null, sessionClientId = null }) {
	const html = await fs.readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	const dom = new JSDOM(html, { url: `${BASE}/`, pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));
	if (localClientId) window.localStorage.setItem(CLIENT_KEY, localClientId);
	if (sessionClientId) window.sessionStorage.setItem(CLIENT_KEY, sessionClientId);

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.localStorage = window.localStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Event = window.Event;
	globalThis.MouseEvent = window.MouseEvent;
	globalThis.KeyboardEvent = window.KeyboardEvent;
	globalThis.Node = window.Node;
	globalThis.EventSource = EventSourceStub;
	globalThis.BroadcastChannel = PageChannel;
	const nodeFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const url = typeof input === "string" ? new URL(input, BASE).toString() : input;
		return nodeFetch(url, init);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	const stubStart = stubRegistry.length;
	const channelStart = channelRegistry.length;
	await import(`${path.join(projectRoot, "web", "app.js")}?page=${importId}`);
	const $ = (id) => window.document.getElementById(id);
	const page = {
		window,
		$,
		localClientId: () => window.localStorage.getItem(CLIENT_KEY),
		assistantText: () =>
			[...window.document.querySelectorAll(".msg.assistant .md")].map((node) => node.textContent).join(""),
		busy: () => $("composer-action").classList.contains("stop"),
		sendLabel: () => $("composer-action").getAttribute("aria-label"),
		sendDisabled: () => $("composer-action").disabled,
		runningItems: () => [...window.document.querySelectorAll(".session-item.running")],
		/** 关掉这个标签页：SSE 断开、BroadcastChannel 关闭（localStorage 仍然保留） */
		close: () => {
			for (const stub of stubRegistry.slice(stubStart)) stub.close();
			for (const channel of channelRegistry.slice(channelStart)) channel.close();
		},
		/** 测试收尾：连 jsdom 的定时器一起清掉，否则 Node 进程不会自己退出 */
		dispose: () => {
			page.close();
			window.close();
		},
	};
	pages.push(page);
	return page;
}

async function main() {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-reopen-"));
	const workdir = path.join(tmpDir, "work");
	const sessionRoot = path.join(tmpDir, "sessions");
	const sessionDir = path.join(sessionRoot, `--${workdir.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`);
	const sessionFile = path.join(sessionDir, "session.jsonl");
	const continuePath = path.join(tmpDir, "continue");
	const logPath = path.join(tmpDir, "commands.jsonl");

	await fs.mkdir(workdir, { recursive: true });
	await fs.mkdir(sessionDir, { recursive: true });
	await fs.writeFile(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "fake-session", timestamp: new Date().toISOString(), cwd: workdir })}\n` +
			`${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "写点东西" }] } })}\n`,
	);
	await fs.writeFile(logPath, "");

	const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
	await fs.chmod(fakePi, 0o755);

	const server = spawn(process.execPath, ["server.js", "--port", String(PORT), "--cwd", workdir, "--pi", fakePi], {
		cwd: projectRoot,
		env: {
			...process.env,
			PI_WEB_SESSION_DIR: sessionRoot,
			FAKE_PI_LOG: logPath,
			FAKE_PI_STREAM: "1",
			FAKE_PI_CONTINUE: continuePath,
			FAKE_PI_SESSION_FILE: sessionFile,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const serverLog = [];
	server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
	server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

	const sessionsApi = async () => (await fetch(`${BASE}/api/sessions`)).json();

	try {
		await waitFor(async () => (await fetch(`${BASE}/api/info`)).ok, { timeout: 15000, label: "server boot" });

		// ---- 浏览器 A：全新打开，发一条消息，等 pi 输出第一段
		const page1 = await openPage({ importId: 1 });
		await waitFor(() => page1.$("model-list").querySelectorAll(".model-item").length > 0, { label: "model list" });
		const clientA = page1.localClientId();
		assert.ok(clientA, "首次打开应生成并持久化 client id");

		page1.$("input").value = "写点东西";
		page1.$("composer").dispatchEvent(new page1.window.Event("submit", { cancelable: true, bubbles: true }));
		await waitFor(() => page1.assistantText().includes("第一段"), { timeout: 10000, label: "page1 partial text" });
		assert.ok(page1.busy(), "page1 应显示生成中");

		// 侧边栏应立刻把该会话标成运行中
		await waitFor(() => page1.runningItems().length === 1, { timeout: 10000, label: "page1 running badge" });
		console.log("✓ 运行中的会话在侧边栏标出");

		const apiRunning = await sessionsApi();
		assert.equal(apiRunning.sessions.length, 1, "会话列表应包含这个会话文件");
		assert.equal(apiRunning.sessions[0].running, true, "/api/sessions 应标记 running");
		assert.equal(apiRunning.sessions[0].runningClient, clientA, "runningClient 应是页面的 client id");

		// ---- 关掉标签页（sessionStorage 清空，localStorage 保留）
		page1.close();
		await delay(300);
		const afterClose = await sessionsApi();
		assert.equal(afterClose.sessions[0].running, true, "页面关掉后 run 不应被打断");

		// ---- 重新打开：只有 localStorage，没有 sessionStorage
		const page2 = await openPage({ importId: 2, localClientId: clientA });
		assert.equal(page2.localClientId(), clientA, "重开页面应沿用 localStorage 里的 client id");
		await waitFor(() => page2.assistantText().includes("第一段"), { timeout: 10000, label: "page2 snapshot replay" });
		assert.equal(page2.assistantText(), "第一段。", "回放的半截回复应与服务端一致");
		assert.ok(page2.busy(), "关掉再打开后应显示「生成中」");
		assert.equal(page2.sendLabel(), "停止生成", "生成中且输入为空时按钮应是「停止生成」");
		await waitFor(() => page2.runningItems().length === 1, { timeout: 10000, label: "page2 running badge" });
		console.log(`✓ 关掉再打开接回同一进程  "${page2.assistantText()}"`);

		// ---- 另一个浏览器（本地没有这个 client id）：点运行中的会话应接管那个进程
		const page3 = await openPage({ importId: 3, localClientId: "other-browser-01" });
		assert.ok(!page3.busy(), "新 client 自己的进程还没跑 run");
		await waitFor(() => page3.runningItems().length === 1, { timeout: 10000, label: "page3 running badge" });
		page3
			.runningItems()[0]
			.dispatchEvent(new page3.window.MouseEvent("click", { cancelable: true, bubbles: true }));
		await waitFor(() => page3.assistantText().includes("第一段"), { timeout: 10000, label: "page3 adopt" });
		assert.equal(page3.localClientId(), clientA, "点击运行中的会话后应接管那个 client id");
		assert.ok(page3.busy(), "接管后应显示「生成中」");
		console.log("✓ 另一浏览器点击运行中的会话接管进程");

		// ---- 放行剩余输出：两个页面都继续追加，结束后标记消失
		await fs.writeFile(continuePath, "go");
		for (const [name, page] of [
			["page2", page2],
			["page3", page3],
		]) {
			await waitFor(() => page.assistantText().includes("第二段"), { timeout: 10000, label: `${name} tail` });
			assert.equal(page.assistantText(), "第一段。第二段", `${name} 后续增量应追加到回放内容后面`);
			await waitFor(() => !page.busy(), { timeout: 10000, label: `${name} settle` });
			assert.equal(page.sendLabel(), "发送", `${name} 结束后按钮应恢复为「发送」`);
			assert.ok(page.sendDisabled(), `${name} 空闲且没有内容时发送按钮应禁用`);
		}
		await waitFor(() => page2.runningItems().length === 0, { timeout: 10000, label: "running badge cleared" });

		const settled = await sessionsApi();
		assert.equal(settled.sessions[0].running, false, "run 结束后不应再标记 running");
		console.log("✓ run 结束后「运行中」标记消失");

		// ---- 多标签页：已经有页面在用的 client id 不应被新标签页抢走
		const page4 = await openPage({ importId: 4, localClientId: clientA });
		await waitFor(() => page4.localClientId() !== clientA, { label: "page4 picks a fresh client id" });
		assert.equal(page2.localClientId(), clientA, "原有标签页的 client id 不应被改写");
		console.log("✓ 多标签页仍各自独立进程");

		assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
		console.log("Reopen test passed");
	} catch (err) {
		console.error("Reopen test failed:", err.message);
		console.error("--- server log ---\n" + serverLog.join(""));
		process.exitCode = 1;
	} finally {
		for (const page of pages) {
			try {
				page.dispose();
			} catch {
				/* ignore */
			}
		}
		server.kill("SIGTERM");
		await delay(800);
		server.kill("SIGKILL");
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
}

await main();
