/**
 * pi-web 门户控制台（原生 ES Module，无构建）。
 *
 * 两个页签：
 *   - 应用：手工登记的外部网站入口（pi-web 实例不混在这里）；
 *   - pi-web 实例：负责实例的启停、目录、端口、日志，卡片上的「打开」进入实例。
 * 状态每 3 秒从 /api/instances 与 /api/apps 拉一次；错误都显示在页面里。
 */

import { loginNextPath } from "./nav.js";

const POLL_MS = 3000;
const LOG_POLL_MS = 2500;

const $ = (id) => document.getElementById(id);
const els = {
	meta: $("manager-meta"),
	portalTitle: $("portal-title"),
	portalActions: $("portal-actions"),
	instanceActions: $("instance-actions"),
	tabApps: $("tab-apps"),
	tabInstances: $("tab-instances"),
	viewApps: $("view-apps"),
	viewInstances: $("view-instances"),
	appGrid: $("app-grid"),
	appsEmpty: $("apps-empty"),
	appsEmptyNew: $("apps-empty-new"),
	refreshApps: $("refresh-apps"),
	newApp: $("new-app"),
	footState: $("foot-state"),
	banner: $("banner"),
	list: $("instance-list"),
	empty: $("empty"),
	startAll: $("start-all"),
	stopAll: $("stop-all"),
	refresh: $("refresh"),
	newInstance: $("new-instance"),
	emptyNew: $("empty-new"),
	whoami: $("whoami"),
	logout: $("logout"),
	editModal: $("edit-modal"),
	editTitle: $("edit-title"),
	editForm: $("edit-form"),
	editClose: $("edit-close"),
	editCancel: $("edit-cancel"),
	editSave: $("edit-save"),
	fieldId: $("field-id"),
	fieldName: $("field-name"),
	fieldCwd: $("field-cwd"),
	fieldCwdBrowse: $("field-cwd-browse"),
	fieldHost: $("field-host"),
	fieldPort: $("field-port"),
	fieldPiArgs: $("field-piargs"),
	fieldAutoRestart: $("field-autorestart"),
	fieldStart: $("field-start"),
	fieldRestart: $("field-restart"),
	startOnCreateRow: $("start-on-create-row"),
	restartRow: $("restart-row"),
	formError: $("form-error"),
	dirModal: $("dir-modal"),
	dirCurrent: $("dir-current"),
	dirPath: $("dir-path"),
	dirList: $("dir-list"),
	dirQuick: $("dir-quick"),
	dirUp: $("dir-up"),
	dirGo: $("dir-go"),
	dirClose: $("dir-close"),
	dirCancel: $("dir-cancel"),
	dirChoose: $("dir-choose"),
	dirError: $("dir-error"),
	logModal: $("log-modal"),
	logTitle: $("log-title"),
	logPath: $("log-path"),
	logText: $("log-text"),
	logClose: $("log-close"),
	logRefresh: $("log-refresh"),
	logFollow: $("log-follow"),
	loginModal: $("login-modal"),
	loginForm: $("login-form"),
	loginUsername: $("login-username"),
	loginPassword: $("login-password"),
	loginError: $("login-error"),
	loginSubmit: $("login-submit"),
	appModal: $("app-modal"),
	appTitle: $("app-title"),
	appForm: $("app-form"),
	appClose: $("app-close"),
	appCancel: $("app-cancel"),
	appSave: $("app-save"),
	appId: $("app-id"),
	appName: $("app-name"),
	appUrl: $("app-url"),
	appIcon: $("app-icon"),
	appTag: $("app-tag"),
	appDescription: $("app-description"),
	appNewTab: $("app-newtab"),
	appProxy: $("app-proxy"),
	appError: $("app-error"),
	toast: $("toast"),
};

let auth = { authRequired: false, authenticated: true, username: null };
let instances = [];
let apps = [];
let manager = null;
// 实例页只展开「当前选中」的详情；未选中的实例只保留一行标题 + 状态。
let selectedInstanceId = null;
let tab = "apps";
let loading = false;
let logTarget = null;
let logTimer = null;
let toastTimer = null;
const pending = new Set();

class ApiError extends Error {
	constructor(message, status) {
		super(message);
		this.status = status;
	}
}

async function api(path, { method = "GET", body, gate = true } = {}) {
	const headers = {};
	if (body !== undefined) headers["content-type"] = "application/json";
	const res = await fetch(path, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		credentials: "same-origin",
		signal: AbortSignal.timeout(15000),
	});
	let data = null;
	try {
		data = await res.json();
	} catch {
		/* non-JSON error page */
	}
	if (res.status === 401) {
		if (gate) showLogin();
		throw new ApiError(data?.error || "需要登录", 401);
	}
	if (!res.ok) throw new ApiError(data?.error || `HTTP ${res.status}`, res.status);
	return data;
}

/* ---------------------------------------------------------------- 渲染 */

function escapeHtml(value) {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function fmtDuration(ms) {
	const total = Math.floor((Number(ms) || 0) / 1000);
	if (total <= 0) return "—";
	if (total < 60) return `${total} 秒`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes} 分 ${total % 60} 秒`;
	const hours = Math.floor(minutes / 60);
	return `${hours} 小时 ${minutes % 60} 分`;
}

function isLoopback(host) {
	if (!host) return false;
	if (host === "localhost" || host === "::1" || host === "[::1]") return true;
	return /^127\./.test(host);
}

const STATE_LABEL = {
	running: "运行中",
	starting: "启动中",
	unhealthy: "无响应",
	mismatch: "配置不一致",
	crashed: "已崩溃",
	error: "启动失败",
	stopped: "已停止",
};

function stateOf(item) {
	const state = item.runtime?.state || "stopped";
	return STATE_LABEL[state] ? state : "stopped";
}

function nextRetryText(item) {
	const at = item.runtime?.nextRetryAt;
	if (!at) return "";
	const seconds = Math.max(0, Math.ceil((at - Date.now()) / 1000));
	return seconds > 0 ? `${seconds} 秒后重试` : "即将重试";
}

function shortText(value, max) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

// 极简线性图标（14px，1.5 描边）：动作一律用 Icon + Tooltip，不堆文字按钮。
const ICON_PATHS = {
	play: '<path d="M4.5 3.2L12.5 8L4.5 12.8V3.2Z" fill="currentColor" stroke="none"/>',
	stop: '<rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" stroke="none"/>',
	restart:
		'<path d="M11.5 3.5L13.5 5.5L11.5 7.5"/><path d="M2.8 8V6.5C2.8 5.95 3.25 5.5 3.8 5.5H13.2"/><path d="M4.5 12.5L2.5 10.5L4.5 8.5"/><path d="M13.2 8V9.5C13.2 10.05 12.75 10.5 12.2 10.5H2.8"/>',
	logs: '<rect x="3" y="2.5" width="10" height="11" rx="1.5"/><path d="M5.5 5.5H10.5M5.5 8H10.5M5.5 10.5H8.5"/>',
	edit: '<path d="M3 13H5.2L12.4 5.8L10.2 3.6L3 10.8V13Z"/><path d="M9.3 4.5L11.5 6.7"/>',
	trash:
		'<path d="M3.5 4.5H12.5M6.5 4.5V3.2H9.5V4.5M5 4.5L5.6 13H10.4L11 4.5"/><path d="M6.8 7V11M9.2 7V11"/>',
	open: '<path d="M6 3.5H3.5V12.5H12.5V10"/><path d="M8.5 3.5H12.5V7.5"/><path d="M12.5 3.5L7 9"/>',
};
function icon(name, size = 14) {
	return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;
}

function cardHtml(item) {
	const runtime = item.runtime || {};
	const state = stateOf(item);
	const pid = runtime.pid;
	const selected = item.id === selectedInstanceId;
	// 端口 80 上的统一入口：管理器把 /i/<id>/ 反代到实例自己的端口。
	const url = `/i/${encodeURIComponent(item.id)}/`;
	const retry = pid ? "" : nextRetryText(item);

	// 一级界面只留「打开 / 启动」这个主操作；其余动作在展开后的详情里。
	const primary = pid
		? `<a class="btn small" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="打开实例${runtime.url ? `（直连 ${escapeHtml(runtime.url)}）` : ""}" aria-label="打开实例">${icon("open")}<span>打开</span></a>`
		: `<button class="btn small" data-act="start" type="button" title="启动实例" aria-label="启动实例">${icon("play")}<span>启动</span></button>`;

	// 详情用短 Key + 值：工作目录、监听、进程、自动重拉；其余解释进 Tooltip。
	const kv = [
		[
			"工作目录",
			`<span class="mono" title="${escapeHtml(item.cwd)}">${escapeHtml(item.cwd)}</span>`,
		],
		[
			"监听",
			`<span class="mono" title="${runtime.url ? `直连 ${escapeHtml(runtime.url)}` : "通过管理器访问"}">${escapeHtml(item.host)}:${item.port}</span>`,
		],
		[
			"进程",
			`<span class="mono" title="${runtime.adopted ? "已接管管理器重启前的旧进程" : ""}">${
				pid ? `pid ${pid} · ${fmtDuration(runtime.uptimeMs)}` : "—"
			}</span>`,
		],
		["自动重拉", item.autoRestart ? "开" : "关"],
	];
	if (retry) kv.push(["重试", escapeHtml(retry)]);

	let notice = "";
	if (runtime.needsRestart) {
		notice = `<p class="error-line warn">配置已改，重启后生效</p>`;
	} else if (runtime.lastError && state !== "running") {
		notice = `<p class="error-line bad" title="${escapeHtml(runtime.lastError)}">${escapeHtml(
			shortText(runtime.lastError, 140),
		)}</p>`;
	} else if (runtime.probeError && state === "unhealthy") {
		notice = `<p class="error-line" title="${escapeHtml(runtime.probeError)}">${escapeHtml(
			shortText(runtime.probeError, 140),
		)}</p>`;
	}

	const restartLabel = runtime.needsRestart ? "重启生效" : "重启";
	const restartClass = runtime.needsRestart ? "primary" : "";
	const detail = selected
		? `<div class="card-detail">
			<dl class="card-meta">
				${kv.map(([key, value]) => `<dt>${key}</dt><dd>${value}</dd>`).join("")}
			</dl>
			${notice}
			<div class="card-actions">
				${pid ? `<button class="btn small" data-act="stop" type="button" title="停止" aria-label="停止">${icon("stop")}<span>停止</span></button>` : ""}
				<button class="btn small ${restartClass}" data-act="restart" type="button" title="${restartLabel}" aria-label="${restartLabel}">${icon("restart")}<span>${restartLabel}</span></button>
				<button class="btn small" data-act="logs" type="button" title="日志" aria-label="日志">${icon("logs")}<span>日志</span></button>
				<button class="btn small" data-act="edit" type="button" title="编辑" aria-label="编辑">${icon("edit")}<span>编辑</span></button>
				<span class="spacer"></span>
				<button class="btn small danger" data-act="delete" type="button" title="删除" aria-label="删除">${icon("trash")}<span>删除</span></button>
			</div>
		</div>`
		: "";

	return `<article class="card${selected ? " selected" : ""}" data-id="${escapeHtml(item.id)}">
		<div class="card-head" data-select role="button" tabindex="0" aria-expanded="${selected}" title="${escapeHtml(
			item.name,
		)} · ${escapeHtml(item.id)}">
			<span class="status-dot ${state}" aria-hidden="true"></span>
			<div class="card-title"><h2>${escapeHtml(item.name)}</h2></div>
			<span class="state-label ${state}">${STATE_LABEL[state]}</span>
			<div class="card-primary">${primary}</div>
			<span class="card-caret" aria-hidden="true"></span>
		</div>
		${detail}
	</article>`;
}

/** 选中实例：只展开它的详情，其它实例保持一行。 */
function selectInstance(id) {
	if (!id || id === selectedInstanceId) return;
	selectedInstanceId = id;
	render();
}

/**
 * 门户「应用」卡片：只展示手工登记的外部应用。
 * pi-web 实例有自己的页签（以及实例卡片上的「打开」），不再混进应用列表。
 */
function appEntries() {
	return apps.map((app) => ({
		key: `app:${app.id}`,
		id: app.id,
		app,
		name: app.name,
		description: app.description || app.url,
		icon: app.icon || "🔗",
		tag: app.tag || "外部应用",
		url: app.proxy ? `/a/${encodeURIComponent(app.id)}/` : app.url,
		proxy: app.proxy === true,
		newTab: app.newTab !== false,
	}));
}

function appCardHtml(entry) {
	const target = entry.newTab ? ' target="_blank" rel="noopener noreferrer"' : "";
	const appIcon = `<span class="app-icon" aria-hidden="true">${escapeHtml(entry.icon)}</span>`;
	const body = `<span class="app-body">
			<span class="app-name">${escapeHtml(entry.name)}</span>
			<span class="app-desc" title="${escapeHtml(entry.description)}">${escapeHtml(entry.description)}</span>
		</span>`;
	const head = `<a class="app-open" href="${escapeHtml(entry.url)}"${target} aria-label="打开 ${escapeHtml(entry.name)}">${appIcon}${body}<span class="app-arrow" aria-hidden="true">↗</span></a>`;
	const stateTag = `<span class="app-kind">${entry.proxy ? "门户代理" : "已登记"}</span>`;
	const actions = `<button class="btn small" data-app-act="edit-app" data-id="${escapeHtml(entry.id)}" type="button" title="编辑" aria-label="编辑">${icon("edit")}<span>编辑</span></button>
				<button class="btn small danger" data-app-act="delete-app" data-id="${escapeHtml(entry.id)}" type="button" title="移除" aria-label="移除">${icon("trash")}<span>移除</span></button>`;

	return `<article class="app-card" data-key="${escapeHtml(entry.key)}">
		${head}
		<div class="app-foot">
			<span class="app-tag" title="${escapeHtml(entry.tag)}">${escapeHtml(entry.tag)}</span>
			${stateTag}
			<span class="spacer"></span>
			${actions}
		</div>
	</article>`;
}

function renderApps() {
	const entries = appEntries();
	els.appGrid.innerHTML = entries.map(appCardHtml).join("");
	els.appsEmpty.classList.toggle("hidden", entries.length > 0);
}

function render() {
	const running = instances.filter((item) => item.runtime?.pid).length;
	els.meta.textContent = manager ? `运行 ${running}/${instances.length} · 应用 ${apps.length}` : "正在连接…";
	els.meta.title = manager ? `${window.location.origin} · v${manager.version}` : "";
	// 默认展开一个实例：优先正在运行的，其次列表第一个。
	if (!instances.some((item) => item.id === selectedInstanceId)) {
		selectedInstanceId = (instances.find((item) => item.runtime?.pid) || instances[0])?.id || null;
	}
	els.portalTitle.textContent = manager?.title || "pi web 门户";
	document.title = els.portalTitle.textContent;
	els.footState.textContent = manager ? `状态目录：${manager.stateDir}` : "";
	els.footState.title = manager ? manager.stateDir : "";

	els.empty.classList.toggle("hidden", instances.length > 0);
	els.list.innerHTML = instances.map(cardHtml).join("");
	for (const item of instances) {
		if (pending.has(item.id)) {
			const card = els.list.querySelector(`.card[data-id="${cssEscape(item.id)}"]`);
			card?.classList.add("busy");
		}
	}

	renderApps();

	if (manager && !isLoopback(manager.host)) {
		showBanner(
			"非回环监听 · 注意暴露风险",
			`管理器监听在 ${manager.host}，已启用登录；pi-web 实例本身没有鉴权，建议只在内网或 HTTPS 反向代理之后访问。`,
		);
	} else if (manager) {
		hideBanner();
	}
}

function cssEscape(value) {
	if (window.CSS?.escape) return window.CSS.escape(value);
	return String(value).replace(/["\\]/g, "\\$&");
}

function showBanner(text, detail = "") {
	els.banner.textContent = text;
	els.banner.title = detail;
	els.banner.classList.remove("hidden");
}

function hideBanner() {
	els.banner.classList.add("hidden");
}

function toast(message, bad = false) {
	clearTimeout(toastTimer);
	els.toast.textContent = message;
	els.toast.classList.toggle("bad", bad);
	els.toast.classList.remove("hidden");
	toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 3600);
}

/* ---------------------------------------------------------------- 页签 */

function applyTab(next, { persist = true } = {}) {
	tab = next === "instances" ? "instances" : "apps";
	const onApps = tab === "apps";
	els.tabApps.classList.toggle("active", onApps);
	els.tabInstances.classList.toggle("active", !onApps);
	els.tabApps.setAttribute("aria-selected", String(onApps));
	els.tabInstances.setAttribute("aria-selected", String(!onApps));
	els.viewApps.classList.toggle("hidden", !onApps);
	els.viewInstances.classList.toggle("hidden", onApps);
	els.portalActions.classList.toggle("hidden", !onApps);
	els.instanceActions.classList.toggle("hidden", onApps);
	if (persist) {
		try {
			window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#${tab}`);
		} catch {
			/* 忽略：地址栏只是记住页签，不影响功能 */
		}
	}
}

/* ---------------------------------------------------------------- 数据 */

async function load() {
	if (loading) return;
	loading = true;
	try {
		const [instanceData, appData] = await Promise.all([
			api("/api/instances"),
			// 老版本管理器没有 /api/apps：门户仍然可用，只是没有外部应用。
			api("/api/apps").catch((err) => {
				if (err.status === 401) throw err;
				return { apps: [] };
			}),
		]);
		manager = instanceData.manager;
		instances = instanceData.instances;
		apps = Array.isArray(appData?.apps) ? appData.apps : [];
		render();
		if (isLoopback(manager.host)) hideBanner();
	} catch (err) {
		if (err.status !== 401) showBanner(`无法连接管理器：${err.message}`);
	} finally {
		loading = false;
	}
}

async function runAction(id, action, card) {
	if (pending.has(id)) return;
	pending.add(id);
	card?.classList.add("busy");
	try {
		await api(`/api/instances/${encodeURIComponent(id)}/${action}`, { method: "POST" });
		toast(action === "start" ? "已启动" : action === "stop" ? "已停止" : "已重启");
	} catch (err) {
		if (err.status !== 401) toast(err.message, true);
	} finally {
		pending.delete(id);
		await load();
	}
}

async function removeInstance(item) {
	const hint = item.runtime?.pid ? "\n\n实例正在运行，会先停止它。" : "";
	if (!confirm(`删除实例「${item.name}」？${hint}\n\n日志文件会保留。`)) return;
	try {
		await api(`/api/instances/${encodeURIComponent(item.id)}?force=1`, { method: "DELETE" });
		toast("已删除");
	} catch (err) {
		if (err.status !== 401) toast(err.message, true);
	}
	await load();
}

/* ---------------------------------------------------------------- 门户应用 */

function setAppError(message) {
	els.appError.textContent = message || "";
	els.appError.classList.toggle("hidden", !message);
}

function openAppEdit(app = null) {
	els.appForm.dataset.id = app ? app.id : "";
	els.appTitle.textContent = app ? `编辑「${app.name}」` : "添加应用";
	els.appId.value = app ? app.id : "";
	els.appName.value = app ? app.name : "";
	els.appUrl.value = app ? app.url : "";
	els.appIcon.value = app ? app.icon || "" : "";
	els.appTag.value = app ? app.tag || "" : "";
	els.appDescription.value = app ? app.description || "" : "";
	els.appNewTab.checked = app ? app.newTab !== false : true;
	els.appProxy.checked = app ? app.proxy === true : false;
	setAppError("");
	els.appModal.classList.remove("hidden");
	els.appName.focus();
}

function closeAppEdit() {
	els.appModal.classList.add("hidden");
}

function appFormBody() {
	const body = {
		name: els.appName.value.trim(),
		url: els.appUrl.value.trim(),
		icon: els.appIcon.value.trim(),
		tag: els.appTag.value.trim(),
		description: els.appDescription.value.trim(),
		newTab: els.appNewTab.checked,
		proxy: els.appProxy.checked,
	};
	if (!body.name) throw new Error("请填应用名称");
	if (!body.url) throw new Error("请填应用地址");
	return body;
}

async function submitApp(event) {
	event.preventDefault();
	setAppError("");
	let body;
	try {
		body = appFormBody();
	} catch (err) {
		setAppError(err.message);
		return;
	}
	const editing = els.appForm.dataset.id;
	els.appSave.disabled = true;
	try {
		if (editing) await api(`/api/apps/${encodeURIComponent(editing)}`, { method: "PATCH", body });
		else await api("/api/apps", { method: "POST", body });
		closeAppEdit();
		toast(editing ? "应用已保存" : "应用已添加");
		await load();
	} catch (err) {
		if (err.status !== 401) setAppError(err.message);
	} finally {
		els.appSave.disabled = false;
	}
}

async function removeApp(app) {
	if (!confirm(`从门户移除「${app.name}」？\n\n只删除门户里的这条记录，不会影响应用本身。`)) return;
	try {
		await api(`/api/apps/${encodeURIComponent(app.id)}`, { method: "DELETE" });
		toast("已移除");
	} catch (err) {
		if (err.status !== 401) toast(err.message, true);
	}
	await load();
}

async function bulk(action) {
	if (action === "stop" && instances.some((item) => item.runtime?.pid)) {
		if (!confirm("停止所有正在运行的实例？")) return;
	}
	for (const button of [els.startAll, els.stopAll]) button.disabled = true;
	try {
		const data = await api("/api/instances/bulk", { method: "POST", body: { action } });
		const failed = (data.results || []).filter((item) => !item.ok);
		toast(failed.length ? `${action === "start" ? "启动" : "停止"}完成，${failed.length} 个失败` : "操作完成", failed.length > 0);
	} catch (err) {
		if (err.status !== 401) toast(err.message, true);
	} finally {
		for (const button of [els.startAll, els.stopAll]) button.disabled = false;
		await load();
	}
}

/* ---------------------------------------------------------------- 表单 */

function nextFreePort() {
	const used = new Set(instances.map((item) => Number(item.port)));
	let port = 4399;
	while (used.has(port) && port < 65535) port += 1;
	return port;
}

function setFieldError(message) {
	els.formError.textContent = message || "";
	els.formError.classList.toggle("hidden", !message);
}

function openEdit(item = null) {
	els.editForm.dataset.id = item ? item.id : "";
	els.editTitle.textContent = item ? `编辑「${item.name}」` : "新建实例";
	els.fieldId.value = item ? item.id : "";
	els.fieldId.disabled = true;
	els.fieldName.value = item ? item.name : "";
	els.fieldCwd.value = item ? item.cwd : "";
	els.fieldHost.value = item ? item.host : "127.0.0.1";
	els.fieldPort.value = item ? item.port : nextFreePort();
	els.fieldPiArgs.value = item ? item.piArgs || "" : "";
	els.fieldAutoRestart.checked = item ? item.autoRestart !== false : true;
	els.fieldStart.checked = false;
	els.fieldRestart.checked = false;
	els.startOnCreateRow.classList.toggle("hidden", !!item);
	els.restartRow.classList.toggle("hidden", !item || !item.runtime?.pid);
	setFieldError("");
	els.editModal.classList.remove("hidden");
	els.fieldName.focus();
	els.fieldName.select();
}

function closeEdit() {
	els.editModal.classList.add("hidden");
}

function formBody() {
	const body = {
		name: els.fieldName.value.trim(),
		cwd: els.fieldCwd.value.trim(),
		host: els.fieldHost.value.trim(),
		port: Number(els.fieldPort.value),
		piArgs: els.fieldPiArgs.value.trim(),
		autoRestart: els.fieldAutoRestart.checked,
	};
	if (!body.name) throw new Error("请填名称");
	if (!body.cwd) throw new Error("请填工作目录");
	if (!body.host) throw new Error("请填监听地址");
	if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) throw new Error("端口必须是 1–65535 的整数");
	return body;
}

async function submitEdit(event) {
	event.preventDefault();
	setFieldError("");
	let body;
	try {
		body = formBody();
	} catch (err) {
		setFieldError(err.message);
		return;
	}
	const editing = els.editForm.dataset.id;
	els.editSave.disabled = true;
	try {
		if (editing) {
			if (!els.restartRow.classList.contains("hidden") && els.fieldRestart.checked) body.restart = true;
			const data = await api(`/api/instances/${encodeURIComponent(editing)}`, { method: "PATCH", body });
			closeEdit();
			if (body.restart) toast("已保存并重启");
			else if (data.instance?.runtime?.needsRestart) toast("已保存；重启后才会应用新的启动参数");
			else toast("已保存");
		} else {
			body.start = els.fieldStart.checked;
			const data = await api("/api/instances", { method: "POST", body });
			closeEdit();
			const runtime = data.instance?.runtime;
			if (body.start && runtime?.state === "error") toast(`实例已创建，但启动失败：${runtime.lastError || "未知错误"}`, true);
			else toast(body.start ? "实例已创建并启动" : "实例已创建");
		}
		await load();
	} catch (err) {
		if (err.status !== 401) setFieldError(err.message);
	} finally {
		els.editSave.disabled = false;
	}
}

/* ---------------------------------------------------------------- 目录选择 */

let dirState = { path: "", parent: null, home: "", dirs: [], truncated: false };

function setDirError(message) {
	els.dirError.textContent = message || "";
	els.dirError.classList.toggle("hidden", !message);
}

function renderDirs() {
	els.dirCurrent.textContent = dirState.path || "—";
	els.dirPath.value = dirState.path || "";
	els.dirUp.disabled = !dirState.parent;
	els.dirChoose.disabled = !dirState.path;

	const chips = [];
	if (dirState.home && dirState.home !== dirState.path) {
		chips.push(`<button class="chip" data-path="${escapeHtml(dirState.home)}" type="button">主目录</button>`);
	}
	const typed = els.fieldCwd.value.trim();
	if (typed.startsWith("/") && typed !== dirState.path) {
		chips.push(`<button class="chip" data-path="${escapeHtml(typed)}" type="button">已填写：${escapeHtml(typed)}</button>`);
	}
	els.dirQuick.innerHTML = chips.join("");

	if (!dirState.dirs.length) {
		els.dirList.innerHTML = `<p class="dir-empty">没有子文件夹，直接选当前目录即可。</p>`;
		return;
	}
	const rows = dirState.dirs
		.map(
			(dir) => `<button class="dir-item" data-path="${escapeHtml(dir.path)}" type="button">
				<span class="ico" aria-hidden="true">📁</span>
				<span class="name" title="${escapeHtml(dir.path)}">${escapeHtml(dir.name)}</span>
			</button>`,
		)
		.join("");
	const more = dirState.truncated ? `<p class="dir-empty">目录太多，只显示前 ${dirState.dirs.length} 个。</p>` : "";
	els.dirList.innerHTML = rows + more;
}

async function loadDir(target, { fallbackHome = false } = {}) {
	setDirError("");
	try {
		const data = await api(`/api/fs/dirs?path=${encodeURIComponent(target || "")}`);
		dirState = { dirs: [], truncated: false, home: "", parent: null, ...data };
		renderDirs();
	} catch (err) {
		if (err.status === 401) return;
		if (fallbackHome) return loadDir("");
		setDirError(err.message);
	}
}

function openDirPicker() {
	const typed = els.fieldCwd.value.trim();
	dirState = { dirs: [], truncated: false, home: "", parent: null, path: "" };
	els.dirCurrent.textContent = "加载中…";
	els.dirPath.value = typed;
	els.dirList.innerHTML = "";
	els.dirQuick.innerHTML = "";
	els.dirUp.disabled = true;
	els.dirChoose.disabled = true;
	setDirError("");
	els.dirModal.classList.remove("hidden");
	// 输入的目录不存在时（比如新建还没创建），安静地回退到主目录。
	const start = typed.startsWith("/") ? typed : "";
	loadDir(start, { fallbackHome: !!start }).then(() => els.dirPath.focus());
}

function closeDirPicker() {
	els.dirModal.classList.add("hidden");
	dirState = { dirs: [], truncated: false, home: "", parent: null, path: "" };
}

function chooseDir() {
	if (!dirState.path) return;
	els.fieldCwd.value = dirState.path;
	closeDirPicker();
}

function goDir() {
	loadDir(els.dirPath.value.trim());
}

/* ---------------------------------------------------------------- 日志 */

function stopLogPolling() {
	clearInterval(logTimer);
	logTimer = null;
}

async function refreshLogs() {
	if (!logTarget) return;
	try {
		const data = await api(`/api/instances/${encodeURIComponent(logTarget)}/logs?lines=400`);
		els.logPath.textContent = data.path || "";
		const atBottom = els.logText.scrollHeight - els.logText.scrollTop - els.logText.clientHeight < 40;
		els.logText.textContent = data.text?.trimEnd() || (data.missing ? "还没有日志（实例尚未启动过）" : "（空）");
		if (atBottom) els.logText.scrollTop = els.logText.scrollHeight;
	} catch (err) {
		els.logText.textContent = `读取日志失败：${err.message}`;
	}
}

function openLogs(item) {
	logTarget = item.id;
	els.logTitle.textContent = `「${item.name}」日志`;
	els.logPath.textContent = item.runtime?.logPath || "";
	els.logText.textContent = "加载中…";
	els.logModal.classList.remove("hidden");
	refreshLogs();
	stopLogPolling();
	if (els.logFollow.checked) logTimer = setInterval(refreshLogs, LOG_POLL_MS);
}

function closeLogs() {
	logTarget = null;
	stopLogPolling();
	els.logModal.classList.add("hidden");
}

/* ---------------------------------------------------------------- 登录 */

function applyAuthUi(status) {
	auth = status;
	const showUser = !!(status.authRequired && status.authenticated);
	els.whoami.textContent = showUser && status.username ? status.username : "";
	els.whoami.title = showUser && status.username ? "已登录" : "";
	els.logout.title = status.username ? `退出（${status.username}）` : "退出";
	els.logout.setAttribute("aria-label", els.logout.title);
	els.whoami.classList.toggle("hidden", !showUser);
	els.logout.classList.toggle("hidden", !showUser);
}

function showLogin() {
	applyAuthUi({ authRequired: true, authenticated: false, username: null });
	els.loginModal.classList.remove("hidden");
	setTimeout(() => {
		if (els.loginUsername.value) els.loginPassword.focus();
		else els.loginUsername.focus();
	}, 0);
}

function hideLogin() {
	els.loginModal.classList.add("hidden");
}

function setLoginError(message) {
	els.loginError.textContent = message || "";
	els.loginError.classList.toggle("hidden", !message);
}

function loginNext() {
	return loginNextPath(window.location.search);
}

async function submitLogin(event) {
	event.preventDefault();
	setLoginError("");
	const username = els.loginUsername.value.trim();
	const password = els.loginPassword.value;
	if (!username || !password) {
		setLoginError("请填用户名和密码");
		return;
	}
	els.loginSubmit.disabled = true;
	try {
		const data = await api("/api/auth/login", { method: "POST", body: { username, password }, gate: false });
		els.loginPassword.value = "";
		hideLogin();
		applyAuthUi({ authRequired: true, authenticated: true, username: data.username || username });
		const next = loginNext();
		if (next) {
			window.location.assign(next);
			return;
		}
		await load();
	} catch (err) {
		setLoginError(err.status === 401 ? "用户名或密码不正确" : err.message);
		showLogin();
	} finally {
		els.loginSubmit.disabled = false;
	}
}

async function logout() {
	try {
		await api("/api/auth/logout", { method: "POST", gate: false });
	} catch {
		/* 即使请求失败也回到登录页 */
	}
	instances = [];
	apps = [];
	manager = null;
	render();
	applyAuthUi({ authRequired: true, authenticated: false, username: null });
	setLoginError("");
	showLogin();
}

async function init() {
	try {
		const status = await api("/api/auth/status", { gate: false });
		applyAuthUi(status);
		if (status.authRequired && !status.authenticated) {
			showLogin();
			return;
		}
		const next = status.authRequired ? loginNext() : "";
		if (next) {
			window.location.assign(next);
			return;
		}
		await load();
	} catch (err) {
		showBanner(`无法连接管理器：${err.message}`);
	}
}

/* ---------------------------------------------------------------- 事件 */

els.tabApps.addEventListener("click", () => applyTab("apps"));
els.tabInstances.addEventListener("click", () => applyTab("instances"));

els.appGrid.addEventListener("click", (event) => {
	if (event.target.closest("a")) return;
	const button = event.target.closest("[data-app-act]");
	if (!button) return;
	const id = button.dataset.id;
	const action = button.dataset.appAct;
	const app = apps.find((entry) => entry.id === id);
	if (!app) return;
	if (action === "edit-app") openAppEdit(app);
	else if (action === "delete-app") removeApp(app);
});

els.newApp.addEventListener("click", () => openAppEdit());
els.appsEmptyNew.addEventListener("click", () => openAppEdit());
els.refreshApps.addEventListener("click", () => load());

els.appForm.addEventListener("submit", submitApp);
els.appClose.addEventListener("click", closeAppEdit);
els.appCancel.addEventListener("click", closeAppEdit);
els.appModal.addEventListener("click", (event) => {
	if (event.target === els.appModal) closeAppEdit();
});

els.list.addEventListener("click", (event) => {
	if (event.target.closest("a")) return;
	const button = event.target.closest("[data-act]");
	if (button) {
		const card = button.closest(".card");
		const item = instances.find((entry) => entry.id === card?.dataset.id);
		if (!item) return;
		const action = button.dataset.act;
		if (action === "start" || action === "stop" || action === "restart") runAction(item.id, action, card);
		else if (action === "logs") openLogs(item);
		else if (action === "edit") openEdit(item);
		else if (action === "delete") removeInstance(item);
		return;
	}
	const head = event.target.closest("[data-select]");
	if (!head) return;
	selectInstance(head.closest(".card")?.dataset.id);
});

// 键盘也能展开实例详情
els.list.addEventListener("keydown", (event) => {
	if (event.key !== "Enter" && event.key !== " ") return;
	// 行内还有「打开」链接和「启动」按钮，它们的键盘操作不能被展开逻辑吃掉
	if (event.target.closest("a,button")) return;
	const head = event.target.closest("[data-select]");
	if (!head) return;
	event.preventDefault();
	selectInstance(head.closest(".card")?.dataset.id);
});

els.newInstance.addEventListener("click", () => openEdit());
els.emptyNew.addEventListener("click", () => openEdit());
els.refresh.addEventListener("click", () => load());
els.startAll.addEventListener("click", () => bulk("start"));
els.stopAll.addEventListener("click", () => bulk("stop"));

els.editForm.addEventListener("submit", submitEdit);
els.editClose.addEventListener("click", closeEdit);
els.editCancel.addEventListener("click", closeEdit);
els.editModal.addEventListener("click", (event) => {
	if (event.target === els.editModal) closeEdit();
});

els.logClose.addEventListener("click", closeLogs);
els.logRefresh.addEventListener("click", () => refreshLogs());
els.logFollow.addEventListener("change", () => {
	stopLogPolling();
	if (els.logFollow.checked && logTarget) logTimer = setInterval(refreshLogs, LOG_POLL_MS);
});
els.logModal.addEventListener("click", (event) => {
	if (event.target === els.logModal) closeLogs();
});

els.fieldCwdBrowse.addEventListener("click", openDirPicker);
els.dirClose.addEventListener("click", closeDirPicker);
els.dirCancel.addEventListener("click", closeDirPicker);
els.dirChoose.addEventListener("click", chooseDir);
els.dirGo.addEventListener("click", goDir);
els.dirUp.addEventListener("click", () => {
	if (dirState.parent) loadDir(dirState.parent);
});
els.dirPath.addEventListener("keydown", (event) => {
	if (event.key === "Enter") {
		event.preventDefault();
		goDir();
	}
});
els.dirList.addEventListener("click", (event) => {
	const item = event.target.closest(".dir-item");
	if (item?.dataset.path) loadDir(item.dataset.path);
});
els.dirQuick.addEventListener("click", (event) => {
	const chip = event.target.closest(".chip");
	if (chip?.dataset.path) loadDir(chip.dataset.path);
});
els.dirModal.addEventListener("click", (event) => {
	if (event.target === els.dirModal) closeDirPicker();
});

els.loginForm.addEventListener("submit", submitLogin);
els.logout.addEventListener("click", logout);

document.addEventListener("keydown", (event) => {
	if (event.key !== "Escape") return;
	if (!els.dirModal.classList.contains("hidden")) closeDirPicker();
	else if (!els.logModal.classList.contains("hidden")) closeLogs();
	else if (!els.appModal.classList.contains("hidden")) closeAppEdit();
	else if (!els.editModal.classList.contains("hidden")) closeEdit();
});

const initialTab = window.location.hash.replace("#", "");
applyTab(initialTab === "instances" ? "instances" : "apps", { persist: false });

setInterval(() => {
	if (document.hidden) return;
	if (!els.loginModal.classList.contains("hidden")) return;
	load();
}, POLL_MS);

init();
