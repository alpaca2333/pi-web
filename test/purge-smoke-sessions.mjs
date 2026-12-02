/**
 * 清理历史遗留的冒烟测试会话。
 *
 * 早期的 test/ui-smoke.mjs 直接用真实会话目录跑，每跑一次就在侧边栏留一条
 * 「必须用 bash 工具执行 echo pi-web-ok…」。现在测试已经隔离到临时目录，
 * 这个脚本用来收拾旧账。
 *
 * 只删「整份会话里只有一条用户消息、且内容就是冒烟提示词」的文件，
 * 混了真实对话的会话不动。
 *
 * 运行：npm run purge:smoke-sessions
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT =
	process.env.PI_WEB_SESSION_DIR ||
	path.join(os.homedir(), ".pi", "agent", "sessions", `--${process.cwd().replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`);

function isSmokeSession(file) {
	let lines;
	try {
		lines = fs.readFileSync(file, "utf8").trim().split("\n");
	} catch {
		return false;
	}
	const userTexts = [];
	for (const line of lines) {
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (record?.type === "message" && record.message?.role === "user") {
			userTexts.push((record.message.content || []).map((block) => block?.text || "").join(""));
		}
	}
	return userTexts.length === 1 && userTexts[0].includes("echo pi-web-ok") && userTexts[0].includes("markdown");
}

const listJsonl = (dir) => {
	try {
		return fs
			.readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => path.join(dir, name));
	} catch {
		return [];
	}
};

const junk = listJsonl(ROOT).filter(isSmokeSession);
console.log(`会话目录：${ROOT}`);
console.log(`发现 ${junk.length} 个冒烟测试会话`);
if (junk.length === 0) process.exit(0);

// 优先走正在运行的 pi-web server 的 DELETE 接口：它会顺手断开写这个文件的空闲
// pi 进程，避免文件刚删掉又被重新创建。server 不在线就直接删文件。
let detached = 0;
const ports = [process.env.PI_WEB_PORT, 4399, 4398].filter(Boolean);
const remaining = new Set(junk);
for (const port of ports) {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/sessions`);
		if (!res.ok) continue;
		const { sessions } = await res.json();
		const live = new Set(sessions.map((session) => path.resolve(session.path)));
		for (const target of junk) {
			if (!live.has(path.resolve(target))) continue;
			const del = await fetch(`http://127.0.0.1:${port}/api/sessions?path=${encodeURIComponent(target)}`, {
				method: "DELETE",
			});
			if (!del.ok) continue;
			detached += (await del.json()).detachedClients ?? 0;
			remaining.delete(target);
		}
		console.log(`port ${port}: 剩余待删 ${remaining.size} 个`);
	} catch (err) {
		console.log(`port ${port}: 不可用（${err.message}）`);
	}
}

for (const target of remaining) {
	try {
		fs.unlinkSync(target);
		remaining.delete(target);
		console.log(`已删除 ${path.basename(target)}`);
	} catch (err) {
		console.error(`删除失败 ${path.basename(target)}: ${err.message}`);
	}
}

console.log(`完成：删除 ${junk.length - remaining.size} 个会话，断开 ${detached} 个空闲 pi 进程`);
console.log(`目录内剩余 ${listJsonl(ROOT).length} 个会话`);
