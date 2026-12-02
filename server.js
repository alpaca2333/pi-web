#!/usr/bin/env node
/**
 * pi-web server
 *
 * Bridges browser clients to `pi --mode rpc` child processes (one process per
 * browser tab) and serves the static web UI.
 *
 * Design notes:
 * - Downstream (agent -> browser) uses Server-Sent Events; upstream uses POST.
 * - Zero runtime dependencies; Node >= 20.
 * - Binds to 127.0.0.1 by default because there is no authentication.
 *
 * Entry point only: wiring lives in lib/ (config, credentials, images, bridges,
 * sessions, http helpers and routes). See lib/*.js for details.
 */

import http from "node:http";
import { HOST, PORT, WORKDIR } from "./lib/config.js";
import { log } from "./lib/log.js";
import { readAuthFile, providerKeyStatus, PROVIDER_ENV, AUTH_FILE } from "./lib/credentials.js";
import { PREWARM, scheduleWarm, reapIdle, stopAllBridges } from "./lib/bridges.js";
import { sessionDirFor } from "./lib/sessions.js";
import { handleRequest } from "./lib/routes.js";

const server = http.createServer(handleRequest);

// 启动时看一眼凭据文件：只为了在日志里说清楚用的是哪个文件，读不到也不影响启动
readAuthFile()
	.then((auth) => {
		const providers = Object.keys(PROVIDER_ENV).filter((provider) => providerKeyStatus(provider, auth).source === "pi");
		if (providers.length) log(`provider credentials from ${AUTH_FILE}: ${providers.join(", ")}`);
	})
	.catch((err) => log(`cannot read ${AUTH_FILE}: ${err.message}`));

server.listen(PORT, HOST, () => {
	log(`pi-web listening on http://${HOST}:${PORT}`);
	log(`working directory: ${WORKDIR}`);
	log(`sessions: ${sessionDirFor(WORKDIR)}`);
	if (PREWARM) log("prewarming a pi process for the next browser tab");
	scheduleWarm(0);
});

// Reap idle bridges (no open streams for a while) to avoid leaking pi processes.
setInterval(reapIdle, 60000).unref();

let shuttingDown = false;
function shutdown() {
	if (shuttingDown) process.exit(0);
	shuttingDown = true;
	log("shutting down");
	stopAllBridges();
	setTimeout(() => process.exit(0), 3500).unref();
	server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
