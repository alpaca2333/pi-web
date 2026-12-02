/**
 * 管理器网页控制台（web-manager/）的 DOM 测试。不需要真实 server / pi。
 *
 * 覆盖：
 *   1. 实例列表渲染：状态、工作目录、监听地址、运行中链接；
 *   2. 停止 / 启动按钮发对应的 POST；
 *   3. 编辑表单预填、提交 PATCH（cwd + restart）；
 *   4. 日志弹窗读取 /api/instances/:id/logs 并显示；
 *   5. 登录门：401 时先显示登录框，输入正确用户名 / 密码后才加载列表；
 *   6. 删除确认后带 force 的 DELETE；
 *   7. 无未捕获的运行时错误。
 *
 * Run: node test/manager-ui.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { loginNextPath } from "../web-manager/nav.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const ORIGIN = "http://127.0.0.1:4500";

// 假的目录树，给「选择工作目录」弹窗用。
const FAKE_DIRS = {
	"/home/me": [
		{ name: "Projects", path: "/home/me/Projects" },
		{ name: "app", path: "/home/me/app" },
	],
	"/home/me/Projects": [
		{ name: "my-app", path: "/home/me/Projects/my-app" },
		{ name: "site", path: "/home/me/Projects/site" },
	],
	"/home/me/Projects/my-app": [],
	"/home/me/Projects/site": [],
	"/home/me/app": [],
	"/home/me/other": [],
};

const errors = [];
process.on("unhandledRejection", (reason) => errors.push(`unhandledRejection: ${reason?.stack || reason}`));
process.on("uncaughtException", (err) => errors.push(`uncaughtException: ${err.stack || err}`));

async function waitFor(fn, { timeout = 4000, interval = 25, label = "condition" } = {}) {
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

function instance(overrides = {}) {
	return {
		id: "main",
		name: "主项目",
		cwd: "/home/me/app",
		host: "127.0.0.1",
		port: 4399,
		piArgs: "",
		autoRestart: true,
		desired: "running",
		runtime: {
			state: "running",
			pid: 12345,
			adopted: false,
			healthy: true,
			url: "http://127.0.0.1:4399",
			uptimeMs: 62000,
			lastError: "",
			needsRestart: false,
			nextRetryAt: null,
			probeError: null,
			logPath: "/tmp/state/logs/main.log",
			...overrides.runtime,
		},
		...overrides,
	};
}

function createBackend({ authRequired = false, username = "admin", password = "good-password" } = {}) {
	const state = {
		authRequired,
		username,
		password,
		authenticated: false,
		instances: [
			instance(),
			instance({
				id: "other",
				name: "另一个",
				cwd: "/home/me/other",
				port: 4400,
				autoRestart: false,
				desired: "stopped",
				runtime: { state: "stopped", pid: null, healthy: false, uptimeMs: 0, url: "http://127.0.0.1:4400" },
			}),
		],
		apps: [
			{
				id: "grafana",
				name: "监控面板",
				url: "https://grafana.example.com/",
				description: "服务器指标",
				icon: "📈",
				tag: "工具",
				newTab: true,
			},
			{
				id: "dojo",
				name: "Dojo",
				url: "http://127.0.0.1:5173/",
				description: "3D 动画沙盒",
				icon: "🥋",
				tag: "引擎",
				proxy: true,
				newTab: true,
			},
		],
		requests: [],
	};
	const manager = {
		product: "pi-web-manager",
		version: "0.1.0",
		host: "127.0.0.1",
		port: 4500,
		stateDir: "/tmp/state",
		authRequired,
	};

	async function fetchFn(input, init = {}) {
		const url = typeof input === "string" ? input : input.url;
		const pathname = url.startsWith(ORIGIN) ? url.slice(ORIGIN.length) : url;
		const method = init.method || "GET";
		const headers = init.headers || {};
		const body = init.body ? JSON.parse(init.body) : undefined;
		state.requests.push({ method, pathname, body });

		const json = (status, value) => ({ status, ok: status >= 200 && status < 300, json: async () => value });
		const authenticated = () => !authRequired || state.authenticated;
		const statusBody = () => ({
			authRequired,
			authenticated: authenticated(),
			username: state.authenticated ? username : null,
		});

		if (pathname === "/api/auth/status") return json(200, statusBody());
		if (pathname === "/api/auth/login" && method === "POST") {
			if (body?.username === username && body?.password === password) {
				state.authenticated = true;
				return json(200, { ok: true, username });
			}
			return json(401, { error: "用户名或密码不正确" });
		}
		if (pathname === "/api/auth/logout" && method === "POST") {
			state.authenticated = false;
			return json(200, { ok: true });
		}
		if (pathname.startsWith("/api/") && !authenticated()) {
			return json(401, { error: "需要登录", authRequired: true });
		}

		if (method === "GET" && pathname === "/api/info") return json(200, manager);
		if (method === "GET" && pathname === "/api/instances") return json(200, { manager, instances: state.instances });
		if (method === "GET" && pathname === "/api/apps") return json(200, { apps: state.apps });
		if (method === "POST" && pathname === "/api/apps") {
			const app = {
				id: `app-${state.apps.length + 1}`,
				icon: "🔗",
				tag: "",
				description: "",
				newTab: true,
				...body,
			};
			state.apps.push(app);
			return json(201, { app });
		}
		const appMatch = /^\/api\/apps\/([^/?]+)$/.exec(pathname);
		if (appMatch) {
			const id = decodeURIComponent(appMatch[1]);
			const index = state.apps.findIndex((item) => item.id === id);
			if (index === -1) return json(404, { error: "not found" });
			if (method === "PATCH") {
				state.apps[index] = { ...state.apps[index], ...body, id };
				return json(200, { app: state.apps[index] });
			}
			if (method === "DELETE") {
				state.apps.splice(index, 1);
				return json(200, { ok: true, id });
			}
		}
		if (method === "GET" && pathname.startsWith("/api/fs/dirs")) {
			const query = new URLSearchParams(pathname.split("?")[1] || "");
			const target = query.get("path") || "/home/me";
			const dirs = FAKE_DIRS[target];
			if (!dirs) return json(404, { error: `目录不存在：${target}` });
			return json(200, {
				path: target,
				parent: target === "/" ? null : path.dirname(target),
				home: "/home/me",
				dirs,
				truncated: false,
			});
		}

		const match = /^\/api\/instances\/([^/?]+)(?:\/(start|stop|restart|logs))?(?:\?.*)?$/.exec(pathname);
		if (match) {
			const id = decodeURIComponent(match[1]);
			const action = match[2];
			const index = state.instances.findIndex((item) => item.id === id);
			if (index === -1) return json(404, { error: "not found" });
			if (action === "logs") return json(200, { path: `/tmp/state/logs/${id}.log`, text: "line one\nline two\n" });
			if (action === "start" || action === "stop" || action === "restart") {
				const running = action !== "stop";
				state.instances[index] = instance({
					...state.instances[index],
					desired: running ? "running" : "stopped",
					runtime: {
						...state.instances[index].runtime,
						state: running ? "running" : "stopped",
						pid: running ? 999 : null,
						healthy: running,
						needsRestart: false,
					},
				});
				return json(200, { instance: state.instances[index] });
			}
			if (method === "PATCH") {
				state.instances[index] = instance({ ...state.instances[index], ...body, runtime: { ...state.instances[index].runtime, needsRestart: false } });
				return json(200, { instance: state.instances[index] });
			}
			if (method === "DELETE") return json(200, { ok: true, id });
		}
		return json(404, { error: "not found" });
	}
	return { state, fetchFn };
}

async function boot({ authRequired = false, username = "admin", password = "good-password", path: docPath = "/" } = {}) {
	const { state, fetchFn } = createBackend({ authRequired, username, password });
	const html = await readFile(path.join(projectRoot, "web-manager", "index.html"), "utf8");
	const dom = new JSDOM(html, { url: `${ORIGIN}${docPath}`, pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.location = window.location;
	globalThis.confirm = () => true;
	globalThis.fetch = fetchFn;

	await import(`${path.join(projectRoot, "web-manager", "app.js")}?v=${Math.random()}`);
	return { window, doc: window.document, state };
}

const click = (window, node) => node.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
const text = (doc, selector) => doc.querySelector(selector)?.textContent?.trim() || "";

async function main() {
	// ---------------------------------------------------------------- 基本交互
	let { window, doc, state } = await boot();
	await waitFor(() => doc.querySelectorAll(".card").length === 2, { label: "cards rendered" });

	assert.match(text(doc, "#manager-meta"), /运行 1\/2/);
	assert.equal(text(doc, ".card .card-title h2"), "主项目");
	assert.equal(text(doc, ".card .state-label"), "运行中");
	assert.match(text(doc, ".card .card-meta"), /\/home\/me\/app/);
	const link = doc.querySelector(".card .card-primary a");
	assert.equal(link?.getAttribute("href"), "/i/main/", "打开链接应走管理器的 /i/<id>/ 反向代理");
	assert.equal(doc.getElementById("empty").classList.contains("hidden"), true);
	assert.ok(
		doc.querySelector('.card[data-id="main"] .card-detail'),
		"默认展开正在运行的实例详情",
	);
	assert.equal(
		doc.querySelector('.card[data-id="other"] .card-detail'),
		null,
		"未选中的实例保持一行，不展开详情",
	);
	console.log("✓ 列表渲染        一级一行 + 选中展开详情，打开链接正确");

	// 渐进披露：点另一行只展开它的详情，原来的收起来
	click(window, doc.querySelector('.card[data-id="other"] .card-head'));
	await waitFor(() => doc.querySelector('.card[data-id="other"] .card-detail'), { label: "select other" });
	assert.equal(doc.querySelector('.card[data-id="main"] .card-detail'), null, "同一时间只展开一个实例");
	click(window, doc.querySelector('.card[data-id="main"] .card-head'));
	await waitFor(() => doc.querySelector('.card[data-id="main"] .card-detail'), { label: "select main again" });
	console.log("✓ 渐进披露        选中谁才展开谁，其它实例保持一行");

	// ---------------------------------------------------------------- 门户页签
	assert.equal(doc.getElementById("view-apps").classList.contains("hidden"), false, "默认应展示应用页签");
	assert.equal(doc.getElementById("view-instances").classList.contains("hidden"), true);
	assert.equal(doc.getElementById("portal-actions").classList.contains("hidden"), false);
	assert.equal(doc.getElementById("instance-actions").classList.contains("hidden"), true);
	await waitFor(() => doc.querySelectorAll(".app-card").length === 2, { label: "portal app cards" });
	assert.equal(
		doc.querySelector('.app-card[data-key^="instance:"]'),
		null,
		"pi-web 实例不应出现在门户应用列表里",
	);
	const externalApp = doc.querySelector('.app-card[data-key="app:grafana"]');
	assert.equal(externalApp.querySelector(".app-open")?.getAttribute("href"), "https://grafana.example.com/");
	assert.match(externalApp.textContent, /监控面板/);
	const proxiedApp = doc.querySelector('.app-card[data-key="app:dojo"]');
	assert.equal(proxiedApp.querySelector(".app-open")?.getAttribute("href"), "/a/dojo/", "开启代理的应用应走 /a/<id>/");
	assert.match(proxiedApp.textContent, /门户代理/);
	console.log("✓ 门户应用        只列已登记的外部应用，不再收纳 pi-web 实例");

	// 页签切换：应用 / pi-web 实例，头部动作跟着变。
	click(window, doc.getElementById("tab-instances"));
	assert.equal(doc.getElementById("view-apps").classList.contains("hidden"), true);
	assert.equal(doc.getElementById("view-instances").classList.contains("hidden"), false);
	assert.equal(doc.getElementById("instance-actions").classList.contains("hidden"), false);
	assert.equal(doc.getElementById("portal-actions").classList.contains("hidden"), true);
	click(window, doc.getElementById("tab-apps"));
	assert.equal(doc.getElementById("view-apps").classList.contains("hidden"), false);
	assert.equal(doc.getElementById("portal-actions").classList.contains("hidden"), false);
	console.log("✓ 页签切换        应用 / pi-web 实例 双向切换，头部动作跟着变");

	// 添加 / 编辑 / 移除外部应用
	click(window, doc.getElementById("new-app"));
	assert.equal(doc.getElementById("app-modal").classList.contains("hidden"), false, "添加应用弹窗应打开");
	doc.getElementById("app-name").value = "文档站";
	doc.getElementById("app-url").value = "/docs/";
	doc.getElementById("app-icon").value = "📚";
	doc.getElementById("app-tag").value = "资料";
	doc.getElementById("app-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
	await waitFor(() => state.requests.some((item) => item.method === "POST" && item.pathname === "/api/apps"), {
		label: "post app",
	});
	await waitFor(() => doc.querySelectorAll(".app-card").length === 3, { label: "app added" });
	assert.equal(doc.getElementById("app-modal").classList.contains("hidden"), true);
	const added = state.apps.find((item) => item.name === "文档站");
	assert.equal(added.url, "/docs/");
	assert.equal(added.tag, "资料");

	click(window, doc.querySelector(`.app-card[data-key="app:${added.id}"] [data-app-act="edit-app"]`));
	doc.getElementById("app-description").value = "团队文档";
	doc.getElementById("app-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
	await waitFor(() => state.requests.some((item) => item.method === "PATCH" && item.pathname === `/api/apps/${added.id}`), {
		label: "patch app",
	});

	click(window, doc.querySelector(`.app-card[data-key="app:${added.id}"] [data-app-act="delete-app"]`));
	await waitFor(() => state.requests.some((item) => item.method === "DELETE" && item.pathname === `/api/apps/${added.id}`), {
		label: "delete app",
	});
	await waitFor(() => doc.querySelectorAll(".app-card").length === 2, { label: "app removed" });
	console.log("✓ 应用 CRUD      添加 / 编辑 / 移除外部应用，POST / PATCH / DELETE 正确");

	// 后面的用例继续在实例页签里操作。
	click(window, doc.getElementById("tab-instances"));

	// 编辑：预填 + PATCH（先做编辑，因为 main 还在运行，重启选项可见）
	click(window, doc.querySelector('.card[data-id="main"] [data-act="edit"]'));
	assert.equal(doc.getElementById("edit-modal").classList.contains("hidden"), false, "编辑弹窗应打开");
	assert.equal(doc.getElementById("field-name").value, "主项目");
	assert.equal(doc.getElementById("field-cwd").value, "/home/me/app");
	assert.equal(doc.getElementById("field-port").value, "4399");

	// 目录选择弹窗：从当前 cwd 进入，上一级 → 再点进去两层 → 选此文件夹
	click(window, doc.getElementById("field-cwd-browse"));
	assert.equal(doc.getElementById("dir-modal").classList.contains("hidden"), false, "目录弹窗应打开");
	await waitFor(() => text(doc, "#dir-current") === "/home/me/app", { label: "dir picker opened at cwd" });
	assert.equal(doc.querySelectorAll("#dir-list .dir-item").length, 0, "空目录应显示提示而不是列表");
	assert.match(text(doc, "#dir-list"), /没有子文件夹/);

	click(window, doc.getElementById("dir-up"));
	await waitFor(() => text(doc, "#dir-current") === "/home/me", { label: "dir picker up" });
	assert.equal(doc.querySelectorAll("#dir-list .dir-item").length, 2);
	assert.match(text(doc, "#dir-quick"), /已填写：\/home\/me\/app/, "应提供跳回已填写路径的快捷入口");

	const dirItem = (target) => [...doc.querySelectorAll("#dir-list .dir-item")].find((node) => node.dataset.path === target);
	click(window, dirItem("/home/me/Projects"));
	await waitFor(() => text(doc, "#dir-current") === "/home/me/Projects", { label: "enter Projects" });
	assert.equal(doc.querySelectorAll("#dir-list .dir-item").length, 2);
	click(window, dirItem("/home/me/Projects/my-app"));
	await waitFor(() => text(doc, "#dir-current") === "/home/me/Projects/my-app", { label: "enter my-app" });

	click(window, doc.getElementById("dir-choose"));
	assert.equal(doc.getElementById("dir-modal").classList.contains("hidden"), true, "选完应关掉目录弹窗");
	assert.equal(doc.getElementById("field-cwd").value, "/home/me/Projects/my-app", "选中的目录应回填到 cwd");
	assert.equal(doc.getElementById("edit-modal").classList.contains("hidden"), false, "编辑弹窗应仍然开着");
	console.log("✓ 目录选择        上一级 / 进入子目录 / 选此文件夹 回填 cwd");

	doc.getElementById("field-restart").checked = true;
	doc.getElementById("edit-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
	await waitFor(() => state.requests.some((item) => item.method === "PATCH" && item.pathname === "/api/instances/main"), {
		label: "patch request",
	});
	const patch = state.requests.find((item) => item.method === "PATCH" && item.pathname === "/api/instances/main");
	assert.equal(patch.body.cwd, "/home/me/Projects/my-app");
	assert.equal(patch.body.restart, true);
	await waitFor(() => doc.getElementById("edit-modal").classList.contains("hidden"), { label: "edit closed" });
	await waitFor(() => doc.querySelector('.card[data-id="main"] .card-meta')?.textContent.includes("/home/me/Projects/my-app"), {
		label: "list reloaded after patch",
	});
	console.log("✓ 编辑表单        预填正确，提交 PATCH 带 cwd + restart");

	// 停止运行中的实例
	const mainCard = doc.querySelector('.card[data-id="main"]');
	click(window, mainCard.querySelector('[data-act="stop"]'));
	await waitFor(() => state.requests.some((item) => item.method === "POST" && item.pathname === "/api/instances/main/stop"), {
		label: "stop request",
	});
	assert.equal(state.instances.find((item) => item.id === "main").runtime.pid, null);
	console.log("✓ 启停按钮        停止发 POST /api/instances/main/stop");

	// 启动停止的实例
	const otherCard = doc.querySelector('.card[data-id="other"]');
	click(window, otherCard.querySelector('[data-act="start"]'));
	await waitFor(() => state.requests.some((item) => item.method === "POST" && item.pathname === "/api/instances/other/start"), {
		label: "start request",
	});
	assert.equal(state.instances.find((item) => item.id === "other").runtime.pid, 999);
	console.log("✓ 启动按钮        启动发 POST /api/instances/other/start");

	// 日志
	click(window, doc.querySelector('.card[data-id="main"] [data-act="logs"]'));
	await waitFor(() => doc.getElementById("log-text").textContent.includes("line two"), { label: "logs loaded" });
	assert.match(doc.getElementById("log-path").textContent, /main\.log/);
	click(window, doc.getElementById("log-close"));
	assert.equal(doc.getElementById("log-modal").classList.contains("hidden"), true);
	console.log("✓ 日志弹窗        读取 logs 并显示，关闭正常");

	// 删除（confirm 已 stub 为 true）
	click(window, doc.querySelector('.card[data-id="main"] [data-act="delete"]'));
	await waitFor(() => state.requests.some((item) => item.method === "DELETE" && item.pathname.startsWith("/api/instances/main?force=1")), {
		label: "delete request",
	});
	console.log("✓ 删除            确认后发 DELETE ...?force=1");
	window.close();

	// ---------------------------------------------------------------- 登录
	({ window, doc, state } = await boot({ authRequired: true, username: "admin", password: "good-password" }));
	await waitFor(() => !doc.getElementById("login-modal").classList.contains("hidden"), { label: "login gate" });
	assert.equal(doc.querySelectorAll(".card").length, 0);
	assert.equal(doc.getElementById("login-error").classList.contains("hidden"), true);
	assert.equal(doc.getElementById("whoami").classList.contains("hidden"), true);
	assert.equal(doc.getElementById("logout").classList.contains("hidden"), true);

	doc.getElementById("login-username").value = "admin";
	doc.getElementById("login-password").value = "wrong-password";
	doc.getElementById("login-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
	await waitFor(() => !doc.getElementById("login-error").classList.contains("hidden"), { label: "wrong password error" });
	assert.match(doc.getElementById("login-error").textContent, /用户名或密码不正确/);
	assert.equal(doc.getElementById("login-modal").classList.contains("hidden"), false);

	doc.getElementById("login-password").value = "good-password";
	doc.getElementById("login-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
	await waitFor(() => doc.querySelectorAll(".card").length === 2, { label: "cards after login" });
	assert.equal(doc.getElementById("login-modal").classList.contains("hidden"), true);
	assert.match(doc.getElementById("whoami").textContent, /admin/);
	assert.equal(doc.getElementById("logout").classList.contains("hidden"), false);

	click(window, doc.getElementById("logout"));
	await waitFor(() => !doc.getElementById("login-modal").classList.contains("hidden"), { label: "login after logout" });
	assert.equal(doc.querySelectorAll(".card").length, 0);
	assert.equal(doc.getElementById("whoami").classList.contains("hidden"), true);
	console.log("✓ 登录              未登录挡在登录框，错误密码报错，登录 / 退出状态同步");
	window.close();

	// 未登录访问 /a/<id>/（门户代理的外部应用）后，登录页要能回到代理路径。
	assert.equal(loginNextPath("?next=%2Fa%2Fdojo%2F"), "/a/dojo/", "/a/<id>/ 应在登录后回跳");
	assert.equal(loginNextPath("?next=%2Fi%2Fmain%2F"), "/i/main/", "/i/<id>/ 仍应回跳");
	assert.equal(loginNextPath("?next=https%3A%2F%2Fevil.example%2F"), "", "外部 URL 不允许");
	assert.equal(loginNextPath("?next=%2F%2Fevil.example%2F"), "", "协议相对地址不允许");
	assert.equal(loginNextPath("?next=javascript%3Aalert(1)"), "", "javascript: 不允许");
	assert.equal(loginNextPath("" ), "");
	console.log("✓ 登录回跳          /i/ 与 /a/ 允许，外部地址一律丢弃");

	assert.deepEqual(errors, [], `不应有未捕获错误：\n${errors.join("\n")}`);
	console.log("manager UI tests passed");
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	console.error(errors.join("\n"));
	process.exit(1);
});
