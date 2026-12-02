#!/usr/bin/env node
/**
 * Minimal stand-in for `pi --mode rpc` used by the web tests.
 *
 * - Default mode: answers boot commands and records every incoming command as
 *   one JSON line in $FAKE_PI_LOG (used by test/image-attach.mjs).
 * - FAKE_PI_STREAM=1: `prompt` additionally emits a real streaming run
 *   (`agent_start` → `message_start` → text_delta「第一段」…), waits until the
 *   file at $FAKE_PI_CONTINUE exists, then finishes the message. This lets
 *   test/reconnect.mjs verify that a reloaded page recovers the run state.
 * - FAKE_PI_SESSION_FILE: report that path from `get_state` (like real pi) so
 *   the server can mark the session as running; `switch_session` switches it.
 */

import fs from "node:fs";
import readline from "node:readline";

const LOG_PATH = process.env.FAKE_PI_LOG;
const STREAM = process.env.FAKE_PI_STREAM === "1";
const CONTINUE_PATH = process.env.FAKE_PI_CONTINUE;
const CONTINUE_TIMEOUT_MS = Number(process.env.FAKE_PI_CONTINUE_TIMEOUT_MS || 15000);
const SESSION_FILE = process.env.FAKE_PI_SESSION_FILE || null;
// 模拟真 pi 的冷启动耗时（服务器预热池的测试用）
const STARTUP_MS = Number(process.env.FAKE_PI_STARTUP_MS || 0);
// 模拟真 pi 的异步切会话：switch_session 在 teardown/重建期间会等待一会儿，
// 期间别的命令可以被并发处理（test/session-order.mjs 用）。
const SWITCH_MS = Number(process.env.FAKE_PI_SWITCH_MS || 0);
// get_messages 回一条带当前会话文件名的消息，方便测试确认读到了哪次切换之后的状态。
const SESSION_ECHO = process.env.FAKE_PI_SESSION_ECHO === "1";
// FAKE_PI_UI=1：prompt 时按脚本发扩展交互请求，browser 的回答会回显成回复文本
const UI_MODE = process.env.FAKE_PI_UI === "1";
const UI_TIMEOUT_MS = Number(process.env.FAKE_PI_UI_TIMEOUT_MS || 10000);
// FAKE_PI_GOAL=1：模拟 pi-agent-goal 扩展（/goal 指令 + 会话分支上的 goal-state 条目）
const GOAL_MODE = process.env.FAKE_PI_GOAL === "1";

// FAKE_PI_ENV_LOG：启动时把关心的环境变量写进文件（测试 API key 注入用）。
// FAKE_PI_ENV_LOG_KEYS 逗号分隔，默认 DEEPSEEK_API_KEY。
const ENV_LOG = process.env.FAKE_PI_ENV_LOG;
if (ENV_LOG) {
	const keys = (process.env.FAKE_PI_ENV_LOG_KEYS || "DEEPSEEK_API_KEY")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const seen = Object.fromEntries(keys.map((key) => [key, process.env[key] || null]));
	fs.appendFileSync(ENV_LOG, `${JSON.stringify(seen)}\n`);
}

const logStream = LOG_PATH ? fs.createWriteStream(LOG_PATH, { flags: "a" }) : null;
const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = { streaming: false, messages: [], sessionFile: SESSION_FILE };

// ---------------------------------------------------------------- goal 状态

const goalSession = { entries: [], leafId: "root", goal: null, clock: 1 };

function goalUsageNotice() {
	out({
		type: "extension_ui_request",
		id: "goal-usage",
		method: "notify",
		message: "Usage:\n  /goal <objective>\n  /goal status\n  /goal pause|resume\n  /goal clear",
		notifyType: "info",
	});
}

/** 目标状态变化：append 一个 goal-state 条目（和真扩展一样），并推 widget */
function appendGoalState(action) {
	const id = `g${goalSession.entries.length + 1}`;
	goalSession.entries.push({
		type: "custom",
		id,
		parentId: goalSession.leafId,
		timestamp: new Date().toISOString(),
		customType: "goal-state",
		data: { action, state: goalSession.goal ? { ...goalSession.goal } : null },
	});
	goalSession.leafId = id;
	const goal = goalSession.goal;
	out({
		type: "extension_ui_request",
		id: `goal-widget-${id}`,
		method: "setWidget",
		widgetKey: "goal",
		widgetLines:
			goal && goal.status === "active"
				? [`Goal · Active · AC: ${goal.acceptanceCriteria.length} · ${goal.objective}`]
				: undefined,
	});
}

function createGoal(objective) {
	goalSession.clock += 1;
	goalSession.goal = {
		version: 1,
		goalId: `goal-${goalSession.clock}`,
		objective,
		status: "active",
		sourceDocs: [],
		constraints: [],
		acceptanceCriteria: ["跑通全部测试", "无回归", "README 更新"],
		progress: { done: [], blocked: [], lastSummary: "" },
		createdAt: goalSession.clock,
		updatedAt: goalSession.clock,
		owner: "user",
	};
	appendGoalState("create");
	out({
		type: "extension_ui_request",
		id: `goal-notify-${goalSession.clock}`,
		method: "notify",
		message: "Goal draft queued for review.",
		notifyType: "info",
	});
}

function applyGoalAction(action) {
	goalSession.clock += 1;
	const goal = goalSession.goal;
	if (action === "clear") {
		goalSession.goal = null;
		appendGoalState("clear");
	} else if (goal && action === "pause" && goal.status === "active") {
		goalSession.goal = { ...goal, status: "paused", updatedAt: goalSession.clock };
		appendGoalState("pause");
	} else if (goal && action === "resume" && goal.status === "paused") {
		goalSession.goal = { ...goal, status: "active", updatedAt: goalSession.clock };
		appendGoalState("resume");
	} else if (goal && action === "complete" && goal.status === "active") {
		goalSession.goal = {
			...goal,
			status: "complete",
			progress: { ...goal.progress, done: ["跑通全部测试"] },
			updatedAt: goalSession.clock,
		};
		appendGoalState("complete");
	} else if (action === "start") {
		out({
			type: "extension_ui_request",
			id: `goal-start-${goalSession.clock}`,
			method: "notify",
			message: "Goal start queued.",
			notifyType: "info",
		});
		return;
	}
	out({
		type: "extension_ui_request",
		id: `goal-action-${goalSession.clock}`,
		method: "notify",
		message: `Goal ${action}.`,
		notifyType: "info",
	});
}

/** 把 `/goal ...` 当扩展指令处理：不启动 run，只改目标状态 */
function handleGoalPrompt(message) {
	const args = String(message).replace(/^\/goal\s*/, "").trim();
	const [first = ""] = args.split(/\s+/);
	if (!args || first === "status") {
		if (!goalSession.goal) goalUsageNotice();
		else out({ type: "extension_ui_request", id: "goal-status", method: "notify", message: "Goal: ..." });
		return;
	}
	if (["start", "pause", "resume", "complete", "clear"].includes(first)) {
		applyGoalAction(first);
		return;
	}
	createGoal(args);
}

function stateData() {
	return {
		model: { provider: "fake", id: "fake-1", name: "Fake Model" },
		sessionFile: state.sessionFile,
		sessionName: null,
		thinkingLevel: "off",
		isStreaming: state.streaming,
		isCompacting: false,
		messageCount: state.messages.length,
		pendingMessageCount: 0,
	};
}

const STATIC_DATA = {
	get_available_models: {
		models: [{ provider: "fake", id: "fake-1", name: "Fake Model" }],
		current: { provider: "fake", id: "fake-1", name: "Fake Model" },
	},
	get_available_thinking_levels: { levels: ["off"] },
	get_session_stats: { tokens: { total: 0 }, cost: 0 },
};

async function waitForContinue() {
	if (!CONTINUE_PATH) return;
	const started = Date.now();
	while (Date.now() - started < CONTINUE_TIMEOUT_MS) {
		try {
			await fs.promises.access(CONTINUE_PATH);
			return;
		} catch {
			await delay(50);
		}
	}
}

/** 一次最小可用的流式 run：第一段 → 等测试创建新页面 → 第二段 → 结束 */
async function streamRun() {
	state.streaming = true;
	out({ type: "agent_start" });
	const partial = { role: "assistant", content: [], stopReason: "pending", timestamp: Date.now() };
	out({ type: "message_start", message: partial });
	out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "第一段" } });
	await delay(80);
	out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "。" } });

	await waitForContinue();
	await delay(80);

	out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "第二段" } });
	const final = {
		role: "assistant",
		content: [{ type: "text", text: "第一段。第二段" }],
		stopReason: "stop",
		timestamp: Date.now(),
	};
	out({ type: "message_end", message: final });
	state.messages.push(final);
	out({ type: "turn_end", message: final, toolResults: [] });
	out({ type: "agent_end", messages: [final], willRetry: false });
	state.streaming = false;
	out({ type: "agent_settled", aborted: false });
}

const rl = readline.createInterface({ input: process.stdin });

// ---------------------------------------------------------------- UI 脚本

let uiSeq = 0;
const pendingUi = new Map();

/** 发一个 extension_ui_request，并等浏览器回答（超时按未回答处理） */
function requestUi(payload) {
	const id = `ui-${(uiSeq += 1)}`;
	out({ type: "extension_ui_request", id, ...payload });
	// 带 timeout 的请求，agent 侧会自己按默认值收尾；这里照做，方便测超时路径
	const wait = Number(payload.timeout) > 0 ? Number(payload.timeout) + 50 : UI_TIMEOUT_MS;
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			pendingUi.delete(id);
			resolve({ timeout: true });
		}, wait);
		pendingUi.set(id, (response) => {
			clearTimeout(timer);
			pendingUi.delete(id);
			resolve(response);
		});
	});
}

async function finishUiTurn(summary) {
	const final = {
		role: "assistant",
		content: [{ type: "text", text: summary }],
		stopReason: "stop",
		timestamp: Date.now(),
	};
	out({ type: "agent_start" });
	out({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } });
	out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: summary } });
	out({ type: "message_end", message: final });
	state.messages.push(final);
	out({ type: "turn_end", message: final, toolResults: [] });
	out({ type: "agent_end", messages: [final], willRetry: false });
	out({ type: "agent_settled", aborted: false });
}

const answerOf = (response) => {
	if (!response) return null;
	if (response.cancelled) return { cancelled: true };
	if (typeof response.confirmed === "boolean") return { confirmed: response.confirmed };
	if (typeof response.value === "string") return { value: response.value };
	return { timeout: true };
};

/** 目标草案评审：模拟 propose_goal_draft（工具参数 → select 评审对话框） */
async function goalDraftRun() {
	out({ type: "agent_start" });
	out({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } });
	const toolCallId = "goal-draft-1";
	out({
		type: "tool_execution_start",
		toolCallId,
		toolName: "propose_goal_draft",
		args: {
			objective: "把目标面板做成可用的",
			acceptanceCriteria: ["目标条显示状态", "评审时能看到验收标准"],
			startImmediately: true,
		},
	});
	const answer = await requestUi({
		method: "select",
		title: "Review generated goal proposal",
		options: ["Start", "Edit", "Cancel"],
	});
	out({
		type: "tool_execution_end",
		toolCallId,
		toolName: "propose_goal_draft",
		result: { content: [{ type: "text", text: "Goal draft cancelled. No goal was saved." }] },
		isError: false,
		durationMs: 5,
	});
	const final = {
		role: "assistant",
		content: [{ type: "text", text: `GOAL_DRAFT ${JSON.stringify(answerOf(answer))}` }],
		stopReason: "stop",
		timestamp: Date.now(),
	};
	out({ type: "message_end", message: final });
	state.messages.push(final);
	out({ type: "turn_end", message: final, toolResults: [] });
	out({ type: "agent_end", messages: [final], willRetry: false });
	out({ type: "agent_settled", aborted: false });
}

/** 全流程：notify / setWidget / set_editor_text 这些单向方法 + 四个对话框 */
async function uiAnswerRun() {
	out({ type: "extension_ui_request", id: "notify-1", method: "notify", message: "扩展通知到了", notifyType: "warning" });
	out({
		type: "extension_ui_request",
		id: "widget-1",
		method: "setWidget",
		widgetKey: "demo",
		widgetLines: ["widget-above-1", "widget-above-2"],
		widgetPlacement: "aboveEditor",
	});
	out({
		type: "extension_ui_request",
		id: "widget-2",
		method: "setWidget",
		widgetKey: "demo",
		widgetLines: ["widget-below-1"],
		widgetPlacement: "belowEditor",
	});
	out({ type: "extension_ui_request", id: "editor-text-1", method: "set_editor_text", text: "扩展填进来的文字" });

	const select = await requestUi({ method: "select", title: "选一个水果", options: ["苹果", "香蕉", "橙子"] });
	const confirm = await requestUi({ method: "confirm", title: "确认执行？", message: "这一步不可撤销。" });
	const input = await requestUi({ method: "input", title: "输入名字", placeholder: "例如 pi" });
	const editor = await requestUi({ method: "editor", title: "编辑文本", prefill: "第一行\n第二行" });

	await finishUiTurn(
		`UI_ANSWER ${JSON.stringify({
			select: answerOf(select),
			confirm: answerOf(confirm),
			input: answerOf(input),
			editor: answerOf(editor),
		})}`,
	);
}

/** 取消路径：Esc / 点遮罩 / 取消按钮都应回 cancelled */
async function uiCancelRun() {
	const esc = await requestUi({ method: "confirm", title: "按 Esc 取消", message: "esc" });
	const overlay = await requestUi({ method: "select", title: "点遮罩取消", options: ["x", "y"] });
	const button = await requestUi({ method: "input", title: "点取消按钮", placeholder: "button" });
	const editor = await requestUi({ method: "editor", title: "编辑器取消", prefill: "不要了" });
	await finishUiTurn(
		`UI_CANCEL ${JSON.stringify({
			esc: answerOf(esc),
			overlay: answerOf(overlay),
			button: answerOf(button),
			editor: answerOf(editor),
		})}`,
	);
}

/** 超时：没人回答时 pi 自己收尾，页面上的对话框不能一直挂着 */
async function uiTimeoutRun() {
	const result = await requestUi({ method: "confirm", title: "会超时的确认", message: "timeout", timeout: 400 });
	await finishUiTurn(`UI_TIMEOUT ${JSON.stringify({ answered: !result.timeout })}`);
}

/** 刷新场景：弹着 select 不回，等新页面从快照里把它接过去 */
async function uiReloadRun() {
	const reload = await requestUi({ method: "select", title: "刷新后还在吗", options: ["在", "不在"] });
	await finishUiTurn(`UI_RELOAD ${JSON.stringify(answerOf(reload))}`);
}


// 让测试能看见进程启动 / 就绪（预热池复用进程的判断依据）
if (logStream) logStream.write(`${JSON.stringify({ type: "fake_pi_start", pid: process.pid })}\n`);
const ready = STARTUP_MS > 0 ? delay(STARTUP_MS) : Promise.resolve();
ready.then(() => {
	if (logStream && !logStream.writableEnded) {
		logStream.write(`${JSON.stringify({ type: "fake_pi_ready", pid: process.pid })}\n`);
	}
});

rl.on("line", async (line) => {
	if (!line.trim()) return;
	await ready;
	let command;
	try {
		command = JSON.parse(line);
	} catch {
		return;
	}
	if (logStream) logStream.write(`${JSON.stringify(command)}\n`);

	// 扩展交互的回答不是命令，没有 response 包
	if (command.type === "extension_ui_response") {
		const respond = pendingUi.get(command.id);
		if (respond) respond(command);
		return;
	}

	const defaults = {
		prompt: { disposition: "started" },
		steer: { disposition: "queued" },
		follow_up: { disposition: "queued" },
		new_session: { cancelled: false },
		switch_session: { cancelled: false },
	};
	// 切会话不是瞬时完成的：这段时间里，排在后面的命令必须先等它结束
	if (command.type === "switch_session" && SWITCH_MS > 0) await delay(SWITCH_MS);
	if (command.type === "switch_session" && typeof command.sessionPath === "string") {
		state.sessionFile = command.sessionPath;
	}
	const goalPrompt =
		GOAL_MODE && command.type === "prompt" && /^\/goal(\s|$)/.test(String(command.message || ""));
	const data = goalPrompt
		? { disposition: "handled" }
		: command.type === "get_state"
			? stateData()
			: command.type === "get_messages"
				? {
						messages: SESSION_ECHO
							? [{ role: "user", content: [{ type: "text", text: `session:${state.sessionFile || ""}` }] }]
							: state.messages,
					}
				: command.type === "get_entries" && GOAL_MODE
					? { entries: goalSession.entries, leafId: goalSession.leafId }
					: command.type === "get_commands" && GOAL_MODE
						? {
								commands: [
									{
										name: "goal",
										description: "Set or view the goal for a long-running task",
										source: "extension",
									},
								],
							}
						: (STATIC_DATA[command.type] ?? defaults[command.type] ?? {});
	out({ id: command.id, type: "response", command: command.type, success: true, data });

	if (goalPrompt) {
		handleGoalPrompt(command.message);
		return;
	}
	if (GOAL_MODE && command.type === "prompt" && String(command.message || "") === "draft-goal") {
		goalDraftRun().catch(() => {});
		return;
	}

	if (STREAM && command.type === "prompt") streamRun().catch(() => {});

	if (UI_MODE && command.type === "prompt") {
		const text = JSON.stringify(command);
		const run = text.includes("ui-answer")
			? uiAnswerRun
			: text.includes("ui-cancel")
				? uiCancelRun
				: text.includes("ui-timeout")
					? uiTimeoutRun
					: text.includes("ui-reload")
						? uiReloadRun
						: null;
		if (run) run().catch(() => {});
	}
});

rl.on("close", () => {
	logStream?.end();
	process.exit(0);
});
