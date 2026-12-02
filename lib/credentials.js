/**
 * Provider credentials stored in pi's own auth.json.
 *
 * 直接写进 pi 自己的凭据文件 auth.json（和终端里的 pi 共用），而不是靠环境变量：
 * pi 的凭据解析是「auth.json 里有这条凭据就只用它，环境变量只在这条不存在时才看」，
 * 所以只注入 DEEPSEEK_API_KEY 会被用户以前 `pi auth login` 存下的 key 盖掉。
 * 写成 {"type":"api_key","key":"..."} 和 pi 自己保存的格式一致，pi 和 pi-web 都认。
 * 文件权限保持 0600，其它 provider 的凭据原样保留。
 */

import fs from "node:fs/promises";
import path from "node:path";
import { AUTH_FILE } from "./config.js";

export { AUTH_FILE };
import { log } from "./log.js";

// 只认这些供应商：键名是设置面板里的 provider，值是 pi 认的环境变量名（用于状态提示）
export const PROVIDER_ENV = {
	deepseek: "DEEPSEEK_API_KEY",
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	gemini: "GEMINI_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
};

export const MAX_KEY_LENGTH = 4096;

/** 读 auth.json；文件不存在 = 空对象，内容坏了就抛错（别把别人的凭据覆盖掉） */
export async function readAuthFile() {
	let raw;
	try {
		raw = await fs.readFile(AUTH_FILE, "utf8");
	} catch (err) {
		if (err.code === "ENOENT") return {};
		throw new Error(`cannot read ${AUTH_FILE}: ${err.message}`);
	}
	if (!raw.trim()) return {};
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`auth.json is not valid JSON (${err.message})`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("auth.json is not a JSON object");
	}
	return parsed;
}

/** 原子写回 auth.json：临时文件 0600 + rename，保留其它 provider */
export async function writeAuthFile(data) {
	let target = AUTH_FILE;
	// 有人把 auth.json 做成软链时写到真实文件上，别把软链替换掉
	target = await fs.realpath(AUTH_FILE).catch(() => AUTH_FILE);
	await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
	const tmp = `${target}.${process.pid}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
	await fs.chmod(tmp, 0o600).catch(() => {});
	await fs.rename(tmp, target);
	// rename 会保留临时文件的 0600，这里只是兜底（有些文件系统不认 mode）
	await fs.chmod(target, 0o600).catch(() => {});
	log(`wrote provider credentials to ${target}`);
}

/** 只露出首尾，够用户确认「填的是哪一把」而不会把 key 回传给浏览器 */
export function maskKey(key) {
	if (!key) return "";
	if (key.length <= 12) return "••••";
	return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/**
 * 当前这个 provider 用的是什么凭据：
 *   source=pi  → auth.json 里有（设置面板写的、或终端 pi auth login 存的）
 *   source=env → 只有环境变量
 * pi 的规则是「auth.json 里有就只用它」，所以两者同时存在时以 pi 的为准。
 */
export function providerKeyStatus(provider, auth = {}) {
	const envVar = PROVIDER_ENV[provider];
	const credential = auth[provider];
	const stored = credential && credential.type === "api_key" && typeof credential.key === "string"
		? credential.key
		: "";
	const fromEnv = process.env[envVar] || "";
	return {
		provider,
		envVar,
		authFile: AUTH_FILE,
		configured: Boolean(stored || fromEnv),
		source: stored ? "pi" : fromEnv ? "env" : null,
		masked: maskKey(stored || fromEnv),
		// 有 auth.json 凭据时，环境变量会被 pi 忽略——前端据此提示
		envIgnored: Boolean(stored && fromEnv),
	};
}
