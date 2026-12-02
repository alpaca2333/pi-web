/**
 * HTTP routing and request handlers.
 *
 * The router is a small ordered table of { method, path, handler }. Handlers
 * translate HTTP into calls on the bridge / session / credential layers; they
 * do not spawn processes or touch files themselves.
 */

import path from "node:path";
import { WORKDIR, PI_BIN, SESSIONS_ROOT, COMMAND_BODY_LIMIT } from "./config.js";
import { log } from "./log.js";
import { ALLOWED_COMMANDS, IMAGE_COMMANDS } from "./protocol.js";
import { normalizeImages } from "./images.js";
import {
	AUTH_FILE,
	PROVIDER_ENV,
	MAX_KEY_LENGTH,
	readAuthFile,
	writeAuthFile,
	providerKeyStatus,
} from "./credentials.js";
import { applyProviderKeys, bridges, getBridge, runningSessions } from "./bridges.js";
import { deleteSession, isAllowedSessionPath, listSessions, sessionDirFor } from "./sessions.js";
import { readBody, sendJson, serveStatic, validClientId } from "./http.js";

const startedAt = Date.now();

// ---------------------------------------------------------------------------
// GET /api/events — SSE stream for one browser client
// ---------------------------------------------------------------------------

function handleEvents(req, res, url) {
	const clientId = url.searchParams.get("client");
	if (!validClientId(clientId)) {
		sendJson(res, 400, { error: "invalid client id" });
		return;
	}
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache, no-transform",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	res.write("retry: 2000\n\n");
	const bridge = getBridge(clientId);
	bridge.subscribe(res);
	// 心跳必须是真事件（注释行 `: ping` 不会触发浏览器 onmessage）：
	// 前端靠它判断事件流是否还活着，且要和 /api/ping 的探测结果配合，
	// 才能区分「进程被冻住」和「只是事件流断了」。
	const heartbeat = setInterval(() => {
		try {
			res.write(`data: ${JSON.stringify({ type: "bridge_ping", ts: Date.now() })}\n\n`);
		} catch {
			/* ignore */
		}
	}, 10000);
	req.on("close", () => {
		clearInterval(heartbeat);
		if (!validClientId(clientId)) return;
		const current = bridges.get(clientId);
		current?.unsubscribe(res);
	});
}

// ---------------------------------------------------------------------------
// /api/ping, /api/info
// ---------------------------------------------------------------------------

function handlePing(req, res, url) {
	const clientId = url.searchParams.get("client");
	const bridge = validClientId(clientId) ? bridges.get(clientId) : null;
	sendJson(res, 200, {
		ok: true,
		ts: Date.now(),
		uptimeMs: Date.now() - startedAt,
		pi: bridge ? (bridge.dead ? "dead" : bridge.proc ? (bridge.running ? "running" : "idle") : "none") : "none",
		lastActivityAgoMs: bridge ? Date.now() - bridge.lastActivity : null,
	});
}

function handleInfo(req, res) {
	sendJson(res, 200, {
		cwd: WORKDIR,
		sessionsRoot: SESSIONS_ROOT,
		sessionDir: sessionDirFor(WORKDIR),
		piBin: PI_BIN,
		uptimeMs: Date.now() - startedAt,
	});
}

// ---------------------------------------------------------------------------
// /api/sessions
// ---------------------------------------------------------------------------

async function handleListSessions(req, res) {
	const sessions = await listSessions(WORKDIR);
	const live = runningSessions();
	const withState = sessions.map((session) => {
		const hit = live.get(path.resolve(session.path));
		if (!hit) return { ...session, running: false };
		return { ...session, running: true, runningClient: hit.clientId, attached: hit.subscribers > 0 };
	});
	sendJson(res, 200, { cwd: WORKDIR, sessions: withState, runningCount: live.size });
}

async function handleDeleteSession(req, res, url) {
	const target = url.searchParams.get("path");
	if (!isAllowedSessionPath(target)) {
		sendJson(res, 400, { error: "session path is outside the sessions directory" });
		return;
	}
	const result = await deleteSession(target, { keepClientId: url.searchParams.get("client") || undefined });
	if (result.error) {
		sendJson(res, result.status, { error: result.error });
		return;
	}
	log(`deleted session ${path.basename(target)} (detached ${result.detached} process(es))`);
	sendJson(res, 200, { ok: true, path: path.resolve(target), detachedClients: result.detached });
}

// ---------------------------------------------------------------------------
// /api/settings/keys
// ---------------------------------------------------------------------------

async function handleGetKeys(req, res) {
	let auth;
	try {
		auth = await readAuthFile();
	} catch (err) {
		sendJson(res, 500, { error: err.message });
		return;
	}
	const providers = {};
	for (const provider of Object.keys(PROVIDER_ENV)) providers[provider] = providerKeyStatus(provider, auth);
	sendJson(res, 200, { authFile: AUTH_FILE, providers });
}

// 保存 / 清空某个供应商的 API Key：空字符串（或只有空白）= 清除。
// 存盘后会把还没归属客户端、也没开过会话的 pi 进程重启，让新 key 立刻生效。
async function handleSetKey(req, res, url) {
	let body;
	try {
		body = JSON.parse((await readBody(req, 16 * 1024)) || "{}");
	} catch (err) {
		sendJson(res, 400, { error: err.message === "request body too large" ? err.message : "invalid JSON body" });
		return;
	}
	const provider = typeof body.provider === "string" ? body.provider : "";
	if (!PROVIDER_ENV[provider]) {
		sendJson(res, 400, { error: `unknown provider: ${provider || "(missing)"}` });
		return;
	}
	if (body.key !== undefined && typeof body.key !== "string") {
		sendJson(res, 400, { error: "key must be a string" });
		return;
	}
	const key = (body.key ?? "").trim();
	if (key.length > MAX_KEY_LENGTH) {
		sendJson(res, 400, { error: `key is too long (max ${MAX_KEY_LENGTH} chars)` });
		return;
	}
	let auth;
	try {
		auth = await readAuthFile();
	} catch (err) {
		// auth.json 坏了就先别动它，否则会把别的 provider 的凭据一起冲掉
		sendJson(res, 500, { error: err.message });
		return;
	}
	if (key) {
		// 保留原来的 env 覆盖字段（有的用户用 {"key":"${VAR}","env":{...}} 的写法）
		const previous = auth[provider];
		auth[provider] = { ...(previous && typeof previous === "object" ? previous : {}), type: "api_key", key };
	} else {
		delete auth[provider];
	}
	try {
		await writeAuthFile(auth);
	} catch (err) {
		sendJson(res, 500, { error: `cannot write ${AUTH_FILE}: ${err.message}` });
		return;
	}
	const restarted = applyProviderKeys(url.searchParams.get("client"));
	const status = providerKeyStatus(provider, auth);
	log(`provider key ${key ? "set" : "cleared"}: ${provider} (source=${status.source || "none"}, ${AUTH_FILE})`);
	sendJson(res, 200, { ok: true, ...restarted, status });
}

// ---------------------------------------------------------------------------
// /api/command
// ---------------------------------------------------------------------------

async function handleCommand(req, res, url) {
	const clientId = url.searchParams.get("client");
	if (!validClientId(clientId)) {
		sendJson(res, 400, { error: "invalid client id" });
		return;
	}
	let body;
	try {
		body = JSON.parse((await readBody(req, COMMAND_BODY_LIMIT)) || "{}");
	} catch (err) {
		sendJson(res, 400, { error: err.message === "request body too large" ? err.message : "invalid JSON body" });
		return;
	}
	const type = body.type;
	if (typeof type !== "string" || !ALLOWED_COMMANDS.has(type)) {
		sendJson(res, 400, { error: `command not allowed: ${String(type)}` });
		return;
	}
	if (body.images !== undefined && !IMAGE_COMMANDS.has(type)) {
		sendJson(res, 400, { error: `images are only supported for ${[...IMAGE_COMMANDS].join(", ")}` });
		return;
	}
	let images;
	if (IMAGE_COMMANDS.has(type)) {
		if ("message" in body && typeof body.message !== "string") {
			sendJson(res, 400, { error: "message must be a string" });
			return;
		}
		try {
			images = normalizeImages(body.images);
		} catch (err) {
			sendJson(res, 400, { error: err.message });
			return;
		}
	}
	if (type === "switch_session" && !isAllowedSessionPath(body.sessionPath)) {
		sendJson(res, 400, { error: "session path is outside the sessions directory" });
		return;
	}
	const { client: _ignored, images: _images, ...rest } = body;
	const command = images ? { ...rest, images } : rest;
	const bridge = getBridge(clientId);
	// 会话切换是「历史看不到」问题的关键路径：请求一到就先记一条，
	// 这样即使 bridge.send 失败（进程退出 / 超时）也能在日志里看到目标会话。
	if (type === "switch_session" || type === "new_session") {
		log(`command ${type} client=${clientId.slice(0, 8)} target=${body.sessionPath || "-"}`);
	}
	let record;
	try {
		record = await bridge.send(command);
	} catch (err) {
		log(`command ${type} client=${clientId.slice(0, 8)} failed: ${err.message}`);
		throw err;
	}
	if (!record.success) {
		log(`command ${type} client=${clientId.slice(0, 8)} rejected: ${record.error || "unknown"}`);
		sendJson(res, 400, { error: record.error || "command failed", command: record.command });
		return;
	}
	// 会话文件可能要到第一次 prompt 才创建：补问一次，好让会话列表能标「运行中」
	if (!bridge.sessionFile && IMAGE_COMMANDS.has(type)) bridge.refreshSessionFile();
	sendJson(res, 200, { data: record.data ?? null });
}

// ---------------------------------------------------------------------------
// /api/ui-response
// ---------------------------------------------------------------------------

async function handleUiResponse(req, res, url) {
	const clientId = url.searchParams.get("client");
	if (!validClientId(clientId)) {
		sendJson(res, 400, { error: "invalid client id" });
		return;
	}
	let body;
	try {
		body = JSON.parse((await readBody(req)) || "{}");
	} catch {
		sendJson(res, 400, { error: "invalid JSON body" });
		return;
	}
	if (typeof body.id !== "string" || body.id.length > 200) {
		sendJson(res, 400, { error: "invalid request id" });
		return;
	}
	const payload = { id: body.id };
	if (typeof body.value === "string") payload.value = body.value;
	if (typeof body.confirmed === "boolean") payload.confirmed = body.confirmed;
	if (body.cancelled === true) payload.cancelled = true;
	getBridge(clientId).respondUi(payload);
	sendJson(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------

const routes = [
	{ method: "GET", path: "/api/events", handler: handleEvents },
	// 链路探针：只回一个极小的 JSON，不碰 pi 进程。前端拿它区分三种故障：
	//   有响应 → 后端活着（事件流断了）；超时 → 进程被 SIGSTOP；拒绝 → 进程已退出。
	{ method: "GET", path: "/api/ping", handler: handlePing },
	{ method: "GET", path: "/api/info", handler: handleInfo },
	{ method: "GET", path: "/api/sessions", handler: handleListSessions },
	{ method: "DELETE", path: "/api/sessions", handler: handleDeleteSession },
	{ method: "GET", path: "/api/settings/keys", handler: handleGetKeys },
	{ method: "POST", path: "/api/settings/keys", handler: handleSetKey },
	{ method: "POST", path: "/api/command", handler: handleCommand },
	{ method: "POST", path: "/api/ui-response", handler: handleUiResponse },
];

export async function handleRequest(req, res) {
	const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
	const { pathname } = url;

	try {
		for (const route of routes) {
			if (req.method !== route.method || pathname !== route.path) continue;
			await route.handler(req, res, url);
			return;
		}
		if (req.method === "GET") {
			await serveStatic(res, pathname);
			return;
		}
		sendJson(res, 405, { error: "method not allowed" });
	} catch (err) {
		log(`request error ${pathname}: ${err.stack || err.message}`);
		if (!res.headersSent) sendJson(res, 500, { error: err.message });
		else res.end();
	}
}

