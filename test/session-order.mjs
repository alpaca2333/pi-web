/**
 * 服务端命令顺序回归：切会话期间发起的读命令必须读到切换之后的状态。
 *
 * pi 的 RPC 模式会并发处理命令，`switch_session` 要 teardown 再重建会话。
 * 如果桥接层直接把 get_messages / get_state 也转发过去，它们可能在切换
 * 中途执行，返回旧会话（甚至空消息），前端就会把历史画成空的。
 *
 * 这里用假 pi 把 `switch_session` 拖慢 400ms，然后立刻发 get_messages：
 * 期望它排队到切换完成之后再执行，返回的是新会话。
 *
 * Run: node test/session-order.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
const SWITCH_MS = 400;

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

async function request(port, method, pathname, body) {
	const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
		method,
		headers: body ? { "content-type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		/* non-JSON */
	}
	return { status: res.status, json, text };
}

function openSse(port, client) {
	const req = http.get({ host: "127.0.0.1", port, path: `/api/events?client=${client}` }, (res) => {
		res.setEncoding("utf8");
		res.on("data", () => {});
	});
	req.on("error", () => {});
	return req;
}

async function main() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-session-order-"));
	const sessionRoot = path.join(root, "sessions");
	const cwd = path.join(root, "project");
	await fs.mkdir(sessionRoot, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	const sessionA = path.join(sessionRoot, "a.jsonl");
	const sessionB = path.join(sessionRoot, "b.jsonl");
	const port = 4425;
	const client = "sessionOrderClientAA";

	const server = spawn(process.execPath, ["server.js", "--port", String(port), "--cwd", cwd, "--pi", fakePi], {
		cwd: projectRoot,
		env: {
			...process.env,
			PI_WEB_PREWARM: "0",
			PI_WEB_SESSION_DIR: sessionRoot,
			FAKE_PI_SWITCH_MS: String(SWITCH_MS),
			FAKE_PI_SESSION_ECHO: "1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const log = [];
	server.stdout.setEncoding("utf8");
	server.stderr.setEncoding("utf8");
	server.stdout.on("data", (chunk) => log.push(chunk));
	server.stderr.on("data", (chunk) => log.push(chunk));

	const sse = [];
	try {
		await waitFor(
			async () => {
				try {
					return (await request(port, "GET", "/api/info")).status === 200;
				} catch {
					return false;
				}
			},
			{ label: "server up" },
		);
		sse.push(openSse(port, client));
		await delay(50);

		const command = (body) => request(port, "POST", `/api/command?client=${client}`, body);

		// 先切到 A（把当前会话确定下来）
		const first = await command({ type: "switch_session", sessionPath: sessionA });
		assert.equal(first.status, 200, `initial switch should succeed: ${first.text}`);

		// 切到 B 还没完成时读消息：必须等切换结束，不能返回 A
		const switching = command({ type: "switch_session", sessionPath: sessionB });
		await delay(80); // 确保 switch_session 已经进入服务端、正在等 pi 的慢响应
		const reading = command({ type: "get_messages" });
		const [switchRes, messagesRes] = await Promise.all([switching, reading]);

		assert.equal(switchRes.status, 200, `switch_session should succeed: ${switchRes.text}`);
		assert.equal(messagesRes.status, 200, `get_messages should succeed: ${messagesRes.text}`);
		const text = messagesRes.json?.data?.messages?.[0]?.content?.[0]?.text;
		assert.equal(text, `session:${sessionB}`, "get_messages issued during a switch must read the new session");

		const stateRes = await command({ type: "get_state" });
		assert.equal(stateRes.json?.data?.sessionFile, sessionB, "get_state should also report the new session");
		console.log("✓ 切换期间的读命令  排队到切换之后，返回新会话");

		// 连续点两个会话：最后一次切换必须胜出（命令按顺序执行，不能互相 teardown）
		const [toA, toB] = await Promise.all([
			command({ type: "switch_session", sessionPath: sessionA }),
			command({ type: "switch_session", sessionPath: sessionB }),
		]);
		assert.equal(toA.status, 200, `switch A should succeed: ${toA.text}`);
		assert.equal(toB.status, 200, `switch B should succeed: ${toB.text}`);
		const after = await command({ type: "get_messages" });
		assert.equal(
			after.json?.data?.messages?.[0]?.content?.[0]?.text,
			`session:${sessionB}`,
			"the last requested switch should be the final session",
		);
		console.log("✓ 连点两个会话      按请求顺序执行，最后一个生效");
	} catch (err) {
		console.error("--- server log ---\n" + log.join(""));
		throw err;
	} finally {
		for (const req of sse) req.destroy();
		server.kill("SIGTERM");
		await delay(400);
		server.kill("SIGKILL");
		await fs.rm(root, { recursive: true, force: true });
	}
}

try {
	await main();
	console.log("Session order test passed");
} catch (err) {
	console.error("Session order test failed:", err.message);
	process.exitCode = 1;
}
