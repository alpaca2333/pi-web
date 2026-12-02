/**
 * 删除会话功能测试（不需要真实 pi / 模型）。
 *
 * 前半段：jsdom 加载真实 index.html + web/app.js，fetch / EventSource 全部走桩，验证：
 *   1. 每个会话条目都有「删除」按钮（运行中的也显示，但不可删）；
 *   2. 点删除先弹确认框，取消 / Esc 都不会发 DELETE，也不切换会话；
 *   3. 确认后 DELETE 带上正确的 path 和 client，列表刷新且该会话消失；
 *   4. 删除当前会话时先 new_session 离开文件，再删，删完回到空对话；
 *   5. 运行中的会话点删除只提示，不弹确认框。
 *
 * 后半段：起真实 server（不启动 pi），验证 DELETE /api/sessions 的路径校验与落盘效果。
 *
 * Run: node test/delete-session.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const HTML = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");

const errors = [];
process.on("unhandledRejection", (reason) => {
	errors.push(`unhandledRejection: ${reason?.stack || reason}`);
	process.exitCode = 1;
});
process.on("uncaughtException", (err) => {
	errors.push(`uncaughtException: ${err.stack || err}`);
	process.exitCode = 1;
});

async function waitFor(fn, { timeout = 5000, interval = 25, label = "condition" } = {}) {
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

function click(window, node) {
	node.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
}

const SESSION_DIR = "/tmp/pi-web-test-sessions/--tmp-project--";
const sessionPath = (name) => `${SESSION_DIR}/${name}.jsonl`;

class EventSourceStub {
	constructor() {
		this.onopen = null;
		this.onerror = null;
		this.onmessage = null;
		setTimeout(() => this.onopen?.(), 0);
	}
	close() {}
}

// ---------------------------------------------------------------------------
// front-end
// ---------------------------------------------------------------------------

async function boot({ sessions, currentSession }) {
	const requests = [];
	const state = { sessions, currentSession };

	const dom = new JSDOM(HTML, { url: "http://localhost/", pretendToBeVisual: true });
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
	globalThis.EventSource = EventSourceStub;
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		const method = init.method || "GET";
		requests.push({ method, url, body: init.body ? JSON.parse(init.body) : null });

		if (url.startsWith("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/project" }) };
		if (url.startsWith("/api/sessions") && method === "DELETE") {
			const target = new URL(url, "http://localhost").searchParams.get("path");
			state.sessions = state.sessions.filter((session) => session.path !== target);
			return { ok: true, json: async () => ({ ok: true, path: target }) };
		}
		if (url.startsWith("/api/sessions")) return { ok: true, json: async () => ({ sessions: state.sessions }) };
		if (url.startsWith("/api/command")) {
			const type = init.body ? JSON.parse(init.body).type : "";
			if (type === "new_session") state.currentSession = sessionPath("fresh");
			const data = {
				get_available_models: { models: [] },
				get_state: { model: null, sessionFile: state.currentSession, sessionName: null, thinkingLevel: "off" },
				get_available_thinking_levels: { levels: ["off"] },
				get_messages: { messages: [] },
				get_session_stats: null,
				new_session: null,
				switch_session: null,
			}[type];
			return { ok: true, json: async () => ({ data: data ?? null }) };
		}
		throw new Error(`unexpected fetch ${method} ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?v=${Math.random()}`);
	await delay(120);
	return { window, doc: window.document, requests, state };
}

/** 侧边栏里所有会话条目 */
function items(doc) {
	return [...doc.querySelectorAll(".session-item")];
}

function itemByTitle(doc, title) {
	return items(doc).find((item) => item.textContent.includes(title));
}

function deleteButton(doc, title) {
	return itemByTitle(doc, title)?.querySelector(".session-delete");
}

function confirmOpen(doc) {
	return !doc.getElementById("confirm-modal").classList.contains("hidden");
}

function deleteRequests(requests) {
	return requests.filter((request) => request.method === "DELETE");
}

// ---------------------------------------------------------------------------
// back-end
// ---------------------------------------------------------------------------

function request(port, method, urlPath, body) {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? null : JSON.stringify(body);
		const req = http.request(
			{
				host: "127.0.0.1",
				port,
				method,
				path: urlPath,
				headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : undefined,
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => (text += chunk));
				res.on("end", () => {
					let json = null;
					try {
						json = JSON.parse(text);
					} catch {
						/* not json */
					}
					resolve({ status: res.statusCode, body: text, json });
				});
			},
		);
		req.on("error", reject);
		if (payload) req.write(payload);
		req.end();
	});
}

/** 打开一条 SSE 连接（要让它跑着，才能验证「运行中不可删」） */
function openSse(port, client) {
	return http.get({ host: "127.0.0.1", port, path: `/api/events?client=${client}` }, (res) => {
		res.setEncoding("utf8");
		res.on("data", () => {});
	});
}

/** 与 server.js 的 sessionDirFor() 保持一致：由 cwd 推导会话目录名 */
function sessionDirName(cwd) {
	return `--${cwd.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`;
}

async function startServer({ port, cwd, sessionRoot, env = {} }) {
	const server = spawn(process.execPath, [path.join(projectRoot, "server.js"), "--port", String(port), "--cwd", cwd], {
		cwd: projectRoot,
		env: { ...process.env, PI_WEB_SESSION_DIR: sessionRoot, PI_BIN: "/bin/false", ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const log = [];
	server.stdout.setEncoding("utf8");
	server.stderr.setEncoding("utf8");
	server.stdout.on("data", (chunk) => log.push(chunk));
	server.stderr.on("data", (chunk) => log.push(chunk));
	await waitFor(
		async () => {
			try {
				return (await request(port, "GET", "/api/info")).status === 200;
			} catch {
				return false;
			}
		},
		{ timeout: 15000, label: "server up" },
	);
	return { server, log };
}

async function serverTest() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-del-"));
	const cwd = path.join(root, "project");
	await fs.mkdir(cwd, { recursive: true });
	const sessionDir = path.join(root, sessionDirName(cwd));
	await fs.mkdir(sessionDir, { recursive: true });
	const keep = path.join(sessionDir, "keep.jsonl");
	const kill = path.join(sessionDir, "kill.jsonl");
	const header = { type: "session", id: "x", cwd };
	await fs.writeFile(keep, `${JSON.stringify(header)}\n`);
	await fs.writeFile(kill, `${JSON.stringify(header)}\n`);

	const port = 4416;
	const { server, log } = await startServer({ port, cwd, sessionRoot: root });

	try {
		// 1. 会话列表里能看到两个
		const list = await request(port, "GET", "/api/sessions");
		assert.equal(list.status, 200);
		assert.equal(list.json.sessions.length, 2, "应该列出两个会话");

		// 2. 越界路径被拒（构造一个不在会话根目录下的 .jsonl）
		const outside = await request(port, "DELETE", `/api/sessions?path=${encodeURIComponent("/tmp/evil.jsonl")}`);
		assert.equal(outside.status, 400, "会话目录之外的路径必须拒绝");

		// 3. 非 .jsonl 也被拒
		const notJsonl = await request(port, "DELETE", `/api/sessions?path=${encodeURIComponent(path.join(root, "keep.txt"))}`);
		assert.equal(notJsonl.status, 400, "只允许删除 .jsonl");

		// 4. 正常删除
		const del = await request(port, "DELETE", `/api/sessions?path=${encodeURIComponent(kill)}`);
		assert.equal(del.status, 200, `删除应成功：${del.body}`);
		assert.equal(del.json.ok, true);
		await assert.rejects(fs.stat(kill), /ENOENT/, "文件应已从磁盘移除");
		await fs.stat(keep);

		// 5. 再删同一路径 → 404
		const again = await request(port, "DELETE", `/api/sessions?path=${encodeURIComponent(kill)}`);
		assert.equal(again.status, 404, "重复删除应返回 404");

		// 6. 列表只剩一个
		const after = await request(port, "GET", "/api/sessions");
		assert.equal(after.json.sessions.length, 1);
		console.log("✓ server DELETE /api/sessions（校验 + 落盘）");
	} catch (err) {
		console.error("--- server log ---\n" + log.join(""));
		throw err;
	} finally {
		server.kill("SIGTERM");
		await fs.rm(root, { recursive: true, force: true });
	}
}

/** 运行中的会话不能被删除（409），run 结束后可以删，并会断开打开着它的空闲进程 */
async function runningSessionTest() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-del-run-"));
	const cwd = path.join(root, "project");
	await fs.mkdir(cwd, { recursive: true });
	const sessionDir = path.join(root, sessionDirName(cwd));
	await fs.mkdir(sessionDir, { recursive: true });
	const busy = path.join(sessionDir, "busy.jsonl");
	await fs.writeFile(busy, `${JSON.stringify({ type: "session", id: "busy", cwd })}\n`);
	const continuePath = path.join(root, "continue");
	const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
	await fs.chmod(fakePi, 0o755);

	const port = 4417;
	const client = "deleteRunningClient01";
	const { server, log } = await startServer({
		port,
		cwd,
		sessionRoot: root,
		env: {
			PI_BIN: fakePi,
			FAKE_PI_STREAM: "1",
			FAKE_PI_CONTINUE: continuePath,
			FAKE_PI_SESSION_FILE: busy,
			FAKE_PI_CONTINUE_TIMEOUT_MS: "20000",
		},
	});
	const sse = openSse(port, client);

	try {
		const prompt = await request(port, "POST", `/api/command?client=${client}`, { type: "prompt", message: "hi" });
		assert.equal(prompt.status, 200, `prompt 应被接受：${prompt.body}`);
		await waitFor(
			async () => (await request(port, "GET", "/api/sessions")).json.sessions.find((s) => s.path === busy)?.running === true,
			{ timeout: 15000, label: "session marked running" },
		);

		const blocked = await request(port, "DELETE", `/api/sessions?path=${encodeURIComponent(busy)}`);
		assert.equal(blocked.status, 409, `运行中的会话必须拒删：${blocked.body}`);
		assert.match(blocked.json.error, /运行/);
		await fs.stat(busy);

		// 放行，run 结束后就能删了（服务端还会关掉打开着这个文件的空闲进程）
		await fs.writeFile(continuePath, "go");
		await waitFor(
			async () => (await request(port, "GET", "/api/sessions")).json.sessions.find((s) => s.path === busy)?.running === false,
			{ timeout: 15000, label: "run settled" },
		);
		const del = await request(port, "DELETE", `/api/sessions?path=${encodeURIComponent(busy)}`);
		assert.equal(del.status, 200, `run 结束后应可删除：${del.body}`);
		assert.equal(del.json.detachedClients, 1, "应断开打开着该会话的空闲 pi 进程");
		await assert.rejects(fs.stat(busy), /ENOENT/);
		console.log("✓ 运行中的会话拒绝删除（409），结束后可删");
	} catch (err) {
		console.error("--- server log ---\n" + log.join(""));
		throw err;
	} finally {
		sse.destroy();
		server.kill("SIGTERM");
		await delay(300);
		server.kill("SIGKILL");
		await fs.rm(root, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------

async function main() {
	const now = Date.now();
	const sessions = [
		{ path: sessionPath("a"), title: "第一个会话", updatedAt: now - 60_000, running: false },
		{ path: sessionPath("b"), title: "第二个会话", updatedAt: now - 120_000, running: false },
		{ path: sessionPath("c"), title: "跑着的会话", updatedAt: now - 180_000, running: true, runningClient: "otherclient1234" },
	];
	const { window, doc, requests, state } = await boot({ sessions, currentSession: sessionPath("a") });

	await waitFor(() => items(doc).length === 3, { label: "session list rendered" });
	assert.equal(deleteRequests(requests).length, 0, "启动时不应发删除请求");

	// 1. 每个条目都有删除按钮，运行中的也显示（但会被拒绝）
	for (const item of items(doc)) {
		const button = item.querySelector(".session-delete");
		assert.ok(button, "每个会话条目都应有删除按钮");
		assert.equal(button.type, "button");
		assert.match(button.getAttribute("aria-label") || "", /^删除会话：/);
	}
	assert.equal(items(doc).filter((item) => item.classList.contains("active")).length, 1, "当前会话应高亮");
	console.log("✓ 删除按钮渲染");

	// 2. 点删除只弹确认，不切换会话
	click(window, deleteButton(doc, "第二个会话"));
	await waitFor(() => confirmOpen(doc), { label: "confirm dialog open" });
	assert.match(doc.getElementById("confirm-text").textContent, /第二个会话/, "确认框应带上会话标题");
	assert.equal(doc.getElementById("confirm-ok").textContent, "删除");
	assert.ok(doc.getElementById("confirm-ok").classList.contains("danger"), "删除按钮应为危险样式");
	assert.equal(doc.activeElement, doc.getElementById("confirm-cancel"), "焦点应默认在取消上");
	assert.equal(
		requests.filter((request) => request.body?.type === "switch_session").length,
		0,
		"点删除不应切换会话",
	);

	// 3. 取消：不发请求，列表不变
	click(window, doc.getElementById("confirm-cancel"));
	await waitFor(() => !confirmOpen(doc), { label: "confirm closed" });
	await delay(60);
	assert.equal(deleteRequests(requests).length, 0, "取消后不应有 DELETE");
	assert.equal(items(doc).length, 3, "取消后列表不变");
	console.log("✓ 取消不删除");

	// 4. Esc 同样取消
	click(window, deleteButton(doc, "第二个会话"));
	await waitFor(() => confirmOpen(doc), { label: "confirm reopened" });
	doc.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	await waitFor(() => !confirmOpen(doc), { label: "confirm closed by Esc" });
	await delay(60);
	assert.equal(deleteRequests(requests).length, 0, "Esc 不应有 DELETE");
	console.log("✓ Esc 取消");

	// 5. 确认删除一个非当前会话
	click(window, deleteButton(doc, "第二个会话"));
	await waitFor(() => confirmOpen(doc), { label: "confirm reopened" });
	click(window, doc.getElementById("confirm-ok"));
	await waitFor(() => deleteRequests(requests).length === 1, { label: "DELETE sent" });
	const [del] = deleteRequests(requests);
	const delUrl = new URL(del.url, "http://localhost");
	assert.equal(delUrl.searchParams.get("path"), sessionPath("b"), "DELETE 应带上目标会话路径");
	assert.ok(delUrl.searchParams.get("client"), "DELETE 应带上自己的 client id");
	await waitFor(() => items(doc).length === 2, { label: "list refreshed" });
	assert.equal(itemByTitle(doc, "第二个会话"), undefined, "被删的会话应从列表消失");
	assert.equal(
		requests.filter((request) => request.body?.type === "new_session").length,
		0,
		"删除其它会话不该动当前会话",
	);
	assert.match(doc.getElementById("toasts").textContent, /已删除会话：第二个会话/);
	console.log("✓ 删除非当前会话");

	// 6. 运行中的会话：只提示，不弹确认
	click(window, deleteButton(doc, "跑着的会话"));
	await delay(80);
	assert.equal(confirmOpen(doc), false, "运行中的会话不应弹确认框");
	assert.match(doc.getElementById("toasts").textContent, /正在运行/, "应提示会话正在运行");
	assert.equal(deleteRequests(requests).length, 1, "运行中的会话不应发 DELETE");
	console.log("✓ 运行中的会话不删除");

	// 7. 删除当前会话：先 new_session 离开文件，再删，删完回到空对话
	click(window, deleteButton(doc, "第一个会话"));
	await waitFor(() => confirmOpen(doc), { label: "confirm for active session" });
	click(window, doc.getElementById("confirm-ok"));
	await waitFor(() => deleteRequests(requests).length === 2, { label: "DELETE for active session" });
	const order = requests.map((request) => request.body?.type).filter(Boolean);
	assert.ok(
		order.indexOf("new_session") !== -1 && order.indexOf("new_session") < order.lastIndexOf("get_state") ,
		"删除当前会话前应先 new_session",
	);
	assert.equal(new URL(deleteRequests(requests)[1].url, "http://localhost").searchParams.get("path"), sessionPath("a"));
	await waitFor(() => items(doc).length === 1, { label: "list after active delete" });
	assert.equal(state.currentSession, sessionPath("fresh"), "当前进程应已换到新会话");
	assert.equal(items(doc).filter((item) => item.classList.contains("active")).length, 0, "不应再有高亮会话");
	assert.ok(doc.getElementById("empty-state"), "删掉当前会话后应回到空对话");
	console.log("✓ 删除当前会话");

	await serverTest();
	await runningSessionTest();

	assert.deepEqual(errors, [], `no runtime errors expected:\n${errors.join("\n")}`);
	console.log("Delete-session test passed");
}

await main();
