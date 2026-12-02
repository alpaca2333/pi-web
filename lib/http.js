/**
 * Small HTTP helpers shared by the route handlers.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { WEB_DIR } from "./config.js";

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".json": "application/json; charset=utf-8",
	".ico": "image/x-icon",
};

export function sendJson(res, status, value, headers = {}) {
	const body = JSON.stringify(value);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		...headers,
	});
	res.end(body);
}

export function readBody(req, limit = 2 * 1024 * 1024) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

export async function serveStatic(res, pathname) {
	return serveStaticFrom(res, pathname, WEB_DIR);
}

/** 和 serveStatic 一样，但允许指定根目录（管理器的 web-manager/ 用它）。 */
export async function serveStaticFrom(res, pathname, baseDir) {
	let relative;
	try {
		relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
	} catch {
		sendJson(res, 400, { error: "bad path" });
		return;
	}
	const resolved = path.resolve(baseDir, relative);
	if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
		sendJson(res, 403, { error: "forbidden" });
		return;
	}
	let data;
	try {
		data = await fs.readFile(resolved);
	} catch {
		sendJson(res, 404, { error: "not found" });
		return;
	}
	res.writeHead(200, {
		"content-type": MIME[path.extname(resolved)] || "application/octet-stream",
		"cache-control": "no-cache",
	});
	res.end(data);
}

export function validClientId(value) {
	return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}
