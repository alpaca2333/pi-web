/**
 * 反向代理子路径测试：页面在 /i/<id>/ 下时，前端发出的 API / SSE 请求
 * 也必须带同样的前缀，否则会打到管理器根路径而不是实例。
 *
 * 不需要 server / pi：用 jsdom 加载真实 index.html + app.js，替换 fetch 和
 * EventSource，检查实际请求的 URL。
 *
 * Run: node test/base-path.mjs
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
process.on("unhandledRejection", (reason) => errors.push(`unhandledRejection: ${reason?.stack || reason}`));
process.on("uncaughtException", (err) => errors.push(`uncaughtException: ${err.stack || err}`));

async function waitFor(fn, { timeout = 4000, interval = 25, label = "condition" } = {}) {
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

class EventSourceStub {
	constructor(url) {
		requests.push({ kind: "sse", url });
		setTimeout(() => this.onopen?.(), 0);
	}
	close() {}
}

const requests = [];

async function main() {
	const html = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");
	assert.match(html, /href="\.\/styles\.css"/, "样式必须是相对路径");
	assert.match(html, /src="\.\/app\.js"/, "入口脚本必须是相对路径");

	const dom = new JSDOM(html, { url: "http://localhost/i/demo/", pretendToBeVisual: true });
	const { window } = dom;
	window.addEventListener("error", (event) => errors.push(`window error: ${event.message}`));

	globalThis.window = window;
	globalThis.document = window.document;
	globalThis.localStorage = window.localStorage;
	globalThis.sessionStorage = window.sessionStorage;
	globalThis.HTMLElement = window.HTMLElement;
	globalThis.Element = window.Element;
	globalThis.Event = window.Event;
	globalThis.MouseEvent = window.MouseEvent;
	globalThis.KeyboardEvent = window.KeyboardEvent;
	globalThis.Node = window.Node;
	globalThis.EventSource = EventSourceStub;
	globalThis.fetch = async (input) => {
		const url = typeof input === "string" ? input : input.url;
		requests.push({ kind: "fetch", url });
		if (url.includes("/api/info")) return { ok: true, json: async () => ({ cwd: "/tmp/demo" }) };
		if (url.includes("/api/sessions")) return { ok: true, json: async () => ({ sessions: [] }) };
		if (url.includes("/api/command")) return { ok: true, json: async () => ({ data: null }) };
		throw new Error(`unexpected fetch ${url}`);
	};
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

	await import(`${path.join(projectRoot, "web", "app.js")}?base=${Math.random()}`);

	await waitFor(() => requests.some((item) => item.kind === "sse") && requests.some((item) => item.url?.includes("/api/info")), {
		label: "initial requests",
	});
	const apiRequests = requests.filter((item) => item.url?.includes("/api/"));
	assert.ok(apiRequests.length >= 2, `应发出 API / SSE 请求：${JSON.stringify(requests)}`);
	for (const item of apiRequests) {
		assert.ok(
			item.url.startsWith("/i/demo/api/"),
			`子路径下的请求必须带 /i/demo 前缀，实际是 ${item.url}`,
		);
	}
	assert.ok(
		requests.some((item) => item.kind === "sse" && item.url.startsWith("/i/demo/api/events")),
		"SSE 也要带前缀",
	);

	window.close();
	assert.deepEqual(errors, [], `不应有未捕获错误：\n${errors.join("\n")}`);
	console.log("✓ 子路径前缀       /i/demo/ 下的 fetch 与 EventSource 都带 /i/demo");
	console.log("base path test passed");
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	console.error(errors.join("\n"));
	process.exit(1);
});
