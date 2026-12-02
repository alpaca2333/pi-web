/**
 * Runtime configuration.
 *
 * Everything here comes from command line arguments or environment variables
 * and is resolved exactly once at process start. No other module should read
 * process.argv / process.env for server options; import them from here instead.
 */

import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const WEB_DIR = path.join(ROOT_DIR, "web");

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

export const HOST = options.host || process.env.PI_WEB_HOST || "127.0.0.1";
export const PORT = Number(options.port || process.env.PI_WEB_PORT || 4399);
export const WORKDIR = path.resolve(options.cwd || process.env.PI_WEB_CWD || process.cwd());
export const PI_BIN = options.pi || process.env.PI_BIN || "pi";

// Extra arguments handed to every pi process, e.g. --pi-args "--provider deepseek"
export const EXTRA_PI_ARGS = (options["pi-args"] || process.env.PI_WEB_PI_ARGS || "")
	.split(" ")
	.map((s) => s.trim())
	.filter(Boolean);

export const SESSIONS_ROOT = process.env.PI_WEB_SESSION_DIR || path.join(os.homedir(), ".pi", "agent", "sessions");
export const IDLE_TIMEOUT_MS = Number(process.env.PI_WEB_IDLE_MS || 30 * 60 * 1000);

// ---------------------------------------------------------------------------
// pi 的配置目录 / 凭据文件
//
// --pi-args 里可能带 --agent-dir，pi 和 pi-web 必须看同一个 auth.json，
// 否则设置面板写的 key 和 pi 实际读的不是同一个文件。
// ---------------------------------------------------------------------------

export const AGENT_DIR = (() => {
	const index = EXTRA_PI_ARGS.findIndex((arg) => arg === "--agent-dir");
	if (index !== -1 && EXTRA_PI_ARGS[index + 1]) return path.resolve(EXTRA_PI_ARGS[index + 1]);
	const inline = EXTRA_PI_ARGS.find((arg) => arg.startsWith("--agent-dir="));
	if (inline) return path.resolve(inline.slice("--agent-dir=".length));
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
})();
export const AUTH_FILE = path.join(AGENT_DIR, "auth.json");

// ---------------------------------------------------------------------------
// limits
// ---------------------------------------------------------------------------

// Image attachments: `prompt` / `steer` / `follow_up` accept pi's ImageContent
// blocks. Pi resizes them itself, so these limits only guard memory and the
// request body size.
export const MAX_IMAGES = Number(process.env.PI_WEB_MAX_IMAGES || 8);
export const MAX_IMAGE_BYTES = Number(process.env.PI_WEB_MAX_IMAGE_MB || 8) * 1024 * 1024;
export const MAX_IMAGES_TOTAL_BYTES = Number(process.env.PI_WEB_MAX_IMAGES_TOTAL_MB || 24) * 1024 * 1024;
export const COMMAND_BODY_LIMIT = Number(process.env.PI_WEB_MAX_BODY_MB || 40) * 1024 * 1024;

/** Environment for `pi` child processes: inherit server env, align session dir. */
export function piEnv() {
	const env = { ...process.env };
	// 自定义会话根目录时要同步告诉 pi，否则服务端按 PI_WEB_SESSION_DIR 列目录、
	// 而 pi 仍往 ~/.pi/agent/sessions 写，测试/隔离环境下会污染真实会话列表。
	if (process.env.PI_WEB_SESSION_DIR) env.PI_CODING_AGENT_SESSION_DIR = SESSIONS_ROOT;
	return env;
}
