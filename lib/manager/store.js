/**
 * 实例清单：校验、读取、原子写回。
 *
 * instances.json 是控制层的唯一事实来源。它只保存「应该怎么跑」，
 * 进程 pid、健康状态等运行时信息放在 runtime/*.json，不写进清单。
 */

import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { INSTANCES_FILE, STATE_DIR } from "./config.js";
import { log } from "../log.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export function slugify(value) {
	const slug = String(value || "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return slug || `instance-${Date.now().toString(36).slice(-4)}`;
}

function isPlainObject(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeName(value) {
	if (typeof value !== "string") return { error: "name 必须是字符串" };
	const name = value.trim();
	if (!name) return { error: "name 不能为空" };
	if (name.length > 80) return { error: "name 最长 80 个字符" };
	if (CONTROL_RE.test(name)) return { error: "name 不能包含控制字符" };
	return { value: name };
}

function normalizeCwd(value) {
	if (typeof value !== "string") return { error: "cwd 必须是绝对路径" };
	const cwd = value.trim();
	if (!cwd) return { error: "cwd 不能为空" };
	if (!path.isAbsolute(cwd)) return { error: "cwd 必须是绝对路径" };
	return { value: path.normalize(cwd) };
}

function normalizeHost(value) {
	if (typeof value !== "string") return { error: "host 必须是字符串" };
	const host = value.trim();
	if (!host) return { error: "host 不能为空" };
	if (host.length > 255) return { error: "host 太长" };
	if (host.startsWith("[") && host.endsWith("]")) {
		const inner = host.slice(1, -1);
		if (net.isIP(inner) === 6) return { value: inner };
		return { error: "host 不是合法的 IPv6 地址" };
	}
	if (net.isIP(host) || host === "localhost" || HOSTNAME_RE.test(host)) return { value: host };
	return { error: "host 不是合法的地址或主机名" };
}

function normalizePort(value) {
	const port = typeof value === "string" && value.trim() ? Number(value) : value;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "port 必须是 1–65535 的整数" };
	return { value: port };
}

function normalizePiArgs(value) {
	if (value === undefined || value === null) return { value: "" };
	if (typeof value !== "string") return { error: "piArgs 必须是字符串" };
	const piArgs = value.trim();
	if (piArgs.length > 1000) return { error: "piArgs 最长 1000 个字符" };
	if (CONTROL_RE.test(piArgs)) return { error: "piArgs 不能包含换行或控制字符" };
	return { value: piArgs };
}

function normalizeBoolean(value, fallback) {
	if (value === undefined || value === null || value === "") return { value: fallback };
	if (typeof value === "boolean") return { value };
	if (value === "true" || value === 1 || value === "1") return { value: true };
	if (value === "false" || value === 0 || value === "0") return { value: false };
	return { error: "需要布尔值" };
}

function normalizeDesired(value) {
	if (value === undefined || value === null || value === "") return { value: undefined };
	if (value === "running" || value === "stopped") return { value };
	return { error: 'desired 只能是 "running" 或 "stopped"' };
}

/**
 * 合并并校验一个实例配置。
 * partial=true 用于 PATCH：只校验传进来的字段。
 */
export function normalizeInstance(body, { partial = false, existing = null } = {}) {
	if (!isPlainObject(body)) return { error: "请求体必须是 JSON 对象" };
	const out = existing ? { ...existing } : { autoRestart: true, desired: "stopped", piArgs: "" };
	const check = (fn, value, key) => {
		const result = fn(value);
		if (result.error) return { error: `${key}：${result.error}` };
		out[key] = result.value;
		return null;
	};

	if (!partial || body.name !== undefined) {
		const err = check(normalizeName, body.name, "name");
		if (err) return err;
	}
	if (!partial || body.cwd !== undefined) {
		const err = check(normalizeCwd, body.cwd, "cwd");
		if (err) return err;
	}
	if (!partial || body.host !== undefined) {
		const err = check(normalizeHost, body.host === undefined ? "127.0.0.1" : body.host, "host");
		if (err) return err;
	}
	if (!partial || body.port !== undefined) {
		const err = check(normalizePort, body.port, "port");
		if (err) return err;
	}
	if (!partial || body.piArgs !== undefined) {
		const err = check(normalizePiArgs, body.piArgs, "piArgs");
		if (err) return err;
	}
	if (!partial || body.autoRestart !== undefined) {
		const result = normalizeBoolean(body.autoRestart, true);
		if (result.error) return { error: `autoRestart：${result.error}` };
		out.autoRestart = result.value;
	}
	if (!partial || body.desired !== undefined || body.start !== undefined) {
		const wanted = body.desired !== undefined ? body.desired : body.start === true ? "running" : body.start === false ? "stopped" : undefined;
		const result = normalizeDesired(wanted);
		if (result.error) return { error: `desired：${result.error}` };
		if (result.value) out.desired = result.value;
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

export async function assertDirectory(cwd) {
	let stat;
	try {
		stat = await fs.stat(cwd);
	} catch (err) {
		if (err.code === "ENOENT") return "工作目录不存在";
		if (err.code === "EACCES") return "没有权限访问工作目录";
		return `无法访问工作目录：${err.message}`;
	}
	if (!stat.isDirectory()) return "cwd 不是目录";
	try {
		await fs.access(cwd, fs.constants.R_OK | fs.constants.X_OK);
	} catch {
		return "没有权限读取 / 进入工作目录";
	}
	return null;
}

/** id / 端口不能和已有实例冲突。返回错误文案或 null。 */
export function checkUnique(candidate, instances, { selfId = null } = {}) {
	for (const other of instances) {
		if (other.id === selfId) continue;
		if (other.id === candidate.id) return `id "${candidate.id}" 已被占用`;
		if (other.port === candidate.port) {
			return `端口 ${candidate.port} 已被实例「${other.name}」(${other.id}) 使用；同一个端口只能给一个实例`;
		}
	}
	return null;
}

function sanitizeStored(record) {
	if (!isPlainObject(record)) return null;
	const result = normalizeInstance(record);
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
export async function loadInstances(file = INSTANCES_FILE) {
	try {
		const text = await fs.readFile(file, "utf8");
		const parsed = JSON.parse(text);
		const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.instances) ? parsed.instances : [];
		const out = [];
		const ids = new Set();
		const ports = new Set();
		for (const item of raw) {
			const record = sanitizeStored(item);
			if (!record) {
				log(`ignoring invalid instance record in ${file}`);
				continue;
			}
			if (ids.has(record.id) || ports.has(record.port)) {
				log(`ignoring duplicate instance record ${record.id} (${record.port})`);
				continue;
			}
			ids.add(record.id);
			ports.add(record.port);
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
export async function saveInstances(instances, file = INSTANCES_FILE) {
	await fs.mkdir(STATE_DIR, { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const body = `${JSON.stringify({ version: 1, instances }, null, 2)}\n`;
	await fs.writeFile(tmp, body, { mode: 0o600 });
	await fs.rename(tmp, file);
}
