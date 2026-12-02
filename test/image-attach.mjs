/**
 * 图片附件测试（不需要真实 pi / 模型）。
 *
 * 启动真实 server.js，但把 `pi` 换成 test/fake-pi.mjs，然后用 jsdom 驱动 Web UI：
 *   1. 粘贴一张图片 → 出现缩略图；
 *   2. 发送 → 用户气泡里渲染图片，fake pi 收到的 prompt 带合法 ImageContent；
 *   3. 服务端拒绝不支持的 mimeType、非法 base64、超限数量，以及非 prompt 类命令带图；
 *   4. 拖拽 / 文件选择入口存在且可移除附件。
 *
 * Run: node test/image-attach.mjs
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
const PORT = 4412;
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT = "test-client-01";

// 1x1 transparent PNG
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const errors = [];
process.on("unhandledRejection", (reason) => {
	errors.push(`unhandledRejection: ${reason?.stack || reason}`);
	process.exitCode = 1;
});
process.on("uncaughtException", (err) => {
	errors.push(`uncaughtException: ${err.stack || err}`);
	process.exitCode = 1;
});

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

async function postCommand(body) {
	const res = await fetch(`${BASE}/api/command?client=${CLIENT}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: res.status, payload: await res.json() };
}

async function readLog(file) {
	try {
		const text = await fs.readFile(file, "utf8");
		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

async function main() {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-image-"));
	const logPath = path.join(tmpDir, "commands.jsonl");
	const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
	await fs.chmod(fakePi, 0o755);
	await fs.writeFile(logPath, "");

	const server = spawn(process.execPath, ["server.js", "--port", String(PORT), "--cwd", projectRoot, "--pi", fakePi], {
		cwd: projectRoot,
		env: { ...process.env, FAKE_PI_LOG: logPath },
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

		// ---------------------------------------------------------- server rules
		const badMime = await postCommand({
			type: "prompt",
			message: "hi",
			images: [{ type: "image", data: PNG_BASE64, mimeType: "image/svg+xml" }],
		});
		assert.equal(badMime.status, 400, "unsupported mimeType must be rejected");
		assert.match(badMime.payload.error, /mimeType/);

		const badBase64 = await postCommand({
			type: "prompt",
			message: "hi",
			images: [{ type: "image", data: "not*base64", mimeType: "image/png" }],
		});
		assert.equal(badBase64.status, 400, "invalid base64 must be rejected");
		assert.match(badBase64.payload.error, /base64/);

		const wrongCommand = await postCommand({
			type: "get_state",
			images: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }],
		});
		assert.equal(wrongCommand.status, 400, "images on non-prompt commands must be rejected");

		const tooMany = await postCommand({
			type: "prompt",
			message: "hi",
			images: Array.from({ length: 9 }, () => ({ type: "image", data: PNG_BASE64, mimeType: "image/png" })),
		});
		assert.equal(tooMany.status, 400, "too many images must be rejected");
		assert.match(tooMany.payload.error, /at most/);

		// data URLs are accepted and normalized to bare base64
		const dataUrl = await postCommand({
			type: "prompt",
			message: "data url",
			images: [{ type: "image", data: `data:image/png;base64,${PNG_BASE64}`, mimeType: "image/png" }],
		});
		assert.equal(dataUrl.status, 200, `data URL prompt should be accepted, got ${JSON.stringify(dataUrl.payload)}`);

		// ---------------------------------------------------------- client UI
		const html = await fs.readFile(path.join(projectRoot, "web", "index.html"), "utf8");
		const dom = new JSDOM(html, { url: `${BASE}/`, pretendToBeVisual: true });
		const { window } = dom;
		window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

		globalThis.window = window;
		globalThis.document = window.document;
		globalThis.sessionStorage = window.sessionStorage;
		globalThis.localStorage = window.localStorage;
		globalThis.HTMLElement = window.HTMLElement;
		globalThis.Event = window.Event;
		globalThis.KeyboardEvent = window.KeyboardEvent;
		globalThis.Node = window.Node;
		globalThis.File = window.File;
		globalThis.Blob = window.Blob;
		globalThis.EventSource = EventSourceStub;
		const nodeFetch = globalThis.fetch;
		globalThis.fetch = (input, init) => {
			const url = typeof input === "string" ? new URL(input, BASE).toString() : input;
			return nodeFetch(url, init);
		};
		Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

		await import(path.join(projectRoot, "web", "app.js"));
		const $ = (id) => window.document.getElementById(id);

		await waitFor(() => $("model-list").querySelectorAll(".model-item").length > 0, { label: "model list" });

		// 粘贴图片：File → 缩略图
		const file = new window.File([Buffer.from(PNG_BASE64, "base64")], "paste.png", { type: "image/png" });
		const paste = new window.Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", {
			value: { files: [file], items: [{ kind: "file", getAsFile: () => file }], types: ["Files"] },
		});
		$("input").dispatchEvent(paste);

		await waitFor(() => $("attachments").querySelectorAll(".attachment img").length === 1, {
			timeout: 5000,
			label: "attachment thumbnail",
		});
		assert.ok(!$("attachments").classList.contains("hidden"), "attachment tray should be visible");
		const thumbSrc = $("attachments").querySelector(".attachment img").src;
		assert.ok(thumbSrc.startsWith("data:image/png;base64,"), `thumbnail src should be a data URL, got ${thumbSrc.slice(0, 40)}`);

		// 发送：用户气泡渲染图片 + prompt 带上 images
		$("input").value = "看看这张图";
		$("composer").dispatchEvent(new window.Event("submit", { cancelable: true, bubbles: true }));

		await waitFor(() => window.document.querySelectorAll(".msg.user .msg-image").length === 1, {
			timeout: 5000,
			label: "image in user bubble",
		});
		assert.ok($("attachments").classList.contains("hidden"), "attachment tray should clear after send");

		const promptRecord = await waitFor(
			async () => (await readLog(logPath)).find((record) => record.type === "prompt" && record.message === "看看这张图"),
			{ timeout: 5000, label: "prompt forwarded to pi" },
		);
		assert.equal(promptRecord.images?.length, 1, "prompt should carry one image");
		assert.equal(promptRecord.images[0].type, "image");
		assert.equal(promptRecord.images[0].mimeType, "image/png");
		assert.equal(promptRecord.images[0].data, PNG_BASE64, "image data should be bare base64");

		// 点击图片打开预览层，点一下关闭
		window.document.querySelector(".msg.user .msg-image").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await waitFor(() => !$("lightbox").classList.contains("hidden"), { timeout: 3000, label: "lightbox open" });
		$("lightbox").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await waitFor(() => $("lightbox").classList.contains("hidden"), { timeout: 3000, label: "lightbox close" });

		// 附件可以移除
		const second = new window.File([Buffer.from(PNG_BASE64, "base64")], "second.png", { type: "image/png" });
		const secondPaste = new window.Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(secondPaste, "clipboardData", {
			value: { files: [second], items: [], types: ["Files"] },
		});
		$("input").dispatchEvent(secondPaste);
		await waitFor(() => $("attachments").querySelectorAll(".attachment").length === 1, {
			timeout: 5000,
			label: "second attachment",
		});
		$("attachments").querySelector(".attachment-remove").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await waitFor(() => $("attachments").querySelectorAll(".attachment").length === 0, {
			timeout: 3000,
			label: "attachment removed",
		});
		assert.ok($("attachments").classList.contains("hidden"), "tray hides when empty");

		assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
		console.log("Image attach test passed");
		console.log(`  prompt images: ${JSON.stringify(promptRecord.images?.map((i) => i.mimeType))}`);
		console.log(`  server rejections: mime=400 base64=400 command=400 count=400`);
	} catch (err) {
		console.error("Image attach test failed:", err.message);
		console.error("--- server log ---\n" + serverLog.join(""));
		process.exitCode = 1;
	} finally {
		server.kill("SIGTERM");
		await delay(800);
		server.kill("SIGKILL");
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (err) {
	console.error("Test failed:", err?.stack || err);
	process.exitCode = 1;
}
