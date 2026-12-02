/**
 * One pi RPC child process and its event stream.
 *
 * A Bridge owns stdin/stdout framing, pending command responses, run-state
 * snapshots for reconnecting browsers, SSE subscribers and extension UI
 * dialogs. It knows nothing about HTTP routing or the global client registry.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { PI_BIN, WORKDIR, EXTRA_PI_ARGS, piEnv } from "./config.js";
import { log } from "./log.js";
import { MAX_COMMAND_TIMEOUT_MS, DIALOG_METHODS, MAX_PENDING_DIALOGS } from "./protocol.js";
import { applyAssistantEvent } from "./assistant-event.js";

// pi 的 RPC 模式对每条命令各自 `await`（见 rpc-mode 的 handleInputLine），
// 同一时刻可以有多条命令在飞。所以到 `switch_session` / `new_session`
// 这类会 teardown + 重建会话的命令时，必须先挡住别的命令：否则同时发出的
// get_state / get_messages 可能读到切换前的旧会话，甚至读到 teardown 中
// 的半截状态（历史看起来是空的）。
const SESSION_COMMANDS = new Set(["new_session", "switch_session"]);
// 这些命令必须能插队：切换/压缩/生成卡住时，用户仍然要能中止。
const URGENT_COMMANDS = new Set(["abort", "clear_queue", "abort_retry"]);

export class Bridge {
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
		// 命令顺序：普通命令可以并发；换会话类命令独占（等前面的命令结束、
		// 并且后面的命令等它结束）。详见 send()。
		this.sessionQueue = Promise.resolve();
		this.inFlight = new Set();
		// 最近一次 get_state 报告的 messageCount（诊断「历史为空」用）
		this.lastStateCount = null;
		// 预热池里的空闲进程（还没有归属的浏览器）
		this.warm = false;
		this.startedAt = 0;
		// 预热进程退出时由 bridges 注册的回调负责从池里摘掉并安排补位，
		// 避免 Bridge 反向依赖全局 registry。
		this.onWarmFailure = null;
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
			if (this.warm) this.onWarmFailure?.(this, 30000);
			this.failAllPending(`pi failed to start: ${err.message}`);
			this.broadcast({ type: "bridge_error", message: `pi failed to start: ${err.message}` });
		});

		proc.on("exit", (code, signal) => {
			log(`pi exited (${this.clientId.slice(0, 8)}) code=${code} signal=${signal}`);
			if (this.warm) {
				// 起不来的替身（比如 pi 没装好）别疯狂重启：短暂活过才立刻补，否则隔一会儿再试
				this.onWarmFailure?.(this, Date.now() - this.startedAt > 3000 ? 60 : 30000);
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

	/**
	 * 把命令发给 pi，并保证「换会话」与其它命令不交叉。
	 *
	 * - 普通命令：有换会话在飞时等它完成，其余情况照旧并发；
	 * - 换会话命令：等所有已在飞的命令结束再发，之后的命令都排在它后面；
	 * - abort 等紧急命令：直接发，不被任何队列拖住。
	 *
	 * 超时从真正写入 stdin 时开始算，排队时间不计。
	 */
	send(command) {
		this.ensureProcess();
		this.touch();
		if (URGENT_COMMANDS.has(command.type)) return this.writeCommand(command);

		const queuedAt = Date.now();
		const start = () => {
			const waited = Date.now() - queuedAt;
			if (waited >= 20) {
				log(`[${command.type}] waited ${waited}ms for a session command (client=${this.clientId.slice(0, 8)})`);
			}
			return this.writeCommand(command);
		};

		if (SESSION_COMMANDS.has(command.type)) {
			const before = Promise.allSettled([this.sessionQueue, ...this.inFlight]);
			const run = before.then(start);
			// 队列本身不能因为某次失败而断掉
			this.sessionQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		}

		const run = this.sessionQueue.then(start);
		this.inFlight.add(run);
		run
			.finally(() => this.inFlight.delete(run))
			.catch(() => {});
		return run;
	}

	/**
	 * 会话/消息类命令的结果日志：出问题时只需要看日志就能知道
	 * 「切到了哪个会话、读到了几条消息、是不是被取消了」。
	 * 这些命令的频率很低（切会话 / 刷新 / 断线重连 / 发送完成），不会刷屏。
	 */
	logCommandResult(id, command, record, elapsedMs) {
		const type = command.type;
		const client = this.clientId.slice(0, 8);
		const data = record.data;
		const ok = record.success ? "ok" : "FAIL";
		const parts = [`${id} ${type} ${ok} ${elapsedMs}ms client=${client}`];

		if (type === "switch_session" || type === "new_session") {
			if (type === "switch_session") parts.push(`target=${command.sessionPath || "-"}`);
			parts.push(`cancelled=${data?.cancelled === true}`);
			parts.push(`session=${this.sessionFile || data?.sessionFile || "-"}`);
			if (!record.success) parts.push(`error=${JSON.stringify(record.error || "")}`);
		} else if (type === "get_state") {
			const count = typeof data?.messageCount === "number" ? data.messageCount : null;
			this.lastStateCount = count;
			parts.push(
				`session=${data?.sessionFile || "-"}`,
				`messages=${count ?? "?"}`,
				`streaming=${data?.isStreaming === true}`,
				`pending=${data?.pendingMessageCount ?? 0}`,
			);
		} else if (type === "get_messages") {
			const count = Array.isArray(data?.messages) ? data.messages.length : "?";
			// 会话文件大小：如果 pi 说 0 条但磁盘上的 JSONL 明明有内容，
			// 说明问题在 pi 的会话加载，不在 Web 端渲染。
			let fileBytes = "-";
			if (this.sessionFile) {
				try {
					fileBytes = fs.statSync(this.sessionFile).size;
				} catch {
					fileBytes = "missing";
				}
			}
			parts.push(`messages=${count}`, `session=${this.sessionFile || "-"}`, `fileBytes=${fileBytes}`);
			// 这就是「历史看不到」的直接证据：state 说有消息，get_messages 却给了 0 条
			if (count === 0 && this.lastStateCount > 0) {
				parts.push(`WARN empty-history but last get_state messages=${this.lastStateCount}`);
			}
			if (count === 0 && typeof fileBytes === "number" && fileBytes > 4096) {
				parts.push("WARN empty-history but session file is not empty");
			}
		} else if (type === "get_session_stats") {
			parts.push(`tokens=${data?.tokens?.total ?? 0}`, `cost=${data?.cost ?? 0}`);
		} else {
			return;
		}

		log(parts.join(" "));
	}

	/** 真正把一条命令写进 pi 的 stdin；不做排队。 */
	writeCommand(command) {
		this.ensureProcess();
		this.touch();
		const id = `c${++this.seq}`;
		const payload = JSON.stringify({ ...command, id }) + "\n";
		const startedAt = Date.now();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				log(`${id} ${command.type} TIMEOUT client=${this.clientId.slice(0, 8)} session=${this.sessionFile || "-"}`);
				reject(new Error(`command "${command.type}" timed out`));
			}, MAX_COMMAND_TIMEOUT_MS);
			// switch_session 的目标路径只能从命令参数里拿（响应不回显）
			const sessionPath = command.type === "switch_session" ? command.sessionPath : undefined;
			this.pending.set(id, {
				resolve: (record) => {
					this.logCommandResult(id, command, record, Date.now() - startedAt);
					resolve(record);
				},
				reject,
				timer,
				sessionPath,
			});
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
		log(`sse subscribe client=${this.clientId.slice(0, 8)} subscribers=${this.subscribers.size} session=${this.sessionFile || "-"} running=${this.running}`);
		this.sendSnapshot(res);
	}

	unsubscribe(res) {
		this.subscribers.delete(res);
		this.touch();
		log(`sse unsubscribe client=${this.clientId.slice(0, 8)} subscribers=${this.subscribers.size}`);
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
