/**
 * 管理器（控制层）的配置。
 *
 * 管理器是独立于 pi-web 的第二个进程：pi-web 挂掉、被重启都影响不到它，
 * 它负责按磁盘上的 instances.json 拉起 / 停止 / 体检每一个 pi-web 实例。
 *
 * 和 lib/config.js 一样，CLI 参数与环境变量只在这里读一次。
 */

import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) continue;
		const key = arg.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) out[key] = true;
		else {
			out[key] = next;
			i++;
		}
	}
	return out;
}

const options = parseArgs(process.argv.slice(2));

/** pi-web 仓库根目录（server.js 所在目录），管理器用它启动子进程。 */
export const ROOT_DIR = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
export const WEB_DIR = path.join(ROOT_DIR, "web-manager");
export const SERVER_JS = path.join(ROOT_DIR, "server.js");

export const HOST = options.host || process.env.PI_WEB_MANAGER_HOST || "127.0.0.1";
export const PORT = Number(options.port || process.env.PI_WEB_MANAGER_PORT || 4500);

/** 实例清单、运行时 pid 文件、每个实例的日志都放在这个目录。 */
export const STATE_DIR = path.resolve(
	options["state-dir"] ||
		process.env.PI_WEB_MANAGER_STATE_DIR ||
		path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "pi-web", "manager"),
);

/** 被管理实例共用的 pi-web 代码目录（默认就是管理器所在仓库）。 */
export const PIWEB_DIR = path.resolve(options["piweb-dir"] || process.env.PI_WEB_MANAGER_PIWEB_DIR || ROOT_DIR);

export const NODE_BIN = process.env.PI_WEB_MANAGER_NODE || process.execPath;

/**
 * 登录凭据。管理器能改工作目录、端口并启停进程，等于本机任意代码执行入口。
 * 设置密码后启动页就是登录框；没有密码时只允许绑回环地址（和之前的默认一致）。
 */
export const AUTH_USERNAME = String(options.username || process.env.PI_WEB_MANAGER_USERNAME || "").trim();
export const AUTH_PASSWORD = String(options.password || process.env.PI_WEB_MANAGER_PASSWORD || "");
export const AUTH_PASSWORD_HASH = String(
	options["password-hash"] || process.env.PI_WEB_MANAGER_PASSWORD_HASH || "",
);
/** 哈希优先；没有哈希才把 PI_WEB_MANAGER_PASSWORD 当明文。 */
export const AUTH_SECRET = AUTH_PASSWORD_HASH || AUTH_PASSWORD;
export const AUTH_SECRET_KIND = AUTH_PASSWORD_HASH ? "hash" : "password";
/** 只给密码、不给用户名时用 admin，减少一次性配置成本。 */
export const AUTH_USERNAME_EFFECTIVE = AUTH_SECRET ? AUTH_USERNAME || "admin" : "";
export const AUTH_ENABLED = !!(AUTH_SECRET && AUTH_USERNAME_EFFECTIVE);

/** 明确接受风险时才允许「无登录 + 非回环」；默认仍然拒绝。 */
export const ALLOW_UNAUTHENTICATED = process.env.PI_WEB_MANAGER_ALLOW_UNAUTHENTICATED === "1";

/** 巡检间隔：查看进程是否活着、/api/info 是否健康、按需拉起。 */
export const HEALTH_INTERVAL_MS = Number(process.env.PI_WEB_MANAGER_HEALTH_MS || 3000);
export const PROBE_TIMEOUT_MS = Number(process.env.PI_WEB_MANAGER_PROBE_MS || 1500);
export const STOP_TIMEOUT_MS = Number(process.env.PI_WEB_MANAGER_STOP_MS || 5000);
export const MAX_LOG_BYTES = Number(process.env.PI_WEB_MANAGER_LOG_MB || 5) * 1024 * 1024;
export const MAX_BODY_BYTES = Number(process.env.PI_WEB_MANAGER_BODY_KB || 256) * 1024;

/** 登录会话有效期 / 失败限流。 */
export const SESSION_TTL_MS = Number(process.env.PI_WEB_MANAGER_SESSION_HOURS || 24 * 7) * 60 * 60 * 1000;
export const LOGIN_MAX_FAILURES = Number(process.env.PI_WEB_MANAGER_LOGIN_MAX_FAILURES || 8);
export const LOGIN_WINDOW_MS = Number(process.env.PI_WEB_MANAGER_LOGIN_WINDOW_MINUTES || 10) * 60 * 1000;
export const LOGIN_BLOCK_MS = Number(process.env.PI_WEB_MANAGER_LOGIN_BLOCK_MINUTES || 5) * 60 * 1000;

/** 门户标题：控制台顶栏与 <title>。 */
export const PORTAL_TITLE = String(
	options.title || process.env.PI_WEB_MANAGER_TITLE || "pi web 门户",
).trim();

export const INSTANCES_FILE = path.join(STATE_DIR, "instances.json");
/** 门户里手工登记的应用（pi-web 实例之外的外部站点）。 */
export const APPS_FILE = path.join(STATE_DIR, "apps.json");
export const RUNTIME_DIR = path.join(STATE_DIR, "runtime");
export const LOG_DIR = path.join(STATE_DIR, "logs");

export function isLoopback(host) {
	if (!host) return false;
	if (host === "localhost") return true;
	if (host === "::1") return true;
	if (host === "[::1]") return true;
	return /^127\./.test(host);
}

/** 给浏览器打开、给健康检查用：0.0.0.0 / :: 这类通配地址换成回环地址。 */
export function probeHost(host) {
	if (host === "0.0.0.0" || host === "::" || host === "[::]") return "127.0.0.1";
	return host;
}

export function urlFor(host, port) {
	const target = probeHost(host);
	const formatted = target.includes(":") && !target.startsWith("[") ? `[${target}]` : target;
	return `http://${formatted}:${port}`;
}
