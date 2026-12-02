/**
 * 管理器登录：用户名 + 密码、scrypt 密码哈希、内存会话、失败限流。
 *
 * 会话故意只存在内存里：管理器重启后所有登录失效，需要重新登录。
 * 这样不用把会话令牌写进磁盘，也不会因为状态目录被看到而泄露登录态。
 */

import crypto from "node:crypto";
import {
	AUTH_SECRET,
	AUTH_SECRET_KIND,
	AUTH_USERNAME_EFFECTIVE,
	AUTH_ENABLED,
	LOGIN_BLOCK_MS,
	LOGIN_MAX_FAILURES,
	LOGIN_WINDOW_MS,
	SESSION_TTL_MS,
} from "./config.js";

export const SESSION_COOKIE = "piweb_manager_session";

const sessions = new Map(); // token -> { username, createdAt, expiresAt }
const failures = new Map(); // ip -> { count, windowStart, blockedUntil }

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

function digest(value) {
	return crypto.createHash("sha256").update(String(value)).digest();
}

function safeEqual(a, b) {
	return crypto.timingSafeEqual(digest(a), digest(b));
}

/** 生成 `scrypt$N$r$p$salt$hash` 格式的密码哈希。 */
export function hashPassword(password) {
	const salt = crypto.randomBytes(16);
	const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, {
		N: SCRYPT_N,
		r: SCRYPT_R,
		p: SCRYPT_P,
		maxmem: 64 * 1024 * 1024,
	});
	return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function verifyHash(password, stored) {
	const parts = stored.split("$");
	if (parts.length !== 6 || parts[0] !== "scrypt") return false;
	const N = Number(parts[1]);
	const r = Number(parts[2]);
	const p = Number(parts[3]);
	const salt = Buffer.from(parts[4], "base64");
	const expected = Buffer.from(parts[5], "base64");
	if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
	if (!salt.length || !expected.length) return false;
	let actual;
	try {
		actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p, maxmem: 64 * 1024 * 1024 });
	} catch {
		return false;
	}
	return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** 校验用户名 / 密码。用户名也走常量时间比较。 */
export function checkCredentials(username, password) {
	if (!AUTH_ENABLED) return false;
	if (typeof username !== "string" || typeof password !== "string") return false;
	if (!safeEqual(username.trim(), AUTH_USERNAME_EFFECTIVE)) return false;
	if (AUTH_SECRET_KIND === "hash") return verifyHash(password, AUTH_SECRET);
	return safeEqual(password, AUTH_SECRET);
}

export function sessionTokenFor(req) {
	const header = req.headers.cookie;
	if (!header) return null;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index === -1) continue;
		if (part.slice(0, index).trim() !== SESSION_COOKIE) continue;
		return part.slice(index + 1).trim() || null;
	}
	return null;
}

export function currentSession(req) {
	if (!AUTH_ENABLED) return { username: AUTH_USERNAME_EFFECTIVE || "anonymous" };
	const token = sessionTokenFor(req);
	if (!token) return null;
	const session = sessions.get(token);
	if (!session) return null;
	if (session.expiresAt <= Date.now()) {
		sessions.delete(token);
		return null;
	}
	return session;
}

export function createSession(username) {
	// 同一账号重新登录时，旧会话全部作废。
	for (const [token, session] of sessions) {
		if (session.username === username) sessions.delete(token);
	}
	const token = crypto.randomBytes(32).toString("base64url");
	sessions.set(token, { username, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
	return token;
}

export function destroySession(req) {
	const token = sessionTokenFor(req);
	if (token) sessions.delete(token);
}

export function sessionCookie(token, { secure = false } = {}) {
	const parts = [
		`${SESSION_COOKIE}=${token}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		`Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
	];
	if (secure) parts.push("Secure");
	return parts.join("; ");
}

export function clearSessionCookie() {
	return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function clientIp(req) {
	return req.socket?.remoteAddress || "unknown";
}

function windowReset(entry, now) {
	if (!entry) return null;
	if (entry.blockedUntil && entry.blockedUntil <= now) return null;
	if (!entry.blockedUntil && entry.windowStart + LOGIN_WINDOW_MS <= now) return null;
	return entry;
}

/** 返回 { blocked, retryAfterSeconds }。 */
export function loginBlocked(ip) {
	const now = Date.now();
	const entry = windowReset(failures.get(ip), now);
	if (!entry) {
		failures.delete(ip);
		return { blocked: false, retryAfterSeconds: 0 };
	}
	if (entry.blockedUntil && entry.blockedUntil > now) {
		return { blocked: true, retryAfterSeconds: Math.ceil((entry.blockedUntil - now) / 1000) };
	}
	return { blocked: false, retryAfterSeconds: 0 };
}

export function noteLoginFailure(ip) {
	const now = Date.now();
	failures.set(ip, { count: 0, windowStart: now, blockedUntil: 0, ...(windowReset(failures.get(ip), now) || {}) });
	const entry = failures.get(ip);
	if (entry.blockedUntil && entry.blockedUntil > now) return;
	entry.count += 1;
	if (entry.count >= LOGIN_MAX_FAILURES) {
		entry.count = 0;
		entry.blockedUntil = now + LOGIN_BLOCK_MS;
	}
}

export function noteLoginSuccess(ip) {
	failures.delete(ip);
}

export function authStatus(req) {
	const session = currentSession(req);
	return {
		authRequired: AUTH_ENABLED,
		authenticated: !AUTH_ENABLED || !!session,
		username: session?.username || null,
	};
}

export function isSecureRequest(req) {
	if (req.socket?.encrypted) return true;
	const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
	return forwarded === "https";
}

// 顺手清理过期会话，避免长时间运行时 Map 无限增长。
setInterval(() => {
	const now = Date.now();
	for (const [token, session] of sessions) {
		if (session.expiresAt <= now) sessions.delete(token);
	}
	for (const [ip, entry] of failures) {
		if (windowReset(entry, now) === null) failures.delete(ip);
	}
}, 60_000).unref();

export { AUTH_ENABLED };
