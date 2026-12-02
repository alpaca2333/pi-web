/**
 * 全屏（Fullscreen API）测试（不需要真实 pi）。
 *
 * 守护这几件事：
 *   1. 支持全屏时右上角按钮出现；不支持时保持隐藏、也不去调用；
 *   2. 进页面会自动请求一次全屏（浏览器通常会以「缺少用户手势」拒绝）；
 *   3. 被拒后把请求挂到第一次 click / keydown 上重试，成功一次即收手；
 *   3b. 点在输入框上的手势不抢全屏（全屏改视口会撞软键盘动画，安卓上导致
 *      「键盘弹了但没光标、打不了字」）；
 *   4. 全屏中按钮变成「退出全屏」图标与高亮态；
 *   5. 手动退出全屏后，下一次点击不会再自动进入。
 *
 * Run: node test/fullscreen.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const errors = [];
process.on("unhandledRejection", (reason) => {
	errors.push(`unhandledRejection: ${reason?.stack || reason}`);
	process.exitCode = 1;
});
process.on("uncaughtException", (err) => {
	errors.push(`uncaughtException: ${err.stack || err}`);
	process.exitCode = 1;
});

const RPC = {
	get_available_models: { models: [] },
	get_state: { model: null, sessionFile: null, sessionName: null, thinkingLevel: "off" },
	get_available_thinking_levels: { levels: ["off"] },
	get_messages: { messages: [] },
	get_session_stats: null,
};

class EventSourceStub {
	constructor() {
		this.onopen = null;
		this.onerror = null;
		this.onmessage = null;
		setTimeout(() => this.onopen?.(), 0);
	}
	close() {}
}

/**
 * 在 jsdom 里装一个可编排的 Fullscreen API：
 * - allowGesture=true 之前，requestFullscreen 一律当作「缺少用户手势」拒绝；
 * - 之后调用成功，并把 document.fullscreenElement 设成 <html>、派发 fullscreenchange。
 */
function installFullscreenStub(window, { supported = true } = {}) {
	const state = { requests: 0, exits: 0, current: null, allowGesture: false };
	const doc = window.document;
	Object.defineProperty(doc, "fullscreenElement", { configurable: true, get: () => state.current });
	Object.defineProperty(doc, "fullscreenEnabled", { configurable: true, get: () => supported });
	if (!supported) return state;

	doc.documentElement.requestFullscreen = function requestFullscreen() {
		state.requests += 1;
		if (!state.allowGesture) return Promise.reject(new Error("not allowed by user gesture"));
		state.current = doc.documentElement;
		doc.dispatchEvent(new window.Event("fullscreenchange"));
		return Promise.resolve();
	};
	doc.exitFullscreen = function exitFullscreen() {
		state.exits += 1;
		state.current = null;
		doc.dispatchEvent(new window.Event("fullscreenchange"));
		return Promise.resolve();
	};
	return state;
}

async function boot({ supported = true } = {}) {
	const html = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

	const fs = installFullscreenStub(window, { supported });

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.localStorage = window.localStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Element = window.Element;
	globalThis.Event = window.Event;
	globalThis.MouseEvent = window.MouseEvent;
	globalThis.KeyboardEvent = window.KeyboardEvent;
	globalThis.Node = window.Node;
	globalThis.EventSource = EventSourceStub;
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		if (url.startsWith("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/project" }) };
		if (url.startsWith("/api/sessions")) return { ok: true, json: async () => ({ sessions: [] }) };
		if (url.startsWith("/api/command")) {
			const body = JSON.parse(init.body || "{}");
			return { ok: true, json: async () => ({ data: RPC[body.type] ?? null }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?v=${Math.random()}`);
	await delay(120);
	return { window, doc: window.document, fs };
}

const click = (window, node) => node.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));

async function main() {
	// ---- 支持全屏：按钮出现，加载时自动请求一次但被拒 ----
	const { window, doc, fs } = await boot({ supported: true });
	const btn = doc.getElementById("toggle-fullscreen");
	assert.ok(btn, "index.html 里应有全屏按钮");
	assert.equal(btn.classList.contains("hidden"), false, "支持的浏览器应显示全屏按钮");
	assert.equal(fs.requests, 1, "进页面应自动请求一次全屏");
	assert.equal(doc.fullscreenElement, null, "自动请求被拒后不应处于全屏");
	assert.equal(btn.getAttribute("aria-pressed"), "false");
	console.log("✓ 进页面自动请求     被拒后不报错、按钮可用");

	// ---- 点在输入框上的手势不抢全屏（会和软键盘动画打架）----
	fs.allowGesture = true;
	click(window, doc.getElementById("input"));
	await delay(20);
	assert.equal(fs.requests, 1, "点输入框不应顺手请求全屏（会和软键盘的打开动画撞在一起）");
	assert.equal(doc.fullscreenElement, null, "不应因为点输入框而进入全屏");
	console.log("✓ 点输入框不抢全屏   留到下一个安全手势");

	// ---- 第一次手势重试成功 ----
	fs.allowGesture = true;
	click(window, doc.getElementById("empty-state"));
	await delay(20);
	assert.equal(fs.requests, 2, "第一次点击应重试一次全屏");
	assert.equal(doc.fullscreenElement, doc.documentElement, "手势内请求应进入全屏");
	assert.equal(btn.getAttribute("aria-pressed"), "true", "全屏中按钮应标记 aria-pressed");
	assert.equal(btn.classList.contains("on"), true, "全屏中按钮应高亮");
	assert.equal(btn.querySelector(".ic-expand").classList.contains("hidden"), true, "全屏时隐藏展开图标");
	assert.equal(btn.querySelector(".ic-exit").classList.contains("hidden"), false, "全屏时显示收起图标");
	console.log("✓ 首次手势进入全屏   按钮切换成「退出全屏」");

	// ---- 之后不再自动抢点击 ----
	click(window, doc.getElementById("empty-state"));
	await delay(20);
	assert.equal(fs.requests, 2, "进入全屏后不应再自动请求");
	console.log("✓ 只自动一次         后续点击不重复请求");

	// ---- 点按钮退出，且之后不再自动进入 ----
	click(window, btn);
	await delay(20);
	assert.equal(fs.exits, 1, "点按钮应退出全屏");
	assert.equal(doc.fullscreenElement, null);
	assert.equal(btn.getAttribute("aria-pressed"), "false", "退出后按钮回到「进入全屏」");
	assert.equal(btn.classList.contains("on"), false);
	console.log("✓ 按钮退出全屏       状态同步");

	click(window, doc.getElementById("empty-state"));
	await delay(20);
	assert.equal(fs.requests, 2, "手动退出后不应再把下一次点击变成全屏");
	console.log("✓ 退出后不再自动     用户能关得掉");

	// ---- 按钮本身也能主动进入 ----
	click(window, btn);
	await delay(20);
	assert.equal(fs.requests, 3, "点按钮应主动进入全屏");
	assert.equal(doc.fullscreenElement, doc.documentElement);
	console.log("✓ 按钮进入全屏       手动可用");

	// ---- 不支持全屏的浏览器（例如 iPhone Safari）----
	const noFs = await boot({ supported: false });
	const noBtn = noFs.doc.getElementById("toggle-fullscreen");
	assert.equal(noBtn.classList.contains("hidden"), true, "不支持的浏览器应隐藏全屏按钮");
	assert.equal(noFs.fs.requests, 0, "不支持时不应尝试请求（避免控制台报错）");
	noFs.window.document.documentElement.dispatchEvent(new noFs.window.Event("keydown"));
	await delay(20);
	console.log("✓ 不支持则隐藏       不请求、不报错");

	if (errors.length) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
		return;
	}
	console.log("Fullscreen test passed");
}

main().catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
