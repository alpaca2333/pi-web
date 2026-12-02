/**
 * 管理器（控制层）集成测试：不需要真实 pi，也不需要联网。
 *
 * 覆盖：
 *   1. 启动 manager.js、/api/info、静态控制台；
 *   2. 创建实例时的校验（cwd / port / 重复端口）；
 *   3. 启动 → 健康检查通过 → 工作目录与实例进程一致；
 *   4. 运行中改 cwd：needsRestart，重启后生效；
 *   5. 日志接口能读到子进程的输出；
 *   6. 停止 / 删除（运行中拒绝、force 先停再删）；
 *   7. 子进程被 SIGKILL 后按固定退避自动重拉；
 *   8. 管理器自己被 SIGKILL 后，实例继续运行，新管理器通过 runtime 文件接管；
 *   9. 用户名密码登录：401 / 错误密码 / 会话 Cookie / 退出失效 / 失败限流；
 *  10. 清理所有测试进程。
 *
 * Run: node test/manager.mjs
 */

import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { hashPassword } from "../lib/manager/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const managerScript = path.join(projectRoot, "manager.js");

const children = new Set();
const instancePids = new Set();

function track(child) {
	children.add(child);
	child.once("exit", () => children.delete(child));
	return child;
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

async function waitFor(fn, { timeout = 20000, interval = 100, label = "condition" } = {}) {
	const start = Date.now();
	let lastError = null;
	while (Date.now() - start < timeout) {
		try {
			const value = await fn();
			if (value) return value;
		} catch (err) {
			lastError = err;
		}
		await delay(interval);
	}
	throw new Error(`timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

function baseEnv(stateDir, extra = {}) {
	const env = {
		...process.env,
		PI_WEB_MANAGER_STATE_DIR: stateDir,
		PI_WEB_PREWARM: "0",
		PI_WEB_SESSION_DIR: path.join(stateDir, "sessions"),
		PI_CODING_AGENT_DIR: path.join(stateDir, "agent"),
		PI_WEB_MANAGER_HEALTH_MS: "400",
		PI_WEB_MANAGER_STOP_MS: "2500",
		PI_WEB_MANAGER_PROBE_MS: "1000",
		...extra,
	};
	// 不继承开发机上真实的登录凭据，避免测试里的管理器意外变成要登录。
	delete env.PI_WEB_MANAGER_USERNAME;
	delete env.PI_WEB_MANAGER_PASSWORD;
	delete env.PI_WEB_MANAGER_PASSWORD_HASH;
	for (const key of Object.keys(extra)) {
		if (extra[key] !== undefined) env[key] = extra[key];
	}
	return env;
}

function startManager({ port, stateDir, username = "", password = "", passwordHash = "", extraEnv = {} }) {
	const env = baseEnv(stateDir, {
		PI_WEB_MANAGER_PORT: String(port),
		...(username ? { PI_WEB_MANAGER_USERNAME: username } : {}),
		...(password ? { PI_WEB_MANAGER_PASSWORD: password } : {}),
		...(passwordHash ? { PI_WEB_MANAGER_PASSWORD_HASH: passwordHash } : {}),
		...extraEnv,
	});
	const child = track(
		spawn(process.execPath, [managerScript], {
			cwd: projectRoot,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		}),
	);
	child.output = "";
	child.stdout.on("data", (chunk) => {
		child.output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		child.output += chunk;
	});
	child.env = env;
	return child;
}

function apiFactory(port, cookie = "") {
	return async function api(pathname, { method = "GET", body } = {}) {
		const headers = {};
		if (cookie) headers.cookie = cookie;
		if (body !== undefined) headers["content-type"] = "application/json";
		const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(5000),
		});
		let data = null;
		try {
			data = await res.json();
		} catch {
			/* ignore */
		}
		return { status: res.status, data, setCookie: res.headers.getSetCookie?.()[0] || res.headers.get("set-cookie") };
	};
}

async function waitServer(port) {
	const api = apiFactory(port);
	return waitFor(async () => {
		const { status, data } = await api("/api/auth/status");
		return status === 200 ? data : null;
	}, { label: `manager on ${port}` });
}

async function login(port, username, password) {
	const api = apiFactory(port);
	const result = await api("/api/auth/login", { method: "POST", body: { username, password } });
	const cookie = result.setCookie ? result.setCookie.split(";")[0] : "";
	return { ...result, cookie };
}

async function instanceStatus(api, id) {
	const { status, data } = await api(`/api/instances/${id}`);
	assert.equal(status, 200, `GET instance ${id}: ${JSON.stringify(data)}`);
	return data.instance;
}

async function waitInstance(api, id, predicate, label) {
	return waitFor(async () => {
		const item = await instanceStatus(api, id);
		if (item.runtime?.pid) instancePids.add(item.runtime.pid);
		return predicate(item) ? item : null;
	}, { label: label || `instance ${id}` });
}

async function killManager(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once("exit", resolve));
	child.kill("SIGKILL");
	await Promise.race([exited, delay(3000)]);
}

async function cleanupInstances(api) {
	try {
		const { data } = await api("/api/instances");
		for (const item of data?.instances || []) {
			if (item.runtime?.pid) instancePids.add(item.runtime.pid);
		}
	} catch {
		/* manager already gone */
	}
	for (const pid of instancePids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* already gone */
		}
	}
}

async function main() {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-web-manager-test-"));
	const projectA = path.join(root, "project-a");
	const projectB = path.join(root, "project b");
	await mkdir(projectA, { recursive: true });
	await mkdir(projectB, { recursive: true });

	// 门户反向代理用的上游：原样报告收到的 URL。
	const upstream = http.createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify({ url: req.url, host: req.headers.host, cookie: req.headers.cookie || null }));
	});
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const upstreamPort = upstream.address().port;

	const managerPort = await freePort();
	let instancePort = await freePort();
	while (instancePort === managerPort) instancePort = await freePort();

	let manager = startManager({ port: managerPort, stateDir: path.join(root, "state-a") });
	let api = apiFactory(managerPort);
	let info = null;
	try {
		const status0 = await waitServer(managerPort);
		assert.equal(status0.authRequired, false, "没有密码时不应要求登录");
		assert.equal(status0.authenticated, true);
		const infoRes = await api("/api/info");
		assert.equal(infoRes.status, 200);
		info = infoRes.data;
		assert.equal(info.product, "pi-web-manager");
		assert.equal(info.authRequired, false);
		assert.equal(info.host, "127.0.0.1");
		console.log("✓ 管理器启动        /api/info 正常，静态控制台可用");

		const page = await fetch(`http://127.0.0.1:${managerPort}/`, { signal: AbortSignal.timeout(5000) });
		assert.equal(page.status, 200);
		assert.match(page.headers.get("content-type") || "", /text\/html/);
		const consoleHtml = await page.text();
		assert.match(consoleHtml, /id="tab-apps"/, "控制台应有应用页签");
		assert.match(consoleHtml, /id="tab-instances"/, "控制台应有实例页签");
		assert.match(consoleHtml, /id="app-grid"/, "应用页签应有门户卡片容器");
		const script = await fetch(`http://127.0.0.1:${managerPort}/app.js`, { signal: AbortSignal.timeout(5000) });
		assert.equal(script.status, 200);

		// 目录浏览（控制台「选择工作目录」用）
		let dirsRes = await api(`/api/fs/dirs?path=${encodeURIComponent(projectRoot)}`);
		assert.equal(dirsRes.status, 200, `目录浏览应 200：${JSON.stringify(dirsRes.data)}`);
		assert.ok(Array.isArray(dirsRes.data.dirs), "dirs 应是数组");
		assert.ok(dirsRes.data.dirs.some((item) => item.name === "web-manager"), "应列出 web-manager/");
		assert.ok(dirsRes.data.dirs.every((item) => item.path.startsWith("/")), "每个子目录都应给绝对路径");
		assert.equal(dirsRes.data.home, os.homedir(), "应返回主目录作为快捷入口");

		dirsRes = await api(`/api/fs/dirs?path=${encodeURIComponent(path.join(root, "missing-dir"))}`);
		assert.equal(dirsRes.status, 404, "不存在的目录应 404");
		assert.match(dirsRes.data.error, /目录不存在/);

		dirsRes = await api(`/api/fs/dirs?path=${encodeURIComponent(path.join(projectRoot, "package.json"))}`);
		assert.equal(dirsRes.status, 400, "文件路径应 400");
		assert.match(dirsRes.data.error, /不是目录/);
		console.log("✓ 目录浏览        /api/fs/dirs 列子目录，不存在的路径 / 文件路径报错");

		// ---------------------------------------------------------- 门户应用
		let appsRes = await api("/api/apps");
		assert.equal(appsRes.status, 200);
		assert.deepEqual(appsRes.data.apps, [], "初始应用列表应为空");

		appsRes = await api("/api/apps", {
			method: "POST",
			body: { name: "坏地址", url: "javascript:alert(1)" },
		});
		assert.equal(appsRes.status, 400, "非 http(s) / 站内路径应 400");

		appsRes = await api("/api/apps", {
			method: "POST",
			body: { name: "监控面板", url: "https://grafana.example.com", description: "指标", icon: "📈", tag: "工具" },
		});
		assert.equal(appsRes.status, 201, `添加应用应 201：${JSON.stringify(appsRes.data)}`);
		const appId = appsRes.data.app.id;
		assert.equal(appsRes.data.app.url, "https://grafana.example.com/", "URL 应被规范化");
		assert.equal(appsRes.data.app.icon, "📈");

		appsRes = await api("/api/apps", { method: "POST", body: { id: appId, name: "重复", url: "/dup/" } });
		assert.equal(appsRes.status, 409, "显式重复 id 应 409");

		appsRes = await api(`/api/apps/${appId}`);
		assert.equal(appsRes.status, 200);
		assert.equal(appsRes.data.app.name, "监控面板");

		appsRes = await api(`/api/apps/${appId}`, { method: "PATCH", body: { url: "/i/main/" } });
		assert.equal(appsRes.status, 200);
		assert.equal(appsRes.data.app.url, "/i/main/", "站内路径应原样保存");

		info = (await api("/api/info")).data;
		assert.equal(info.appCount, 1, "/api/info 应报告外部应用数");

		// 开启代理的应用：/a/<id>/ 原样转发到上游（应用自己配置同样的 base）。
		appsRes = await api("/api/apps", {
			method: "POST",
			body: { name: "代理应用", url: `http://127.0.0.1:${upstreamPort}`, proxy: true },
		});
		assert.equal(appsRes.status, 201, `代理应用应能创建：${JSON.stringify(appsRes.data)}`);
		const proxyId = appsRes.data.app.id;
		assert.equal(appsRes.data.app.proxy, true);

		const noSlashApp = await fetch(`http://127.0.0.1:${managerPort}/a/${proxyId}`, {
			redirect: "manual",
			signal: AbortSignal.timeout(5000),
		});
		assert.equal(noSlashApp.status, 302, "缺结尾斜杠应 302");
		assert.equal(noSlashApp.headers.get("location"), `/a/${proxyId}/`);

		const proxied = await fetch(`http://127.0.0.1:${managerPort}/a/${proxyId}/hello?x=1`, {
			signal: AbortSignal.timeout(5000),
		});
		assert.equal(proxied.status, 200, "经 /a/<id>/ 代理应能访问上游");
		const proxiedBody = await proxied.json();
		assert.equal(proxiedBody.url, `/a/${proxyId}/hello?x=1`, "代理应原样转发路径与查询串");
		assert.equal(proxiedBody.host, `127.0.0.1:${upstreamPort}`, "Host 应指向上游");

		const notProxied = await fetch(`http://127.0.0.1:${managerPort}/a/${appId}/`, {
			signal: AbortSignal.timeout(5000),
		});
		assert.equal(notProxied.status, 404, "没开启代理的应用不应走 /a/");

		appsRes = await api("/api/apps", { method: "POST", body: { name: "坏代理", url: "/local/", proxy: true } });
		assert.equal(appsRes.status, 400, "代理应用必须是 http(s) 地址");

		assert.equal((await api(`/api/apps/${proxyId}`, { method: "DELETE" })).status, 200);

		appsRes = await api(`/api/apps/${appId}`, { method: "DELETE" });
		assert.equal(appsRes.status, 200);
		appsRes = await api("/api/apps");
		assert.deepEqual(appsRes.data.apps, [], "删除后列表应为空");
		console.log("✓ 门户应用        /api/apps 增删改查、URL 校验与 id 冲突");

		// ---------------------------------------------------------- 校验
		let res = await api("/api/instances", {
			method: "POST",
			body: { name: "bad", cwd: path.join(root, "missing"), host: "127.0.0.1", port: instancePort },
		});
		assert.equal(res.status, 400, `不存在的 cwd 应 400：${JSON.stringify(res.data)}`);
		assert.match(res.data.error, /工作目录/);

		res = await api("/api/instances", {
			method: "POST",
			body: { name: "bad", cwd: projectA, host: "127.0.0.1", port: 70000 },
		});
		assert.equal(res.status, 400, "端口越界应 400");

		res = await api("/api/instances", {
			method: "POST",
			body: { name: "主项目", cwd: projectA, host: "127.0.0.1", port: instancePort },
		});
		assert.equal(res.status, 201, `创建应 201：${JSON.stringify(res.data)}`);
		const id = res.data.instance.id;
		assert.match(id, /^[a-z0-9-]+$/);
		assert.equal(res.data.instance.runtime.state, "stopped");
		assert.equal(res.data.instance.desired, "stopped");

		res = await api("/api/instances", {
			method: "POST",
			body: { name: "重复端口", cwd: projectB, host: "127.0.0.1", port: instancePort },
		});
		assert.equal(res.status, 409, "重复端口应 409");
		assert.match(res.data.error, /端口/);
		console.log("✓ 创建 / 校验     cwd 必须存在，端口合法且不重复");

		// ---------------------------------------------------------- 启动 + 体检
		res = await api(`/api/instances/${id}/start`, { method: "POST" });
		assert.equal(res.status, 200, `启动应 200：${JSON.stringify(res.data)}`);
		let item = await waitInstance(
			api,
			id,
			(entry) => entry.runtime.state === "running" && entry.runtime.healthy,
			"instance healthy",
		);
		assert.ok(item.runtime.pid, "应记录 pid");
		assert.equal(item.runtime.adopted, false);
		instancePids.add(item.runtime.pid);

		const direct = await fetch(`http://127.0.0.1:${instancePort}/api/info`, { signal: AbortSignal.timeout(3000) });
		const directInfo = await direct.json();
		assert.equal(directInfo.cwd, projectA, "实例的工作目录应与配置一致");
		console.log("✓ 启动 / 体检     状态 running + healthy，/api/info 的 cwd 正确");

		// ---------------------------------------------------------- 端口 80 统一入口（反向代理）
		const proxyBase = `http://127.0.0.1:${managerPort}/i/${id}`;
		const proxiedInfo = await fetch(`${proxyBase}/api/info`, { signal: AbortSignal.timeout(5000) });
		assert.equal(proxiedInfo.status, 200, "经管理器代理应能访问实例 API");
		assert.equal((await proxiedInfo.json()).cwd, projectA);
		const proxiedPage = await fetch(`${proxyBase}/`, { signal: AbortSignal.timeout(5000) });
		assert.equal(proxiedPage.status, 200);
		const pageHtml = await proxiedPage.text();
		assert.match(pageHtml, /href="\.\/styles\.css"/, "页面资源应是相对路径，才能在 /i/<id>/ 下工作");
		assert.match(pageHtml, /src="\.\/app\.js"/);
		const proxiedAsset = await fetch(`${proxyBase}/styles.css`, { signal: AbortSignal.timeout(5000) });
		assert.equal(proxiedAsset.status, 200, "经代理应能取到静态资源");
		const noSlash = await fetch(proxyBase, { redirect: "manual", signal: AbortSignal.timeout(5000) });
		assert.equal(noSlash.status, 302, "没有结尾斜杠时应重定向");
		assert.equal(noSlash.headers.get("location"), `/i/${id}/`);
		const unknownProxy = await fetch(`http://127.0.0.1:${managerPort}/i/no-such-instance/api/info`, {
			signal: AbortSignal.timeout(5000),
		});
		assert.equal(unknownProxy.status, 404);
		console.log("✓ 反向代理         /i/<id>/ 可访问页面、静态资源和 API，缺斜杠会重定向");

		// ---------------------------------------------------------- 改 cwd
		res = await api(`/api/instances/${id}`, { method: "PATCH", body: { cwd: projectB } });
		assert.equal(res.status, 200);
		assert.equal(res.data.instance.cwd, projectB);
		assert.equal(res.data.instance.runtime.needsRestart, true, "运行中改 cwd 应提示需要重启");
		assert.equal(res.data.instance.runtime.pid, item.runtime.pid, "未重启前进程不应变化");

		res = await api(`/api/instances/${id}`, {
			method: "PATCH",
			body: { port: instancePort },
		});
		assert.equal(res.status, 200, "和自己相同的端口不算冲突");

		res = await api(`/api/instances/${id}/restart`, { method: "POST" });
		assert.equal(res.status, 200, `重启应 200：${JSON.stringify(res.data)}`);
		item = await waitInstance(api, id, (entry) => entry.runtime.state === "running" && entry.runtime.healthy, "restarted healthy");
		instancePids.add(item.runtime.pid);
		assert.equal(item.runtime.needsRestart, false, "重启后不再提示");
		assert.equal(item.cwd, projectB);

		const afterRestart = await (await fetch(`http://127.0.0.1:${instancePort}/api/info`, { signal: AbortSignal.timeout(3000) })).json();
		assert.equal(afterRestart.cwd, projectB, "重启后实例应在新工作目录");
		console.log("✓ 工作目录        运行中改 cwd 标记 needsRestart，重启后生效");

		// ---------------------------------------------------------- 日志
		res = await api(`/api/instances/${id}/logs?lines=80`);
		assert.equal(res.status, 200);
		assert.match(res.data.text, /pi-web listening/);
		assert.match(res.data.text, new RegExp(projectB.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		console.log("✓ 日志            能读到实例自己的日志尾部");

		// ---------------------------------------------------------- 自动重拉
		const oldPid = item.runtime.pid;
		process.kill(oldPid, "SIGKILL");
		item = await waitInstance(
			api,
			id,
			(entry) => entry.runtime.state === "running" && entry.runtime.pid && entry.runtime.pid !== oldPid,
			"auto restart",
		);
		instancePids.add(item.runtime.pid);
		assert.ok(item.runtime.restartCount >= 1, "应记录重启次数");
		console.log("✓ 自动重拉        实例被 SIGKILL 后按退避重新启动");

		// ---------------------------------------------------------- 管理器接管
		const survivorPid = item.runtime.pid;
		await killManager(manager);
		await delay(300);
		const stillThere = await (await fetch(`http://127.0.0.1:${instancePort}/api/info`, { signal: AbortSignal.timeout(3000) })).json();
		assert.equal(stillThere.cwd, projectB, "管理器死掉后实例应继续运行");

		manager = startManager({ port: managerPort, stateDir: path.join(root, "state-a") });
		api = apiFactory(managerPort);
		await waitServer(managerPort);
		item = await waitInstance(
			api,
			id,
			(entry) => entry.runtime.state === "running" && entry.runtime.pid === survivorPid && entry.runtime.adopted,
			"adopt survivor",
		);
		assert.equal(item.runtime.adopted, true, "新管理器应标记接管而不是重新拉起");
		console.log("✓ 管理器重启      实例不受影响，新管理器通过 runtime 文件接管旧进程");

		// ---------------------------------------------------------- 删除
		res = await api(`/api/instances/${id}`, { method: "DELETE" });
		assert.equal(res.status, 409, "运行中直接删除应 409");

		res = await api(`/api/instances/${id}?force=1`, { method: "DELETE" });
		assert.equal(res.status, 200, `force 删除应 200：${JSON.stringify(res.data)}`);
		instancePids.delete(survivorPid);
		await waitFor(async () => {
			try {
				await fetch(`http://127.0.0.1:${instancePort}/api/info`, { signal: AbortSignal.timeout(500) });
				return false;
			} catch {
				return true;
			}
		}, { timeout: 10000, label: "instance port closed" });

		res = await api(`/api/instances/${id}`);
		assert.equal(res.status, 404, "删除后实例应 404");
		console.log("✓ 停止 / 删除     运行中拒绝删除，force 先停进程再移除");

		// ---------------------------------------------------------- 迁移已有实例
		// 手动跑一个 pi-web（没有 runtime 文件），再按相同 cwd + 端口建记录并点启动：
		// 管理器应通过端口 + /api/info 找到它并接管，而不是报端口被占用。
		const raw = track(
			spawn(process.execPath, [path.join(projectRoot, "server.js"), "--host", "127.0.0.1", "--port", String(instancePort), "--cwd", projectA], {
				cwd: projectRoot,
				env: baseEnv(path.join(root, "state-raw")),
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
		raw.output = "";
		raw.stdout.on("data", (chunk) => {
			raw.output += chunk;
		});
		raw.stderr.on("data", (chunk) => {
			raw.output += chunk;
		});
		await waitFor(async () => {
			try {
				const res = await fetch(`http://127.0.0.1:${instancePort}/api/info`, { signal: AbortSignal.timeout(800) });
				return res.ok;
			} catch {
				return false;
			}
		}, { label: "raw pi-web started" });

		res = await api("/api/instances", {
			method: "POST",
			body: { name: "迁移过来的实例", cwd: projectA, host: "127.0.0.1", port: instancePort },
		});
		assert.equal(res.status, 201, `创建迁移记录应 201：${JSON.stringify(res.data)}`);
		const migratedId = res.data.instance.id;
		res = await api(`/api/instances/${migratedId}/start`, { method: "POST" });
		assert.equal(res.status, 200, `接管已有实例应 200：${JSON.stringify(res.data)}`);
		item = await waitInstance(api, migratedId, (entry) => entry.runtime.state === "running" && entry.runtime.adopted, "adopt raw instance");
		assert.equal(item.runtime.pid, raw.pid, "应接管手动启动的进程，不另起一个");
		instancePids.add(item.runtime.pid);
		console.log("✓ 迁移已有实例     按相同 cwd / 端口接管手动启动的 pi-web");

		res = await api(`/api/instances/${migratedId}?force=1`, { method: "DELETE" });
		assert.equal(res.status, 200);
		instancePids.delete(item.runtime.pid);
		await waitFor(() => !raw.output.includes("listening") || raw.exitCode !== null || raw.signalCode !== null, {
			timeout: 10000,
			label: "raw instance stopped",
		});

		// ---------------------------------------------------------- 登录
		const authPort = await freePort();
		const authPassword = "test-password-123";
		const authHash = hashPassword(authPassword);
		const authManager = startManager({
			port: authPort,
			stateDir: path.join(root, "state-auth"),
			username: "admin",
			passwordHash: authHash,
		});
		try {
			let statusRes = await waitServer(authPort);
			assert.equal(statusRes.authRequired, true, "配置密码后应启用登录");
			assert.equal(statusRes.authenticated, false);
			assert.equal(statusRes.username, null);

			const anon = apiFactory(authPort);
			const anonymousInfo = await anon("/api/info");
			assert.equal(anonymousInfo.status, 401, "未登录访问 /api/info 应 401");
			assert.equal(anonymousInfo.data.authRequired, true);
			const anonymousDirs = await anon("/api/fs/dirs?path=/tmp");
			assert.equal(anonymousDirs.status, 401, "未登录不允许浏览目录");
			const gatePage = await fetch(`http://127.0.0.1:${authPort}/`, { signal: AbortSignal.timeout(3000) });
			assert.equal(gatePage.status, 200, "静态页面不鉴权，否则无法显示登录框");

			const anonProxyPage = await fetch(`http://127.0.0.1:${authPort}/i/any/`, {
				headers: { accept: "text/html" },
				redirect: "manual",
				signal: AbortSignal.timeout(3000),
			});
			assert.equal(anonProxyPage.status, 302, "未登录访问实例页面应跳登录");
			assert.match(anonProxyPage.headers.get("location") || "", /^\/\?next=/);
			const anonProxyApi = await fetch(`http://127.0.0.1:${authPort}/i/any/api/info`, {
				redirect: "manual",
				signal: AbortSignal.timeout(3000),
			});
			assert.equal(anonProxyApi.status, 401, "未登录访问实例 API 应 401");

			const wrong = await login(authPort, "admin", "wrong-password");
			assert.equal(wrong.status, 401, "错误密码应 401");
			assert.equal(wrong.cookie, "", "失败不应下发会话");

			const good = await login(authPort, "admin", authPassword);
			assert.equal(good.status, 200, `正确密码应 200：${JSON.stringify(good.data)}`);
			assert.equal(good.data.username, "admin");
			assert.match(good.cookie, /^piweb_manager_session=/, "应下发会话 Cookie");
			assert.match(good.setCookie, /HttpOnly/i);
			assert.match(good.setCookie, /SameSite=Lax/i);

			const authedApi = apiFactory(authPort, good.cookie);
			const authedInfo = await authedApi("/api/info");
			assert.equal(authedInfo.status, 200, "带会话 Cookie 应能访问 API");
			assert.equal(authedInfo.data.authRequired, true);
			const authedList = await authedApi("/api/instances");
			assert.equal(authedList.status, 200);

			const logout = await authedApi("/api/auth/logout", { method: "POST" });
			assert.equal(logout.status, 200);
			assert.match(logout.setCookie, /Max-Age=0/);
			const afterLogout = await authedApi("/api/info");
			assert.equal(afterLogout.status, 401, "退出后旧 Cookie 应立即失效");
			console.log("✓ 登录              未登录 401、错误密码拒绝、Cookie 可访问、退出后失效");

			// 连续失败触发限流（同一 IP）
			for (let i = 0; i < 8; i++) await login(authPort, "admin", `wrong-${i}`);
			const blocked = await login(authPort, "admin", authPassword);
			assert.equal(blocked.status, 429, "连续输错后应被限流");
			assert.ok(blocked.data.error);
			console.log("✓ 登录限流          连续失败后返回 429");
		} finally {
			await killManager(authManager);
		}

		// ---------------------------------------------------------- 非回环绑定
		const refusePort = await freePort();
		const exitCode = await new Promise((resolve) => {
			const env = baseEnv(path.join(root, "state-refuse"), { PI_WEB_MANAGER_PORT: String(refusePort) });
			const child = spawn(process.execPath, [managerScript, "--host", "0.0.0.0"], {
				cwd: projectRoot,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let out = "";
			child.stdout.on("data", (chunk) => {
				out += chunk;
			});
			child.stderr.on("data", (chunk) => {
				out += chunk;
			});
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolve({ code: null, out });
			}, 4000);
			child.once("exit", (code) => {
				clearTimeout(timer);
				resolve({ code, out });
			});
		});
		assert.equal(exitCode.code, 1, "非回环地址没有密码应拒绝启动");
		assert.match(exitCode.out, /without a login password/);
		console.log("✓ 安全默认        非回环地址没有登录密码时拒绝启动");

		// 有登录密码后，非回环地址应能正常启动。
		const publicPort = await freePort();
		const publicManager = startManager({
			port: publicPort,
			stateDir: path.join(root, "state-public"),
			username: "admin",
			password: "public-test-password",
			extraEnv: { PI_WEB_MANAGER_HOST: "0.0.0.0" },
		});
		try {
			const publicStatus = await waitServer(publicPort);
			assert.equal(publicStatus.authRequired, true);
			const publicLogin = await login(publicPort, "admin", "public-test-password");
			assert.equal(publicLogin.status, 200, "绑定非回环地址时应能登录");
			const publicApi = apiFactory(publicPort, publicLogin.cookie);
			assert.equal((await publicApi("/api/info")).status, 200);
			console.log("✓ 网络访问          有登录密码时允许绑定 0.0.0.0");
		} finally {
			await killManager(publicManager);
		}
	} catch (err) {
		if (manager?.output) {
			console.error("\n--- manager output ---\n" + manager.output.split("\n").slice(-40).join("\n"));
		}
		throw err;
	} finally {
		await cleanupInstances(api);
		await killManager(manager);
		upstream.close();
		for (const child of children) {
			try {
				child.kill("SIGKILL");
			} catch {
				/* ignore */
			}
		}
		await rm(root, { recursive: true, force: true });
	}
}

main().then(
	() => {
		console.log("manager tests passed");
	},
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
