#!/usr/bin/env node
/**
 * pi-web server
 *
 * Bridges browser clients to `pi --mode rpc` child processes (one process per
 * browser tab) and serves the static web UI.
 *
 * Design notes:
 * - Downstream (agent -> browser) uses Server-Sent Events; upstream uses POST.
 * - Zero runtime dependencies; Node >= 20.
 * - Binds to 127.0.0.1 by default because there is no authentication.
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, "web");

// ---------------------------------------------------------------------------
// options
// ---------------------------------------------------------------------------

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
const HOST = options.host || process.env.PI_WEB_HOST || "127.0.0.1";
const PORT = Number(options.port || process.env.PI_WEB_PORT || 4399);
const WORKDIR = path.resolve(options.cwd || process.env.PI_WEB_CWD || process.cwd());
const PI_BIN = options.pi || process.env.PI_BIN || "pi";

// Extra arguments handed to every pi process, e.g. --pi-args "--provider deepseek"
const EXTRA_PI_ARGS = (options["pi-args"] || process.env.PI_WEB_PI_ARGS || "")
	.split(" ")
	.map((s) => s.trim())
	.filter(Boolean);

const SESSIONS_ROOT = process.env.PI_WEB_SESSION_DIR || path.join(os.homedir(), ".pi", "agent", "sessions");
const IDLE_TIMEOUT_MS = Number(process.env.PI_WEB_IDLE_MS || 30 * 60 * 1000);

// ---------------------------------------------------------------------------
// 供应商 API Key（设置面板里填的那个）
//
// 直接写进 pi 自己的凭据文件 auth.json（和终端里的 pi 共用），而不是靠环境变量：
// pi 的凭据解析是「auth.json 里有这条凭据就只用它，环境变量只在这条不存在时才看」，
// 所以只注入 DEEPSEEK_API_KEY 会被用户以前 `pi auth login` 存下的 key 盖掉。
// 写成 {"type":"api_key","key":"..."} 和 pi 自己保存的格式一致，pi 和 pi-web 都认。
// 文件权限保持 0600，其它 provider 的凭据原样保留。
// ---------------------------------------------------------------------------

const AGENT_DIR = (() => {
	const extra = EXTRA_PI_ARGS;
	const index = extra.findIndex((arg) => arg === "--agent-dir");
	if (index !== -1 && extra[index + 1]) return path.resolve(extra[index + 1]);
	const inline = extra.find((arg) => arg.startsWith("--agent-dir="));
	if (inline) return path.resolve(inline.slice("--agent-dir=".length));
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
})();
const AUTH_FILE = path.join(AGENT_DIR, "auth.json");

// 只认这些供应商：键名是设置面板里的 provider，值是 pi 认的环境变量名（用于状态提示）
const PROVIDER_ENV = {
	deepseek: "DEEPSEEK_API_KEY",
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	gemini: "GEMINI_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
};
const MAX_KEY_LENGTH = 4096;

/** 读 auth.json；文件不存在 = 空对象，内容坏了就抛错（别把别人的凭据覆盖掉） */
async function readAuthFile() {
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
async function writeAuthFile(data) {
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
function maskKey(key) {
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
function providerKeyStatus(provider, auth = {}) {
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

/** 给 pi 子进程用的环境变量：继承 server 的，会话目录跟 PI_WEB_SESSION_DIR 对齐 */
function piEnv() {
	const env = { ...process.env };
	// 自定义会话根目录时要同步告诉 pi，否则服务端按 PI_WEB_SESSION_DIR 列目录、
	// 而 pi 仍往 ~/.pi/agent/sessions 写，测试/隔离环境下会污染真实会话列表。
	if (process.env.PI_WEB_SESSION_DIR) env.PI_CODING_AGENT_SESSION_DIR = SESSIONS_ROOT;
	return env;
}

/**
 * key 改完之后让新进程用上新值：
 * - 正在跑的 run 不动（不能为了换 key 打断生成），结束后它自己会退出；
 * - 已开过会话的标签页也不动（免得把当前对话丢掉），提示用户新开标签页；
 * - 发起请求的那个标签页，如果还是空对话（没在跑、也没会话文件），直接重启它的进程；
 * - 预热池清空重开，下一个标签页拿到的一定是新 key。
 * 返回 { restarted, applied }：applied 表示「当前这个标签页已经用上新 key」。
 */
function applyProviderKeys(requesterId = null) {
	let restarted = 0;
	let applied = false;
	const bridge = requesterId ? bridges.get(requesterId) : null;
	if (bridge && !bridge.running && !bridge.sessionFile) {
		log(`restarting idle pi process after API key change (client ${requesterId.slice(0, 8)})`);
		// 先摘掉再停：浏览器重连时拿到的是新进程（旧事件流主动结束，让 EventSource 自动重连）
		bridges.delete(requesterId);
		for (const res of [...bridge.subscribers]) {
			try {
				res.end();
			} catch {
				/* ignore */
			}
		}
		bridge.subscribers.clear();
		bridge.stop();
		restarted = 1;
		applied = true;
	}
	for (const warm of [...warmBridges]) warm.stop();
	warmBridges.length = 0;
	scheduleWarm(0);
	return { restarted, applied };
}

// Commands the browser is allowed to send. Deliberately excludes `bash` and
// anything that writes files outside the session.
const ALLOWED_COMMANDS = new Set([
	"prompt",
	"steer",
	"follow_up",
	"abort",
	"clear_queue",
	"get_state",
	"get_messages",
	"get_available_models",
	"get_available_thinking_levels",
	"set_model",
	"set_thinking_level",
	"cycle_model",
	"cycle_thinking_level",
	"new_session",
	"switch_session",
	"get_session_stats",
	"get_commands",
	// 只读：Web 端用它读出分支上的 goal-state 快照（目标条 / 目标面板）
	"get_entries",
	"compact",
	"set_auto_compaction",
	"abort_retry",
]);

const MAX_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

// Image attachments: `prompt` / `steer` / `follow_up` accept pi's ImageContent
// blocks. Pi resizes them itself, so these limits only guard memory and the
// request body size.
const IMAGE_COMMANDS = new Set(["prompt", "steer", "follow_up"]);
// 需要浏览器回答的扩展交互（其余方法 notify/setStatus/setTitle 是单向的）
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
// 一个进程最多同时挂几个未回答的扩展对话请求（防止扩展刷屏把内存吃光）
const MAX_PENDING_DIALOGS = 8;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGES = Number(process.env.PI_WEB_MAX_IMAGES || 8);
const MAX_IMAGE_BYTES = Number(process.env.PI_WEB_MAX_IMAGE_MB || 8) * 1024 * 1024;
const MAX_IMAGES_TOTAL_BYTES = Number(process.env.PI_WEB_MAX_IMAGES_TOTAL_MB || 24) * 1024 * 1024;
const COMMAND_BODY_LIMIT = Number(process.env.PI_WEB_MAX_BODY_MB || 40) * 1024 * 1024;

function formatMB(bytes) {
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Byte length of a base64 payload, without decoding it. */
function base64Bytes(data) {
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	return Math.floor((data.length * 3) / 4) - padding;
}

function normalizeImage(image, index) {
	const where = `images[${index}]`;
	if (!image || typeof image !== "object" || Array.isArray(image)) {
		throw new Error(`${where} must be an object`);
	}
	if (image.type !== "image") throw new Error(`${where}.type must be "image"`);
	const mimeType = String(image.mimeType || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (!IMAGE_MIME_TYPES.has(mimeType)) {
		throw new Error(`${where}.mimeType must be one of ${[...IMAGE_MIME_TYPES].join(", ")}`);
	}
	let data = typeof image.data === "string" ? image.data.trim() : "";
	if (data.startsWith("data:")) {
		const comma = data.indexOf(",");
		if (comma === -1) throw new Error(`${where}.data is not a valid data URL`);
		data = data.slice(comma + 1);
	}
	data = data.replace(/\s+/g, "");
	if (!data || data.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
		throw new Error(`${where}.data must be base64`);
	}
	const bytes = base64Bytes(data);
	if (bytes <= 0) throw new Error(`${where}.data is empty`);
	if (bytes > MAX_IMAGE_BYTES) {
		throw new Error(`${where} is ${formatMB(bytes)}; the limit is ${formatMB(MAX_IMAGE_BYTES)} per image`);
	}
	return { image: { type: "image", data, mimeType }, bytes };
}

/**
 * Validate the `images` field of a command. Returns `undefined` when there are
 * no images, otherwise a normalized ImageContent array (data URLs are accepted
 * and reduced to bare base64).
 */
function normalizeImages(images) {
	if (images === undefined || images === null) return undefined;
	if (!Array.isArray(images)) throw new Error("images must be an array");
	if (images.length === 0) return undefined;
	if (images.length > MAX_IMAGES) throw new Error(`at most ${MAX_IMAGES} images per message`);
	let total = 0;
	const out = [];
	for (const [index, value] of images.entries()) {
		const { image, bytes } = normalizeImage(value, index);
		total += bytes;
		if (total > MAX_IMAGES_TOTAL_BYTES) {
			throw new Error(`images total ${formatMB(total)}; the limit is ${formatMB(MAX_IMAGES_TOTAL_BYTES)}`);
		}
		out.push(image);
	}
	return out;
}

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------

const startedAt = Date.now();
function log(...parts) {
	const ts = new Date().toISOString().slice(11, 19);
	console.log(`[${ts}]`, ...parts);
}

// ---------------------------------------------------------------------------
// pi RPC bridge (one child process per browser client)
// ---------------------------------------------------------------------------

/**
 * 把一条 assistantMessageEvent 应用到消息上（与 web/app.js 的
 * onMessageUpdate 保持同一套增量规则）。用于给重连的页面重建半截回复。
 */
function applyAssistantEvent(message, ev) {
	const index = ev.contentIndex ?? 0;
	const blockFor = (type) => {
		let block = message.content[index];
		if (!block || block.type !== type) {
			block =
				type === "text"
					? { type: "text", text: "" }
					: type === "thinking"
						? { type: "thinking", thinking: "" }
						: { type: "toolCall", id: ev.id, name: ev.toolName, arguments: {}, _raw: "" };
			message.content[index] = block;
		}
		return block;
	};

	switch (ev.type) {
		case "text_delta":
			blockFor("text").text += ev.delta || "";
			break;
		case "text_end": {
			const block = blockFor("text");
			if (typeof ev.content === "string") block.text = ev.content;
			break;
		}
		case "thinking_delta":
			blockFor("thinking").thinking += ev.delta || "";
			break;
		case "thinking_end": {
			const block = blockFor("thinking");
			if (typeof ev.content === "string") block.thinking = ev.content;
			block._done = true;
			break;
		}
		case "toolcall_start":
			message.content[index] = { type: "toolCall", id: ev.id, name: ev.toolName, arguments: {}, _raw: "" };
			break;
		case "toolcall_delta": {
			const block = blockFor("toolCall");
			block._raw = (block._raw || "") + (ev.delta || "");
			try {
				block.arguments = JSON.parse(block._raw);
			} catch {
				/* 参数 JSON 还没拼完 */
			}
			break;
		}
		case "toolcall_end":
			if (ev.toolCall) message.content[index] = ev.toolCall;
			break;
		default:
			break;
	}
}

class Bridge {
	constructor(clientId) {
		this.clientId = clientId;
		this.proc = null;
		this.buffer = "";
		this.pending = new Map();
		this.subscribers = new Set();
		this.seq = 0;
		this.dead = false;
		this.lastActivity = Date.now();
		this.stderrTail = [];
		// 运行态快照：浏览器刷新/重连后靠它恢复「生成中」和半截回复。
		// pi 的 get_messages 只包含已完成的 message，message_update 又只有增量，
		// 所以必须在这里把增量重建成当前这条 assistant 消息。
		this.running = false;
		this.liveMessage = null;
		this.queued = 0;
		// 还没被浏览器回答的扩展交互请求：刷新 / 重连后要靠快照重放，
		// 否则 pi 会一直等一个已经不存在了的页面的回答。
		this.pendingDialogs = new Map();
		// 这个进程当前会话的 .jsonl 路径：/api/sessions 靠它把「运行中」标到
		// 对应的会话上（刷新/重开后侧边栏能看见哪些会话还在跑）。
		this.sessionFile = null;
		this.refreshingSession = false;
		// 预热池里的空闲进程（还没有归属的浏览器）
		this.warm = false;
		this.startedAt = 0;
	}

	touch() {
		this.lastActivity = Date.now();
	}

	ensureProcess() {
		if (this.proc && !this.dead) return;
		const args = ["--mode", "rpc", ...EXTRA_PI_ARGS];
		log(`spawn ${PI_BIN} ${args.join(" ")} (cwd=${WORKDIR}, client=${this.clientId.slice(0, 8)})`);
		const proc = spawn(PI_BIN, args, {
			cwd: WORKDIR,
			env: piEnv(),
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;
		this.dead = false;
		this.buffer = "";
		this.startedAt = Date.now();
		this.resetRunState();

		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk) => this.onStdout(chunk));

		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk) => {
			const text = String(chunk);
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				this.stderrTail.push(line);
				if (this.stderrTail.length > 80) this.stderrTail.shift();
			}
			process.stderr.write(text);
		});

		proc.on("error", (err) => {
			log(`pi spawn error (${this.clientId.slice(0, 8)}): ${err.message}`);
			this.dead = true;
			if (this.warm) {
				const index = warmBridges.indexOf(this);
				if (index !== -1) warmBridges.splice(index, 1);
				scheduleWarm(30000);
			}
			this.failAllPending(`pi failed to start: ${err.message}`);
			this.broadcast({ type: "bridge_error", message: `pi failed to start: ${err.message}` });
		});

		proc.on("exit", (code, signal) => {
			log(`pi exited (${this.clientId.slice(0, 8)}) code=${code} signal=${signal}`);
			if (this.warm) {
				const index = warmBridges.indexOf(this);
				if (index !== -1) warmBridges.splice(index, 1);
				// 起不来的替身（比如 pi 没装好）别疯狂重启：短暂活过才立刻补，否则隔一会儿再试
				scheduleWarm(Date.now() - this.startedAt > 3000 ? 60 : 30000);
			}
			this.dead = true;
			this.resetRunState();
			this.pendingDialogs.clear();
			// 新进程会开新会话，旧的 sessionFile 不能再算数
			this.sessionFile = null;
			this.refreshingSession = false;
			this.failAllPending(`pi exited (code ${code}${signal ? `, ${signal}` : ""})`);
			this.broadcast({ type: "bridge_exit", code, signal });
		});
	}

	onStdout(chunk) {
		this.buffer += chunk;
		let index;
		while ((index = this.buffer.indexOf("\n")) !== -1) {
			let line = this.buffer.slice(0, index);
			this.buffer = this.buffer.slice(index + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				log(`unparseable record from pi: ${line.slice(0, 200)}`);
				continue;
			}
			this.onRecord(record);
		}
	}

	onRecord(record) {
		if (record.type === "response") {
			// 切会话/新会话后旧会话的运行态不再适用
			if (record.command === "new_session" || record.command === "switch_session") {
				this.resetRunState();
			}
			const waiter = record.id ? this.pending.get(record.id) : undefined;
			if (record.success) this.trackSessionFile(record, waiter);
			if (waiter) {
				this.pending.delete(record.id);
				clearTimeout(waiter.timer);
				waiter.resolve(record);
				return;
			}
			if (record.command === "parse") {
				this.broadcast({ type: "bridge_error", message: record.error || "pi rejected a command" });
			}
			return;
		}
		// 还没人接管的预热进程没有浏览器替它回扩展对话请求，先取消掉，别让 pi 卡住
		if (record.type === "extension_ui_request" && DIALOG_METHODS.has(record.method)) {
			if (this.warm) {
				this.respondUi({ id: record.id, cancelled: true });
			} else if (this.pendingDialogs.size < MAX_PENDING_DIALOGS) {
				// 记下来：现在没有页面在听（刷新 / 断线）的话，重连后靠快照重放
				this.pendingDialogs.set(record.id, record);
				// 带 timeout 的请求 pi 会自己按默认值收尾；那之后别再重放它
				const timeout = Number(record.timeout);
				if (Number.isFinite(timeout) && timeout > 0) {
					const timer = setTimeout(() => {
						if (this.pendingDialogs.delete(record.id)) {
							this.broadcast({ type: "bridge_ui_resolved", id: record.id, expired: true });
						}
					}, Math.min(timeout + 500, 24 * 60 * 60 * 1000));
					timer.unref?.();
				}
			}
		}
		this.trackRunState(record);
		this.broadcast(record);
	}

	resetRunState() {
		this.running = false;
		this.liveMessage = null;
		this.queued = 0;
	}

	/** 从命令响应/命令参数里维护当前会话文件（供 /api/sessions 标注运行中） */
	trackSessionFile(record, waiter) {
		const data = record.data;
		if (!data || typeof data !== "object" || data.cancelled) return;
		if (typeof data.sessionFile === "string") {
			this.sessionFile = data.sessionFile;
			return;
		}
		if (record.command === "new_session") {
			// 新会话的文件路径响应里不会带，问一次 get_state
			this.sessionFile = null;
			this.refreshSessionFile();
			return;
		}
		if (record.command === "switch_session") {
			// 响应只给 cancelled，目标路径在命令参数里
			this.sessionFile = waiter?.sessionPath || null;
		}
	}

	/** 会话文件路径未知时向 pi 问一次（进程刚起来 / 刚 new_session） */
	refreshSessionFile() {
		if (this.sessionFile || this.refreshingSession) return;
		if (!this.proc || this.dead) return;
		this.refreshingSession = true;
		this.send({ type: "get_state" })
			.then((record) => {
				if (typeof record?.data?.sessionFile === "string") this.sessionFile = record.data.sessionFile;
			})
			.catch(() => {})
			.finally(() => {
				this.refreshingSession = false;
			});
	}

	/** 维护运行态；只影响快照，不改变转发给浏览器的事件流 */
	trackRunState(record) {
		switch (record.type) {
			case "agent_start":
				this.running = true;
				break;
			case "agent_settled":
				this.resetRunState();
				break;
			case "agent_end":
				// 之后可能还有自动重试 / 排队消息，但当前这条消息已经结束了
				this.liveMessage = null;
				break;
			case "message_start":
				if (record.message?.role === "assistant") {
					this.running = true;
					this.liveMessage = {
						...record.message,
						content: Array.isArray(record.message.content)
							? record.message.content.map((block) => ({ ...block }))
							: [],
					};
				}
				break;
			case "message_update":
				if (record.assistantMessageEvent) {
					if (!this.liveMessage) {
						this.liveMessage = { role: "assistant", content: [], timestamp: Date.now() };
					}
					applyAssistantEvent(this.liveMessage, record.assistantMessageEvent);
				}
				break;
			case "message_end":
				if (record.message?.role === "assistant") this.liveMessage = null;
				break;
			case "queue_update":
				this.queued = (record.steering?.length || 0) + (record.followUp?.length || 0);
				break;
			default:
				break;
		}
	}

	/** 给新订阅者（刷新后的页面 / 断线重连）发一份当前运行态 */
	sendSnapshot(res) {
		if (!this.proc || this.dead) return;
		const record = {
			type: "bridge_snapshot",
			running: this.running,
			queued: this.queued,
			message: this.liveMessage,
			pendingDialogs: [...this.pendingDialogs.values()],
		};
		try {
			res.write(`data: ${JSON.stringify(record)}\n\n`);
		} catch {
			/* subscriber gone */
		}
	}

	broadcast(record) {
		if (this.subscribers.size === 0) return;
		const payload = `data: ${JSON.stringify(record)}\n\n`;
		for (const res of this.subscribers) {
			try {
				res.write(payload);
			} catch {
				this.subscribers.delete(res);
			}
		}
	}

	send(command) {
		this.ensureProcess();
		this.touch();
		const id = `c${++this.seq}`;
		const payload = JSON.stringify({ ...command, id }) + "\n";
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`command "${command.type}" timed out`));
			}, MAX_COMMAND_TIMEOUT_MS);
			// switch_session 的目标路径只能从命令参数里拿（响应不回显）
			const sessionPath = command.type === "switch_session" ? command.sessionPath : undefined;
			this.pending.set(id, { resolve, reject, timer, sessionPath });
			try {
				this.proc.stdin.write(payload);
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err);
			}
		});
	}

	/** Reply to an extension_ui_request. Not correlated with a command response. */
	respondUi(payload) {
		const wasPending = payload && typeof payload.id === "string" && this.pendingDialogs.delete(payload.id);
		if (wasPending) {
			// 同一个会话可能开着多个页面：告诉其他页面这条请求已经有答案了
			this.broadcast({ type: "bridge_ui_resolved", id: payload.id });
		}
		if (!this.proc || this.dead) return;
		this.touch();
		try {
			this.proc.stdin.write(JSON.stringify({ type: "extension_ui_response", ...payload }) + "\n");
		} catch (err) {
			log(`failed to send extension_ui_response: ${err.message}`);
		}
	}

	failAllPending(message) {
		for (const [, waiter] of this.pending) {
			clearTimeout(waiter.timer);
			waiter.reject(new Error(message));
		}
		this.pending.clear();
	}

	subscribe(res) {
		this.subscribers.add(res);
		this.touch();
		this.sendSnapshot(res);
	}

	unsubscribe(res) {
		this.subscribers.delete(res);
		this.touch();
	}

	stop() {
		const proc = this.proc;
		if (!proc || this.dead) return;
		try {
			proc.stdin.end();
		} catch {
			/* ignore */
		}
		setTimeout(() => {
			if (proc.exitCode === null) {
				try {
					proc.kill("SIGTERM");
				} catch {
					/* ignore */
				}
			}
		}, 3000).unref?.();
	}
}

const bridges = new Map();

// ---------------------------------------------------------------------------
// 预热池
//
// `pi --mode rpc` 冷启动（载入模型目录、扩展、技能）要 2 秒左右，而切会话
// 本身只要几十毫秒。所以服务端先养一个待命进程：浏览器连上来时直接接管，
// 第一个命令就不用等冷启动；被接管后再在后台补一个给下一个标签页。
// 待命进程不会创建会话文件（pi 要到第一次 prompt 才写盘）。
// 内存紧张时可以 PI_WEB_PREWARM=0 关掉。
// ---------------------------------------------------------------------------
const PREWARM = !/^(0|false|off|no)$/i.test(String(process.env.PI_WEB_PREWARM ?? "1"));
const warmBridges = [];
let warmTimer = null;

function scheduleWarm(delay = 60) {
	if (!PREWARM || warmTimer) return;
	warmTimer = setTimeout(() => {
		warmTimer = null;
		spawnWarm();
	}, delay);
	warmTimer.unref?.();
}

function spawnWarm() {
	if (!PREWARM || warmBridges.length > 0) return;
	const bridge = new Bridge(`warm-${Date.now().toString(36)}`);
	bridge.warm = true;
	warmBridges.push(bridge);
	bridge.ensureProcess();
}

/** 取一个活着的待命进程；已经挂掉的直接丢弃 */
function takeWarmBridge() {
	while (warmBridges.length) {
		const bridge = warmBridges.pop();
		if (bridge.proc && !bridge.dead && bridge.proc.exitCode === null) {
			bridge.warm = false;
			return bridge;
		}
		bridge.stop();
	}
	return null;
}

function getBridge(clientId) {
	let bridge = bridges.get(clientId);
	if (bridge) return bridge;
	const warm = takeWarmBridge();
	if (warm) {
		warm.clientId = clientId;
		warm.lastActivity = Date.now();
		log(`adopt warm pi process for client ${clientId.slice(0, 8)}`);
		bridge = warm;
	} else {
		bridge = new Bridge(clientId);
	}
	bridges.set(clientId, bridge);
	// 补一个替身，下一个标签页也能秒开
	scheduleWarm();
	return bridge;
}

/**
 * 正在跑 run 的会话：sessionFile → { clientId, subscribers }。
 * 浏览器关掉再打开后侧边栏靠它显示「运行中」，也能点回去接管那个 pi 进程。
 */
function runningSessions() {
	const live = new Map();
	for (const bridge of bridges.values()) {
		if (!bridge.running || !bridge.sessionFile) continue;
		if (!bridge.proc || bridge.dead) continue;
		const key = path.resolve(bridge.sessionFile);
		if (!live.has(key)) live.set(key, { clientId: bridge.clientId, subscribers: bridge.subscribers.size });
	}
	return live;
}

// ---------------------------------------------------------------------------
// sessions on disk
// ---------------------------------------------------------------------------

function sessionDirFor(cwd) {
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

async function listSessions(cwd) {
	const dir = sessionDirFor(cwd);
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

function isAllowedSessionPath(target) {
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
async function deleteSession(target, { keepClientId } = {}) {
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

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".json": "application/json; charset=utf-8",
	".ico": "image/x-icon",
};

function sendJson(res, status, value) {
	const body = JSON.stringify(value);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
	});
	res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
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

async function serveStatic(res, pathname) {
	const relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
	const resolved = path.resolve(WEB_DIR, relative);
	if (resolved !== WEB_DIR && !resolved.startsWith(WEB_DIR + path.sep)) {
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

function validClientId(value) {
	return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

// ---------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
	const { pathname } = url;

	try {
		if (req.method === "GET" && pathname === "/api/events") {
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
					res.write(`data: ${
						JSON.stringify({ type: "bridge_ping", ts: Date.now() })
					}\n\n`);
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
			return;
		}

		// 链路探针：只回一个极小的 JSON，不碰 pi 进程。前端拿它区分三种故障：
		//   有响应 → 后端活着（事件流断了）；超时 → 进程被 SIGSTOP；拒绝 → 进程已退出。
		if (req.method === "GET" && pathname === "/api/ping") {
			const clientId = url.searchParams.get("client");
			const bridge = validClientId(clientId) ? bridges.get(clientId) : null;
			sendJson(res, 200, {
				ok: true,
				ts: Date.now(),
				uptimeMs: Date.now() - startedAt,
				pi: bridge ? (bridge.dead ? "dead" : bridge.proc ? (bridge.running ? "running" : "idle") : "none") : "none",
				lastActivityAgoMs: bridge ? Date.now() - bridge.lastActivity : null,
			});
			return;
		}

		if (req.method === "GET" && pathname === "/api/info") {
			sendJson(res, 200, {
				cwd: WORKDIR,
				sessionsRoot: SESSIONS_ROOT,
				sessionDir: sessionDirFor(WORKDIR),
				piBin: PI_BIN,
				uptimeMs: Date.now() - startedAt,
			});
			return;
		}

		if (req.method === "GET" && pathname === "/api/sessions") {
			const sessions = await listSessions(WORKDIR);
			const live = runningSessions();
			const withState = sessions.map((session) => {
				const hit = live.get(path.resolve(session.path));
				if (!hit) return { ...session, running: false };
				return { ...session, running: true, runningClient: hit.clientId, attached: hit.subscribers > 0 };
			});
			sendJson(res, 200, { cwd: WORKDIR, sessions: withState, runningCount: live.size });
			return;
		}

		if (req.method === "DELETE" && pathname === "/api/sessions") {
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
			return;
		}

		if (req.method === "GET" && pathname === "/api/settings/keys") {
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
			return;
		}

		// 保存 / 清空某个供应商的 API Key：空字符串（或只有空白）= 清除。
		// 存盘后会把还没归属客户端、也没开过会话的 pi 进程重启，让新 key 立刻生效。
		if (req.method === "POST" && pathname === "/api/settings/keys") {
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
			return;
		}

		if (req.method === "POST" && pathname === "/api/command") {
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
			const record = await bridge.send(command);
			if (!record.success) {
				sendJson(res, 400, { error: record.error || "command failed", command: record.command });
				return;
			}
			// 会话文件可能要到第一次 prompt 才创建：补问一次，好让会话列表能标「运行中」
			if (!bridge.sessionFile && IMAGE_COMMANDS.has(type)) bridge.refreshSessionFile();
			sendJson(res, 200, { data: record.data ?? null });
			return;
		}

		if (req.method === "POST" && pathname === "/api/ui-response") {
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
});

// 启动时看一眼凭据文件：只为了在日志里说清楚用的是哪个文件，读不到也不影响启动
readAuthFile()
	.then((auth) => {
		const providers = Object.keys(PROVIDER_ENV).filter((provider) => providerKeyStatus(provider, auth).source === "pi");
		if (providers.length) log(`provider credentials from ${AUTH_FILE}: ${providers.join(", ")}`);
	})
	.catch((err) => log(`cannot read ${AUTH_FILE}: ${err.message}`));

server.listen(PORT, HOST, () => {
	log(`pi-web listening on http://${HOST}:${PORT}`);
	log(`working directory: ${WORKDIR}`);
	log(`sessions: ${sessionDirFor(WORKDIR)}`);
	if (PREWARM) log("prewarming a pi process for the next browser tab");
	scheduleWarm(0);
});

// Reap idle bridges (no open streams for a while) to avoid leaking pi processes.
setInterval(() => {
	const now = Date.now();
	for (const [clientId, bridge] of bridges) {
		if (bridge.subscribers.size > 0) continue;
		// 还在跑 run 的进程不回收：关掉页面不代表要杀任务，回来还能接上
		if (bridge.running) continue;
		if (now - bridge.lastActivity < IDLE_TIMEOUT_MS) continue;
		log(`reaping idle pi process for client ${clientId.slice(0, 8)}`);
		bridge.stop();
		bridges.delete(clientId);
	}
}, 60000).unref();

let shuttingDown = false;
function shutdown() {
	if (shuttingDown) process.exit(0);
	shuttingDown = true;
	log("shutting down");
	for (const bridge of bridges.values()) bridge.stop();
	for (const bridge of warmBridges) bridge.stop();
	setTimeout(() => process.exit(0), 3500).unref();
	server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
