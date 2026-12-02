/**
 * 反向代理：把管理器当作唯一对外入口。
 *
 *   /i/<实例 id>/...  → 该 pi-web 实例自己的端口（去掉前缀）
 *   /a/<应用 id>/...  → 门户里登记的应用上游（原样转发，应用自己配置同样的 base）
 *
 * pi-web 前端支持“页面在子路径下”的 API 前缀（见 web/app.js 的 BASE_PATH），
 * 所以 /i/ 只做透明转发并去掉前缀。外部应用（Vite 等）用 base 部署在
 * /a/<id>/ 下，转发的路径和管理器收到的路径一致。
 *
 * 只处理 HTTP；没有 WebSocket 升级（Vite 的 HMR 在门户里应关闭）。
 * SSE / 流式响应用 pipe，不会被缓冲。
 */

import http from "node:http";
import https from "node:https";
import { probeHost } from "./config.js";
import { SESSION_COOKIE } from "./auth.js";
import { log } from "../log.js";
import { sendJson } from "../http.js";

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

function escapeHtml(value) {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function wantsHtml(req, pathname) {
	if (pathname.startsWith("/api/")) return false;
	const accept = String(req.headers.accept || "");
	return accept.includes("text/html") || accept === "*/*" || accept === "";
}

function page(res, status, title, body) {
	res.writeHead(status, {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
	});
	res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(
		title,
	)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e0f;color:#eceef1;font:16px/1.6 system-ui,sans-serif}main{max-width:32rem;padding:2rem;text-align:center}p{color:#a4a4a8}a{color:#6aa8ff}</style></head><body><main><h1>${escapeHtml(
		title,
	)}</h1><p>${escapeHtml(body)}</p><p><a href="/">← 返回门户</a></p></main></body></html>`);
}

function notRunning(req, res, instance, rest) {
	const message = `实例「${instance.name}」当前没有运行`;
	if (wantsHtml(req, rest)) page(res, 503, "实例未运行", message);
	else sendJson(res, 503, { error: message });
}

/** 管理器自己的登录 Cookie 不转发给上游应用；应用自己的 Cookie 保留。 */
function stripManagerCookie(headers) {
	const raw = headers.cookie;
	if (!raw) return;
	const kept = String(raw)
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part && !part.startsWith(`${SESSION_COOKIE}=`));
	if (kept.length) headers.cookie = kept.join("; ");
	else delete headers.cookie;
}

function proxyHeaders(req, host, port) {
	const headers = { ...req.headers };
	for (const key of HOP_BY_HOP) delete headers[key];
	stripManagerCookie(headers);
	headers.host = `${host}:${port}`;
	headers["x-forwarded-host"] = req.headers.host || "";
	headers["x-forwarded-proto"] = req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http");
	const ip = req.socket?.remoteAddress;
	if (ip) {
		headers["x-forwarded-for"] = headers["x-forwarded-for"] ? `${headers["x-forwarded-for"]}, ${ip}` : ip;
	}
	return headers;
}

/**
 * 把请求转发给一个 HTTP(S) 上游。
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {{ host: string, port: number, secure?: boolean, path: string, label: string, title: string, message: string }} options
 */
function forward(req, res, { host, port, secure = false, path, label, title, message }) {
	const transport = secure ? https : http;
	const proxyReq = transport.request(
		{
			host,
			port,
			method: req.method,
			path,
			headers: proxyHeaders(req, host, port),
		},
		(proxyRes) => {
			const headers = { ...proxyRes.headers };
			for (const key of HOP_BY_HOP) delete headers[key];
			res.writeHead(proxyRes.statusCode || 502, headers);
			res.flushHeaders?.();
			proxyRes.pipe(res);
			proxyRes.on("error", () => res.destroy());
			proxyRes.on("aborted", () => res.destroy());
		},
	);

	proxyReq.on("error", (err) => {
		log(`[${label}] proxy error: ${err.message}`);
		if (!res.headersSent) {
			const full = `${message}：${err.message}`;
			if (wantsHtml(req, path)) page(res, 502, title, full);
			else sendJson(res, 502, { error: full });
		} else {
			res.destroy();
		}
	});

	req.on("aborted", () => proxyReq.destroy());
	// 客户端关掉页面 / SSE 断开时，把上游连接也释放掉。
	res.on("close", () => {
		if (!res.writableEnded) proxyReq.destroy();
	});
	req.pipe(proxyReq);
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {{ id: string, rest: string, search: string, supervisor: import("./supervisor.js").Supervisor }} options
 */
export function proxyInstance(req, res, { id, rest, search, supervisor }) {
	let instance;
	try {
		instance = supervisor.get(id);
	} catch {
		const message = `实例 ${id} 不存在`;
		if (wantsHtml(req, rest)) page(res, 404, "实例不存在", message);
		else sendJson(res, 404, { error: message });
		return;
	}
	if (!instance.runtime?.pid) {
		notRunning(req, res, instance, rest);
		return;
	}

	const host = probeHost(instance.host);
	forward(req, res, {
		host,
		port: instance.port,
		path: `${rest}${search}`,
		label: id,
		title: "实例连接失败",
		message: `无法连接实例「${instance.name}」的 ${instance.host}:${instance.port}`,
	});
}

/**
 * 转发门户里登记的外部应用。上游地址只取 origin：路径和管理器收到的路径一致，
 * 所以应用需要把自己配置在同样的 base 下（例如 Vite 的 base=/a/dojo/）。
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {{ app: { id: string, name: string, url: string } }} options
 */
export function proxyApp(req, res, { app }) {
	let target;
	try {
		target = new URL(app.url);
	} catch {
		sendJson(res, 502, { error: `应用「${app.name}」的上游地址无效` });
		return;
	}
	const secure = target.protocol === "https:";
	const port = Number(target.port) || (secure ? 443 : 80);
	forward(req, res, {
		host: target.hostname,
		port,
		secure,
		path: req.url || "/",
		label: `app:${app.id}`,
		title: "应用连接失败",
		message: `无法连接应用「${app.name}」的 ${target.hostname}:${port}`,
	});
}

export { page, wantsHtml };
