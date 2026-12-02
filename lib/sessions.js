/**
 * Session files on disk: listing, summaries and deletion.
 *
 * Sessions are pi's own JSONL files; this module only reads them to build the
 * sidebar and unlinks them when the user deletes a session. Process ownership
 * checks go through the bridge registry.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { SESSIONS_ROOT } from "./config.js";
import { log } from "./log.js";
import { bridges, runningSessions } from "./bridges.js";

export function sessionDirFor(cwd) {
	const encoded = cwd.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-");
	return path.join(SESSIONS_ROOT, `--${encoded}--`);
}

function extractText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

async function readSessionSummary(filePath) {
	const handle = await fs.open(filePath, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		const lines = text.split("\n");
		let header = null;
		let title = "";
		for (const line of lines) {
			if (!line.trim()) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (!header && entry.type === "session") {
				header = entry;
				continue;
			}
			if (!title && entry.type === "message" && entry.message?.role === "user") {
				title = extractText(entry.message.content).replace(/\s+/g, " ").trim().slice(0, 80);
				if (title) break;
			}
		}
		return { header, title };
	} finally {
		await handle.close();
	}
}

// 会话摘要缓存：文件没变就不重复读。会话列表每次切会话/轮询都会刷新，
// 会话多了以后逐个 open+read 能占掉几百毫秒。
const sessionSummaryCache = new Map();

async function readSessionSummaryCached(filePath, stat) {
	const cached = sessionSummaryCache.get(filePath);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.summary;
	const summary = await readSessionSummary(filePath);
	sessionSummaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
	return summary;
}

/** 并发跑一批异步任务，limit 控制同时打开的文件数 */
async function mapLimit(items, limit, fn) {
	const results = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index], index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/**
 * 列出某工作目录的会话文件路径。
 *
 * 默认布局是 `<root>/--encoded-cwd--/*.jsonl`；但当 pi 自己用
 * `PI_CODING_AGENT_SESSION_DIR` / `--session-dir` 指向根目录时，它会把会话
 * 直接平铺在根目录下（不再按 cwd 分子目录）。两种布局都认，否则隔离环境
 * （比如把 PI_WEB_SESSION_DIR 指到临时目录跑测试）会看不到任何会话。
 */
async function listSessionFiles(cwd) {
	const dir = sessionDirFor(cwd);
	const readJsonl = async (from) => {
		try {
			const names = await fs.readdir(from);
			return names.filter((name) => name.endsWith(".jsonl")).map((name) => path.join(from, name));
		} catch {
			return [];
		}
	};
	const nested = (await readJsonl(dir)).map((filePath) => ({ filePath, matchCwd: false }));
	if (path.resolve(dir) === path.resolve(SESSIONS_ROOT)) return nested;
	const flat = (await readJsonl(SESSIONS_ROOT)).map((filePath) => ({ filePath, matchCwd: true }));
	return [...nested, ...flat];
}

export async function listSessions(cwd) {
	const files = await listSessionFiles(cwd);
	const listed = await mapLimit(files, 8, async ({ filePath, matchCwd }) => {
		const name = path.basename(filePath);
		try {
			const stat = await fs.stat(filePath);
			const { header, title } = await readSessionSummaryCached(filePath, stat);
			if (matchCwd && header?.cwd && path.resolve(header.cwd) !== path.resolve(cwd)) return null;
			return {
				path: filePath,
				file: name,
				id: header?.id ?? name,
				cwd: header?.cwd ?? cwd,
				title: title || "（空会话）",
				updatedAt: stat.mtimeMs,
				size: stat.size,
			};
		} catch (err) {
			log(`skip session ${name}: ${err.message}`);
			return null;
		}
	});
	const sessions = listed.filter(Boolean);
	// 删掉已经不存在的文件对应的缓存，避免长期运行时越攒越多
	if (sessionSummaryCache.size > 64) {
		const alive = new Set(sessions.map((session) => session.path));
		for (const key of sessionSummaryCache.keys()) {
			if (key.startsWith(SESSIONS_ROOT + path.sep) && !alive.has(key)) sessionSummaryCache.delete(key);
		}
	}
	sessions.sort((a, b) => b.updatedAt - a.updatedAt);
	return sessions;
}

export function isAllowedSessionPath(target) {
	if (typeof target !== "string" || !target.endsWith(".jsonl")) return false;
	const resolved = path.resolve(target);
	const root = path.resolve(SESSIONS_ROOT) + path.sep;
	return resolved.startsWith(root);
}

/**
 * 删除一个会话文件（调用前先过 isAllowedSessionPath）。
 *
 * - 正在跑 run 的会话不删：pi 进程还在往文件里追加，删了会立刻被重建；
 * - 只是打开着这个会话的空闲 pi 进程先关掉，并断开它们的 SSE，
 *   浏览器会自动重连到一个新进程，不会继续往已删除的文件里写。
 */
export async function deleteSession(target, { keepClientId } = {}) {
	const resolved = path.resolve(target);
	const live = runningSessions().get(resolved);
	if (live) return { status: 409, error: "会话正在运行，请先停止再删除" };

	let detached = 0;
	for (const [clientId, bridge] of bridges) {
		// 发起删除的那个标签页自己不动：前端已经先 new_session 离开了这个文件，
		// 断它的 SSE 会让界面白白抖一下。
		if (clientId === keepClientId) continue;
		if (!bridge.sessionFile || path.resolve(bridge.sessionFile) !== resolved) continue;
		for (const res of bridge.subscribers) {
			try {
				res.end();
			} catch {
				/* subscriber gone */
			}
		}
		bridge.subscribers.clear();
		bridge.stop();
		bridges.delete(clientId);
		detached += 1;
	}

	try {
		await fs.unlink(resolved);
		sessionSummaryCache.delete(resolved);
	} catch (err) {
		if (err.code === "ENOENT") return { status: 404, error: "会话文件不存在（可能已被删除）" };
		return { status: 500, error: err.message };
	}
	return { status: 200, detached };
}
