#!/usr/bin/env node
/**
 * 生成管理器的密码哈希（PI_WEB_MANAGER_PASSWORD_HASH）。
 *
 *   node tools/manager-password.mjs 'my-password'
 *   printf '%s' 'my-password' | node tools/manager-password.mjs
 *
 * 输出一行 `scrypt$...`，直接赋给环境变量即可；明文不会写进任何文件。
 */

import { hashPassword } from "../lib/manager/auth.js";

async function readStdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

const password = process.argv[2] !== undefined ? process.argv[2] : await readStdin();
if (!password) {
	console.error("用法：node tools/manager-password.mjs '<password>'（或从 stdin 读取）");
	process.exit(1);
}
console.log(hashPassword(password));
process.exit(0);
