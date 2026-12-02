/**
 * 实例监管：确定性状态机，不含任何模型 / 智能决策。
 *
 * 对每个实例只做三件事：
 *   1. 根据清单里的 desired（running / stopped）把进程拉到目标状态；
 *   2. 每 HEALTH_INTERVAL_MS 用 /api/info 体检一次，记录 pid、uptime、错误；
 *   3. 进程意外退出且 autoRestart 打开时，按固定退避（1s→2s→4s→8s→16s）重拉。
 *
 * 管理器自己重启（甚至被 kill -9）后，下一次启动会通过 runtime/<id>.json
 * 接管仍然活着的旧进程，不会重复拉起或误杀。
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import {
	HEALTH_INTERVAL_MS,
	LOG_DIR,
	MAX_LOG_BYTES,
	NODE_BIN,
	PIWEB_DIR,
	RUNTIME_DIR,
	SERVER_JS,
	STATE_DIR,
	STOP_TIMEOUT_MS,
	urlFor,
} from "./config.js";
import { log } from "../log.js";
import {
	assertDirectory,
	checkUnique,
	loadInstances,
	normalizeInstance,
	saveInstances,
} from "./store.js";
import {
	canBind,
	isAlive,
	looksLikeInstance,
	pidOnPort,
	probeInstance,
} from "./process.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runtimeFile(id) {
	return path.join(RUNTIME_DIR, `${id}.json`);
}

function logFile(id) {
	return path.join(LOG_DIR, `${id}.log`);
}

function readRuntimeFile(id) {
	try {
		const raw = JSON.parse(fs.readFileSync(runtimeFile(id), "utf8"));
		if (!raw || typeof raw !== "object") return null;
		if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
		return raw;
	} catch {
		return null;
	}
}

async function writeRuntimeFile(record, pid, startedAt) {
	await fsp.mkdir(RUNTIME_DIR, { recursive: true });
	const body = {
		id: record.id,
		pid,
		startedAt,
		cwd: record.cwd,
		host: record.host,
		port: record.port,
		recordedAt: Date.now(),
	};
	await fsp.writeFile(runtimeFile(record.id), `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
}

async function clearRuntimeFile(id) {
	await fsp.rm(runtimeFile(id), { force: true });
}

function rotateLog(file) {
	try {
		const stat = fs.statSync(file);
		if (stat.size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
	} catch {
		/* no log yet */
	}
}

function backoffMs(attempt) {
	return Math.min(30000, 1000 * 2 ** Math.min(attempt, 4));
}

export class Supervisor {
	constructor() {
		this.instances = new Map();
		this.timer = null;
		this.shuttingDown = false;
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
		await fsp.mkdir(RUNTIME_DIR, { recursive: true });
		await fsp.mkdir(LOG_DIR, { recursive: true });

		for (const record of await loadInstances()) {
			this.instances.set(record.id, this._newRuntime(record));
		}

		await this.withLock(async () => {
			for (const rec of this.instances.values()) {
				await this._adopt(rec);
				if (rec.record.desired === "running" && !rec.pid) {
					try {
						await this._start(rec);
					} catch {
						/* _start 已记录状态与重试时间 */
					}
				} else if (rec.record.desired === "stopped" && rec.pid) {
					await this._stop(rec, { persist: false });
				}
			}
		});

		this.timer = setInterval(() => {
			this.tick().catch((err) => log(`reconcile failed: ${err.stack || err.message}`));
		}, HEALTH_INTERVAL_MS);
		this.timer.unref();
		log(`supervisor ready: ${this.instances.size} instance(s), state ${STATE_DIR}`);
	}

	_newRuntime(record) {
		return {
			record,
			child: null,
			pid: null,
			adopted: false,
			state: "stopped",
			startedAt: 0,
			lastExitAt: null,
			lastExitCode: null,
			lastExitSignal: null,
			lastError: "",
			restartCount: 0,
			nextRestartAt: 0,
			needsRestart: false,
			stopping: false,
			probe: null,
		};
	}

	_get(id) {
		const rec = this.instances.get(id);
		if (!rec) {
			const err = new Error(`实例 ${id} 不存在`);
			err.status = 404;
			throw err;
		}
		return rec;
	}

	async tick() {
		if (this.shuttingDown) return;
		await this.withLock(async () => {
			if (this.shuttingDown) return;
			const recs = [...this.instances.values()];
			await Promise.all(recs.map((rec) => this._refresh(rec)));

			for (const rec of recs) {
				if (this.shuttingDown) return;
				if (rec.pid) {
					if (rec.record.desired === "stopped") await this._stop(rec, { persist: false });
					continue;
				}
				if (rec.record.desired !== "running") continue;
				if (rec.nextRestartAt && Date.now() < rec.nextRestartAt) continue;
				if (await this._adopt(rec)) continue;
				try {
					await this._start(rec);
				} catch {
					/* _start 已记录错误与下一次重试时间 */
				}
			}
		});
	}

	/** 体检 + 处理旧进程消失。 */
	async _refresh(rec) {
		if (!rec.pid) return;
		if (!isAlive(rec.pid)) {
			if (!rec.child) this._adoptedGone(rec);
			return;
		}
		const probe = await probeInstance(rec.record);
		rec.probe = probe;
		if (!probe.ok) {
			if (rec.state !== "starting" || Date.now() - rec.startedAt > 10000) {
				rec.state = "unhealthy";
				rec.lastError = `健康检查失败：${probe.error}`;
			}
			return;
		}
		if (probe.info.cwd !== rec.record.cwd) {
			rec.state = "mismatch";
			rec.lastError = `端口 ${rec.record.port} 上的 pi-web 工作在 ${probe.info.cwd}，不是配置的 ${rec.record.cwd}`;
			return;
		}
		rec.state = "running";
		rec.lastError = "";
		if (rec.startedAt && Date.now() - rec.startedAt > 60000 && rec.restartCount) rec.restartCount = 0;
	}

	_adoptedGone(rec) {
		rec.pid = null;
		rec.adopted = false;
		rec.probe = null;
		clearRuntimeFile(rec.record.id).catch(() => undefined);
		rec.lastExitAt = Date.now();
		rec.lastExitCode = null;
		rec.lastExitSignal = null;
		if (rec.record.desired === "running" && rec.record.autoRestart && !this.shuttingDown) {
			rec.state = "crashed";
			rec.restartCount += 1;
			rec.nextRestartAt = Date.now() + backoffMs(rec.restartCount);
			log(`[${rec.record.id}] adopted pi-web exited; retry in ${Math.round((rec.nextRestartAt - Date.now()) / 1000)}s`);
		} else if (rec.record.desired === "running") {
			rec.state = "crashed";
			rec.record.desired = "stopped";
			rec.record.updatedAt = Date.now();
			saveInstances(this._records()).catch((err) => log(`cannot save instances: ${err.message}`));
		} else {
			rec.state = "stopped";
		}
	}

	async _adopt(rec) {
		const record = rec.record;
		const runtime = readRuntimeFile(record.id);
		if (runtime) {
			if (runtime.cwd !== record.cwd || runtime.port !== record.port) {
				await clearRuntimeFile(record.id);
			} else if (isAlive(runtime.pid)) {
				const identity = await looksLikeInstance(runtime.pid, record);
				if (identity.ok) {
					const probe = await probeInstance(record);
					if (probe.ok && probe.info.cwd === record.cwd) {
						this._attach(rec, runtime.pid, runtime.startedAt, true, probe);
						return true;
					}
				}
			} else {
				await clearRuntimeFile(record.id);
			}
		}

		// 没有运行时文件，但端口上已经有一个工作目录匹配的 pi-web：尽力接管。
		if (await canBind(record.host, record.port)) return false;
		const probe = await probeInstance(record);
		if (!probe.ok || probe.info.cwd !== record.cwd) return false;
		for (const pid of await pidOnPort(record.port)) {
			const identity = await looksLikeInstance(pid, record);
			if (!identity.ok) continue;
			const startedAt = Date.now() - Number(probe.info.uptimeMs || 0);
			this._attach(rec, pid, startedAt, true, probe);
			await writeRuntimeFile(record, pid, startedAt);
			return true;
		}
		return false;
	}

	_attach(rec, pid, startedAt, adopted, probe) {
		rec.pid = pid;
		rec.adopted = adopted;
		rec.child = null;
		rec.startedAt = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : Date.now();
		rec.state = "running";
		rec.lastError = "";
		rec.nextRestartAt = 0;
		rec.probe = probe || null;
		log(`[${rec.record.id}] adopted pid ${pid} on ${urlFor(rec.record.host, rec.record.port)}`);
	}

	async _start(rec) {
		const record = rec.record;
		if (rec.pid && isAlive(rec.pid)) return this._snapshot(rec);
		rec.pid = null;
		rec.child = null;
		rec.adopted = false;

		const dirError = await assertDirectory(record.cwd);
		if (dirError) {
			this._startFailed(rec, `${dirError}：${record.cwd}`, 10000);
			const err = new Error(this._startFailedMessage(rec, dirError));
			err.status = 400;
			throw err;
		}
		if (!fs.existsSync(SERVER_JS)) {
			this._startFailed(rec, `找不到 ${SERVER_JS}`, 30000);
			const err = new Error(`找不到 pi-web 的 server.js：${SERVER_JS}`);
			err.status = 500;
			throw err;
		}

		// 只要进入启动流程就把目标状态写进清单：即使端口被占 / 接管旧进程，
		// 管理器重启后也知道这个实例应该是 running。
		record.desired = "running";
		record.updatedAt = Date.now();
		await saveInstances(this._records());

		if (!(await canBind(record.host, record.port))) {
			// 端口被占：如果占用的正是这个实例（例如运行时文件丢了），接管而不是报错。
			if (await this._adopt(rec)) return this._snapshot(rec);
			this._startFailed(rec, `端口 ${record.port} 已被占用（${record.host}）`, 15000);
			const err = new Error(`端口 ${record.port} 已被占用，无法启动「${record.name}」`);
			err.status = 409;
			throw err;
		}

		rotateLog(logFile(record.id));
		const args = [
			SERVER_JS,
			"--host",
			record.host,
			"--port",
			String(record.port),
			"--cwd",
			record.cwd,
		];
		if (record.piArgs) args.push("--pi-args", record.piArgs);

		let child;
		try {
			const fd = fs.openSync(logFile(record.id), "a");
			try {
				child = spawn(NODE_BIN, args, {
					cwd: PIWEB_DIR,
					env: { ...process.env, PI_WEB_MANAGER_INSTANCE: record.id },
					detached: true,
					stdio: ["ignore", fd, fd],
				});
			} finally {
				fs.closeSync(fd);
			}
		} catch (err) {
			this._startFailed(rec, `启动失败：${err.message}`, 10000);
			const error = new Error(`启动失败：${err.message}`);
			error.status = 500;
			throw error;
		}

		const startedAt = Date.now();
		rec.child = child;
		rec.pid = child.pid;
		rec.startedAt = startedAt;
		rec.state = "starting";
		rec.lastError = "";
		rec.lastExitAt = null;
		rec.lastExitCode = null;
		rec.lastExitSignal = null;
		rec.needsRestart = false;
		rec.nextRestartAt = 0;
		child.unref();
		child.once("exit", (code, signal) => this._onExit(rec, child, code, signal));
		child.once("error", (err) => {
			if (rec.child !== child) return;
			rec.lastError = `进程错误：${err.message}`;
			rec.state = "error";
		});
		await writeRuntimeFile(record, child.pid, startedAt);
		log(`[${record.id}] started pid ${child.pid} on ${urlFor(record.host, record.port)} (cwd ${record.cwd})`);
		return this._snapshot(rec);
	}

	_startFailedMessage(rec, dirError) {
		return `无法启动「${rec.record.name}」：${dirError}：${rec.record.cwd}`;
	}

	_startFailed(rec, message, retryMs) {
		rec.state = "error";
		rec.lastError = message;
		rec.nextRestartAt = Date.now() + retryMs;
		rec.restartCount += 1;
		log(`[${rec.record.id}] ${message}`);
	}

	_onExit(rec, child, code, signal) {
		if (rec.child !== child) return;
		rec.child = null;
		rec.pid = null;
		rec.adopted = false;
		rec.probe = null;
		rec.lastExitAt = Date.now();
		rec.lastExitCode = code;
		rec.lastExitSignal = signal;
		clearRuntimeFile(rec.record.id).catch(() => undefined);

		if (rec.stopping) {
			rec.state = "stopped";
			return;
		}
		log(`[${rec.record.id}] pi-web exited (code ${code}, signal ${signal})`);
		if (rec.record.desired === "running" && rec.record.autoRestart && !this.shuttingDown) {
			rec.state = "crashed";
			rec.restartCount += 1;
			rec.nextRestartAt = Date.now() + backoffMs(rec.restartCount);
			rec.lastError = `进程退出（code ${code ?? "-"}${signal ? `, signal ${signal}` : ""}），准备重启`;
			log(`[${rec.record.id}] restart in ${Math.round((rec.nextRestartAt - Date.now()) / 1000)}s`);
			return;
		}
		rec.state = "crashed";
		rec.lastError = `进程退出（code ${code ?? "-"}${signal ? `, signal ${signal}` : ""}），未自动重启`;
		rec.record.desired = "stopped";
		rec.record.updatedAt = Date.now();
		saveInstances(this._records()).catch((err) => log(`cannot save instances: ${err.message}`));
	}

	async _stop(rec, { persist = true } = {}) {
		const record = rec.record;
		rec.stopping = true;
		rec.nextRestartAt = 0;
		if (persist) {
			record.desired = "stopped";
			record.updatedAt = Date.now();
			await saveInstances(this._records());
		}

		const pid = rec.pid;
		if (pid && isAlive(pid)) {
			log(`[${record.id}] stopping pid ${pid}`);
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				/* already gone */
			}
			const deadline = Date.now() + STOP_TIMEOUT_MS;
			while (isAlive(pid) && Date.now() < deadline) await sleep(100);
			if (isAlive(pid)) {
				log(`[${record.id}] pid ${pid} did not exit in ${STOP_TIMEOUT_MS}ms; SIGKILL`);
				try {
					// 管理器启动的子进程是进程组组长：连同它拉起的 pi 一起清掉。
					// 接管的旧进程未必是组长，退回到只杀它自己。
					if (!rec.adopted) process.kill(-pid, "SIGKILL");
					else process.kill(pid, "SIGKILL");
				} catch {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						/* already gone */
					}
				}
				const hardDeadline = Date.now() + 1500;
				while (isAlive(pid) && Date.now() < hardDeadline) await sleep(100);
			}
		}

		rec.pid = null;
		rec.child = null;
		rec.adopted = false;
		rec.probe = null;
		rec.stopping = false;
		rec.needsRestart = false;
		rec.state = "stopped";
		await clearRuntimeFile(record.id);
		return this._snapshot(rec);
	}

	_records() {
		return [...this.instances.values()].map((rec) => rec.record);
	}

	_snapshot(rec) {
		const record = rec.record;
		const running = !!(rec.pid && isAlive(rec.pid));
		return {
			...record,
			runtime: {
				state: running ? rec.state : rec.state === "crashed" || rec.state === "error" ? rec.state : "stopped",
				pid: running ? rec.pid : null,
				adopted: running ? rec.adopted : false,
				healthy: running && rec.probe?.ok === true && rec.probe?.info?.cwd === record.cwd,
				url: urlFor(record.host, record.port),
				uptimeMs: running && rec.startedAt ? Date.now() - rec.startedAt : 0,
				startedAt: running && rec.startedAt ? rec.startedAt : null,
				lastExitAt: rec.lastExitAt,
				lastExitCode: rec.lastExitCode,
				lastExitSignal: rec.lastExitSignal,
				lastError: rec.lastError || "",
				restartCount: rec.restartCount,
				nextRetryAt: rec.nextRestartAt && !running ? rec.nextRestartAt : null,
				needsRestart: rec.needsRestart,
				probeError: rec.probe && !rec.probe.ok ? rec.probe.error : null,
				logPath: logFile(record.id),
			},
		};
	}

	list() {
		return [...this.instances.values()].map((rec) => this._snapshot(rec));
	}

	get(id) {
		return this._snapshot(this._get(id));
	}

	async create(body) {
		return this.withLock(async () => {
			const result = normalizeInstance(body);
			if (result.error) {
				const err = new Error(result.error);
				err.status = 400;
				throw err;
			}
			const record = {
				...result.value,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			};
			// 自动生成的 id 撞名时顺延 -2、-3，避免「两个实例同名」直接失败；
			// 调用方显式传 id 时仍然严格查重。
			if (body.id === undefined) {
				const base = record.id;
				let index = 2;
				while (this.instances.has(record.id)) record.id = `${base}-${index++}`;
			}
			const conflict = checkUnique(record, this._records());
			if (conflict) {
				const err = new Error(conflict);
				err.status = 409;
				throw err;
			}
			const dirError = await assertDirectory(record.cwd);
			if (dirError) {
				const err = new Error(`${dirError}：${record.cwd}`);
				err.status = 400;
				throw err;
			}
			const rec = this._newRuntime(record);
			this.instances.set(record.id, rec);
			await saveInstances(this._records());
			log(`[${record.id}] created (${record.host}:${record.port}, cwd ${record.cwd})`);
			if (record.desired === "running") {
				try {
					await this._start(rec);
				} catch {
					/* 实例已创建；错误体现在 runtime.state / lastError，巡检会重试 */
				}
			}
			return this._snapshot(rec);
		});
	}

	async update(id, body, { restart = false } = {}) {
		return this.withLock(async () => {
			const rec = this._get(id);
			const result = normalizeInstance(body, { partial: true, existing: rec.record });
			if (result.error) {
				const err = new Error(result.error);
				err.status = 400;
				throw err;
			}
			const next = { ...result.value, id: rec.record.id, createdAt: rec.record.createdAt, updatedAt: Date.now() };
			const conflict = checkUnique(next, this._records(), { selfId: rec.record.id });
			if (conflict) {
				const err = new Error(conflict);
				err.status = 409;
				throw err;
			}
			if (next.cwd !== rec.record.cwd) {
				const dirError = await assertDirectory(next.cwd);
				if (dirError) {
					const err = new Error(`${dirError}：${next.cwd}`);
					err.status = 400;
					throw err;
				}
			}

			const launchChanged =
				next.cwd !== rec.record.cwd ||
				next.host !== rec.record.host ||
				next.port !== rec.record.port ||
				next.piArgs !== rec.record.piArgs;
			const wasRunning = !!(rec.pid && isAlive(rec.pid));
			rec.record = next;
			if (wasRunning && launchChanged) rec.needsRestart = true;
			if (next.desired === "stopped") rec.needsRestart = false;
			await saveInstances(this._records());
			log(`[${id}] updated`);

			if (next.desired === "stopped" && wasRunning) {
				await this._stop(rec, { persist: false });
			} else if (next.desired === "running" && !wasRunning) {
				try {
					await this._start(rec);
				} catch {
					/* 状态里已有错误 */
				}
			} else if (wasRunning && launchChanged && restart) {
				await this._stop(rec, { persist: false });
				try {
					await this._start(rec);
				} catch {
					/* 状态里已有错误 */
				}
			} else if (wasRunning && restart) {
				// 显式要求重启时，即使只有名称 / autoRestart 变化也重启。
				await this._stop(rec, { persist: false });
				try {
					await this._start(rec);
				} catch {
					/* 状态里已有错误 */
				}
			}
			return this._snapshot(rec);
		});
	}

	async remove(id, { force = false } = {}) {
		return this.withLock(async () => {
			const rec = this._get(id);
			const running = !!(rec.pid && isAlive(rec.pid));
			if (running && !force) {
				const err = new Error("实例仍在运行；先停止，或带 force 强制停止后删除");
				err.status = 409;
				throw err;
			}
			if (running) await this._stop(rec, { persist: false });
			await clearRuntimeFile(id);
			this.instances.delete(id);
			await saveInstances(this._records());
			log(`[${id}] removed (log kept at ${logFile(id)})`);
			return { ok: true, id };
		});
	}

	async start(id) {
		return this.withLock(async () => {
			const rec = this._get(id);
			if (rec.pid && isAlive(rec.pid)) {
				rec.record.desired = "running";
				rec.record.updatedAt = Date.now();
				await saveInstances(this._records());
				return this._snapshot(rec);
			}
			try {
				return await this._start(rec);
			} catch (err) {
				// 启动失败但用户意图是运行：巡检会按退避继续尝试。
				rec.record.desired = "running";
				await saveInstances(this._records());
				throw err;
			}
		});
	}

	async stop(id) {
		return this.withLock(async () => {
			const rec = this._get(id);
			return this._stop(rec, { persist: true });
		});
	}

	async restart(id) {
		return this.withLock(async () => {
			const rec = this._get(id);
			await this._stop(rec, { persist: false });
			try {
				return await this._start(rec);
			} catch (err) {
				rec.record.desired = "running";
				await saveInstances(this._records());
				throw err;
			}
		});
	}

	async startAll() {
		const results = [];
		for (const id of [...this.instances.keys()]) {
			try {
				results.push({ id, ok: true, instance: await this.start(id) });
			} catch (err) {
				results.push({ id, ok: false, error: err.message });
			}
		}
		return results;
	}

	async stopAll() {
		const results = [];
		for (const id of [...this.instances.keys()]) {
			try {
				results.push({ id, ok: true, instance: await this.stop(id) });
			} catch (err) {
				results.push({ id, ok: false, error: err.message });
			}
		}
		return results;
	}

	async logs(id, lines = 200) {
		const rec = this._get(id);
		const file = logFile(rec.record.id);
		const count = Math.min(1000, Math.max(20, Number(lines) || 200));
		let stat;
		try {
			stat = await fsp.stat(file);
		} catch {
			return { path: file, text: "", missing: true };
		}
		const handle = await fsp.open(file, "r");
		try {
			const length = Math.min(stat.size, 256 * 1024);
			const buffer = Buffer.alloc(length);
			await handle.read(buffer, 0, length, stat.size - length);
			const text = buffer.toString("utf8").replace(/^\uFFFD/, "");
			const tail = text.split("\n").slice(-count).join("\n");
			return { path: file, text: tail, missing: false, truncated: stat.size > length };
		} finally {
			await handle.close();
		}
	}

	async shutdown() {
		this.shuttingDown = true;
		if (this.timer) clearInterval(this.timer);
		// 只等当前操作收尾，不杀子进程：管理器退出后 pi-web 实例继续跑，
		// 下次启动管理器会通过 runtime 文件接管它们。
		await this.lock.catch(() => undefined);
	}
}
