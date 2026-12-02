/**
 * 设置面板里的 DeepSeek API Key（不需要 server / pi）。
 *
 * 用 jsdom 加载 index.html + web/app.js，fetch 走桩（一个内存里的 key 仓库），验证：
 *   1. 打开设置会去读状态，未配置时显示「未配置」；
 *   2. 填 key → 保存：POST {provider:"deepseek", key}，输入框清空，状态变成打码值；
 *   3. 空输入点保存：只提示，不发请求；
 *   4. 输入框回车 = 保存；
 *   5. 清除要先确认，确认后 POST 空 key，状态回到「未配置」，取消则不发请求；
 *   6. key 来自环境变量时状态标注「来自环境变量」；
 *   7. 保存失败（HTTP 500）会提示错误且不清空输入框。
 *
 * Run: node test/settings-key.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const HTML = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");

const KEY = "sk-abcdefghijklmnop";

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

function mask(value) {
	if (!value) return "";
	if (value.length <= 12) return "••••";
	return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** 启动一个隔离的 jsdom 环境，配一个内存版 key 仓库 */
async function boot() {
	const store = { key: "", source: null, fail: false, posts: [] };

	const dom = new JSDOM(HTML, { url: "http://localhost/", pretendToBeVisual: true });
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
	globalThis.EventSource = EventSourceStub;

	const status = () => ({
		provider: "deepseek",
		envVar: "DEEPSEEK_API_KEY",
		configured: Boolean(store.key || store.source),
		source: store.key ? "settings" : store.source,
		masked: mask(store.key || (store.source ? "sk-env-0123456789" : "")),
	});

	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		if (url.startsWith("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/project" }) };
		if (url.startsWith("/api/sessions")) return { ok: true, json: async () => ({ sessions: [] }) };
		if (url.startsWith("/api/settings/keys")) {
			if ((init.method || "GET") === "GET") {
				return { ok: true, json: async () => ({ providers: { deepseek: status() } }) };
			}
			const body = JSON.parse(init.body || "{}");
			store.posts.push({ url, body, client: new URL(url, "http://localhost").searchParams.get("client") });
			if (store.fail) return { ok: false, status: 500, json: async () => ({ error: "disk full" }) };
			store.key = String(body.key || "").trim();
			store.source = null;
			return { ok: true, json: async () => ({ ok: true, applied: true, restarted: 1, status: status() }) };
		}
		if (url.startsWith("/api/command")) {
			const body = JSON.parse(init.body || "{}");
			return { ok: true, json: async () => ({ data: RPC[body.type] ?? null }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?v=${Math.random()}`);
	await delay(120);
	return { window, doc: window.document, store };
}

let DOC = null;
const $ = (id) => DOC.getElementById(id);
const click = (window, el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
const lastToast = (doc) => [...doc.querySelectorAll("#toasts .toast")].pop();

async function main() {
	const { window, doc, store } = await boot();
	DOC = doc;

	// 1. 打开设置 → 读状态 → 未配置
	click(window, $("open-settings"));
	await delay(60);
	assert.equal($("deepseek-key-state").textContent, "未配置", "未配置时应显示「未配置」");
	assert.equal($("deepseek-key").type, "password", "key 输入框必须是 password");
	console.log("✓ 初始状态           打开设置读到「未配置」");

	// 2. 填入 key 保存
	$("deepseek-key").value = KEY;
	click(window, $("deepseek-key-save"));
	await delay(60);
	assert.equal(store.posts.length, 1, "保存应发一次请求");
	assert.deepEqual(store.posts[0].body, { provider: "deepseek", key: KEY }, "请求体应是 provider + key");
	assert.ok(store.posts[0].client, "请求应带上当前 client id（用于重启这个标签页的空闲进程）");
	assert.equal($("deepseek-key").value, "", "保存后应清空输入框（不把 key 留在页面上）");
	assert.equal($("deepseek-key-state").textContent, `sk-a…mnop`, "状态应显示打码后的 key");
	assert.equal($("deepseek-key-state").dataset.state, "set");
	assert.match(lastToast(doc)?.textContent || "", /已保存/, "应提示已保存");
	console.log("✓ 保存               POST 正常、输入框清空、状态打码");

	// 3. 空输入点保存：只提示，不发请求
	click(window, $("deepseek-key-save"));
	await delay(40);
	assert.equal(store.posts.length, 1, "空 key 不应发请求");
	assert.match(lastToast(doc)?.textContent || "", /先填入/, "应提示先填入 key");
	console.log("✓ 空 key            不发请求");

	// 4. 输入框回车 = 保存
	$("deepseek-key").value = `${KEY}-2`;
	const enter = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true });
	$("deepseek-key").dispatchEvent(enter);
	await delay(60);
	assert.equal(store.posts.length, 2, "回车也应触发保存");
	assert.equal(store.posts[1].body.key, `${KEY}-2`);
	console.log("✓ 回车保存");

	// 5. 清除要确认：先取消（不发请求），再确认（发空 key）
	click(window, $("deepseek-key-clear"));
	await delay(40);
	assert.ok(!$("confirm-modal").classList.contains("hidden"), "清除前应弹确认框");
	click(window, $("confirm-cancel"));
	await delay(40);
	assert.equal(store.posts.length, 2, "取消不应发请求");

	click(window, $("deepseek-key-clear"));
	await delay(40);
	click(window, $("confirm-ok"));
	await delay(60);
	assert.equal(store.posts.length, 3, "确认后应发请求");
	assert.equal(store.posts[2].body.key, "", "清除请求的 key 应为空字符串");
	assert.equal($("deepseek-key-state").textContent, "未配置", "清除后状态回到未配置");
	console.log("✓ 清除              确认后发空 key，取消不发");

	// 6. key 来自环境变量时的标注
	store.source = "env";
	click(window, $("settings-close"));
	click(window, $("open-settings"));
	await delay(60);
	assert.equal($("deepseek-key-state").dataset.state, "env", "环境变量来源应有单独样式");
	assert.match($("deepseek-key-state").textContent, /来自环境变量/, "应注明来自环境变量");
	console.log("✓ 环境变量来源      状态标注「来自环境变量」");

	// 7. 保存失败：提示错误、保留输入
	store.fail = true;
	$("deepseek-key").value = "sk-will-fail-0000";
	click(window, $("deepseek-key-save"));
	await delay(60);
	assert.match(lastToast(doc)?.textContent || "", /disk full/, "应把服务端的错误提示出来");
	assert.equal($("deepseek-key").value, "sk-will-fail-0000", "失败时不要清空输入框");
	assert.equal($("deepseek-key-save").disabled, false, "失败后按钮应恢复可用");
	store.fail = false;
	console.log("✓ 保存失败          报错且保留输入");

	assert.deepEqual(errors, [], `不应有运行时错误:\n${errors.join("\n")}`);
	console.log("\nAPI Key 设置面板测试通过");
}

await main();
