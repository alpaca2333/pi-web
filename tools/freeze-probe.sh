#!/data/data/com.termux/files/usr/bin/bash
# freeze-probe.sh — 判定 Termux 后台"冻结"到底是 被 SIGSTOP / 被杀 / 只是断网
#
#   ./freeze-probe.sh start     后台开始打点（2s 一次）
#   ./freeze-probe.sh stop      停止
#   ./freeze-probe.sh report    分析：时间戳断层 = 被冻/被睡；日志突然结束 = 被杀
#   ./freeze-probe.sh watch     前台实时看状态（看 cpuset 掉到 background/restricted）
#
# 打点内容：epoch, uptime, /proc/self/status 的 State, cpuset 组, 每 30s 一次网络探测

set -u
SELF="$(readlink -f "$0")"
LOG="$HOME/freeze-probe.log"
PIDF="$HOME/.freeze-probe.pid"

tick() {
    n=0
    while :; do
        st=$(awk '/^State:/{print $2; exit}' /proc/self/status 2>/dev/null)
        cs=$(awk -F: '$2=="cpuset"{print $3; exit}' /proc/self/cgroup 2>/dev/null | tr -d ' ')
        n=$((n+1))
        printf '%s %s %s %s\n' "$(date +%s)" "$n" "${st:-?}" "${cs:-?}" >> "$LOG"

        # 每 15 个 tick（30s）探一次网络可达性，区分"没冻但断网"
        if [ $((n % 15)) -eq 0 ]; then
            code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 https://api.deepseek.com/ 2>/dev/null)
            printf '%s net %s\n' "$(date +%s)" "${code:-fail}" >> "$LOG"
        fi
        sleep 2
    done
}

case "${1:-report}" in
  start)
    [ -f "$PIDF" ] && kill "$(cat "$PIDF")" 2>/dev/null
    : > "$LOG"
    nohup "$SELF" _tick >/dev/null 2>&1 &
    echo $! > "$PIDF"
    echo "started pid=$(cat "$PIDF")  log=$LOG"
    echo "→ 现在执行: termux-wake-lock ; 然后息屏 10 分钟，回来跑 ./freeze-probe.sh report"
    ;;
  _tick) tick ;;
  stop)
    kill "$(cat "$PIDF")" 2>/dev/null; rm -f "$PIDF"; echo stopped ;;
  watch)
    while :; do
      printf '\r%s  state=%s  cpuset=%s   ' "$(date +%T)" \
        "$(awk '/^State:/{print $2;exit}' /proc/self/status)" \
        "$(awk -F: '$2=="cpuset"{print $3;exit}' /proc/self/cgroup | tr -d ' ')"
      sleep 1
    done ;;
  report)
    [ -s "$LOG" ] || { echo "没有日志，先 start"; exit 1; }
    python3 - "$LOG" <<'PY'
import sys
rows=[l.split() for l in open(sys.argv[1]) if l.strip()]
ts=[(int(r[0]),r[2] if len(r)>2 else '?',r[3] if len(r)>3 else '?') for r in rows if len(r)>1 and r[1]!='net']
net=[(int(r[0]),r[2]) for r in rows if r[1]=='net']
print(f"打点数 {len(ts)}  覆盖 {ts[-1][0]-ts[0][0]}s  最后一条 {ts[-1][0]}")
gaps=[(a[0],b[0],b[0]-a[0]) for a,b in zip(ts,ts[1:]) if b[0]-a[0]>4]
if not gaps:
    lost=ts[-1][0]
    print("✅ 没有时间断层 → 没被 SIGSTOP。若功能仍失效，看网络/上层进程：")
else:
    tot=sum(g[2] for g in gaps)
    print(f"❌ 发现 {len(gaps)} 段时间断层，累计 {tot}s（>4s 即异常）")
    for a,b,d in gaps[:15]: print(f"   {a} → {b}  停了 {d}s")
    print("   断层前后 state 是 S/T 而不是 R → 进程被 SIGSTOP（cached app freezer）")
    print("   断层后日志直接消失 → 进程被杀（LMK / OEM 杀手），不是冻结")
print("cpuset 记录（掉到 background / restricted 就是掉出前台身份）:")
seen={}
for _,_,c in ts: seen[c]=seen.get(c,0)+1
for c,n in sorted(seen.items(),key=lambda x:-x[1]): print(f"   {c}: {n} 次")
if net:
    bad=[n for n in net if n[1] not in ('200','204','401','403','404')]
    print(f"网络探测 {len(net)} 次，失败 {len(bad)} 次" + ("  ← 断网型故障" if len(bad)>len(net)/2 else ""))
PY
    ;;
  *) echo "用法: $0 {start|stop|report|watch}"; exit 1 ;;
esac
