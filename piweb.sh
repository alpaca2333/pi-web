#!/usr/bin/env bash
#
# pi-web 后台启动脚本（Termux / Linux / macOS 通用）
#
#   ./piweb.sh install          初始化：npm 依赖 + pi CLI + tools/plugins.txt 里的插件（可重复跑）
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
#           PI_WEB_NO_BOOTSTRAP=1 start/run 时不再自动补装 pi 和插件
#           PI_WEB_PI_PKG      pi 的 npm 包名，默认 @earendil-works/pi-coding-agent
#           PI_WEB_PLUGINS_FILE  插件清单，默认 tools/plugins.txt
#           PI_WEB_PLUGIN_SCOPE=local  插件装进项目 .pi/settings.json（默认用户级）

set -uo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${PI_WEB_NODE:-$(command -v node || true)}"
STATE_DIR="${PI_WEB_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pi-web}"
PID_FILE="$STATE_DIR/piweb.pid"
LOG_FILE="$STATE_DIR/piweb.log"
MAX_LOG_BYTES=$((5 * 1024 * 1024))
WAIT_START_SECONDS=10
WAIT_STOP_SECONDS=5

PLUGIN_LIST_FILE="${PI_WEB_PLUGINS_FILE:-$APP_DIR/tools/plugins.txt}"
PI_NPM_PKG="${PI_WEB_PI_PKG:-@earendil-works/pi-coding-agent}"
PLUGIN_SCOPE="${PI_WEB_PLUGIN_SCOPE:-user}"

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

need_npm() {
	NPM_BIN="${PI_WEB_NPM:-$(command -v npm || true)}"
	[ -n "$NPM_BIN" ] || die "找不到 npm：Node.js 装好后一般会自带（Termux：pkg install nodejs）"
}

# 解析 pi 可执行文件（PI_BIN 与 server.js 的 --pi 一致）
resolve_pi() {
	PI_CLI="${PI_BIN:-$(command -v pi 2>/dev/null || true)}"
	[ -n "$PI_CLI" ] && [ -x "$PI_CLI" ]
}

strip_ansi() { sed $'s/\033\\[[0-9;]*m//g'; }

# 插件清单：去注释、空行、首尾空白
plugin_list() {
	[ -f "$PLUGIN_LIST_FILE" ] || return 0
	sed 's/#.*$//' "$PLUGIN_LIST_FILE" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$'
}

# pi list 里的源是否已安装（两栏输出里源那一行去掉缩进后精确匹配）
plugin_installed() {
	resolve_pi || return 1
	"$PI_CLI" list 2>/dev/null | strip_ansi \
		| sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -Fxq -- "$1"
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

# ---------------------------------------------------------------- 初始化

# 装 npm 依赖（jsdom，测试用）+ pi CLI + 插件清单里的包。可重复跑，已装的直接跳过。
cmd_install() {
	need_node

	local dry=0 want_pi=1 want_plugins=1 i arg
	for ((i = 0; i < ${#INSTALL_ARGS[@]}; i++)); do
		arg="${INSTALL_ARGS[$i]}"
		case "$arg" in
			--dry-run|-n) dry=1 ;;
			--no-pi) want_pi=0 ;;
			--no-plugins) want_plugins=0 ;;
			*) die "install 不认识参数：$arg（可用：--dry-run --no-pi --no-plugins）" ;;
		esac
	done

	local node_ver major
	node_ver="$("$NODE_BIN" -v 2>/dev/null)"
	major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
	case "$major" in
		''|*[!0-9]*) warn "读不到 Node 版本（$node_ver），跳过版本检查" ;;
		*) [ "$major" -ge 20 ] || die "Node 版本太低（$node_ver）：pi 和 pi-web 都需要 >= 20" ;;
	esac
	ok "Node $node_ver"

	# 1) 项目的 npm 依赖（只有测试用的 jsdom，运行本身零依赖）
	need_npm
	if [ -d "$APP_DIR/node_modules/jsdom" ]; then
		dim "npm 依赖已就绪（node_modules/jsdom）"
	else
		say "安装 npm 依赖…"
		if [ "$dry" -eq 0 ]; then
			(cd "$APP_DIR" && "$NPM_BIN" install --no-audit --no-fund) || die "npm install 失败"
			ok "npm 依赖已安装"
		fi
	fi

	# 2) pi CLI
	if [ "$want_pi" -eq 1 ]; then
		if resolve_pi; then
			ok "pi 已安装：$("$PI_CLI" --version 2>/dev/null | head -n1)（$PI_CLI）"
		elif [ "$dry" -eq 1 ]; then
			say "将安装 pi CLI：npm i -g $PI_NPM_PKG"
		else
			say "安装 pi CLI（npm i -g $PI_NPM_PKG）…"
			"$NPM_BIN" install -g "$PI_NPM_PKG" --no-audit --no-fund \
				|| die "pi 安装失败（可重试，或手动：npm i -g $PI_NPM_PKG）"
			resolve_pi || die "装完了还是找不到 pi：检查 npm 全局 bin 目录是否在 PATH 里"
			ok "pi $("$PI_CLI" --version 2>/dev/null | head -n1) 已安装"
		fi
	fi

	# 3) 插件（pi install 会写进 pi 的 settings.json，重复装同一个源是幂等的）
	local failed=0 total=0 pi_ok=0 src cmd
	if [ "$want_plugins" -eq 1 ]; then
		resolve_pi && pi_ok=1
		if [ "$pi_ok" -eq 0 ] && [ "$dry" -eq 0 ]; then
			die "没有 pi，无法装插件（先装 pi：npm i -g $PI_NPM_PKG）"
		fi
		while IFS= read -r src; do
			[ -n "$src" ] || continue
			total=$((total + 1))
			if [ "$pi_ok" -eq 1 ] && plugin_installed "$src"; then
				dim "插件已安装：$src"
				continue
			fi
			if [ "$dry" -eq 1 ]; then
				if [ "$pi_ok" -eq 1 ]; then
					say "将安装插件：$src"
				else
					say "将安装插件：$src（先装好 pi）"
				fi
				failed=$((failed + 1))
				continue
			fi
			say "安装插件：$src"
			cmd=("$PI_CLI" install "$src")
			[ "$PLUGIN_SCOPE" = "local" ] && cmd+=(-l)
			if "${cmd[@]}"; then
				ok "插件已安装：$src"
			else
				err "插件安装失败：$src"
				failed=$((failed + 1))
			fi
		done <<< "$(plugin_list)"
		[ "$total" -eq 0 ] && dim "插件清单为空：$PLUGIN_LIST_FILE"
	fi

	say ""
	if [ "$dry" -eq 1 ]; then
		dim "（--dry-run：以上命令都没有真的执行）"
		return 0
	fi
	if [ "$failed" -gt 0 ]; then
		err "有 $failed 个包没装上（网络或包名问题），其余已完成"
		return 1
	fi

	# 4) 凭据提示（pi-web 不存密钥，完全用 pi 自己的配置）
	if [ -f "$HOME/.pi/agent/auth.json" ] \
		|| [ -n "${DEEPSEEK_API_KEY:-}${ANTHROPIC_API_KEY:-}${OPENAI_API_KEY:-}${GEMINI_API_KEY:-}${OPENROUTER_API_KEY:-}" ]; then
		ok "已有模型凭据"
	else
		warn "还没有模型凭据：终端里跑一次 pi 选模型/登录，或启动时用 DEEPSEEK_API_KEY 等环境变量"
	fi

	ok "初始化完成"
	dim "启动：$0 start      前台调试：$0 run      查插件：pi list"
}

# start / run 前补装缺失的 pi 和插件（幂等；PI_WEB_NO_BOOTSTRAP=1 关掉）
ensure_bootstrap() {
	[ "${PI_WEB_NO_BOOTSTRAP:-0}" = "1" ] && return 0

	local missing="" src
	resolve_pi || missing="pi CLI"
	if [ -z "$missing" ] && [ -f "$PLUGIN_LIST_FILE" ]; then
		while IFS= read -r src; do
			[ -n "$src" ] || continue
			if ! plugin_installed "$src"; then missing="插件 $src"; break; fi
		done <<< "$(plugin_list)"
	fi
	[ -z "$missing" ] && return 0

	warn "缺少 $missing，先跑一遍初始化（PI_WEB_NO_BOOTSTRAP=1 可跳过）"
	INSTALL_ARGS=()
	cmd_install || { err "初始化失败，手动重试：$0 install"; return 1; }
}

cmd_start() {
	need_node
	ensure_bootstrap || return 1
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
	ensure_bootstrap || return 1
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
INSTALL_ARGS=()
for arg in "$@"; do
	case "$arg" in
		--replace|-r) REPLACE=1 ;;
		-h|--help|help) usage; exit 0 ;;
		*)
			if [ "$CMD" = "install" ]; then INSTALL_ARGS+=("$arg"); else SERVER_ARGS+=("$arg"); fi
			;;
	esac
done

PORT="$(arg_value port "${PI_WEB_PORT:-4399}")"
HOST="$(arg_value host "${PI_WEB_HOST:-127.0.0.1}")"

case "$CMD" in
	install|setup) cmd_install ;;
	start) cmd_start ;;
	stop) cmd_stop ;;
	restart) cmd_restart ;;
	status) cmd_status ;;
	logs|log) cmd_logs ;;
	run) cmd_run ;;
	-h|--help|help) usage ;;
	*) usage; exit 1 ;;
esac
