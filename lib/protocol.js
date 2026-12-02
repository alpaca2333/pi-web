/**
 * Browser <-> server protocol policy.
 *
 * The browser talks to the server with a small whitelist of pi RPC commands;
 * everything else is rejected before it reaches the child process.
 */

// Commands the browser is allowed to send. Deliberately excludes `bash` and
// anything that writes files outside the session.
export const ALLOWED_COMMANDS = new Set([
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

export const MAX_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

export const IMAGE_COMMANDS = new Set(["prompt", "steer", "follow_up"]);

// 需要浏览器回答的扩展交互（其余方法 notify/setStatus/setTitle 是单向的）
export const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

// 一个进程最多同时挂几个未回答的扩展对话请求（防止扩展刷屏把内存吃光）
export const MAX_PENDING_DIALOGS = 8;
