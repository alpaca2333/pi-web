#!/usr/bin/env node
/**
 * pi-web 管理器（控制层）
 *
 * 独立于 pi-web 的第二个进程，只管「实例怎么跑」：
 *   - 每个实例一份工作目录 + 监听地址 + 端口；
 *   - 启动 / 停止 / 重启、崩溃自动重拉、每 3 秒体检；
 *   - 网页控制台（web-manager/）以及一份 REST API。
 *
 * 不做任何智能决策：没有模型、没有自动改配置，规则全部是确定的。
 * pi-web 挂掉不影响这里；管理器自己重启后也能接管仍在运行的实例。
 *
 *   node manager.js [--host 127.0.0.1] [--port 4500] [--state-dir DIR] [--piweb-dir DIR]
 *
 * 环境变量：PI_WEB_MANAGER_HOST / PORT / STATE_DIR / PIWEB_DIR / HEALTH_MS
 *           PI_WEB_MANAGER_USERNAME / PASSWORD / PASSWORD_HASH（登录）
 *
 * 设置了密码就启用登录，可以绑到任意地址；没有密码时只允许绑 127.0.0.1
 * （它能启停进程、改工作目录，等于本机的执行入口）。
 */

import http from "node:http";
import {
	ALLOW_UNAUTHENTICATED,
	AUTH_ENABLED,
	AUTH_PASSWORD,
	AUTH_SECRET,
	AUTH_SECRET_KIND,
	AUTH_USERNAME_EFFECTIVE,
	HOST,
	PORT,
	PIWEB_DIR,
	STATE_DIR,
	isLoopback,
} from "./lib/manager/config.js";
import { Supervisor } from "./lib/manager/supervisor.js";
import { AppStore } from "./lib/manager/apps.js";
import { createHandler } from "./lib/manager/routes.js";
import { log } from "./lib/log.js";

if (!isLoopback(HOST) && !AUTH_ENABLED && !ALLOW_UNAUTHENTICATED) {
	log(`refusing to listen on ${HOST} without a login password`);
	log("set PI_WEB_MANAGER_USERNAME / PI_WEB_MANAGER_PASSWORD (or PASSWORD_HASH),");
	log("or bind 127.0.0.1 (default) and use an SSH tunnel if you do not want a login");
	log("set PI_WEB_MANAGER_ALLOW_UNAUTHENTICATED=1 only if you really want an open control panel");
	process.exit(1);
}
if (!isLoopback(HOST) && !AUTH_ENABLED && ALLOW_UNAUTHENTICATED) {
	log(`WARNING: listening on ${HOST} with login disabled; anyone who can reach it can control pi-web`);
}
if (AUTH_ENABLED && AUTH_SECRET_KIND === "hash" && !/^scrypt\$\d+\$\d+\$\d+\$[^$]+\$[^$]+$/.test(AUTH_SECRET)) {
	log("PI_WEB_MANAGER_PASSWORD_HASH is not a valid scrypt hash (expected scrypt$N$r$p$salt$hash)");
	log("generate one with: node tools/manager-password.mjs");
	process.exit(1);
}
if (AUTH_ENABLED && AUTH_SECRET_KIND === "password" && AUTH_PASSWORD.length < 8) {
	log("warning: PI_WEB_MANAGER_PASSWORD is shorter than 8 characters");
}

const supervisor = new Supervisor();
await supervisor.init();

const appStore = new AppStore();
await appStore.init();

const server = http.createServer(createHandler(supervisor, appStore));

server.listen(PORT, HOST, () => {
	log(`pi-web manager listening on http://${HOST}:${PORT}`);
	log(`pi-web code directory: ${PIWEB_DIR}`);
	log(`instances state: ${STATE_DIR}`);
	if (AUTH_ENABLED) log(`login enabled for user ${JSON.stringify(AUTH_USERNAME_EFFECTIVE)}`);
	else log("login disabled (loopback only)");
});

server.on("error", (err) => {
	log(`manager server error: ${err.message}`);
	process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal) {
	if (shuttingDown) process.exit(0);
	shuttingDown = true;
	log(`${signal} received; leaving pi-web instances running`);
	await supervisor.shutdown();
	setTimeout(() => process.exit(0), 2000).unref();
	server.close(() => process.exit(0));
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// 管理器是控制面，单个请求 / 巡检出错不应该把整个控制面带走。
process.on("unhandledRejection", (reason) => {
	log(`unhandled rejection: ${reason?.stack || reason}`);
});
process.on("uncaughtException", (err) => {
	log(`uncaught exception: ${err.stack || err.message}`);
});
