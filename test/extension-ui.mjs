/**
 * 扩展交互（select / confirm / input / editor）走 Web UI 的端到端测试。
 *
 * 这几类请求是阻塞式的：扩展在等回答，浏览器不回 pi 就一直停着。
 * 所以 Web 端必须真的把对话框弹出来，并把 value / confirmed / cancelled
 * 按协议送回 pi。这个测试跑真实 server + 假 pi（FAKE_PI_UI=1），覆盖：
 *
 *   1. notify / setWidget / set_editor_text 这些单向方法；
 *   2. 四个对话框的渲染与回答（选项点击、键盘 ↑↓ 与数字键、Enter、
 *      Ctrl+Enter、确认按钮）；
 *   3. 取消路径：Esc、点遮罩、取消按钮、✕，都回 cancelled；
 *   4. 刷新 / 新页面接管时，服务端把没回答的请求放进 bridge_snapshot 重放；
 *      答完后快照里不再有它。
 *
 * Run: node test/extension-ui.mjs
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
const PORT = 4417;
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT = "extension-ui-client-01";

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

/**
 * 打开一个页面实例。同一个 client id 表示「同一个浏览器标签页」，
 * 新实例即模拟刷新 / 换设备接管。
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
	globalThis.BroadcastChannel = undefined;
	const nodeFetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const url = typeof input === "string" ? new URL(input, BASE).toString() : input;
		return nodeFetch(url, init);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?page=${importId}`);
	const $ = (id) => window.document.getElementById(id);
	const key = (target, keyName, extra = {}) =>
		target.dispatchEvent(new window.KeyboardEvent("keydown", { key: keyName, bubbles: true, ...extra }));
	return {
		window,
		$,
		key,
		assistantText: () =>
			[...window.document.querySelectorAll(".msg.assistant .md")].map((node) => node.textContent).join(""),
		uiOpen: () => !$("ui-modal").classList.contains("hidden"),
		uiTitle: () => $("ui-title").textContent,
		uiOptions: () => [...window.document.querySelectorAll("#ui-options .ui-option")].map((node) => node.textContent),
		send: (text) => {
			$("input").value = text;
			$("input").dispatchEvent(new window.Event("input", { bubbles: true }));
			$("composer").dispatchEvent(new window.Event("submit", { cancelable: true, bubbles: true }));
		},
	};
}

/** 从模型回复里取出 `PREFIX {...json}` 形式的载荷 */
function payloadOf(text, prefix) {
	const index = text.lastIndexOf(prefix);
	assert.notEqual(index, -1, `回复里应有 ${prefix}，实际是：${text}`);
	const raw = text.slice(index + prefix.length).trim();
	const start = raw.indexOf("{");
	assert.notEqual(start, -1, `${prefix} 后面应有 JSON`);
	// 从第一个 { 起按括号配对，避免被 Markdown 渲染的空白干扰
	let depth = 0;
	let end = -1;
	for (let i = start; i < raw.length; i += 1) {
		if (raw[i] === "{") depth += 1;
		else if (raw[i] === "}") {
			depth -= 1;
			if (depth === 0) {
				end = i;
				break;
			}
		}
	}
	assert.notEqual(end, -1, `${prefix} 的 JSON 不完整：${raw}`);
	return JSON.parse(raw.slice(start, end + 1));
}

async function main() {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-extension-ui-"));
	const logPath = path.join(tmpDir, "commands.jsonl");
	const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
	await fs.chmod(fakePi, 0o755);
	await fs.writeFile(logPath, "");

	const server = spawn(process.execPath, ["server.js", "--port", String(PORT), "--cwd", projectRoot, "--pi", fakePi], {
		cwd: projectRoot,
		env: {
			...process.env,
			FAKE_PI_LOG: logPath,
			FAKE_PI_UI: "1",
			PI_WEB_PREWARM: "0",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const serverLog = [];
	server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
	server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

	try {
		await waitFor(async () => (await fetch(`${BASE}/api/info`)).ok, { timeout: 15000, label: "server boot" });

		const page = await openPage(1);
		await waitFor(() => page.$("model-list").querySelectorAll(".model-item").length > 0, { label: "model list" });

		// ---------------------------------------------------- 单向方法与回答
		page.send("ui-answer");

		await waitFor(() => page.$("toasts").textContent.includes("扩展通知到了"), { label: "notify toast" });
		assert.ok(
			[...page.$("toasts").children].some((node) => node.classList.contains("warning")),
			"notifyType=warning 的 toast 应带 warning 样式",
		);
		await waitFor(() => page.$("ext-widget-above").textContent.includes("widget-above-2"), {
			label: "widget above",
		});
		assert.equal(page.$("ext-widget-above").textContent, "widget-above-1\nwidget-above-2");
		assert.equal(page.$("ext-widget-below").textContent, "widget-below-1");
		assert.ok(!page.$("ext-widget-below").classList.contains("hidden"), "有内容的 widget 容器应可见");
		assert.equal(page.$("input").value, "扩展填进来的文字", "set_editor_text 应把文字填进输入框");
		console.log("✓ notify / setWidget / set_editor_text");

		// select：键盘 ↑↓ 移动焦点，数字键直接选
		await waitFor(() => page.uiOpen() && page.uiTitle() === "选一个水果", { label: "select dialog" });
		assert.deepEqual(page.uiOptions(), ["苹果", "香蕉", "橙子"]);
		page.key(page.$("ui-options"), "ArrowDown");
		assert.equal(page.window.document.activeElement.textContent, "香蕉", "↓ 应把焦点移到第二项");
		page.key(page.$("ui-options"), "2");
		await waitFor(() => !page.uiOpen(), { label: "select answered" });

		// confirm：点确认
		await waitFor(() => page.uiOpen() && page.uiTitle() === "确认执行？", { label: "confirm dialog" });
		assert.equal(page.$("ui-message").textContent, "这一步不可撤销。");
		page.$("ui-ok").click();
		await waitFor(() => !page.uiOpen(), { label: "confirm answered" });

		// input：Enter 提交
		await waitFor(() => page.uiOpen() && page.$("ui-input").placeholder === "例如 pi", { label: "input dialog" });
		const inputEl = page.$("ui-input");
		inputEl.value = "hello";
		page.key(inputEl, "Enter");
		await waitFor(() => !page.uiOpen(), { label: "input answered" });

		// editor：prefill 回填，Ctrl+Enter 提交
		await waitFor(() => page.uiOpen() && page.uiTitle() === "编辑文本", { label: "editor dialog" });
		const editorEl = page.$("ui-editor");
		assert.equal(editorEl.value, "第一行\n第二行", "editor 应带 prefill");
		editorEl.value = "line1\nline2";
		page.key(editorEl, "Enter", { ctrlKey: true });
		await waitFor(() => !page.uiOpen(), { label: "editor answered" });

		await waitFor(() => page.assistantText().includes("UI_ANSWER"), { label: "answer summary" });
		assert.deepEqual(payloadOf(page.assistantText(), "UI_ANSWER"), {
			select: { value: "香蕉" },
			confirm: { confirmed: true },
			input: { value: "hello" },
			editor: { value: "line1\nline2" },
		});
		console.log("✓ select / confirm / input / editor 的回答已送回 pi");

		// ---------------------------------------------------- 取消路径
		page.send("ui-cancel");

		await waitFor(() => page.uiOpen() && page.uiTitle() === "按 Esc 取消", { label: "esc confirm" });
		page.key(page.$("ui-modal"), "Escape");
		await waitFor(() => !page.uiOpen(), { label: "esc cancel" });

		await waitFor(() => page.uiOpen() && page.uiTitle() === "点遮罩取消", { label: "overlay select" });
		// 点遮罩本身（event.target 就是遮罩）应取消
		page.$("ui-modal").dispatchEvent(new page.window.Event("click", { bubbles: true }));
		await waitFor(() => !page.uiOpen(), { label: "overlay cancel" });

		await waitFor(() => page.uiOpen() && page.uiTitle() === "点取消按钮", { label: "button input" });
		page.$("ui-cancel").click();
		await waitFor(() => !page.uiOpen(), { label: "button cancel" });

		await waitFor(() => page.uiOpen() && page.uiTitle() === "编辑器取消", { label: "close editor" });
		page.$("ui-close").click();
		await waitFor(() => !page.uiOpen(), { label: "close cancel" });

		await waitFor(() => page.assistantText().includes("UI_CANCEL"), { label: "cancel summary" });
		assert.deepEqual(payloadOf(page.assistantText(), "UI_CANCEL"), {
			esc: { cancelled: true },
			overlay: { cancelled: true },
			button: { cancelled: true },
			editor: { cancelled: true },
		});
		console.log("✓ Esc / 遮罩 / 取消按钮 / ✕ 都回 cancelled");

		// ---------------------------------------------------- 没人回答 → 超时自动收尾
		page.send("ui-timeout");
		await waitFor(() => page.uiOpen() && page.uiTitle() === "会超时的确认", { label: "timeout dialog" });
		await waitFor(() => !page.uiOpen(), { timeout: 6000, label: "timeout dialog auto-closed" });
		await waitFor(() => page.assistantText().includes("UI_TIMEOUT"), { label: "timeout summary" });
		assert.deepEqual(payloadOf(page.assistantText(), "UI_TIMEOUT"), { answered: false }, "超时自动收尾时页面不能再补发回答");
		console.log("✓ 带 timeout 的请求到点自动关闭");

		// ---------------------------------------------------- 刷新后重放未回答的请求
		page.send("ui-reload");
		await waitFor(() => page.uiOpen() && page.uiTitle() === "刷新后还在吗", { label: "reload select" });
		assert.deepEqual(page.uiOptions(), ["在", "不在"]);

		// 新页面接管同一个 client：快照里应带着这条还没回答的请求
		const page2 = await openPage(2);
		await waitFor(() => page2.uiOpen() && page2.uiTitle() === "刷新后还在吗", {
			timeout: 10000,
			label: "dialog replayed from snapshot",
		});
		assert.deepEqual(page2.uiOptions(), ["在", "不在"], "重放的选项应与原请求一致");
		console.log("✓ 刷新后未回答的请求从 bridge_snapshot 重放");

		page2.$("ui-options").querySelectorAll(".ui-option")[0].click();
		await waitFor(() => page2.assistantText().includes("UI_RELOAD"), { label: "reload summary" });
		assert.deepEqual(payloadOf(page2.assistantText(), "UI_RELOAD"), { value: "在" });
		// 旧页面上的同一个对话框也要关掉（bridge_ui_resolved）
		await waitFor(() => !page.uiOpen(), { timeout: 5000, label: "stale dialog closed on other page" });

		// 答过之后快照里不该再有它：再开页面不该又弹出来
		const page3 = await openPage(3);
		await waitFor(() => page3.assistantText().includes("UI_RELOAD"), { label: "page3 history" });
		assert.ok(!page3.uiOpen(), "已经回答过的请求不应在重连后重新弹出");
		console.log("✓ 回答后不再重放");

		assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
		console.log("Extension UI test passed");
	} catch (err) {
		console.error("Extension UI test failed:", err.message);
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
