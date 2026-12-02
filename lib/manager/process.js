/**
 * 进程与端口探测。只做事实判断，不决定要不要重启。
 */

import fs from "node:fs/promises";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PROBE_TIMEOUT_MS, urlFor } from "./config.js";

const execFileAsync = promisify(execFile);

export function isAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM：进程存在，只是不属于当前用户
		return err.code === "EPERM";
	}
}

/** Linux/Termux 上读 /proc/<pid>/cmdline；其它平台返回 null（交给 HTTP 探测判断）。 */
export async function readArgv(pid) {
	try {
		const raw = await fs.readFile(`/proc/${pid}/cmdline`);
		return raw
			.toString("utf8")
			.split("\0")
			.filter((arg) => arg.length > 0);
	} catch {
		return null;
	}
}

function flagValue(argv, flag) {
	const index = argv.indexOf(flag);
	if (index !== -1 && index + 1 < argv.length) return argv[index + 1];
	const inline = argv.find((arg) => arg.startsWith(`${flag}=`));
	return inline ? inline.slice(flag.length + 1) : null;
}

/**
 * 判断 pid 是否确实是「本管理器为这个实例启动的 server.js」。
 * 读不到 /proc 时返回 true（由 HTTP 的 cwd 校验兜底），
 * 读到命令行但不匹配时返回 false，避免因 pid 复用杀错进程。
 */
export async function looksLikeInstance(pid, record) {
	const argv = await readArgv(pid);
	if (argv === null) return { ok: true, cmdline: null };
	const cmdline = argv.join(" ");
	if (!argv.some((arg) => arg.endsWith("server.js"))) return { ok: false, cmdline };
	const cwd = flagValue(argv, "--cwd");
	const port = flagValue(argv, "--port");
	if (cwd && cwd !== record.cwd) return { ok: false, cmdline };
	if (port && Number(port) !== record.port) return { ok: false, cmdline };
	return { ok: true, cmdline };
}

/** 用 bind 试探端口是否空闲（比 connect 更准确，能正确处理 0.0.0.0 / ::）。 */
export function canBind(host, port) {
	return new Promise((resolve) => {
		const server = net.createServer();
		server.unref();
		let settled = false;
		const done = (ok) => {
			if (settled) return;
			settled = true;
			try {
				server.close();
			} catch {
				/* ignore */
			}
			resolve(ok);
		};
		server.once("error", () => done(false));
		server.listen({ host, port, exclusive: true }, () => done(true));
	});
}

async function requestJson(url, timeout = PROBE_TIMEOUT_MS) {
	const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

/**
 * 探测某个实例的 /api/info。
 * 返回 { ok, info, error, at }。cwd 是否匹配由调用方判断。
 */
export async function probeInstance(record) {
	const url = `${urlFor(record.host, record.port)}/api/info`;
	const at = Date.now();
	try {
		const info = await requestJson(url);
		if (!info || typeof info.cwd !== "string") {
			return { ok: false, error: "端口上不是 pi-web（/api/info 响应不符合预期）", at, url };
		}
		return { ok: true, info, at, url };
	} catch (err) {
		const message =
			err?.name === "TimeoutError" || err?.name === "AbortError"
				? "请求超时"
				: err?.cause?.code === "ECONNREFUSED"
					? "连接被拒绝（没有进程监听）"
					: err?.message || String(err);
		return { ok: false, error: message, at, url };
	}
}


/** 尽力找出监听某端口的进程（用于接管没有运行时文件的旧实例）。 */
export async function pidOnPort(port) {
	try {
		const { stdout } = await execFileAsync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { timeout: 1500 });
		const pids = stdout
			.split("\n")
			.map((line) => Number(line.trim()))
			.filter((pid) => Number.isInteger(pid) && pid > 0);
		return [...new Set(pids)];
	} catch {
		return [];
	}
}
