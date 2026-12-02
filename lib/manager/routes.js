/**
 * 管理器 HTTP API + 静态控制台。
 *
 * 登录：设置 PI_WEB_MANAGER_PASSWORD（或 PASSWORD_HASH）后，除
 *   GET  /api/auth/status
 *   POST /api/auth/login
 *   POST /api/auth/logout
 * 之外的 /api/* 都要求有效会话 Cookie。
 * 静态页面本身不鉴权（否则连登录框都打不开）。
 */

import fs from "node:fs";
import {
	AUTH_ENABLED,
	HOST,
	MAX_BODY_BYTES,
	PIWEB_DIR,
	PORT,
	PORTAL_TITLE,
	STATE_DIR,
	WEB_DIR,
} from "./config.js";
import {
	authStatus,
	checkCredentials,
	clearSessionCookie,
	clientIp,
	createSession,
	currentSession,
	destroySession,
	isSecureRequest,
	loginBlocked,
	noteLoginFailure,
	noteLoginSuccess,
	sessionCookie,
} from "./auth.js";
import { log } from "../log.js";
import { readBody, sendJson, serveStaticFrom } from "../http.js";
import { listDirectories } from "./fs-browse.js";
import { proxyInstance, proxyApp, page, wantsHtml } from "./proxy.js";

const startedAt = Date.now();
const VERSION = (() => {
	try {
		const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
		return pkg.version || "0.0.0";
	} catch {
		return "0.0.0";
	}
})();

async function readJson(req) {
	let raw;
	try {
		raw = await readBody(req, MAX_BODY_BYTES);
	} catch (err) {
		err.status = 413;
		throw err;
	}
	if (!raw.trim()) return {};
	let body;
	try {
		body = JSON.parse(raw);
	} catch {
		const err = new Error("请求体不是合法的 JSON");
		err.status = 400;
		throw err;
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		const err = new Error("请求体必须是 JSON 对象");
		err.status = 400;
		throw err;
	}
	return body;
}

function managerInfo(supervisor, appStore) {
	const instances = supervisor.list();
	return {
		product: "pi-web-manager",
		title: PORTAL_TITLE,
		version: VERSION,
		host: HOST,
		port: PORT,
		startedAt,
		uptimeMs: Date.now() - startedAt,
		piwebDir: PIWEB_DIR,
		stateDir: STATE_DIR,
		authRequired: AUTH_ENABLED,
		instanceCount: instances.length,
		runningCount: instances.filter((item) => item.runtime.pid).length,
		appCount: appStore.list().length,
	};
}

async function handleLogin(req, res) {
	if (!AUTH_ENABLED) {
		sendJson(res, 400, { error: "没有配置登录凭据，无需登录" });
		return;
	}
	const ip = clientIp(req);
	const blocked = loginBlocked(ip);
	if (blocked.blocked) {
		sendJson(
			res,
			429,
			{ error: `登录失败次数过多，请 ${blocked.retryAfterSeconds} 秒后再试` },
			{ "retry-after": String(blocked.retryAfterSeconds) },
		);
		return;
	}
	const body = await readJson(req);
	const username = typeof body.username === "string" ? body.username : "";
	const password = typeof body.password === "string" ? body.password : "";
	if (!username || !password || !checkCredentials(username, password)) {
		noteLoginFailure(ip);
		log(`login failed from ${ip} (user ${JSON.stringify(username.slice(0, 64))})`);
		sendJson(res, 401, { error: "用户名或密码不正确" });
		return;
	}
	noteLoginSuccess(ip);
	destroySession(req);
	const token = createSession(username.trim());
	log(`login ok from ${ip} (user ${JSON.stringify(username.trim().slice(0, 64))})`);
	sendJson(
		res,
		200,
		{ ok: true, username: username.trim() },
		{ "set-cookie": sessionCookie(token, { secure: isSecureRequest(req) }) },
	);
}

function handleLogout(req, res) {
	destroySession(req);
	sendJson(res, 200, { ok: true }, { "set-cookie": clearSessionCookie() });
}

function wantsDocument(req) {
	return String(req.headers.accept || "").includes("text/html");
}

function redirectToLogin(req, res, pathname, search) {
	if (req.method === "GET" && wantsDocument(req)) {
		const next = encodeURIComponent(`${pathname}${search}`);
		res.writeHead(302, { location: `/?next=${next}`, "cache-control": "no-store" });
		res.end();
		return;
	}
	sendJson(res, 401, { error: "需要登录", authRequired: true });
}

export function createHandler(supervisor, appStore) {
	return async function handleRequest(req, res) {
		const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
		const { pathname } = url;
		try {
			if (pathname.startsWith("/api/")) {
				if (req.method === "GET" && pathname === "/api/auth/status") {
					sendJson(res, 200, authStatus(req));
					return;
				}
				if (req.method === "POST" && pathname === "/api/auth/login") {
					await handleLogin(req, res);
					return;
				}
				if (req.method === "POST" && pathname === "/api/auth/logout") {
					handleLogout(req, res);
					return;
				}
				if (AUTH_ENABLED && !currentSession(req)) {
					sendJson(res, 401, { error: "需要登录", authRequired: true });
					return;
				}
				await handleApi(req, res, url, supervisor, appStore);
				return;
			}
			const proxyMatch = /^\/i\/([^/]+)(\/.*)?$/.exec(pathname);
			if (proxyMatch) {
				if (AUTH_ENABLED && !currentSession(req)) {
					redirectToLogin(req, res, pathname, url.search);
					return;
				}
				const id = decodeURIComponent(proxyMatch[1]);
				const rest = proxyMatch[2] || "";
				if (!rest) {
					// 子路径必须以 / 结尾，页面里的相对资源 / API 前缀才对得上。
					res.writeHead(302, { location: `/i/${encodeURIComponent(id)}/${url.search}`, "cache-control": "no-store" });
					res.end();
					return;
				}
				proxyInstance(req, res, { id, rest, search: url.search, supervisor });
				return;
			}
			const appProxyMatch = /^\/a\/([^/]+)(\/.*)?$/.exec(pathname);
			if (appProxyMatch) {
				if (AUTH_ENABLED && !currentSession(req)) {
					redirectToLogin(req, res, pathname, url.search);
					return;
				}
				const id = decodeURIComponent(appProxyMatch[1]);
				const rest = appProxyMatch[2] || "";
				let app = null;
				try {
					app = appStore.get(id);
				} catch {
					/* 下面统一返回 404 */
				}
				if (!app) {
					const message = `应用 ${id} 不存在`;
					if (wantsHtml(req, rest)) page(res, 404, "应用不存在", message);
					else sendJson(res, 404, { error: message });
					return;
				}
				if (!app.proxy) {
					const message = `应用「${app.name}」没有开启门户反向代理`;
					if (wantsHtml(req, rest)) page(res, 404, "未开启代理", message);
					else sendJson(res, 404, { error: message });
					return;
				}
				if (!rest) {
					// 应用自己的 base 也要带结尾斜杠。
					res.writeHead(302, { location: `/a/${encodeURIComponent(id)}/${url.search}`, "cache-control": "no-store" });
					res.end();
					return;
				}
				proxyApp(req, res, { app });
				return;
			}
			if (req.method === "GET") {
				await serveStaticFrom(res, pathname, WEB_DIR);
				return;
			}
			sendJson(res, 405, { error: "method not allowed" });
		} catch (err) {
			const status = Number.isInteger(err.status) ? err.status : 500;
			if (status >= 500) log(`request error ${req.method} ${pathname}: ${err.stack || err.message}`);
			if (!res.headersSent) sendJson(res, status, { error: err.message });
			else res.end();
		}
	};
}

async function handleApi(req, res, url, supervisor, appStore) {
	const { pathname } = url;
	const segments = pathname.split("/").filter(Boolean); // ["api", ...]

	if (req.method === "GET" && pathname === "/api/info") {
		sendJson(res, 200, managerInfo(supervisor, appStore));
		return;
	}
	if (req.method === "GET" && pathname === "/api/instances") {
		sendJson(res, 200, { manager: managerInfo(supervisor, appStore), instances: supervisor.list() });
		return;
	}
	if (req.method === "GET" && pathname === "/api/apps") {
		sendJson(res, 200, { apps: appStore.list() });
		return;
	}
	if (req.method === "POST" && pathname === "/api/apps") {
		const body = await readJson(req);
		sendJson(res, 201, { app: await appStore.create(body) });
		return;
	}
	if (req.method === "GET" && pathname === "/api/fs/dirs") {
		// 控制台「选择工作目录」用的目录浏览：只列子目录名。
		sendJson(res, 200, await listDirectories(url.searchParams.get("path")));
		return;
	}
	if (req.method === "POST" && pathname === "/api/instances") {
		const body = await readJson(req);
		const instance = await supervisor.create(body);
		sendJson(res, 201, { instance });
		return;
	}
	if (req.method === "POST" && pathname === "/api/instances/bulk") {
		const body = await readJson(req);
		const action = body.action;
		if (action === "start") {
			sendJson(res, 200, { results: await supervisor.startAll() });
			return;
		}
		if (action === "stop") {
			sendJson(res, 200, { results: await supervisor.stopAll() });
			return;
		}
		const err = new Error('action 只能是 "start" 或 "stop"');
		err.status = 400;
		throw err;
	}

	if (segments.length >= 3 && segments[0] === "api" && segments[1] === "apps") {
		const id = decodeURIComponent(segments[2]);
		if (segments.length === 3) {
			if (req.method === "GET") {
				sendJson(res, 200, { app: appStore.get(id) });
				return;
			}
			if (req.method === "PATCH" || req.method === "PUT") {
				const body = await readJson(req);
				sendJson(res, 200, { app: await appStore.update(id, body) });
				return;
			}
			if (req.method === "DELETE") {
				sendJson(res, 200, await appStore.remove(id));
				return;
			}
		}
	}

	if (segments.length >= 3 && segments[0] === "api" && segments[1] === "instances") {
		const id = decodeURIComponent(segments[2]);
		if (segments.length === 3) {
			if (req.method === "GET") {
				sendJson(res, 200, { instance: supervisor.get(id) });
				return;
			}
			if (req.method === "PATCH" || req.method === "PUT") {
				const body = await readJson(req);
				const restart = body.restart === true;
				delete body.restart;
				const instance = await supervisor.update(id, body, { restart });
				sendJson(res, 200, { instance });
				return;
			}
			if (req.method === "DELETE") {
				const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
				sendJson(res, 200, await supervisor.remove(id, { force }));
				return;
			}
		}
		if (segments.length === 4 && req.method === "POST" && ["start", "stop", "restart"].includes(segments[3])) {
			const instance = await supervisor[segments[3]](id);
			sendJson(res, 200, { instance });
			return;
		}
		if (segments.length === 4 && segments[3] === "logs" && req.method === "GET") {
			const lines = url.searchParams.get("lines") || 200;
			sendJson(res, 200, await supervisor.logs(id, lines));
			return;
		}
	}

	sendJson(res, 404, { error: "not found" });
}
