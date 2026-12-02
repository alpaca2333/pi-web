/**
 * 链路看门狗：把「界面不动」的三种成因分开。
 *
 * 背景：手机上 Termux 被 HyperOS 后台冻结时，TCP 还连着、EventSource 也不报错，
 * 界面只是「一直不动」。以前只能看到含糊的「重连中…」。现在靠后端 bridge_ping
 * 心跳 + 本机 /api/ping 探针，区分：
 *
 *   1. 心跳停了但探针有响应  → 「事件流中断」，并强制重连
 *   2. 探针超时              → 「服务器被冻结」（进程还在，只是不被调度）
 *   3. 探针立刻被拒绝        → 「服务器已退出」（进程没了）
 *   4. 事件恢复              → 回到「已连接」
 *
 * Run: node test/link-watchdog.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const errors = [];
process.on("unhandledRejection", (reason) => errors.push(`unhandledRejection: ${reason?.stack || reason}`));
process.on("uncaughtException", (err) => errors.push(`uncaughtException: ${err.stack || err}`));

async function waitFor(fn, { timeout = 8000, interval = 20, label = "condition" } = {}) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		try {
			const value = await fn();
			if (value) return value;
		} catch {
			/* keep polling */
		}
		await delay(interval);
	}
	throw new Error(`timeout waiting for ${label}`);
}

/** EventSource 桩：不真的连，但要模拟「连上了」的 onopen 时序 */
class EventSourceStub {
	constructor(url) {
		this.url = url;
		this.closed = false;
		EventSourceStub.instances.push(this);
		// 故意比巡检的断言慢一拍：测试要能先看到「事件流中断」，再看到它自愈
		setTimeout(() => {
			if (!this.closed) this.onopen?.();
		}, 300).unref?.();
	}
	close() {
		this.closed = true;
	}
}
EventSourceStub.instances = [];

/**
 * @param {"ok"|"timeout"|"refused"} probeMode  探针本轮的行为
 * @param {number} probeMs                      拒绝时消耗的假耗时
 */
function makeFetch(probeMode, probeMs = 0) {
	return async (input, init) => {
		const url = String(input);
		if (url.includes("/api/ping")) {
			if (probeMode === "ok") {
				return { ok: true, status: 200, json: async () => ({ ok: true, pi: "running" }) };
			}
			if (probeMode === "refused") {
				await delay(probeMs);
				throw new TypeError("Failed to fetch");
			}
			// timeout：模拟「TCP 握手成功但一个字也不回」，只能靠 abort 结束
			return await new Promise((_, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		}
		// 其余接口给个能用的空壳，让 boot 流程别卡住
		return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
	};
}

async function openPage(importId, probeMode, probeMs, base = "http://127.0.0.1:4399/") {
	const html = await fs.readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	const dom = new JSDOM(html, { url: base, pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.localStorage = window.localStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Event = window.Event;
	globalThis.KeyboardEvent = window.KeyboardEvent;
	globalThis.Node = window.Node;
	globalThis.BroadcastChannel = undefined;
	globalThis.EventSource = EventSourceStub;
	globalThis.fetch = makeFetch(probeMode, probeMs);
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	// 把 25s 的停滞阈值压到 120ms，巡检由测试手动触发
	globalThis.__PI_WEB_LINK_CFG__ = { stallMs: 120, probeTimeoutMs: 60, reconnectGapMs: 0, tickMs: 1e9 };
	globalThis.__PI_WEB_LINK_TEST__ = true;

	await import(`${path.join(projectRoot, "web", "app.js")}?link=${importId}`);
	const link = globalThis.__piWebLink;
	assert.ok(link, "测试钩子应暴露 __piWebLink");
	const $ = (id) => window.document.getElementById(id);
	return {
		window,
		$,
		link,
		text: () => $("conn-text").textContent,
		dotClass: () => $("conn-dot").className,
		tooltip: () => $("conn-text").title,
	};
}

async function main() {
	// ---- 1. 后端活着但事件流没数据：应报「事件流中断」并强制重连
	{
		const page = await openPage(1, "ok");
		await waitFor(() => page.text() === "已连接", { label: "初始已连接" });
		const before = EventSourceStub.instances.length;
		page.link.LINK.lastSseAt = Date.now() - 1000;
		await page.link.linkTick();
		await delay(20);
		assert.match(page.text(), /事件流中断/, `探针正常时应报事件流中断，实际：${page.text()}`);
		assert.match(page.dotClass(), /\bwarn\b/, "事件流中断应是黄色状态点");
		assert.match(page.tooltip(), /事件流没有数据/, "tooltip 应说明是事件流断了");
		assert.ok(EventSourceStub.instances.length > before, "应强制重建 EventSource");
		console.log(`✓ 后端活着、流断了 → "${page.text()}"，已强制重连`);
	}

	// ---- 2. 探针超时：进程还在但被冻住
	{
		const page = await openPage(2, "timeout");
		await waitFor(() => page.text() === "已连接", { label: "初始已连接" });
		page.link.LINK.lastSseAt = Date.now() - 1000;
		await page.link.linkTick();
		await delay(20);
		assert.match(page.text(), /服务器被冻结/, `探针超时应报被冻结，实际：${page.text()}`);
		assert.match(page.dotClass(), /\boff\b/, "被冻结应是红色状态点");
		assert.match(page.tooltip(), /SIGSTOP/, "tooltip 应指出是 SIGSTOP（被系统冻结）");
		console.log(`✓ 探针超时 → "${page.text()}"`);
	}

	// ---- 3. 探针被秒拒：进程已经退出
	{
		const page = await openPage(3, "refused", 5);
		await waitFor(() => page.text() === "已连接", { label: "初始已连接" });
		page.link.LINK.lastSseAt = Date.now() - 1000;
		await page.link.linkTick();
		await delay(20);
		assert.match(page.text(), /服务器已退出/, `探针被拒应报已退出，实际：${page.text()}`);
		assert.match(page.tooltip(), /拒绝连接/, "tooltip 应指出端口拒绝连接");
		console.log(`✓ 探针被拒绝 → "${page.text()}"`);
	}

	// ---- 4. 事件恢复：状态点回到绿色「已连接」
	{
		const page = await openPage(4, "timeout");
		await waitFor(() => page.text() === "已连接", { label: "初始已连接" });
		page.link.LINK.lastSseAt = Date.now() - 1000;
		await page.link.linkTick();
		await delay(20);
		assert.match(page.text(), /服务器被冻结/);
		// 解冻：下游来了一条事件（心跳或真实数据）
		page.link.markSseAlive();
		assert.equal(page.text(), "已连接", "收到事件后应立刻恢复为已连接");
		assert.match(page.dotClass(), /\bon\b/, "恢复后应是绿色状态点");
		console.log(`✓ 解冻后一条事件即可恢复 → "${page.text()}"`);
	}

	// ---- 5. 远程部署：同样的超时不能再说成「被冻结」
	{
		const page = await openPage(5, "timeout", 0, "https://pi.example.com/");
		await waitFor(() => page.text() === "已连接", { label: "初始已连接" });
		page.link.LINK.lastSseAt = Date.now() - 1000;
		await page.link.linkTick();
		await delay(20);
		assert.match(page.text(), /服务器无响应/, "远程部署应报无响应而不是被冻结");
		assert.doesNotMatch(page.text(), /系统冻结/, "远程部署不该甩锅给省电策略");
		assert.doesNotMatch(page.tooltip(), /SIGSTOP/, "远程部署的 tooltip 不该提 SIGSTOP");
		assert.match(page.tooltip(), /进程卡住|网络/, "远程部署应指向进程或网络");
		console.log(`✓ 远程部署超时 → "${page.text()}"（不再误报 SIGSTOP）`);
	}

	if (errors.length) throw new Error(`页面报错：\n${errors.join("\n")}`);
	console.log("Link watchdog test passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
