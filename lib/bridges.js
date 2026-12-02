/**
 * Global registry of browser clients -> pi processes, plus the prewarm pool.
 *
 * `pi --mode rpc` cold start takes a couple of seconds, so the server keeps one
 * unowned process ready and hands it to the next browser tab. This module owns
 * lifecycle policy (adoption, idle reaping, shutdown, key-change restarts);
 * the per-process mechanics live in Bridge.
 */

import path from "node:path";
import { IDLE_TIMEOUT_MS } from "./config.js";
import { log } from "./log.js";
import { Bridge } from "./bridge.js";

export const bridges = new Map();

// ---------------------------------------------------------------------------
// 预热池
//
// `pi --mode rpc` 冷启动（载入模型目录、扩展、技能）要 2 秒左右，而切会话
// 本身只要几十毫秒。所以服务端先养一个待命进程：浏览器连上来时直接接管，
// 第一个命令就不用等冷启动；被接管后再在后台补一个给下一个标签页。
// 待命进程不会创建会话文件（pi 要到第一次 prompt 才写盘）。
// 内存紧张时可以 PI_WEB_PREWARM=0 关掉。
// ---------------------------------------------------------------------------
export const PREWARM = !/^(0|false|off|no)$/i.test(String(process.env.PI_WEB_PREWARM ?? "1"));
const warmBridges = [];
let warmTimer = null;

export function scheduleWarm(delay = 60) {
	if (!PREWARM || warmTimer) return;
	warmTimer = setTimeout(() => {
		warmTimer = null;
		spawnWarm();
	}, delay);
	warmTimer.unref?.();
}

function onWarmFailure(bridge, delay) {
	// 由 Bridge 在预热进程 error/exit 时回调：摘掉这条，过一会儿再补
	const index = warmBridges.indexOf(bridge);
	if (index !== -1) warmBridges.splice(index, 1);
	scheduleWarm(delay);
}

function spawnWarm() {
	if (!PREWARM || warmBridges.length > 0) return;
	const bridge = new Bridge(`warm-${Date.now().toString(36)}`);
	bridge.warm = true;
	bridge.onWarmFailure = onWarmFailure;
	warmBridges.push(bridge);
	bridge.ensureProcess();
}

/** 取一个活着的待命进程；已经挂掉的直接丢弃 */
function takeWarmBridge() {
	while (warmBridges.length) {
		const bridge = warmBridges.pop();
		if (bridge.proc && !bridge.dead && bridge.proc.exitCode === null) {
			bridge.warm = false;
			bridge.onWarmFailure = null;
			return bridge;
		}
		bridge.stop();
	}
	return null;
}

export function getBridge(clientId) {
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
		log(`no warm pi left, create a new bridge for client ${clientId.slice(0, 8)}`);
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
export function runningSessions() {
	const live = new Map();
	for (const bridge of bridges.values()) {
		if (!bridge.running || !bridge.sessionFile) continue;
		if (!bridge.proc || bridge.dead) continue;
		const key = path.resolve(bridge.sessionFile);
		if (!live.has(key)) live.set(key, { clientId: bridge.clientId, subscribers: bridge.subscribers.size });
	}
	return live;
}

/** Drop pi processes that have had no subscribers and no run for a long time. */
export function reapIdle() {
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
}

export function stopAllBridges() {
	for (const bridge of bridges.values()) bridge.stop();
	for (const bridge of warmBridges) bridge.stop();
}

/**
 * key 改完之后让新进程用上新值：
 * - 正在跑的 run 不动（不能为了换 key 打断生成），结束后它自己会退出；
 * - 已开过会话的标签页也不动（免得把当前对话丢掉），提示用户新开标签页；
 * - 发起请求的那个标签页，如果还是空对话（没在跑、也没会话文件），直接重启它的进程；
 * - 预热池清空重开，下一个标签页拿到的一定是新 key。
 * 返回 { restarted, applied }：applied 表示「当前这个标签页已经用上新 key」。
 */
export function applyProviderKeys(requesterId = null) {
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
