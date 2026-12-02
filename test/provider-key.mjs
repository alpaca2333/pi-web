/**
 * DeepSeek API Key 设置测试（不需要真实 pi / 模型 / 网络）。
 *
 * 启动真实 server.js，`pi` 换成 test/fake-pi.mjs，`PI_CODING_AGENT_DIR` 指到临时
 * 目录（auth.json 写在那里）。验证：
 *   1. 初始「未配置」，GET 里没有 key 明文；
 *   2. POST 保存后：写进 pi 的 auth.json（{"type":"api_key","key":...}）、权限 0600、
 *      回显打码、其它 provider 的凭据不被覆盖；
 *   3. pi 自己认这把 key（`pi auth print-api-key` 读出来就是它）；
 *   4. 发起请求的标签页如果还是空对话，服务端会把它的进程换掉（applied=true）；
 *   5. 空字符串 = 清除：auth.json 里那条没了，pi 不再有凭据；
 *   6. 未知 provider / 非字符串 / 超长 key / 坏 JSON / 坏 auth.json 都被拒。
 *
 * Run: node test/provider-key.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const PORT = 4424;
const BASE = `http://127.0.0.1:${PORT}`;
const CLIENT = "test-key-client-01";
const CLIENT2 = "test-key-client-02";
const KEY = "sk-test-deepseek-0123456789abcdef";
const run = promisify(execFile);

const errors = [];
process.on("unhandledRejection", (reason) => {
	errors.push(`unhandledRejection: ${reason?.stack || reason}`);
	process.exitCode = 1;
});
process.on("uncaughtException", (err) => {
	errors.push(`uncaughtException: ${err.stack || err}`);
	process.exitCode = 1;
});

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

async function getKeys() {
	const res = await fetch(`${BASE}/api/settings/keys`);
	return { status: res.status, text: await res.text() };
}

async function postKey(body, client) {
	const query = client ? `?client=${client}` : "";
	const res = await fetch(`${BASE}/api/settings/keys${query}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	return { status: res.status, text: await res.text() };
}

/** 保持一条 SSE 连接，让服务端为这个 client id 建一个 bridge（不赞助不会建） */
async function openStream(client) {
	const controller = new AbortController();
	const res = await fetch(`${BASE}/api/events?client=${client}`, {
		headers: { accept: "text/event-stream" },
		signal: controller.signal,
	});
	assert.equal(res.status, 200, "SSE connect should succeed");
	const reader = res.body.getReader();
	// 读掉首帧（retry: / 心跳），否则连接没被真正建立
	await reader.read().catch(() => {});
	return { close: () => controller.abort(), reader };
}

async function sendCommand(client, body) {
	const res = await fetch(`${BASE}/api/command?client=${client}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: res.status, payload: await res.json().catch(() => ({})) };
}

function readEnvLog(file) {
	return fs
		.readFile(file, "utf8")
		.then((text) => text.split("\n").filter(Boolean).map((line) => JSON.parse(line)))
		.catch(() => []);
}

async function main() {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-web-key-"));
	const agentDir = path.join(tmpDir, "agent");
	const authFile = path.join(agentDir, "auth.json");
	const envLog = path.join(tmpDir, "env.jsonl");
	const commandsLog = path.join(tmpDir, "commands.jsonl");
	const fakePi = path.join(projectRoot, "test", "fake-pi.mjs");
	await fs.chmod(fakePi, 0o755);

	const env = {
		...process.env,
		// 从「没有 key」开始：环境变量留空，设置面板才是唯一来源
		DEEPSEEK_API_KEY: "",
		PI_CODING_AGENT_DIR: agentDir,
		PI_WEB_PREWARM: "0",
		FAKE_PI_LOG: commandsLog,
		FAKE_PI_ENV_LOG: envLog,
	};
	const server = spawn(
		process.execPath,
		["server.js", "--port", String(PORT), "--cwd", projectRoot, "--pi", fakePi],
		{ cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] },
	);
	const serverLog = [];
	server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
	server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

	let stream = null;
	try {
		await waitFor(async () => (await fetch(`${BASE}/api/info`)).ok, { label: "server boot" });

		// 1. 初始状态：未配置，且响应里不会出现 key 明文
		const initial = await getKeys();
		assert.equal(initial.status, 200);
		const initialBody = JSON.parse(initial.text);
		assert.equal(initialBody.providers.deepseek.configured, false, "初始应该是未配置");
		assert.equal(initialBody.providers.deepseek.source, null, "初始没有来源");
		assert.equal(initialBody.providers.deepseek.envVar, "DEEPSEEK_API_KEY");
		assert.ok(!initial.text.includes(KEY), "GET 不能泄露 key");
		console.log("✓ 初始状态           未配置，envVar 正确，无明文");

		// 参数校验
		const unknown = await postKey({ provider: "nope", key: "x" });
		assert.equal(unknown.status, 400, "未知 provider 应 400");
		const notString = await postKey({ provider: "deepseek", key: 42 });
		assert.equal(notString.status, 400, "非字符串 key 应 400");
		const tooLong = await postKey({ provider: "deepseek", key: "x".repeat(5000) });
		assert.equal(tooLong.status, 400, "超长 key 应 400");
		const badJson = await postKey("{not json");
		assert.equal(badJson.status, 400, "坏 JSON 应 400");
		console.log("✓ 参数校验           未知 provider / 非字符串 / 超长 / 坏 JSON 都拒绝");

		// 2. 保存（还没连 SSE，所以没有可重启的进程：applied=false）
		const saved = await postKey({ provider: "deepseek", key: `  ${KEY}  ` });
		assert.equal(saved.status, 200, `保存应成功: ${saved.text}`);
		const savedBody = JSON.parse(saved.text);
		assert.equal(savedBody.ok, true);
		assert.equal(savedBody.applied, false, "没有 bridge 时不该声称「已应用」");
		assert.equal(savedBody.status.configured, true);
		assert.equal(savedBody.status.source, "pi", "source 应标明写在 pi 的 auth.json 里");
		assert.ok(!saved.text.includes(KEY), "保存响应不能回显 key 明文");
		assert.match(savedBody.status.masked, /^sk-t…cdef$/, `打码格式不对: ${savedBody.status.masked}`);

		const stored = JSON.parse(await fs.readFile(authFile, "utf8"));
		assert.deepEqual(stored.deepseek, { type: "api_key", key: KEY }, "auth.json 格式要和 pi 自己写的一致");
		const stat = await fs.stat(authFile);
		assert.equal(stat.mode & 0o777, 0o600, "auth.json 必须是 0600");
		console.log("✓ 保存               写进 pi 的 auth.json（0600）、首尾空白被裁掉、回显打码");

		// pi 自己的解析器认这把 key（auth.json 的格式没写错）
		try {
			const { stdout } = await run("pi", ["auth", "print-api-key", "--provider", "deepseek"], {
				env: { ...env, PI_CODING_AGENT_DIR: agentDir },
			});
			assert.equal(stdout.trim(), KEY, "pi 应能从 auth.json 里读出刚保存的 key");
			console.log("✓ pi 认这把 key     pi auth print-api-key 读出来一致");
		} catch (err) {
			if (err.code === "ENOENT") console.log("… 跳过 pi 校验      本机没有 pi CLI");
			else throw err;
		}

		// 3. 别的 provider 的凭据不能被冲掉（先塞一条，再存 deepseek）
		const withOthers = { ...stored, anthropic: { type: "api_key", key: "sk-ant-keep-me" } };
		await fs.writeFile(authFile, JSON.stringify(withOthers), { mode: 0o600 });
		const keep = await postKey({ provider: "deepseek", key: KEY });
		assert.equal(keep.status, 200);
		const after = JSON.parse(await fs.readFile(authFile, "utf8"));
		assert.deepEqual(after.anthropic, { type: "api_key", key: "sk-ant-keep-me" }, "别的 provider 应原样保留");
		console.log("✓ 多 provider       其它凭据原样保留");

		// 4. 空对话的标签页保存新 key：服务端换掉它的进程（applied=true）
		stream = await openStream(CLIENT);
		await sendCommand(CLIENT, { type: "get_state" });
		const updated = await postKey({ provider: "deepseek", key: `${KEY}-v2` }, CLIENT);
		const updatedBody = JSON.parse(updated.text);
		assert.equal(updated.status, 200);
		assert.equal(updatedBody.applied, true, "空对话的标签页应被判定为「已应用」");
		assert.equal(updatedBody.restarted, 1);
		// 服务端把旧进程和事件流一起换掉了：浏览器重连后拿到的是新进程
		stream.close();
		stream = await openStream(CLIENT);
		await sendCommand(CLIENT, { type: "get_state" });
		const updatedAuth = JSON.parse(await fs.readFile(authFile, "utf8"));
		assert.equal(updatedAuth.deepseek.key, `${KEY}-v2`, "auth.json 里应换成新 key");
		await waitFor(async () => {
			const lines = await readEnvLog(envLog);
			return lines.length >= 2 || null;
		}, { label: "pi respawned after key change" });
		console.log("✓ 已应用             空对话的进程被重启，auth.json 换成新 key");

		// 5. 清除：文件里不再有 key，新进程不带这个环境变量
		stream.close();
		stream = null;
		const cleared = await postKey({ provider: "deepseek", key: "   " });
		assert.equal(cleared.status, 200);
		const clearedBody = JSON.parse(cleared.text);
		assert.equal(clearedBody.status.configured, false, "清除后应回到未配置");
		const afterClear = JSON.parse(await fs.readFile(authFile, "utf8"));
		assert.equal(afterClear.deepseek, undefined, "清除后 auth.json 里不应再有 deepseek");
		assert.deepEqual(afterClear.anthropic, { type: "api_key", key: "sk-ant-keep-me" }, "清除 deepseek 不应动别的 provider");

		stream = await openStream(CLIENT2);
		await sendCommand(CLIENT2, { type: "get_state" });
		console.log("✓ 清除               只删 deepseek，其它 provider 保留");

		// 6. auth.json 坏了：拒绝写入（不能把别的 provider 凭据冲掉）
		await fs.writeFile(authFile, "{ broken", { mode: 0o600 });
		const brokenGet = await getKeys();
		assert.equal(brokenGet.status, 500, "坏 auth.json 时 GET 应报错而不是装作没配置");
		const broken = await postKey({ provider: "deepseek", key: "sk-should-not-land" });
		assert.equal(broken.status, 500, "坏 auth.json 时 POST 应拒绝");
		assert.match(JSON.parse(broken.text).error, /auth\.json/, "错误信息应说明是 auth.json 的问题");
		assert.equal(await fs.readFile(authFile, "utf8"), "{ broken", "坏文件不能被改写");
		console.log("✓ 坏 auth.json      读写都拒绝，原文件不动");

		assert.deepEqual(errors, [], `不应有运行时错误:\n${errors.join("\n")}`);
		console.log("\nAPI Key 设置测试通过");
	} catch (err) {
		console.error(serverLog.join(""));
		throw err;
	} finally {
		stream?.close();
		server.kill("SIGTERM");
		await delay(150);
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
}

await main();
