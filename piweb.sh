#!/usr/bin/env bash
#
# pi-web 后台启动脚本（Termux / Linux / macOS 通用）
#
#   ./piweb.sh start            后台启动（已在运行就直接报告，不会起第二份）
#   ./piweb.sh start --replace  先清掉本目录手动启动的旧 node server.js 再启动
#   ./piweb.sh stop             停止（SIGTERM，5 秒后仍在就 SIGKILL）
#   ./piweb.sh restart          停 + 起（改了 server.js 之后用这个）
#   ./piweb.sh status           进程 / 端口 / 工作目录 / 正在跑的会话数
#   ./piweb.sh logs             跟踪日志（Ctrl-C 只退出 tail，不影响服务）
#   ./piweb.sh run              前台运行，方便看报错
#
# 额外参数会原样传给 server.js，例如：
#   ./piweb.sh start --port 4400 --cwd ~/Projects/my-app --pi-args "--provider deepseek"
#
# 环境变量：PI_WEB_PORT / PI_WEB_HOST（与 server.js 一致）
#           PI_WEB_STATE_DIR   pid 与日志目录，默认 ~/.local/state/pi-web
#           PI_WEB_NO_WAKELOCK=1  不申请 Termux 唤醒锁（默认申请，避免息屏被杀）

set -uo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${PI_WEB_NODE:-$(command -v node || true)}"
STATE_DIR="${PI_WEB_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pi-web}"
PID_FILE="$STATE_DIR/piweb.pid"
LOG_FILE="$STATE_DIR/piweb.log"
MAX_LOG_BYTES=$((5 * 1024 * 1024))
WAIT_START_SECONDS=10
WAIT_STOP_SECONDS=5

# ---------------------------------------------------------------- 小工具

c_reset=$'\033[0m'; c_dim=$'\033[2m'; c_red=$'\033[31m'; c_green=$'\033[32m'; c_yellow=$'\033[33m'
if [ ! -t 1 ]; then c_reset=""; c_dim=""; c_red=""; c_green=""; c_yellow=""; fi

say()  { printf '%s\n' "$*"; }
ok()   { printf '%s✓%s %s\n' "$c_green" "$c_reset" "$*"; }
warn() { printf '%s!%s %s\n' "$c_yellow" "$c_reset" "$*"; }
err()  { printf '%s✗%s %s\n' "$c_red" "$c_reset" "$*" >&2; }
dim()  { printf '%s%s%s\n' "$c_dim" "$*" "$c_reset"; }

die() { err "$*"; exit 1; }

need_node() {
	[ -n "$NODE_BIN" ] || die "找不到 node：请先安装 Node.js >= 20"
	[ -f "$APP_DIR/server.js" ] || die "找不到 $APP_DIR/server.js（脚本要放在 pi-web 目录里）"
}

# 从传给 server.js 的参数里取出 --port / --host（没给就用环境变量/默认值）
arg_value() {
	local key="$1" fallback="$2" i
	for ((i = 0; i < ${#SERVER_ARGS[@]}; i++)); do
		if [ "${SERVER_ARGS[i]}" = "--$key" ]; then
			printf '%s' "${SERVER_ARGS[i + 1]:-$fallback}"
			return
		fi
	done
	printf '%s' "$fallback"
}

read_pid() {
	[ -f "$PID_FILE" ] || return 1
	local pid
	pid="$(tr -dc '0-9' <"$PID_FILE" 2>/dev/null)"
	[ -n "$pid" ] || return 1
	printf '%s' "$pid"
}

pid_alive() {
	local pid="${1:-}"
	[ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

# 判断本机端口是否已被监听
# 注意：Termux 自带 bash 的 /dev/tcp 实际上连不上（总是报失败），不能用；
# 改用 node 的 net.connect（脚本本来就需要 node）。
port_open() {
	local host="$1" port="$2"
	[ -n "$NODE_BIN" ] || return 1
	"$NODE_BIN" -e '
		const s = require("net").connect({ host: process.argv[1], port: Number(process.argv[2]) });
		const done = (ok) => { s.destroy(); process.exit(ok ? 0 : 1); };
		s.on("connect", () => done(true));
		s.on("error", () => done(false));
		setTimeout(() => done(false), 800).unref();
	' "$host" "$port" >/dev/null 2>&1
}

http_get() {
	command -v curl >/dev/null 2>&1 || return 1
	curl -fsS --max-time 3 "$1" 2>/dev/null
}

# 找出「本目录下、命令行里带 server.js 的 node 进程」（手动启动的旧实例）
discover_server_pids() {
	local p cmd cwd
	for p in /proc/[0-9]*; do
		p="${p#/proc/}"
		[ "$p" = "$$" ] && continue
		cmd="$(cmdline_of "$p")" || continue
		case "$cmd" in
			*node*server.js*) ;;
			*) continue ;;
		esac
		cwd="$(readlink "/proc/$p/cwd" 2>/dev/null)" || continue
		[ "$cwd" = "$APP_DIR" ] && printf '%s\n' "$p"
	done
}

cmdline_of() {
	tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null | sed 's/ *$//'
}

# 正在监听某个端口的进程
# 1) 优先用 lsof；
# 2) Termux/Android 上 SELinux 不让 lsof 看别人的 socket，退回扫本目录的
#    node server.js，按命令行里的 --port 匹配（没写 --port 就算默认端口）。
port_pids() {
	local port="$1" pids=""
	if command -v lsof >/dev/null 2>&1; then
		pids="$(lsof -ti "tcp:$port" -sTCP:LISTEN 2>/dev/null | sort -u | tr '\n' ' ' | sed 's/ *$//')"
	fi
	if [ -z "$pids" ]; then
		local p cmd pport
		for p in $(discover_server_pids); do
			cmd="$(cmdline_of "$p")"
			pport="$(printf '%s' "$cmd" | sed -n 's/.*--port[ =]\([0-9][0-9]*\).*/\1/p')"
			# 命令行里没写 --port 时只能按 server.js 的默认端口算。
			# 绝不能拿脚本自己的 PI_WEB_PORT 去猜（会认错进程，杀错东西）。
			[ -n "$pport" ] || pport=4399
			[ "$pport" = "$port" ] && pids="$pids $p"
		done
	fi
	printf '%s' "${pids# }"
}

# 这个 pid 是不是本项目的 node server.js（读不到 /proc 时按「是」处理，交给 lsof 判断）
is_piweb_pid() {
	local pid="$1" cmd cwd
	cmd="$(cmdline_of "$pid")" || return 0
	[ -n "$cmd" ] || return 1
	case "$cmd" in
		*server.js*) ;;
		*) return 1 ;;
	esac
	cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || return 0
	[ "$cwd" = "$APP_DIR" ]
}

wake_lock() {
	[ "${PI_WEB_NO_WAKELOCK:-0}" = "1" ] && return 0
	command -v termux-wake-lock >/dev/null 2>&1 || return 0
	termux-wake-lock >/dev/null 2>&1 || true
}

wake_unlock() {
	command -v termux-wake-unlock >/dev/null 2>&1 || return 0
	termux-wake-unlock >/dev/null 2>&1 || true
}

rotate_log() {
	mkdir -p "$STATE_DIR"
	[ -f "$LOG_FILE" ] || return 0
	local size
	size="$(wc -c <"$LOG_FILE" 2>/dev/null | tr -dc '0-9')"
	[ -n "$size" ] || return 0
	if [ "$size" -gt "$MAX_LOG_BYTES" ]; then
		mv -f "$LOG_FILE" "$LOG_FILE.1"
	fi
}

# ---------------------------------------------------------------- 子命令

cmd_start() {
	need_node
	mkdir -p "$STATE_DIR"

	local pid
	if pid="$(read_pid)" && pid_alive "$pid" && is_piweb_pid "$pid"; then
		ok "已在运行（pid $pid，http://$HOST:$PORT）"
		dim "需要应用 server.js 的改动请用：$0 restart"
		return 0
	fi
	# pid 文件陈旧（进程没了，或 pid 被别的进程复用）
	[ -f "$PID_FILE" ] && dim "清理过期 pid 文件"
	rm -f "$PID_FILE"

	if port_open 127.0.0.1 "$PORT"; then
		local holders p foreign=""
		holders="$(port_pids "$PORT")"
		for p in $holders; do
			is_piweb_pid "$p" || foreign="$foreign $p"
		done

		if [ -n "$foreign" ]; then
			err "端口 $PORT 被非 pi-web 进程占用：$foreign"
			for p in $foreign; do dim "  $p $(cmdline_of "$p")"; done
			return 1
		fi

		if [ "$REPLACE" -eq 1 ]; then
			if [ -z "$holders" ]; then
				die "端口 $PORT 已被占用，但找不到占用进程（需要 lsof）：请手动 kill"
			fi
			warn "端口 $PORT 被旧实例占用，先结束：$holders"
			# shellcheck disable=SC2086
			kill -TERM $holders 2>/dev/null
			local i
			for i in $(seq 1 20); do
				port_open 127.0.0.1 "$PORT" || break
				sleep 0.25
			done
			if port_open 127.0.0.1 "$PORT"; then
				# shellcheck disable=SC2086
				kill -KILL $holders 2>/dev/null
				sleep 0.5
			fi
			port_open 127.0.0.1 "$PORT" && die "端口 $PORT 仍被占用"
		else
			err "端口 $PORT 已被旧实例占用：${holders:-未知进程}"
			for p in $holders; do dim "  $p $(cmdline_of "$p")"; done
			dim "  让脚本接管：$0 start --replace"
			return 1
		fi
	fi

	rotate_log
	wake_lock

	cd "$APP_DIR" || die "无法进入 $APP_DIR"
	dim "启动：node server.js ${SERVER_ARGS[*]:-}"
	# nohup：关掉终端/SSH 断开也不收 SIGHUP；$! 就是 node 的 pid
	nohup "$NODE_BIN" server.js "${SERVER_ARGS[@]}" >>"$LOG_FILE" 2>&1 &
	pid=$!
	printf '%s\n' "$pid" >"$PID_FILE"

	local waited=0
	while [ "$waited" -lt $((WAIT_START_SECONDS * 10)) ]; do
		if ! pid_alive "$pid"; then
			rm -f "$PID_FILE"
			err "启动失败，日志最后几行："
			tail -n 20 "$LOG_FILE" >&2
			return 1
		fi
		if http_get "http://127.0.0.1:$PORT/api/info" >/dev/null; then
			ok "已启动（pid $pid）http://$HOST:$PORT"
			dim "日志：$LOG_FILE"
			return 0
		fi
		sleep 0.1
		waited=$((waited + 1))
	done

	warn "进程在跑（pid $pid），但 ${WAIT_START_SECONDS}s 内没有响应 /api/info"
	dim "看日志：$0 logs"
	return 1
}

cmd_stop() {
	local pid holders
	if ! pid="$(read_pid)"; then
		holders="$(port_pids "$PORT")"
		if [ -n "$holders" ]; then
			local p ours="" foreign=""
			for p in $holders; do
				if is_piweb_pid "$p"; then ours="$ours $p"; else foreign="$foreign $p"; fi
			done
			[ -n "$foreign" ] && die "端口 $PORT 被非 pi-web 进程占用：$foreign（不会动它）"
			pid="${ours# }"
			pid="${pid%% *}"
			dim "没有 pid 文件，按端口 $PORT 找到 pid $pid"
		fi
	fi

	if [ -z "${pid:-}" ]; then
		wake_unlock
		if port_open 127.0.0.1 "$PORT"; then
			warn "端口 $PORT 有进程在监听，但无法确认是本项目的 pi-web（没有 pid 文件）：不会动它"
			dim "  自己确认后：lsof -i :$PORT  或  ps -ef | grep server.js"
			return 1
		fi
		ok "没有在运行的实例（端口 $PORT 空闲，无 pid 文件）"
		return 0
	fi

	if ! pid_alive "$pid"; then
		rm -f "$PID_FILE"
		wake_unlock
		ok "进程已不在（清理了过期的 pid 文件）"
		return 0
	fi

	# pid 文件也可能是陈旧的（pid 被别的进程复用了）：不是本项目的就不动
	if ! is_piweb_pid "$pid"; then
		warn "pid $pid 不是本目录的 pi-web（$(cmdline_of "$pid")），不动它"
		rm -f "$PID_FILE"
		wake_unlock
		return 1
	fi

	dim "停止 pid $pid（$(cmdline_of "$pid")）…"
	kill -TERM "$pid" 2>/dev/null
	local waited=0
	while [ "$waited" -lt $((WAIT_STOP_SECONDS * 10)) ]; do
		pid_alive "$pid" || break
		sleep 0.1
		waited=$((waited + 1))
	done
	if pid_alive "$pid"; then
		warn "${WAIT_STOP_SECONDS}s 没退出，强制结束"
		kill -KILL "$pid" 2>/dev/null
	fi
	rm -f "$PID_FILE"
	wake_unlock
	ok "已停止"
}

cmd_restart() {
	cmd_stop
	cmd_start
}

cmd_status() {
	need_node
	local pid running=0
	if pid="$(read_pid)" && pid_alive "$pid"; then
		ok "运行中（pid $pid）"
		running=1
	else
		warn "没有运行中的实例（pid 文件：${PID_FILE}）"
		local found
		found="$(discover_server_pids | tr '\n' ' ')"
		[ -n "$found" ] && dim "本目录下另有旧实例：$found"
	fi

	if port_open 127.0.0.1 "$PORT"; then
		say "  端口：$HOST:$PORT ${c_green}监听中${c_reset}（pid $(port_pids "$PORT")）"
	else
		say "  端口：$HOST:$PORT ${c_red}未监听${c_reset}"
	fi

	if [ "$running" -eq 1 ]; then
		local info sessions busy
		info="$(http_get "http://127.0.0.1:$PORT/api/info")"
		if [ -n "$info" ]; then
			say "  工作目录：$(printf '%s' "$info" | sed -n 's/.*"cwd":"\([^"]*\)".*/\1/p')"
			say "  uptime：$(printf '%s' "$info" | sed -n 's/.*"uptimeMs":\([0-9]*\).*/\1/p' | awk '{printf "%d 分钟\n", $1/60000}')"
		fi
		sessions="$(http_get "http://127.0.0.1:$PORT/api/sessions")"
		if [ -n "$sessions" ]; then
			busy="$(printf '%s' "$sessions" | grep -o '"running":true' | wc -l | tr -d ' ')"
			say "  运行中的会话：$busy"
		fi
	fi
	say "  日志：$LOG_FILE"
}

cmd_logs() {
	[ -f "$LOG_FILE" ] || die "还没有日志：$LOG_FILE"
	tail -n 60 -f "$LOG_FILE"
}

cmd_run() {
	need_node
	cd "$APP_DIR" || die "无法进入 $APP_DIR"
	exec "$NODE_BIN" server.js "${SERVER_ARGS[@]}"
}

usage() {
	# 打印文件头部的注释块（跳过 shebang，遇到第一行非注释就停）
	awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"
}

# ---------------------------------------------------------------- main

CMD="${1:-start}"
shift 2>/dev/null || true

REPLACE=0
SERVER_ARGS=()
for arg in "$@"; do
	case "$arg" in
		--replace|-r) REPLACE=1 ;;
		-h|--help|help) usage; exit 0 ;;
		*) SERVER_ARGS+=("$arg") ;;
	esac
done

PORT="$(arg_value port "${PI_WEB_PORT:-4399}")"
HOST="$(arg_value host "${PI_WEB_HOST:-127.0.0.1}")"

case "$CMD" in
	start) cmd_start ;;
	stop) cmd_stop ;;
	restart) cmd_restart ;;
	status) cmd_status ;;
	logs|log) cmd_logs ;;
	run) cmd_run ;;
	-h|--help|help) usage ;;
	*) usage; exit 1 ;;
esac
