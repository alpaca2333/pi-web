/**
 * 「进入历史会话要等几秒」的速度回归。
 *
 * 1. 服务端预热：浏览器连上来就能接管一个已经启动好的 pi 进程，不用等冷启动；
 *    被接管后会补一个新的替身，下一个标签页同样秒开。
 * 2. 会话列表摘要有缓存，但文件改动后必须重新读，不能显示旧标题。
 *
 * 用假 pi 模拟 1.5 秒冷启动，这样「走没走预热进程」能从耗时上看出来。
 *
 * Run: node test/fast-load.mjs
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

// 假 pi 的冷启动耗时，以及「复用预热进程」允许的耗时上限
const STARTUP_MS = 1500;
const FAST_LIMIT_MS = 900;

function sessionDirName(cwd) {
	return `--${cwd.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`;
}

async function waitFor(fn, { timeout = 20000, interval = 50, label = "condition" } = {}) {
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

/** 打开一条 SSE 连接（server 在连接时决定这个 client 用哪个 pi 进程） */
function openSse(port, client) {
	const req = http.get({ host: "127.0.0.1", port, path: `/api/events?client=${client}` }, (res) => {
		res.setEncoding("utf8");
		res.on("data", () => {});
	});
	req.on("error", () => {});
	return req;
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

const readyCount = async (logPath) => (await readLog(logPath)).filter((record) => record.type === "fake_pi_ready").length;

async function startServer({ port, cwd, sessionRoot, logPath, prewarm = true }) {
	await fs.writeFile(logPath, "");
	const env = {
		...process.env,
		FAKE_PI_LOG: logPath,
		FAKE_PI_STARTUP_MS: String(STARTUP_MS),
		FAKE_PI_CONTINUE_TIMEOUT_MS: "20000",
		PI_WEB_SESSION_DIR: sessionRoot,
	};
	if (!prewarm) env.PI_WEB_PREWARM = "0";
	const server = spawn(process.execPath, ["server.js", "--port", String(port), "--cwd", cwd, "--pi", fakePi], {
		cwd: projectRoot,
		env,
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

async function prewarmTest(root, cwd, sessionRoot) {
	const logPath = path.join(root, "warm-commands.jsonl");
	const port = 4420;
	const { server, log } = await startServer({ port, cwd, sessionRoot, logPath });
	const sse = [];

	try {
		// 服务端起来后应该先把替身进程拉起来（不需要任何浏览器）
		await waitFor(async () => (await readyCount(logPath)) >= 1, { label: "warm pi ready" });

		const clientA = "fastLoadClientAAAA";
		sse.push(openSse(port, clientA));
		await delay(50);
		const startA = performance.now();
		const stateA = await request(port, "POST", `/api/command?client=${clientA}`, { type: "get_state" });
		const tookA = performance.now() - startA;
		assert.equal(stateA.status, 200, `get_state should succeed: ${stateA.text}`);
		assert.ok(tookA < FAST_LIMIT_MS, `first command should reuse the warm pi (took ${Math.round(tookA)}ms, cold start is ${STARTUP_MS}ms)`);

		// 被接管后会自动补一个新的替身
		await waitFor(async () => (await readyCount(logPath)) >= 2, { label: "warm pi refilled" });

		const clientB = "fastLoadClientBBBB";
		sse.push(openSse(port, clientB));
		await delay(50);
		const startB = performance.now();
		const stateB = await request(port, "POST", `/api/command?client=${clientB}`, { type: "get_state" });
		const tookB = performance.now() - startB;
		assert.equal(stateB.status, 200, `second client get_state should succeed: ${stateB.text}`);
		assert.ok(tookB < FAST_LIMIT_MS, `second tab should also get a warm pi (took ${Math.round(tookB)}ms)`);

		console.log(`✓ 预热进程复用：第一个标签页 ${Math.round(tookA)}ms，第二个 ${Math.round(tookB)}ms（冷启动 ${STARTUP_MS}ms）`);
	} catch (err) {
		console.error("--- server log ---\n" + log.join(""));
		throw err;
	} finally {
		for (const req of sse) req.destroy();
		server.kill("SIGTERM");
		await delay(500);
		server.kill("SIGKILL");
	}
}

/** 关掉预热时必须重新冷启动（反证上面的耗时差异确实来自预热池） */
async function noPrewarmTest(root, cwd, sessionRoot) {
	const logPath = path.join(root, "cold-commands.jsonl");
	const port = 4421;
	const { server, log } = await startServer({ port, cwd, sessionRoot, logPath, prewarm: false });
	const client = "fastLoadClientCCCC";
	const sse = openSse(port, client);

	try {
		const start = performance.now();
		const state = await request(port, "POST", `/api/command?client=${client}`, { type: "get_state" });
		const took = performance.now() - start;
		assert.equal(state.status, 200, `get_state should succeed: ${state.text}`);
		assert.ok(took >= STARTUP_MS - 300, `without prewarm the first command waits for pi startup (took ${Math.round(took)}ms)`);
		assert.equal((await readLog(logPath)).filter((record) => record.type === "fake_pi_start").length, 1, "no spare process should be spawned");
		console.log(`✓ PI_WEB_PREWARM=0 时回到冷启动：${Math.round(took)}ms`);
	} catch (err) {
		console.error("--- server log ---\n" + log.join(""));
		throw err;
	} finally {
		sse.destroy();
		server.kill("SIGTERM");
		await delay(500);
		server.kill("SIGKILL");
	}
}

/** 摘要缓存必须跟着文件变化失效，否则会一直显示旧标题 */
async function sessionCacheTest(root, cwd, sessionRoot) {
	const sessionDir = path.join(sessionRoot, sessionDirName(cwd));
	await fs.mkdir(sessionDir, { recursive: true });
	const first = path.join(sessionDir, "cache-a.jsonl");
	const second = path.join(sessionDir, "cache-b.jsonl");
	const writeSession = (file, id, text) =>
		fs.writeFile(
			file,
			`${JSON.stringify({ type: "session", id, cwd, timestamp: Date.now() })}\n` +
				`${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } })}\n`,
		);
	await writeSession(first, "cache-a", "旧标题 aaa");
	await writeSession(second, "cache-b", "另一个会话 bbb");

	const logPath = path.join(root, "cache-commands.jsonl");
	const port = 4422;
	const { server, log } = await startServer({ port, cwd, sessionRoot, logPath });

	try {
		const titles = async () => {
			const { json } = await request(port, "GET", "/api/sessions");
			return new Map((json.sessions || []).map((session) => [session.path, session.title]));
		};

		const before = await titles();
		assert.equal(before.get(first), "旧标题 aaa", "初次读取应拿到标题");
		assert.equal(before.get(second), "另一个会话 bbb");
		assert.equal((await titles()).get(first), "旧标题 aaa", "缓存命中时标题不变");

		// 文件变了：标题和时间戳都改了，缓存必须失效
		await delay(20);
		await writeSession(first, "cache-a", "换了标题 ccc（更长一点）");
		const after = await titles();
		assert.equal(after.get(first), "换了标题 ccc（更长一点）", "文件改动后应重新读取标题");

		// 删除文件后列表里也不能残留
		await fs.unlink(second);
		const gone = await titles();
		assert.equal(gone.has(second), false, "删除的会话不应继续出现在列表里");
		console.log("✓ 会话列表摘要缓存会随文件变化/删除失效");
	} catch (err) {
		console.error("--- server log ---\n" + log.join(""));
		throw err;
	} finally {
		server.kill("SIGTERM");
		await delay(500);
		server.kill("SIGKILL");
	}
}

async function main() {
	await fs.chmod(fakePi, 0o755);
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-fast-"));
	const cwd = path.join(root, "project");
	await fs.mkdir(cwd, { recursive: true });
	const sessionRoot = path.join(root, "sessions");
	await fs.mkdir(sessionRoot, { recursive: true });

	try {
		await prewarmTest(root, cwd, sessionRoot);
		await noPrewarmTest(root, cwd, sessionRoot);
		await sessionCacheTest(root, cwd, sessionRoot);
		console.log("Fast-load test passed");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

await main();
