/**
 * 门户应用清单：pi-web 实例之外，手工登记到门户里的网站子应用。
 *
 * 每条记录只是「名称 + 地址 + 展示信息」，管理器不会启动、代理或体检它。
 * 想共用管理器端口的 pi-web 实例走 /i/<id>/ 反向代理；其它站点填完整地址，
 * 或者在反向代理层挂到同一个域名下再填路径。
 *
 * 存 STATE_DIR/apps.json，格式 { version: 1, apps: [...] }，原子写回。
 */

import fs from "node:fs/promises";
import { APPS_FILE, STATE_DIR } from "./config.js";
import { slugify } from "./store.js";
import { log } from "../log.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_URL_LENGTH = 2000;

function isPlainObject(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeText(value, { key, max, required = false }) {
	if (value === undefined || value === null) value = "";
	if (typeof value !== "string") return { error: `${key} 必须是字符串` };
	const text = value.trim();
	if (required && !text) return { error: `${key} 不能为空` };
	if (text.length > max) return { error: `${key} 最长 ${max} 个字符` };
	if (CONTROL_RE.test(text)) return { error: `${key} 不能包含控制字符` };
	return { value: text };
}

/**
 * 地址支持：
 *   - http(s):// 绝对地址（外部站点）；
 *   - 以 / 开头的站内路径，例如 /i/main/（门户口径的统一入口）。
 * 明确拒绝 javascript: / data: / 协议相对地址 //host。
 */
function normalizeUrl(value) {
	if (typeof value !== "string") return { error: "url 必须是字符串" };
	const url = value.trim();
	if (!url) return { error: "url 不能为空" };
	if (url.length > MAX_URL_LENGTH) return { error: `url 最长 ${MAX_URL_LENGTH} 个字符` };
	if (/\s/.test(url)) return { error: "url 不能包含空白字符" };
	if (CONTROL_RE.test(url)) return { error: "url 不能包含控制字符" };
	if (url.startsWith("/")) {
		if (url.startsWith("//")) return { error: "url 不能是协议相对地址" };
		return { value: url };
	}
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return { error: "url 必须是 http(s) 地址或以 / 开头的站内路径" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { error: "url 只支持 http / https" };
	}
	return { value: parsed.toString() };
}

function normalizeBoolean(value, fallback) {
	if (value === undefined || value === null || value === "") return { value: fallback };
	if (typeof value === "boolean") return { value };
	if (value === "true" || value === 1 || value === "1") return { value: true };
	if (value === "false" || value === 0 || value === "0") return { value: false };
	return { error: "需要布尔值" };
}

/**
 * 合并并校验一条应用记录。partial=true 用于 PATCH：只校验传进来的字段。
 */
export function normalizeApp(body, { partial = false, existing = null } = {}) {
	if (!isPlainObject(body)) return { error: "请求体必须是 JSON 对象" };
	const out = existing
		? { ...existing }
		: { icon: "🔗", tag: "", description: "", newTab: true, proxy: false };

	if (!partial || body.name !== undefined) {
		const result = normalizeText(body.name, { key: "name", max: 80, required: true });
		if (result.error) return result;
		out.name = result.value;
	}
	if (!partial || body.url !== undefined) {
		const result = normalizeUrl(body.url);
		if (result.error) return { error: `url：${result.error}` };
		out.url = result.value;
	}
	if (!partial || body.description !== undefined) {
		const result = normalizeText(body.description, { key: "description", max: 200 });
		if (result.error) return result;
		out.description = result.value;
	}
	if (!partial || body.icon !== undefined) {
		const result = normalizeText(body.icon, { key: "icon", max: 8 });
		if (result.error) return result;
		out.icon = result.value || "🔗";
	}
	if (!partial || body.tag !== undefined) {
		const result = normalizeText(body.tag, { key: "tag", max: 24 });
		if (result.error) return result;
		out.tag = result.value;
	}
	if (!partial || body.newTab !== undefined) {
		const result = normalizeBoolean(body.newTab, true);
		if (result.error) return { error: `newTab：${result.error}` };
		out.newTab = result.value;
	}
	if (!partial || body.proxy !== undefined) {
		const result = normalizeBoolean(body.proxy, false);
		if (result.error) return { error: `proxy：${result.error}` };
		out.proxy = result.value;
	}
	if (out.proxy && out.url && out.url.startsWith("/")) {
		return {
			error: "proxy：开启门户反向代理时，url 必须是应用自己的 http(s) 地址（例如 http://127.0.0.1:5173）",
		};
	}
	if (!partial) {
		if (body.id !== undefined) {
			if (typeof body.id !== "string" || !ID_RE.test(body.id)) {
				return { error: "id 只能包含字母、数字、下划线和连字符（1–40 位，字母或数字开头）" };
			}
			out.id = body.id;
		} else {
			out.id = slugify(out.name);
		}
	}
	return { value: out };
}

function sanitizeStored(record) {
	if (!isPlainObject(record)) return null;
	const result = normalizeApp(record);
	if (result.error) return null;
	const stored = result.value;
	if (typeof record.id === "string" && ID_RE.test(record.id)) stored.id = record.id;
	return {
		...stored,
		createdAt: Number.isFinite(record.createdAt) ? record.createdAt : Date.now(),
		updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now(),
	};
}

/** 读取清单；文件不存在按空表处理，坏文件改名保留现场。 */
export async function loadApps(file = APPS_FILE) {
	try {
		const text = await fs.readFile(file, "utf8");
		const parsed = JSON.parse(text);
		const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.apps) ? parsed.apps : [];
		const out = [];
		const ids = new Set();
		for (const item of raw) {
			const record = sanitizeStored(item);
			if (!record) {
				log(`ignoring invalid app record in ${file}`);
				continue;
			}
			if (ids.has(record.id)) {
				log(`ignoring duplicate app record ${record.id}`);
				continue;
			}
			ids.add(record.id);
			out.push(record);
		}
		return out;
	} catch (err) {
		if (err.code === "ENOENT") return [];
		const backup = `${file}.corrupt-${Date.now()}`;
		try {
			await fs.rename(file, backup);
			log(`cannot parse ${file} (${err.message}); moved to ${backup}`);
		} catch {
			log(`cannot parse ${file} (${err.message})`);
		}
		return [];
	}
}

/** 先写临时文件再 rename，避免断电 / 崩溃留下半个 JSON。 */
export async function saveApps(apps, file = APPS_FILE) {
	await fs.mkdir(STATE_DIR, { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const body = `${JSON.stringify({ version: 1, apps }, null, 2)}\n`;
	await fs.writeFile(tmp, body, { mode: 0o600 });
	await fs.rename(tmp, file);
}

export class AppStore {
	constructor() {
		this.apps = new Map();
		this.lock = Promise.resolve();
	}

	withLock(fn) {
		const run = this.lock.then(fn, fn);
		this.lock = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async init() {
		for (const record of await loadApps()) this.apps.set(record.id, record);
		log(`portal apps ready: ${this.apps.size} app(s)`);
	}

	_records() {
		return [...this.apps.values()];
	}

	list() {
		return this._records().map((app) => ({ ...app }));
	}

	get(id) {
		const app = this.apps.get(id);
		if (!app) {
			const err = new Error(`应用 ${id} 不存在`);
			err.status = 404;
			throw err;
		}
		return { ...app };
	}

	async create(body) {
		return this.withLock(async () => {
			const result = normalizeApp(body);
			if (result.error) {
				const err = new Error(result.error);
				err.status = 400;
				throw err;
			}
			const record = { ...result.value, createdAt: Date.now(), updatedAt: Date.now() };
			if (body.id === undefined) {
				const base = record.id;
				let index = 2;
				while (this.apps.has(record.id)) record.id = `${base}-${index++}`;
			}
			if (this.apps.has(record.id)) {
				const err = new Error(`id "${record.id}" 已被占用`);
				err.status = 409;
				throw err;
			}
			this.apps.set(record.id, record);
			await saveApps(this._records());
			log(`[app:${record.id}] created (${record.url})`);
			return { ...record };
		});
	}

	async update(id, body) {
		return this.withLock(async () => {
			const existing = this.apps.get(id);
			if (!existing) {
				const err = new Error(`应用 ${id} 不存在`);
				err.status = 404;
				throw err;
			}
			const result = normalizeApp(body, { partial: true, existing });
			if (result.error) {
				const err = new Error(result.error);
				err.status = 400;
				throw err;
			}
			const next = { ...result.value, id: existing.id, createdAt: existing.createdAt, updatedAt: Date.now() };
			this.apps.set(id, next);
			await saveApps(this._records());
			log(`[app:${id}] updated`);
			return { ...next };
		});
	}

	async remove(id) {
		return this.withLock(async () => {
			if (!this.apps.has(id)) {
				const err = new Error(`应用 ${id} 不存在`);
				err.status = 404;
				throw err;
			}
			this.apps.delete(id);
			await saveApps(this._records());
			log(`[app:${id}] removed`);
			return { ok: true, id };
		});
	}
}
