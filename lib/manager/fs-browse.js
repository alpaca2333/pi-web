/**
 * 目录浏览：给控制台的「选择文件夹」用。
 *
 * 只列目录名，不读文件内容；管理器本来就能把任意目录配成实例的工作目录，
 * 所以这里不做额外沙箱，只做输入校验和错误翻译。
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_ENTRIES = 400;

function httpError(message, status) {
	const err = new Error(message);
	err.status = status;
	return err;
}

function translate(err, target) {
	if (err.status) return err;
	if (err.code === "ENOENT") return httpError(`目录不存在：${target}`, 404);
	if (err.code === "EACCES" || err.code === "EPERM") return httpError(`没有权限读取：${target}`, 403);
	if (err.code === "ENOTDIR") return httpError(`不是目录：${target}`, 400);
	if (err.code === "ENAMETOOLONG") return httpError("路径太长", 400);
	return httpError(`无法读取目录：${err.message}`, 500);
}

/** 空值 → 主目录；支持 `~` / `~/xxx`；相对路径按管理器进程的 cwd 解析。 */
function resolveTarget(raw, home) {
	const input = typeof raw === "string" ? raw.trim() : "";
	if (!input) return home;
	if (input === "~") return home;
	if (input.startsWith("~/")) return path.join(home, input.slice(2));
	return path.isAbsolute(input) ? path.normalize(input) : path.resolve(input);
}

/**
 * 列出一个目录下的子目录。
 * 返回 { path, parent, home, dirs: [{ name, path }], truncated }。
 */
export async function listDirectories(rawPath) {
	const home = os.homedir();
	const target = resolveTarget(rawPath, home);

	let real;
	try {
		real = await fs.realpath(target);
	} catch (err) {
		throw translate(err, target);
	}

	let entries;
	try {
		entries = await fs.readdir(real, { withFileTypes: true });
	} catch (err) {
		throw translate(err, real);
	}

	const candidates = entries
		.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
		.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));

	const dirs = [];
	let truncated = false;
	for (const entry of candidates) {
		const full = path.join(real, entry.name);
		if (entry.isSymbolicLink()) {
			// 只保留指向目录的符号链接；断链 / 指向文件的跳过。
			try {
				const stat = await fs.stat(full);
				if (!stat.isDirectory()) continue;
			} catch {
				continue;
			}
		}
		if (dirs.length >= MAX_ENTRIES) {
			truncated = true;
			break;
		}
		dirs.push({ name: entry.name, path: full });
	}

	const parent = path.dirname(real);
	return {
		path: real,
		parent: parent === real ? null : parent,
		home,
		dirs,
		truncated,
	};
}
