import { renderMarkdown, contentToText } from "./markdown.js";

// 拿到当前页面自己的 document 引用（浏览器里等价于 document，也让同一进程里
// 同时开多个页面实例的测试互不干扰）。
const doc = globalThis.document;
const $ = (id) => doc.getElementById(id);

// 反向代理前缀：管理器把实例挂在 /i/<id>/ 下时，页面里的 /api/* 也要带这段。
// 直接访问实例端口（页面在 /）时前缀为空，行为不变。
const BASE_PATH = (() => {
	try {
		return new URL(".", doc.baseURI).pathname.replace(/\/+$/, "");
	} catch {
		return "";
	}
})();
const withBase = (path) => `${BASE_PATH}${path}`;

const CLIENT_KEY = "pi-web-client-id";
const CLIENT_CHANNEL = "pi-web-clients";
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const validClientId = (id) => typeof id === "string" && CLIENT_ID_RE.test(id);

function safeStorage(name) {
	try {
		return globalThis[name] ?? null;
	} catch {
		return null;
	}
}

function readClientKey(storage) {
	try {
		const value = storage?.getItem(CLIENT_KEY);
		return validClientId(value) ? value : null;
	} catch {
		return null;
	}
}

function writeClientKey(id) {
	try {
		safeStorage("localStorage")?.setItem(CLIENT_KEY, id);
	} catch {
		/* 隐私模式可能不可写：本次页面用内存里的 id */
	}
}

function randomClientId() {
	return (globalThis.crypto?.randomUUID?.() || `c${Date.now()}${Math.random().toString(36).slice(2)}`).replace(
		/[^A-Za-z0-9_-]/g,
		"",
	);
}

/**
 * client id 决定这个页面接哪个 pi 进程。
 *
 * 旧实现用 sessionStorage：刷新能接回同一个进程，但**关掉标签页就清空**了，
 * 重开必然生成新 id → 新 pi 进程，原来那个还在跑 run 的进程彻底失联。
 * 现在存在 localStorage：关掉再打开还是同一个 pi 进程，接上就能看到「生成中」。
 *
 * 但同一个浏览器开多个标签页时仍要各自独立进程，所以接管前先在
 * BroadcastChannel 里问一句「这个 id 还有人用吗」，有人应答就换一个新的。
 */
let clientId = "";
let eventSource = null;

const claimWaiters = new Map();
const claimChannel = (() => {
	try {
		if (typeof BroadcastChannel !== "function") return null;
		const channel = new BroadcastChannel(CLIENT_CHANNEL);
		// Node 里（jsdom 测试）这个常驻通道会把进程挂住；浏览器里没有 unref
		channel.unref?.();
		return channel;
	} catch {
		return null;
	}
})();

if (claimChannel) {
	claimChannel.onmessage = (event) => {
		const message = event.data;
		if (!message || typeof message !== "object" || !validClientId(message.id)) return;
		if (message.type === "claim?" && message.id === clientId) {
			claimChannel.postMessage({ type: "claim!", id: message.id });
		} else if (message.type === "claim!") {
			for (const resolve of claimWaiters.get(message.id) || []) resolve(true);
		}
	};
}

/** 问其它标签页：这个 client id 已经在用了吗？（最多等 250ms） */
function claimedByOtherTab(id, timeoutMs = 250) {
	if (!claimChannel) return Promise.resolve(false);
	return new Promise((resolve) => {
		let settled = false;
		const finish = (claimed) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			claimWaiters.get(id)?.delete(finish);
			resolve(claimed);
		};
		if (!claimWaiters.has(id)) claimWaiters.set(id, new Set());
		claimWaiters.get(id).add(finish);
		const timer = setTimeout(() => finish(false), timeoutMs);
		try {
			claimChannel.postMessage({ type: "claim?", id });
		} catch {
			finish(false);
		}
	});
}

/** 决定这个页面用哪个 client id：优先沿用上次的，被其它标签页占用则新建 */
async function resolveClientId() {
	const stored = readClientKey(safeStorage("localStorage"));
	// 兼容旧版本：client id 曾存在 sessionStorage 里（同一标签页刷新）
	const candidate = stored || readClientKey(safeStorage("sessionStorage"));
	if (candidate && !(await claimedByOtherTab(candidate))) {
		writeClientKey(candidate);
		return candidate;
	}
	const id = randomClientId();
	writeClientKey(id);
	return id;
}

const messagesEl = $("messages");
const inputEl = $("input");
const composerEl = $("composer");
const composerAction = $("composer-action");
const commandMenuEl = $("command-menu");
const slashBtn = $("slash-btn");
const sendIcon = composerAction.querySelector(".ic-send");
const stopIcon = composerAction.querySelector(".ic-stop");
/** 当前右侧按钮的含义：send（发送/排队发送）或 stop（停止生成） */
let composerActionMode = "send";
const statusEl = $("status-text");
const statEls = {
	tokens: $("stat-tokens"),
	cost: $("stat-cost"),
	tps: $("stat-tps"),
	cache: $("stat-cache"),
	ctx: $("stat-ctx"),
	ctxPct: $("stat-ctx-pct"),
	ctxFill: $("ctx-ring-fill"),
};
const jumpBtn = $("jump-latest");
const sidebarEl = $("sidebar");
const modelPickerEl = $("model-picker");
const modelBtn = $("model-btn");
const modelMenuEl = $("model-menu");
const modelListEl = $("model-list");
const modelSearchEl = $("model-search");

// ------------------------------------------------------------ sidebar 开合

const SIDEBAR_BREAKPOINT = 820;

function isNarrow() {
	return window.innerWidth <= SIDEBAR_BREAKPOINT;
}

function sidebarIsOpen() {
	return sidebarEl.classList.contains("open");
}

/** 统一控制侧边栏开关：class、body 标记、按钮图标与 aria 都在这里同步 */
function setSidebar(open) {
	sidebarEl.classList.toggle("open", open);
	doc.body.classList.toggle("sidebar-open", open);
	const btn = $("toggle-sidebar");
	if (btn) {
		btn.textContent = open ? "\u2715" : "\u2630";
		btn.setAttribute("aria-expanded", String(open));
		btn.setAttribute("aria-label", open ? "关闭会话列表" : "打开会话列表");
	}
	// 展开时刷新一下，能立刻看到哪些会话在跑
	if (open && clientId) refreshSessionList().catch(() => {});
}

function toggleSidebar() {
	setSidebar(!sidebarIsOpen());
}

// ------------------------------------------------------------ 移动端视口

/**
 * 手机上软键盘弹出时，浏览器默认只缩小「视觉视口」，而布局视口（以及 100dvh）
 * 不变。.layout 固定成 100dvh 后，输入框会被键盘盖住：键盘弹出来了，光标却
 * 在键盘下面，看起来就是「焦点拿了但打不了字」。
 * index.html 的 interactive-widget=resizes-content 让新版 Chrome 直接缩小布局
 * 视口；这里再给不支持的浏览器一个基于 visualViewport 的兼容路径。
 */
function isEditable(el) {
	return !!el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable === true);
}

/** 粗手指/没有悬停的设备（手机、平板）——这些设备上软键盘是另一套行为 */
function isTouchDevice() {
	if (window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches) return true;
	return (globalThis.navigator?.maxTouchPoints || 0) > 0;
}

/**
 * 键盘是否正占着屏幕下半部分。
 *
 * 只看 vv.height 比「没键盘时的高度」矮不矮：浏览器如果自己做了
 * interactive-widget=resizes-content，innerHeight 会跟着缩，拿它当基准会永远
 * 判成「没键盘」（全屏时就会在键盘刚弹出来的时候去改视口）。所以记一个
 * 无键盘时的基准高度。
 */
let baseViewport = 0;

function rememberBaseViewport() {
	const vv = window.visualViewport;
	const height = vv ? vv.height : window.innerHeight;
	if (!height) return;
	// 有输入控件聚焦时高度可能已经被键盘压矮了：这时只允许基准「变大」（用户
	// 把双指缩放放回去），不跟着变小，否则键盘一合上就把基准记成了矮的。
	if (isEditable(doc.activeElement) && height < baseViewport) return;
	baseViewport = height;
}

function keyboardShown() {
	const vv = window.visualViewport;
	if (!vv || !isEditable(doc.activeElement)) return false;
	const base = baseViewport || window.innerHeight;
	// 只有「明显变矮」才算键盘：双指缩放也会改 vv.height，但那时不该动布局
	return vv.height < base - 120;
}

// 键盘当前是否（按我们的判断）占着视口
let keyboardOpen = false;
let viewportPending = 0;
const nextFrame = (cb) =>
	typeof window.requestAnimationFrame === "function" ? window.requestAnimationFrame(cb) : setTimeout(cb, 16);

function applyViewportHeight() {
	const vv = window.visualViewport;
	const root = doc.documentElement;
	if (!vv || !root) return;
	const wasOpen = keyboardOpen;
	keyboardOpen = keyboardShown();
	// 没有键盘时顺便刷新基准高度（下面可能因为高度没变而提前返回）
	if (!keyboardOpen) rememberBaseViewport();
	// 键盘刚弹开、输入框还聚焦着：重设一次光标位置，让输入框把光标重画一遍
	// （有的安卓浏览器在布局跟着键盘变过之后会漏画光标；这里不依赖高度有没有变，
	//  浏览器自己收缩了布局时同样会漂移一次）
	if (keyboardOpen && !wasOpen && doc.activeElement === inputEl) {
		const pos = inputEl.selectionEnd ?? inputEl.value.length;
		try {
			inputEl.setSelectionRange(pos, pos);
		} catch {
			/* 没聚焦时某些浏览器会抛，忽略 */
		}
	}
	const next = keyboardOpen ? `${Math.round(vv.height)}px` : "";
	const prev = root.style.getPropertyValue("--app-height");
	// 只在真的变了才写样式：键盘动画期间 resize 一帧一个，反复写会不停重排整个
	// 消息列表，刚弹出来的输入法连接容易被晃断（安卓上就是「键盘在、打不了字」）。
	if (next === prev) return;
	if (next) root.style.setProperty("--app-height", next);
	else root.style.removeProperty("--app-height");
}

/** 合并到一帧里做一次，避免键盘动画 / 滚动时每个事件都触发重排 */
function syncViewportHeight() {
	if (viewportPending) return;
	viewportPending = nextFrame(() => {
		viewportPending = 0;
		applyViewportHeight();
	});
}

function watchViewport() {
	const vv = window.visualViewport;
	if (!vv) return;
	rememberBaseViewport();
	vv.addEventListener("resize", syncViewportHeight);
	vv.addEventListener("scroll", syncViewportHeight);
	window.addEventListener("resize", () => {
		// 旋转/改窗口大小时刷新基准（键盘弹着的时候不算）
		if (!keyboardShown()) rememberBaseViewport();
		syncViewportHeight();
	});
	// 键盘弹出/收起常常晚于 focus/blur 一拍；收起后顺便把基准高度改回来
	doc.addEventListener("focusout", () =>
		setTimeout(() => {
			if (!keyboardShown()) rememberBaseViewport();
			syncViewportHeight();
		}, 0),
	);
	doc.addEventListener("focusin", () => setTimeout(syncViewportHeight, 0));
}

/**
 * 提示（toast）从右上角弹出，要落在顶栏下面。顶栏高度会随界面缩放、窄屏控件换行变化，
 * 所以在 CSS 里写死偏移不靠谱：量出来写进 --toasts-top，样式跟着它走。
 */
function syncToastOffset() {
	const bar = doc.querySelector(".topbar");
	if (!bar) return;
	const height = Math.ceil(bar.getBoundingClientRect().height);
	// 还没布局（高度 0）时别写，免得把 CSS 里的兜底值冲成 0
	if (height <= 0) return;
	const root = doc.documentElement;
	const next = `${height}px`;
	if (root.style.getPropertyValue("--toasts-top") === next) return;
	root.style.setProperty("--toasts-top", next);
}

function watchToastOffset() {
	syncToastOffset();
	const bar = doc.querySelector(".topbar");
	if (bar && typeof ResizeObserver === "function") {
		// 改缩放 / 旋转 / 窄屏换行都会改顶栏高度，交给 ResizeObserver 跟着跳
		new ResizeObserver(syncToastOffset).observe(bar);
		return;
	}
	window.addEventListener("resize", syncToastOffset);
}

// ------------------------------------------------------------ 全屏

/**
 * 全屏只由右上角按钮手动触发，进页面不再自动请求：自动全屏会改布局和视口高度，
 * 撞上软键盘的打开动画，安卓上容易出现「键盘弹出来了，但没有光标、也打不进字」。
 */
const fullscreenEl = () => doc.fullscreenElement || doc.webkitFullscreenElement || null;

function fullscreenSupported() {
	const el = doc.documentElement;
	return !!el && (typeof el.requestFullscreen === "function" || typeof el.webkitRequestFullscreen === "function");
}

async function enterFullscreen() {
	const el = doc.documentElement;
	if (!el) return false;
	try {
		if (typeof el.requestFullscreen === "function") await el.requestFullscreen({ navigationUI: "hide" });
		else if (typeof el.webkitRequestFullscreen === "function") el.webkitRequestFullscreen();
		else return false;
		return !!fullscreenEl();
	} catch {
		// 缺少用户手势或被浏览器策略拒绝：静默失败，由调用方决定要不要提示
		return false;
	}
}

async function exitFullscreen() {
	try {
		if (typeof doc.exitFullscreen === "function") await doc.exitFullscreen();
		else if (typeof doc.webkitExitFullscreen === "function") doc.webkitExitFullscreen();
	} catch {
		/* 已经退出或不支持，忽略 */
	}
}

function syncFullscreenButton() {
	const btn = $("toggle-fullscreen");
	if (!btn) return;
	const on = !!fullscreenEl();
	btn.classList.toggle("on", on);
	btn.setAttribute("aria-pressed", String(on));
	btn.setAttribute("aria-label", on ? "退出全屏" : "进入全屏");
	btn.title = on ? "退出全屏" : "全屏";
	btn.querySelector(".ic-expand")?.classList.toggle("hidden", on);
	btn.querySelector(".ic-exit")?.classList.toggle("hidden", !on);
}

async function toggleFullscreen() {
	if (fullscreenEl()) return exitFullscreen();
	if (!(await enterFullscreen()) && fullscreenSupported()) toast("浏览器拒绝了全屏请求，请再点一次");
}

const S = {
	streaming: false,
	busy: false,
	live: null,
	// 当前这一轮 assistant 输出的 DOM（气泡 + 正在累积的「过程」折叠块）
	turn: null,
	model: null,
	models: [],
	thinkingLevel: null,
	thinkingLevels: ["off"],
	thinkingExpanded: false,
	// pi 通过 get_commands 报告的 /指令（扩展命令、提示模板、技能）
	commands: [],
	commandsLoaded: false,
	sessionFile: null,
	sessionName: null,
	awaitingEcho: 0,
	everConnected: false,
	// 状态栏数据：会话累计（tokens/cost/上下文）来自服务端，
	// 速度与缓存命中率由客户端从 usage / 流式时长里算。
	stats: { tokens: 0, cost: 0, context: null, cacheHit: null, tps: null },
	// 一次 assistant 消息的测速窗口：message_start → 首个 delta → message_end
	gen: null,
	// 当前会话的长任务目标（/goal 扩展写在会话分支上的 goal-state 快照）
	goal: null,
	// 上面这份快照属于哪个会话文件（切会话时先别把别处的目标显示出来）
	goalSession: null,
	// 刚起草的目标草案（propose_goal_draft 的参数），用于评审对话框里展示
	goalProposal: null,
	// 扩展自己推来的目标 widget（拿不到结构化状态时退回它）
	goalWidgetLines: null,
	// 服务端在重连时回放的运行态：{ running, queued, message }
	snapshot: null,
};

// tool card state, keyed by toolCallId
const toolData = new Map();
const toolEls = new Map();
const toolSummary = new Map();

// ------------------------------------------------------------ settings

// 界面缩放 = DPI 缩放：改根字号（1rem）而不是只改聊天正文，
// CSS 里的尺寸统一用 rem，文字、间距、圆角、图标会一起缩放。
const SETTINGS_KEY = "pi-web-settings";
const BASE_FONT_SIZE = 16; // 1rem = 16px @ 100%
const SCALE_DEFAULT = 1;
const SCALE_MIN = 0.8;
const SCALE_MAX = 2;

function readSettings() {
	try {
		const raw = localStorage.getItem(SETTINGS_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

/** 兼容早期版本保存的 { fontSize }（12–26px），换算成缩放比例 */
let settingsNeedPersist = false;
function migrateSettings(raw) {
	if (raw.scale !== undefined) return { scale: raw.scale };
	if (typeof raw.fontSize === "number") {
		settingsNeedPersist = true;
		return { scale: raw.fontSize / 15 };
	}
	return {};
}

const settings = { scale: SCALE_DEFAULT, ...migrateSettings(readSettings()) };

function clampScale(value) {
	const numeric = Number(value);
	if (!Number.isFinite(numeric)) return SCALE_DEFAULT;
	// 同时接受 1.3 和 130 两种写法
	const scale = numeric > 5 ? numeric / 100 : numeric;
	return Math.min(SCALE_MAX, Math.max(SCALE_MIN, Math.round(scale * 100) / 100));
}

function saveSettings() {
	try {
		localStorage.setItem(SETTINGS_KEY, JSON.stringify({ scale: settings.scale }));
	} catch {
		/* storage may be unavailable (private mode, quota) */
	}
}

/** 把设置应用到根字号与控件上 */
function applySettings() {
	settings.scale = clampScale(settings.scale);
	doc.documentElement.style.fontSize = `${(BASE_FONT_SIZE * settings.scale).toFixed(2)}px`;
	const percent = Math.round(settings.scale * 100);
	const slider = $("scale-slider");
	if (slider) slider.value = String(percent);
	const label = $("scale-value");
	if (label) label.textContent = `${percent}%`;
}

function setScale(value) {
	settings.scale = clampScale(value);
	applySettings();
	saveSettings();
}

function openSettings() {
	const modal = $("settings-modal");
	if (!modal) return;
	applySettings();
	modal.classList.remove("hidden");
	loadProviderKeyStatus();
	$("scale-slider")?.focus();
}

function closeSettings() {
	$("settings-modal")?.classList.add("hidden");
}

// ------------------------------------------------------------ DeepSeek API Key

// key 存在服务端（pi-web 自己的配置目录），浏览器只会拿到打码后的回显。
let providerKeyStatus = null;
let providerKeySaving = false;

function renderProviderKeyStatus(status) {
	const label = $("deepseek-key-state");
	if (!label) return;
	if (!status) {
		label.textContent = "…";
		delete label.dataset.state;
		return;
	}
	if (!status.configured) {
		label.textContent = "未配置";
		label.dataset.state = "empty";
		return;
	}
	label.dataset.state = status.source === "env" ? "env" : "set";
	label.textContent = status.source === "env" ? `${status.masked}（来自环境变量）` : status.masked;
}

async function loadProviderKeyStatus() {
	renderProviderKeyStatus(null);
	try {
		const res = await fetch(withBase("/api/settings/keys"));
		const payload = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
		providerKeyStatus = payload.providers?.deepseek ?? null;
		renderProviderKeyStatus(providerKeyStatus);
	} catch {
		providerKeyStatus = null;
		const label = $("deepseek-key-state");
		if (label) {
			label.textContent = "读取失败";
			label.dataset.state = "empty";
		}
	}
}

async function saveProviderKey(key) {
	const res = await fetch(withBase(`/api/settings/keys?client=${encodeURIComponent(clientId)}`), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: "deepseek", key }),
	});
	const payload = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(payload.error || `请求失败 (HTTP ${res.status})`);
	providerKeyStatus = payload.status ?? null;
	renderProviderKeyStatus(providerKeyStatus);
	return payload;
}

async function onSaveProviderKey() {
	if (providerKeySaving) return;
	const input = $("deepseek-key");
	const key = (input?.value || "").trim();
	if (!key) {
		toast("先填入 DeepSeek API Key，再保存", "warning");
		input?.focus();
		return;
	}
	providerKeySaving = true;
	const button = $("deepseek-key-save");
	if (button) button.disabled = true;
	try {
		const payload = await saveProviderKey(key);
		if (input) input.value = "";
		// applied：服务端已经把这个标签页还没开场次的 pi 进程换成了新 key
		if (payload.applied) toast("已保存 DeepSeek API Key，新进程已用上", "info");
		else toast("已保存 DeepSeek API Key；正在进行的对话不受影响，新标签页使用新 key", "info");
	} catch (err) {
		toast(err.message, "error");
	} finally {
		providerKeySaving = false;
		if (button) button.disabled = false;
	}
}

async function onClearProviderKey() {
	if (providerKeySaving) return;
	const ok = await askConfirm({
		title: "清除 DeepSeek API Key",
		message: "会从 pi 的 auth.json 里删掉 deepseek 凭据（终端里的 pi 也不再使用它）。环境变量 DEEPSEEK_API_KEY 仍然可能生效。",
		okText: "清除",
		danger: true,
	});
	if (!ok) return;
	providerKeySaving = true;
	const button = $("deepseek-key-clear");
	if (button) button.disabled = true;
	try {
		const payload = await saveProviderKey("");
		const input = $("deepseek-key");
		if (input) input.value = "";
		if (payload.applied) toast("已清除 DeepSeek API Key，新进程不再带它", "info");
		else toast("已清除 DeepSeek API Key；正在进行的对话不受影响", "info");
	} catch (err) {
		toast(err.message, "error");
	} finally {
		providerKeySaving = false;
		if (button) button.disabled = false;
	}
}

// ------------------------------------------------------------ confirm dialog

/**
 * 通用确认弹窗（删除会话等破坏性操作）。
 * 返回 Promise<boolean>：确定 → true，取消 / Esc / 点遮罩 → false。
 */
let confirmResolve = null;

function askConfirm({ title = "确认", message = "", okText = "确定", cancelText = "取消", danger = false } = {}) {
	// 同时只保留一个：前一个按取消处理
	finishConfirm(false);
	$("confirm-title").textContent = title;
	$("confirm-text").textContent = message;
	$("confirm-ok").textContent = okText;
	$("confirm-ok").className = danger ? "btn danger" : "btn primary";
	$("confirm-cancel").textContent = cancelText;
	$("confirm-modal").classList.remove("hidden");
	// 默认焦点放在「取消」，避免误触回车把东西删了
	$("confirm-cancel").focus();
	return new Promise((resolve) => {
		confirmResolve = resolve;
	});
}

function finishConfirm(result) {
	const resolve = confirmResolve;
	confirmResolve = null;
	$("confirm-modal").classList.add("hidden");
	if (resolve) resolve(result);
}

// ------------------------------------------------------------ extension UI

// pi 扩展的 select / confirm / input / editor 是阻塞式的：扩展在等这个回答，
// 不答 pi 就一直停在那里。所以它们必须真的弹出来，而不是自动取消。
const UI_DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const uiDialogQueue = [];
let uiDialogCurrent = null;

function enqueueUiDialog(record) {
	if (!record || !UI_DIALOG_METHODS.has(record.method)) return;
	if (uiDialogCurrent?.id === record.id || uiDialogQueue.some((item) => item.id === record.id)) return;
	uiDialogQueue.push(withGoalProposal(record));
	showNextUiDialog();
}

/**
 * pi-agent-goal 的目标评审只传一个标题（“Review generated goal proposal”），
 * 目标与验收标准在 propose_goal_draft 的工具参数里。而目标评审的对话框会盖住
 * 对话区，用户根本看不到草案。这里把刚拿到的草案附到对话框正文上。
 */
function withGoalProposal(record) {
	if (record.method !== "select" || record.message || !S.goalProposal) return record;
	if (!/goal/i.test(record.title || "")) return record;
	return { ...record, message: S.goalProposal };
}

function goalProposalText(args) {
	if (!args || typeof args !== "object" || typeof args.objective !== "string") return null;
	const criteria = Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria.filter(Boolean) : [];
	const lines = [`目标：${args.objective}`];
	if (typeof args.description === "string" && args.description.trim()) lines.push("", args.description.trim());
	if (criteria.length) {
		lines.push("", "验收标准：", ...criteria.map((item, index) => `${index + 1}. ${item}`));
	}
	return lines.join("\n");
}

function showNextUiDialog() {
	if (uiDialogCurrent || uiDialogQueue.length === 0) return;
	uiDialogCurrent = uiDialogQueue.shift();
	paintUiDialog(uiDialogCurrent);
}

function paintUiDialog(record) {
	const modal = $("ui-modal");
	const options = $("ui-options");
	const input = $("ui-input");
	const editor = $("ui-editor");
	const ok = $("ui-ok");

	$("ui-title").textContent = record.title || "扩展请求";
	const message = $("ui-message");
	message.textContent = record.message || "";
	message.classList.toggle("hidden", !record.message);

	options.innerHTML = "";
	options.classList.add("hidden");
	ok.classList.remove("hidden");
	ok.textContent = record.method === "confirm" ? "确认" : record.method === "editor" ? "保存" : "确定";

	input.classList.add("hidden");
	input.value = "";
	input.placeholder = typeof record.placeholder === "string" ? record.placeholder : "";

	editor.classList.add("hidden");
	editor.value = "";

	modal.dataset.method = record.method;
	let focusTarget = ok;

	if (record.method === "select") {
		const list = Array.isArray(record.options) ? record.options : [];
		options.classList.remove("hidden");
		// 选项本身就是按钮：点一下就是回答，不需要再点确定
		ok.classList.add("hidden");
		for (const [index, text] of list.entries()) {
			const btn = doc.createElement("button");
			btn.type = "button";
			btn.className = "ui-option";
			btn.setAttribute("role", "option");
			btn.dataset.index = String(index);
			btn.textContent = String(text);
			btn.addEventListener("click", () => answerUiDialog({ value: String(text) }));
			options.append(btn);
		}
		focusTarget = list.length ? options.querySelector(".ui-option") : $("ui-cancel");
	} else if (record.method === "input") {
		input.classList.remove("hidden");
		focusTarget = input;
	} else if (record.method === "editor") {
		editor.classList.remove("hidden");
		editor.value = typeof record.prefill === "string" ? record.prefill : "";
		focusTarget = editor;
	}

	modal.classList.remove("hidden");
	// 等这一帧渲染完再聚焦，否则有些浏览器会把焦点丢掉
	queueMicrotask(() => {
		try {
			focusTarget?.focus?.();
		} catch {
			/* 聚焦失败不影响回答 */
		}
	});
}

function answerUiDialog(payload) {
	const record = uiDialogCurrent;
	uiDialogCurrent = null;
	$("ui-modal").classList.add("hidden");
	if (record) {
		respondUi({ id: record.id, ...payload });
		// 扩展可能连着问好几个：答完立刻把下一个摆出来
		showNextUiDialog();
	}
}

function submitUiDialog() {
	if (!uiDialogCurrent) return;
	switch (uiDialogCurrent.method) {
		case "confirm":
			answerUiDialog({ confirmed: true });
			break;
		case "input":
			answerUiDialog({ value: $("ui-input").value });
			break;
		case "editor":
			answerUiDialog({ value: $("ui-editor").value });
			break;
		default:
			break;
	}
}

function cancelUiDialog() {
	if (!uiDialogCurrent) return;
	answerUiDialog({ cancelled: true });
}

/** 别的页面（或本页重复提交）已经回答了这条请求：直接关掉，不要再回一次 */
function dropUiDialog(id) {
	if (!id) return;
	for (let i = uiDialogQueue.length - 1; i >= 0; i -= 1) {
		if (uiDialogQueue[i].id === id) uiDialogQueue.splice(i, 1);
	}
	if (uiDialogCurrent?.id === id) {
		uiDialogCurrent = null;
		$("ui-modal").classList.add("hidden");
		showNextUiDialog();
	}
}

/**
 * 用快照里的未回答请求和本地队列对齐。
 * 刷新 / 换设备接管时，服务端记着的请求要重新弹出来；
 * 已经在别处答掉（或超时自动结束）的请求要悄悄消失。
 */
function syncUiDialogs(list) {
	if (!Array.isArray(list)) return;
	const ids = new Set(list.map((item) => item?.id).filter((id) => typeof id === "string"));
	for (let i = uiDialogQueue.length - 1; i >= 0; i -= 1) {
		if (!ids.has(uiDialogQueue[i].id)) uiDialogQueue.splice(i, 1);
	}
	if (uiDialogCurrent && !ids.has(uiDialogCurrent.id)) {
		uiDialogCurrent = null;
		$("ui-modal").classList.add("hidden");
	}
	for (const record of list) enqueueUiDialog(record);
	showNextUiDialog();
}

// 扩展也可以用 setWidget 在输入框上方/下方挂一块只读文本（状态面板等）。
const extWidgets = { aboveEditor: new Map(), belowEditor: new Map() };

function setExtensionWidget(record) {
	const placement = record.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor";
	const key = typeof record.widgetKey === "string" && record.widgetKey ? record.widgetKey : "widget";
	// 目标 widget 由 Web 端自己渲染（见下面的 goal 区块），别在输入框上方再放一份纯文本
	if (key === "goal") {
		const lines = Array.isArray(record.widgetLines) ? record.widgetLines.map((line) => String(line)) : [];
		S.goalWidgetLines = lines.length ? lines : null;
		paintGoalBar();
		// 扩展刚改过目标：立刻重读一次分支上的结构化状态
		goalRefreshPending = true;
		scheduleGoalRefresh(150);
		return;
	}
	const store = extWidgets[placement];
	if (Array.isArray(record.widgetLines) && record.widgetLines.length > 0) {
		store.set(key, record.widgetLines.map((line) => String(line)));
	} else {
		store.delete(key);
	}
	paintExtensionWidgets(placement);
}

function paintExtensionWidgets(placement) {
	const el = $(placement === "belowEditor" ? "ext-widget-below" : "ext-widget-above");
	if (!el) return;
	const lines = [];
	for (const block of extWidgets[placement].values()) lines.push(...block);
	el.textContent = lines.join("\n");
	el.classList.toggle("hidden", lines.length === 0);
}

/** pi 进程没了：它等着的对话请求和挂着的 widget 都失效了 */
function resetExtensionUi() {
	uiDialogCurrent = null;
	uiDialogQueue.length = 0;
	$("ui-modal")?.classList.add("hidden");
	extWidgets.aboveEditor.clear();
	extWidgets.belowEditor.clear();
	paintExtensionWidgets("aboveEditor");
	paintExtensionWidgets("belowEditor");
	S.goalWidgetLines = null;
	paintGoalBar();
}

// ------------------------------------------------------------ goal

/**
 * 目标（/goal）的 Web 端呈现。
 *
 * `/goal` 本身是 pi 的扩展指令（pi-agent-goal）：它把目标状态以 `goal-state`
 * 自定义条目 append 到会话分支上，同时用 setWidget 推一行纯文本 widget。
 * 纯文本 widget 在浏览器里信息太少（尤其是「没有目标」时 `/goal` 只会 notify
 * 一段用法说明，Web 端只弹出一个几秒就消失的 toast），所以这里做三件事：
 *
 *   1. 用只读的 `get_entries` 从分支上读出最近一次 goal-state 快照，
 *      在输入框上方渲染目标条（状态、验收/完成/阻塞计数、当前工作）；
 *   2. `/goal` 走 Web 内置指令：不带参数打开目标面板（新建表单 / 详情 +
 *      操作按钮），不再把一段用法说明丢进 toast；
 *   3. 子指令（status/start/pause/resume/edit/complete/clear/import）和
 *      objective 仍交给 pi 处理 —— 状态变更、确认弹窗、编辑器都由扩展负责。
 */
const GOAL_TOOL_NAMES = new Set([
	"get_goal",
	"create_goal",
	"propose_goal_draft",
	"complete_goal",
	"update_goal_progress",
]);

const GOAL_SUBCOMMANDS = [
	{ name: "status", description: "查看当前目标详情" },
	{ name: "start", description: "开始执行当前目标" },
	{ name: "pause", description: "暂停当前目标" },
	{ name: "resume", description: "继续暂停的目标" },
	{ name: "edit", description: "编辑目标与验收标准" },
	{ name: "complete", description: "标记目标已完成" },
	{ name: "clear", description: "清除当前目标" },
	{ name: "import", description: "从 PRD/文档导入目标", insertOnly: true },
];

const GOAL_STATUS_LABELS = { active: "进行中", paused: "已暂停", complete: "已完成" };

// 没有目标时目标面板里的草稿：换会话 / 后台刷新重绘时不能把用户正在写的字抹掉
let goalDraft = "";
let goalModalSignature = "";
let goalRefreshTimer = null;
let goalRefreshSeq = 0;
// 发过 /goal 指令或扩展写了目标状态：下一轮结束时要重读一次
let goalRefreshPending = false;

/** 从 get_entries 的条目链上取当前分支最近一次 goal-state 快照 */
function goalStateFromEntries(entries, leafId) {
	if (!Array.isArray(entries) || entries.length === 0) return null;
	const byId = new Map();
	for (const entry of entries) {
		if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
	}
	let node = (leafId && byId.get(leafId)) || entries[entries.length - 1] || null;
	// append-only 的树：从叶子沿 parentId 往根走，第一条 goal-state 就是最新的
	for (let guard = 0; node && guard <= entries.length + 4; guard += 1) {
		if (node.type === "custom" && node.customType === "goal-state") {
			const state = node.data?.state;
			return state && typeof state === "object" ? state : null;
		}
		node = node.parentId ? byId.get(node.parentId) : null;
	}
	return null;
}

async function loadGoalState() {
	const seq = (goalRefreshSeq += 1);
	let next = S.goal;
	try {
		const data = await api("get_entries");
		// 旧版 pi 没有 get_entries 时 data 是 null：保留现状，不把目标条弄没
		if (data && Array.isArray(data.entries)) next = goalStateFromEntries(data.entries, data.leafId);
	} catch {
		// get_entries 不可用（旧版 pi / 目标扩展没装）：保留现状
	}
	if (seq !== goalRefreshSeq) return; // 有更新的请求了
	goalRefreshPending = false;
	const changed = JSON.stringify(next) !== JSON.stringify(S.goal);
	S.goal = next;
	S.goalSession = S.sessionFile;
	if (changed) {
		paintGoalBar();
		paintGoalModal();
	}
}

function scheduleGoalRefresh(delay = 250) {
	clearTimeout(goalRefreshTimer);
	goalRefreshTimer = setTimeout(() => {
		goalRefreshTimer = null;
		loadGoalState().catch(() => {});
	}, delay);
}

function goalStatusLabel(status) {
	return GOAL_STATUS_LABELS[status] || GOAL_STATUS_LABELS.active;
}

function goalBarButton(label, onClick) {
	const button = doc.createElement("button");
	button.type = "button";
	button.className = "goal-bar-btn";
	button.textContent = label;
	button.addEventListener("click", onClick);
	return button;
}

/** 输入框上方的目标条：有目标才显示 */
function paintGoalBar() {
	const bar = $("goal-bar");
	if (!bar) return;
	// 别的会话残留的目标不要闪到当前会话里
	const goal = S.goalSession === S.sessionFile ? S.goal : null;
	const fallbackLines = !goal && Array.isArray(S.goalWidgetLines) ? S.goalWidgetLines : null;
	if (!goal && !fallbackLines) {
		bar.replaceChildren();
		bar.classList.add("hidden");
		return;
	}

	bar.replaceChildren();
	bar.classList.remove("hidden");

	// 拿不到结构化状态（旧版 pi 没有 get_entries）时，退回扩展推来的纯文本
	if (!goal) {
		const pre = doc.createElement("div");
		pre.className = "goal-fallback";
		pre.textContent = fallbackLines.join("\n");
		pre.title = fallbackLines.join("\n");
		bar.append(pre);
		return;
	}

	const head = doc.createElement("div");
	head.className = "goal-head";

	const chip = doc.createElement("span");
	chip.className = `goal-chip ${goal.status || "active"}`;
	chip.textContent = goalStatusLabel(goal.status);

	const meta = doc.createElement("span");
	meta.className = "goal-meta";
	const bits = [];
	const criteria = goal.acceptanceCriteria?.length || 0;
	const done = goal.progress?.done?.length || 0;
	const blocked = goal.progress?.blocked?.length || 0;
	if (criteria) bits.push(`验收 ${criteria}`);
	if (done) bits.push(`完成 ${done}`);
	if (blocked) bits.push(`阻塞 ${blocked}`);
	meta.textContent = bits.join(" · ");

	const actions = doc.createElement("div");
	actions.className = "goal-actions";
	actions.append(goalBarButton("详情", () => openGoalModal()));
	if (goal.status === "active") actions.append(goalBarButton("暂停", () => sendGoalCommand("pause")));
	else if (goal.status === "paused") actions.append(goalBarButton("继续", () => sendGoalCommand("resume")));

	head.append(chip, meta, actions);
	bar.append(head);

	const objective = doc.createElement("button");
	objective.type = "button";
	objective.className = "goal-objective";
	objective.textContent = goal.objective || "";
	objective.title = goal.objective || "";
	objective.addEventListener("click", () => openGoalModal());
	bar.append(objective);

	if (goal.progress?.current) {
		const now = doc.createElement("div");
		now.className = "goal-now";
		now.textContent = `现在：${goal.progress.current}`;
		bar.append(now);
	}
}

function goalModalOpen() {
	return !$("goal-modal").classList.contains("hidden");
}

function openGoalModal() {
	$("goal-modal").classList.remove("hidden");
	paintGoalModal(true);
	loadGoalState().catch(() => {});
}

function closeGoalModal() {
	$("goal-modal").classList.add("hidden");
	goalModalSignature = "";
}

/** 把命令交给 pi：pi 的扩展负责保存状态、弹确认框、开编辑器 */
function sendGoalCommand(command) {
	closeGoalModal();
	goalRefreshPending = true;
	setInputValue(`/goal ${command}`);
	sendPrompt({ allowWebCommand: false });
	scheduleGoalRefresh(900);
}

function goalSection(title, children) {
	const section = doc.createElement("section");
	section.className = "goal-section";
	const heading = doc.createElement("h3");
	heading.textContent = title;
	section.append(heading, ...children);
	return section;
}

function goalParagraph(text, className) {
	const p = doc.createElement("p");
	p.className = className || "goal-text";
	p.textContent = text;
	return p;
}

function goalList(items, emptyText, { done = false } = {}) {
	const list = doc.createElement("ul");
	list.className = "goal-list";
	if (!items.length) {
		const li = doc.createElement("li");
		li.className = "goal-list-empty";
		li.textContent = emptyText;
		list.append(li);
		return list;
	}
	for (const item of items) {
		const li = doc.createElement("li");
		if (done) li.classList.add("done");
		li.textContent = item;
		list.append(li);
	}
	return list;
}

/** 新建目标 / 替换目标共用的小表单（交给 pi 起草，确认后才保存） */
function goalDraftForm({ submitLabel, onSubmit }) {
	const wrap = doc.createElement("div");
	wrap.className = "goal-draft";

	const label = doc.createElement("label");
	label.className = "goal-label";
	label.textContent = "目标";
	label.htmlFor = "goal-objective";

	const area = doc.createElement("textarea");
	area.id = "goal-objective";
	area.className = "goal-objective-input";
	area.rows = 4;
	area.placeholder = "例如：把登录流程改成手机号 + 验证码";
	area.value = goalDraft;
	area.addEventListener("input", () => {
		goalDraft = area.value;
	});

	const hint = doc.createElement("p");
	hint.className = "goal-hint";
	hint.textContent = "pi 会先起草目标与验收标准，交给你确认后再保存。Ctrl/⌘ + Enter 提交。";

	const submit = () => {
		const objective = area.value.trim();
		if (!objective) {
			area.focus();
			return;
		}
		goalDraft = "";
		onSubmit(objective);
	};

	area.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			submit();
		}
	});

	const actions = doc.createElement("div");
	actions.className = "goal-dialog-actions";
	const cancel = doc.createElement("button");
	cancel.type = "button";
	cancel.className = "btn ghost";
	cancel.textContent = "取消";
	cancel.addEventListener("click", () => closeGoalModal());
	const ok = doc.createElement("button");
	ok.type = "button";
	ok.className = "btn primary";
	ok.textContent = submitLabel;
	ok.addEventListener("click", submit);
	actions.append(cancel, ok);

	wrap.append(label, area, hint, actions);
	return wrap;
}

function paintGoalModal(force = false) {
	const body = $("goal-body");
	if (!body) return;
	const goal = S.goalSession === S.sessionFile ? S.goal : null;
	// 后台刷新会反复调到这里：状态没变就别重建 DOM（否则正在输入的草稿会丢光标）
	const signature = goal ? `goal:${goal.goalId}:${goal.status}:${goal.updatedAt}` : "none";
	if (!force && signature === goalModalSignature) return;
	goalModalSignature = signature;

	const fragment = doc.createDocumentFragment();

	if (!goal) {
		fragment.append(
			goalDraftForm({
				submitLabel: "起草目标",
				onSubmit: (objective) => sendGoalCommand(objective),
			}),
		);
		body.replaceChildren(fragment);
		if (goalModalOpen()) $("goal-objective")?.focus();
		return;
	}

	const head = doc.createElement("div");
	head.className = "goal-head";
	const chip = doc.createElement("span");
	chip.className = `goal-chip ${goal.status || "active"}`;
	chip.textContent = goalStatusLabel(goal.status);
	head.append(chip);
	fragment.append(head);

	fragment.append(goalSection("目标", [goalParagraph(goal.objective, "goal-text goal-objective-text")]));

	const progress = goal.progress || {};
	if (progress.lastSummary) fragment.append(goalSection("进展", [goalParagraph(progress.lastSummary)]));
	if (progress.current) fragment.append(goalSection("当前工作", [goalParagraph(progress.current)]));
	if (progress.blocked?.length) {
		fragment.append(goalSection("阻塞", [goalList(progress.blocked, "无")]));
	}
	if (progress.done?.length) {
		fragment.append(goalSection("已完成", [goalList(progress.done, "无", { done: true })]));
	}
	fragment.append(
		goalSection("验收标准", [
			goalList(
				goal.acceptanceCriteria || [],
				"这个目标没有验收标准，以目标描述为准。",
			),
		]),
	);
	if (goal.constraints?.length) {
		fragment.append(goalSection("约束", [goalList(goal.constraints, "无")]));
	}
	if (goal.sourceDocs?.length) {
		fragment.append(goalSection("来源文档", [goalList(goal.sourceDocs.map((item) => item.path), "无")]));
	}

	const actions = doc.createElement("div");
	actions.className = "goal-dialog-actions";
	const action = (label, className, command) => {
		const button = doc.createElement("button");
		button.type = "button";
		button.className = className;
		button.textContent = label;
		button.addEventListener("click", () => sendGoalCommand(command));
		actions.append(button);
	};
	if (goal.status === "active") action("开始执行", "btn primary", "start");
	if (goal.status === "paused") action("继续", "btn primary", "resume");
	action("编辑", "btn ghost", "edit");
	if (goal.status === "active") action("暂停", "btn ghost", "pause");
	if (goal.status === "active") action("标记完成", "btn ghost", "complete");
	action("清除", "btn ghost danger-text", "clear");
	fragment.append(actions);

	// 已有目标时也能直接开一个新的（扩展会先确认是否替换）
	const replace = doc.createElement("details");
	replace.className = "goal-detail";
	const summary = doc.createElement("summary");
	summary.textContent = "新建 / 替换目标";
	replace.append(
		summary,
		goalDraftForm({ submitLabel: "起草新目标", onSubmit: (objective) => sendGoalCommand(objective) }),
	);
	fragment.append(replace);

	body.replaceChildren(fragment);
}

/** Web 内置指令 `/goal` */
function goalExtensionAvailable() {
	if (S.goal) return true;
	// 指令列表还没拉回来时不拦路：先按装了扩展处理
	if (!S.commandsLoaded) return true;
	return (S.commands || []).some((command) => command.name === "goal");
}

function runGoalCommand(args) {
	const text = String(args || "").trim();
	if (!goalExtensionAvailable()) {
		// 没装 pi-agent-goal：不要把 /goal 当成本地面板，原样交给 pi 当 prompt
		if (!text) {
			toast("没有找到 /goal 指令：需要 pi 的 pi-agent-goal 扩展", "warning");
			return;
		}
		sendGoalCommand(text);
		return;
	}
	if (!text || /^(status|show)$/i.test(text)) {
		openGoalModal();
		return;
	}
	// 其余（objective / start / pause / ...）都交给 pi：确认、保存、编辑器都在扩展里
	sendGoalCommand(text);
}

function filterGoalSubcommands(query) {
	const q = String(query || "").trim();
	if (!q) return GOAL_SUBCOMMANDS;
	return GOAL_SUBCOMMANDS.map((item) => ({
		item,
		score: Math.max(fuzzyScore(item.name, q), fuzzyScore(item.description, q) * 0.6),
	}))
		.filter((entry) => entry.score >= 0)
		.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
		.map((entry) => entry.item);
}

// ------------------------------------------------------------ images

const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGES = 8;
// Matches the server limit (PI_WEB_MAX_IMAGE_MB); pi downsizes again itself.
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const SHRINK_THRESHOLD_BYTES = 3 * 1024 * 1024;
const SHRINK_MAX_SIDE = 2000;

/** Pending attachments for the next prompt: { id, name, mimeType, data, dataUrl, size } */
const pendingImages = [];

const IMAGE_EXTENSIONS = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
};

function formatBytes(bytes) {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

/** Clipboard/drag payloads sometimes omit `type`; fall back to the file name. */
function imageMimeForFile(file) {
	const type = String(file?.type || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (IMAGE_MIME_TYPES.has(type)) return type;
	if (type.startsWith("image/")) return type === "image/jpg" ? "image/jpeg" : null;
	const ext = String(file?.name || "").split(".").pop().toLowerCase();
	return IMAGE_EXTENSIONS[ext] || null;
}

function imageFilesFrom(items) {
	const files = [];
	for (const item of items || []) {
		if (item?.kind === "file" || item instanceof File) {
			const file = item instanceof File ? item : item.getAsFile?.();
			if (file && (!file.type || imageMimeForFile(file))) files.push(file);
		}
	}
	return files;
}

function bytesToBase64(bytes) {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

function loadImageSource(file) {
	if (typeof createImageBitmap === "function") {
		return createImageBitmap(file).catch(() => imageElementSource(file));
	}
	return imageElementSource(file);
}

function imageElementSource(file) {
	return new Promise((resolve, reject) => {
		const url = URL.createObjectURL(file);
		const img = doc.createElement("img");
		img.onload = () => {
			URL.revokeObjectURL(url);
			resolve(img);
		};
		img.onerror = () => {
			URL.revokeObjectURL(url);
			reject(new Error("无法读取图片"));
		};
		img.src = url;
	});
}

/** Downscale oversized photos so the upload stays under the server limit. */
async function shrinkImage(file, mimeType) {
	const source = await loadImageSource(file);
	const width = source.width || source.naturalWidth;
	const height = source.height || source.naturalHeight;
	if (!width || !height) return null;
	const scale = Math.min(1, SHRINK_MAX_SIDE / Math.max(width, height));
	const canvas = doc.createElement("canvas");
	canvas.width = Math.max(1, Math.round(width * scale));
	canvas.height = Math.max(1, Math.round(height * scale));
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
	source.close?.();
	const outType = mimeType === "image/png" ? "image/png" : "image/jpeg";
	const blob = await new Promise((resolve) => canvas.toBlob(resolve, outType, 0.85));
	return blob && blob.size < file.size ? blob : null;
}

async function prepareImageFile(file) {
	const mimeType = imageMimeForFile(file);
	if (!mimeType) throw new Error(`不支持的图片格式：${file.name || file.type || "未知"}`);
	let blob = file;
	let type = mimeType;
	if (file.size > SHRINK_THRESHOLD_BYTES && mimeType !== "image/gif") {
		const shrunk = await shrinkImage(file, mimeType).catch(() => null);
		if (shrunk) {
			blob = shrunk;
			type = shrunk.type || mimeType;
		}
	}
	if (blob.size > MAX_IMAGE_BYTES) {
		throw new Error(`图片太大：${file.name || "图片"}（${formatBytes(blob.size)}），上限 ${formatBytes(MAX_IMAGE_BYTES)}`);
	}
	const data = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
	return {
		id: `img${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		name: file.name || `${type.split("/")[1]}.img`,
		mimeType: type,
		data,
		dataUrl: `data:${type};base64,${data}`,
		size: blob.size,
	};
}

function addPendingImages(files) {
	const list = (files || []).filter(Boolean);
	if (!list.length) return;
	let room = MAX_IMAGES - pendingImages.length;
	if (room <= 0) {
		toast(`最多一次发送 ${MAX_IMAGES} 张图片`);
		return;
	}
	if (list.length > room) {
		toast(`最多一次发送 ${MAX_IMAGES} 张图片，多余的已忽略`);
	}
	for (const file of list.slice(0, room)) {
		prepareImageFile(file)
			.then((image) => {
				pendingImages.push(image);
				renderAttachments();
				focusInput({ caretToEnd: true });
			})
			.catch((err) => toast(err.message));
	}
}

function removePendingImage(id) {
	const index = pendingImages.findIndex((image) => image.id === id);
	if (index === -1) return;
	pendingImages.splice(index, 1);
	renderAttachments();
}

function clearPendingImages() {
	pendingImages.length = 0;
	renderAttachments();
}

function renderAttachments() {
	const tray = $("attachments");
	if (!tray) return;
	tray.replaceChildren();
	tray.classList.toggle("hidden", pendingImages.length === 0);
	for (const image of pendingImages) {
		const item = doc.createElement("div");
		item.className = "attachment";
		item.title = `${image.name} · ${formatBytes(image.size)}`;
		const thumb = doc.createElement("img");
		thumb.src = image.dataUrl;
		thumb.alt = image.name;
		const meta = doc.createElement("span");
		meta.className = "attachment-size";
		meta.textContent = formatBytes(image.size);
		const remove = doc.createElement("button");
		remove.type = "button";
		remove.className = "attachment-remove";
		remove.setAttribute("aria-label", `移除 ${image.name}`);
		remove.textContent = "\u2715";
		remove.addEventListener("click", () => removePendingImage(image.id));
		item.append(thumb, meta, remove);
		tray.append(item);
	}
	paintComposerAction();
}

/** Turn a message content block (or data URL string) into a displayable src. */
function imageSrc(block) {
	if (!block || typeof block !== "object") return "";
	if (typeof block.dataUrl === "string" && block.dataUrl) return block.dataUrl;
	if (typeof block.data !== "string" || !block.data) return "";
	const mimeType = block.mimeType || "image/png";
	return `data:${mimeType};base64,${block.data}`;
}

function imageGrid(images) {
	const grid = doc.createElement("div");
	grid.className = "image-grid";
	for (const block of images) {
		const src = imageSrc(block);
		if (!src) continue;
		const img = doc.createElement("img");
		img.className = "msg-image";
		img.loading = "lazy";
		img.decoding = "async";
		img.alt = "图片";
		img.src = src;
		img.addEventListener("click", () => openLightbox(src));
		// 图片解码完才知道多高：晚到的高度增长会把停在底部的视图顶到上面去
		img.addEventListener("load", () => {
			if (stickBottom) pinToBottom();
		});
		grid.append(img);
	}
	return grid;
}

function openLightbox(src) {
	const box = $("lightbox");
	if (!box) return;
	box.querySelector("img").src = src;
	box.classList.remove("hidden");
}

function closeLightbox() {
	const box = $("lightbox");
	if (!box) return;
	box.classList.add("hidden");
	box.querySelector("img").removeAttribute("src");
}

function userText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function messageImages(content) {
	if (!Array.isArray(content)) return [];
	return content.filter((block) => block && block.type === "image" && imageSrc(block));
}

// ------------------------------------------------------------------ helpers

async function api(type, params = {}) {
	const res = await fetch(withBase(`/api/command?client=${encodeURIComponent(clientId)}`), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ type, ...params }),
	});
	const payload = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(payload.error || `请求失败 (HTTP ${res.status})`);
	return payload.data ?? null;
}

function toast(message, type) {
	const box = doc.createElement("div");
	box.className = "toast";
	if (type === "warning") box.classList.add("warning");
	else if (type === "error") box.classList.add("error");
	else if (type === "info") box.classList.add("info");
	box.textContent = message;
	$("toasts").append(box);
	// 多行消息（例如扩展的用法说明 / 状态）需要更长时间才读得完
	const text = String(message || "");
	const lines = text.split("\n").length;
	const linger = Math.min(15000, 4200 + Math.max(0, lines - 2) * 700 + Math.min(4000, text.length * 12));
	setTimeout(() => {
		box.style.opacity = "0";
		box.style.transition = "opacity .3s";
		setTimeout(() => box.remove(), 320);
	}, linger);
}

function setStatus(text) {
	statusEl.textContent = text || "";
}

async function respondUi(payload) {
	try {
		await fetch(withBase(`/api/ui-response?client=${encodeURIComponent(clientId)}`), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
	} catch {
		/* best effort */
	}
}

/** 当前根字号（DPI 缩放后的 1rem） */
function rootFontPx() {
	const size = Number.parseFloat(window.getComputedStyle(doc.documentElement).fontSize);
	return Number.isFinite(size) && size > 0 ? size : BASE_FONT_SIZE;
}

function nearBottom() {
	// 阈值也跟着 DPI 缩放走（90px @100%），content-visibility 下估算高度有误差也容得下
	const threshold = rootFontPx() * 5.625;
	return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < threshold;
}

/**
 * 「回到最新」按钮的显隐：只有离开底部（而且确实还有内容在下面）时才出现。
 *
 * 注意别写反：hidden 的条件是「已经在底部」。这个按钮曾经写成 !near，
 * 结果正好相反——停在底部时显示、往上翻时消失，用户永远等不到它。
 * 内容根本没得滚（scrollHeight <= clientHeight）时当然也不该出现。
 */
function updateJumpButton() {
	if (!jumpBtn) return;
	jumpBtn.classList.toggle("hidden", nearBottom());
}

const rafTick = globalThis.requestAnimationFrame
	? (cb) => globalThis.requestAnimationFrame(cb)
	: (cb) => setTimeout(cb, 16);

/**
 * 「用户还想待在底部吗」——进入会话、自己发消息、流式输出时都是 true；
 * 用户往上滚就变 false。图片解码这类晚到的高度变化只在 true 时才把视图拉回底部。
 */
let stickBottom = true;

/**
 * 把视图钉在底部 —— 滚一次是不够的。
 *
 * .messages.dense 让屏外消息用 content-visibility 跳过布局，它们的高度只是
 * contain-intrinsic-size 的估算值，于是会这样：滚到底 → 又一批消息进入视口、拿到真实
 * 高度 → scrollHeight 变大 → 刚才那个 scrollTop 就停在了「半山腰」。所以这里逐帧
 * 「读一次高度、写一次 scrollTop」，直到高度不再变化（通常两帧；每帧只读一次布局，
 * 不随消息条数增长）。
 *
 * 万一估算差太多、帧数用完还在长，就摘掉 dense 做一次完整布局，用真实高度定位再戴回去。
 * 注意：把 dense 戴回去的一瞬间 scrollHeight 会缩回估算值，浏览器会把 scrollTop 钳回
 * 前面去（Chrome 实测：4000px 的会话被钳回 107px）。所以兜底之后必须重置帧数继续逐帧
 * 钉，不能像旧实现那样只补一帧就收手——否则长会话就永远停在顶部。
 */
const PIN_MAX_FRAMES = 16;
let pinToken = 0;
let pinning = false;
// dense 模式下是否已经做过一次完整布局：contain-intrinsic-size: auto 的真实尺寸
// 要等一整轮布局后才会被记住，记住之后就不用每次钉底都重排一遍。
let denseMeasured = false;

/** 用户自己动了（滚轮/触摸滚动）：立刻停手，别把人家拽回底部 */
function cancelPin() {
	pinToken += 1;
	pinning = false;
	stickBottom = false;
}

function pinToBottom() {
	const token = (pinToken += 1);
	// 流式输出时高度每帧都在长，那是新内容，不是估算误差：跟几帧就够
	const maxFrames = S.streaming ? 4 : PIN_MAX_FRAMES;
	pinning = true;
	let last = -1;
	let frames = 0;
	let fullLayoutDone = false;
	const step = () => {
		if (token !== pinToken) return; // 来了新的重绘，或者用户自己滚了
		const height = messagesEl.scrollHeight; // 每帧只读一次布局
		messagesEl.scrollTop = height; // 写位置不会再触发重排
		// 到没到底不能只看高度稳没稳：高度没变但被估算高度钳住时也没到底
		const atBottom = messagesEl.scrollTop + messagesEl.clientHeight >= height - 1;
		const stable = atBottom && height === last;
		last = height;
		frames += 1;
		if (stable) {
			// dense 下的估算高度可能远小于真实高度（一个气泡里塞了几百个块），
			// 这时「高度稳定 + 已在估算底部」只是假象：底部下面的消息根本没渲染。
			// 完整布局一次拿到真实高度，下一帧真实尺寸就会被记住，再逐帧钉到真底部。
			if (!S.streaming && !fullLayoutDone && !denseMeasured && messagesEl.classList.contains("dense")) {
				fullLayoutDone = true;
				denseMeasured = true;
				frames = 0;
				last = -1;
				pinWithFullLayout();
				rafTick(step);
				return;
			}
			pinning = false;
			updateJumpButton();
			return;
		}
		if (frames >= maxFrames) {
			// 估算高度和真实高度差太多，逐帧追不上：完整布局一次（只能做一次），
			// 然后重新开始逐帧钉（戴回 dense 后的位置修正就在新一轮里完成）。
			if (!S.streaming && !fullLayoutDone && messagesEl.classList.contains("dense")) {
				fullLayoutDone = true;
				denseMeasured = true;
				frames = 0;
				last = -1;
				pinWithFullLayout();
				rafTick(step);
				return;
			}
			pinning = false;
			updateJumpButton();
			return;
		}
		rafTick(step);
	};
	step();
}

/**
 * 兜底：估算高度和真实高度差太多时，摘掉 dense 完整布局一次再定位。
 * 调用方负责在下一帧继续逐帧钉（戴回 dense 会把 scrollTop 钳回前面）。
 */
function pinWithFullLayout() {
	const dense = messagesEl.classList.contains("dense");
	try {
		if (dense) messagesEl.classList.remove("dense");
		messagesEl.scrollTop = messagesEl.scrollHeight;
	} finally {
		if (dense) messagesEl.classList.add("dense");
	}
}

/**
 * 全量重绘（切会话/刷新）时先关掉滚动。
 * 每条消息都去读 scrollHeight 会把一次布局变成 N 次（长会话在手机上就是几百次
 * 同步重排，能占好几秒）；批量模式里所有 append 都跳过读布局，最后统一滚一次。
 */
let batchDepth = 0;

function beginBatchRender() {
	batchDepth += 1;
}

function endBatchRender() {
	batchDepth = Math.max(0, batchDepth - 1);
	if (batchDepth > 0) return;
	// 只在用户本来就待在底部时才滚回去。断线重连 / 回到前台会整段重绘，
	// 这时用户可能正翻着历史：把他拽到最新是纯粹的打扰。
	// 切会话 / 新对话由调用方先把 stickBottom 设回 true。
	if (stickBottom) scrollToBottom(true);
	else updateJumpButton();
}

function scrollToBottom(force = false) {
	if (batchDepth > 0) return;
	if (!force && !nearBottom()) return;
	pinToBottom();
}

function relTime(ts) {
	const diff = Date.now() - ts;
	const min = Math.round(diff / 60000);
	if (min < 1) return "刚刚";
	if (min < 60) return `${min} 分钟前`;
	const hours = Math.round(min / 60);
	if (hours < 24) return `${hours} 小时前`;
	const days = Math.round(hours / 24);
	if (days < 30) return `${days} 天前`;
	return new Date(ts).toLocaleDateString();
}

function formatTokens(n) {
	if (!n) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

// ------------------------------------------------------------ statusbar

const CTX_RING_RADIUS = 8; // 与 index.html 里 circle 的 r 保持一致
const CTX_RING_LENGTH = 2 * Math.PI * CTX_RING_RADIUS;

/** 切换会话 / 换进程时，速度、缓存这些「跟会话走」的数字要清掉 */
function resetStats() {
	S.stats = { tokens: 0, cost: 0, context: null, cacheHit: null, tps: null };
	S.gen = null;
	paintStats();
}

/** 最近一次请求的缓存命中率：cacheRead /（input + cacheRead + cacheWrite） */
function cacheHitFromUsage(usage) {
	if (!usage) return null;
	const prompt = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
	if (prompt <= 0) return null;
	return ((usage.cacheRead || 0) / prompt) * 100;
}

/** 记下一条已完成的 assistant 消息的 usage（缓存命中率） */
function noteUsage(usage) {
	const hit = cacheHitFromUsage(usage);
	if (hit != null) S.stats.cacheHit = hit;
}

// CJK 字基本就是 1 token，其它语言大致 4 个字符 1 token。
// 流式期间没有真实 usage，只能这样估一个实时速度，收到 message_end 后再换成真值。
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

function estimateOutputTokens(message) {
	if (!message?.content) return 0;
	let cjk = 0;
	let other = 0;
	for (const block of message.content) {
		const text =
			block?.type === "text" ? block.text : block?.type === "thinking" ? block.thinking : block?._raw || "";
		for (const ch of text || "") {
			if (CJK_RE.test(ch)) cjk += 1;
			else other += 1;
		}
	}
	return cjk + other / 4;
}

function startGenClock() {
	S.gen = { startedAt: performance.now(), firstTokenAt: null };
}

function noteFirstToken() {
	if (S.gen && S.gen.firstTokenAt == null) S.gen.firstTokenAt = performance.now();
}

/** 用真实 usage.output 除以「首 token → 结束」的时长，得到这一条的 t/s */
function endGenClock(usage) {
	const gen = S.gen;
	S.gen = null;
	if (!gen || !usage?.output) return;
	const from = gen.firstTokenAt ?? gen.startedAt;
	const seconds = (performance.now() - from) / 1000;
	if (seconds < 0.2) return;
	S.stats.tps = usage.output / seconds;
}

/** 流式期间用已收到的字符估算当前速度 */
function liveTps() {
	const first = S.gen?.firstTokenAt;
	if (first == null) return null;
	const seconds = (performance.now() - first) / 1000;
	if (seconds < 0.3) return null;
	const tokens = estimateOutputTokens(S.live?.msg);
	if (tokens < 1) return null;
	return tokens / seconds;
}

function setStat(el, text, title) {
	if (!text) {
		el.classList.add("hidden");
		el.textContent = "";
		return;
	}
	el.classList.remove("hidden");
	el.textContent = text;
	if (title) el.title = title;
}

function paintStats() {
	const stats = S.stats;

	setStat(statEls.tokens, stats.tokens > 0 ? `${formatTokens(stats.tokens)} tokens` : "", "本会话累计 tokens");
	setStat(statEls.cost, stats.cost > 0 ? `$${stats.cost.toFixed(3)}` : "", "本会话累计花费");

	const live = S.gen ? liveTps() : null;
	const tps = live ?? stats.tps;
	setStat(
		statEls.tps,
		tps != null ? `${tps >= 100 ? Math.round(tps) : tps.toFixed(1)} t/s` : "",
		live != null ? "输出速度（估算中）" : "输出速度（最近一条回复）",
	);
	statEls.tps.classList.toggle("live", live != null);

	if (stats.cacheHit != null) {
		setStat(statEls.cache, `缓存 ${Math.round(stats.cacheHit)}%`, `缓存命中率 ${stats.cacheHit.toFixed(1)}%（最近一次请求）`);
	} else {
		setStat(statEls.cache, "", "");
	}

	const ctx = stats.context;
	if (!ctx || ctx.percent == null) {
		statEls.ctx.classList.add("hidden");
		return;
	}
	const percent = Math.max(0, Math.min(100, ctx.percent));
	statEls.ctx.classList.remove("hidden");
	statEls.ctxPct.textContent = `${Math.round(percent)}%`;
	statEls.ctxFill.style.strokeDasharray = String(CTX_RING_LENGTH);
	statEls.ctxFill.style.strokeDashoffset = String(CTX_RING_LENGTH * (1 - percent / 100));
	statEls.ctx.classList.toggle("warn", percent >= 60 && percent < 85);
	statEls.ctx.classList.toggle("danger", percent >= 85);
	const detail = ctx.tokens != null && ctx.window ? `（${formatTokens(ctx.tokens)} / ${formatTokens(ctx.window)}）` : "";
	statEls.ctx.setAttribute("aria-label", `上下文占用 ${percent.toFixed(1)}%${detail}`);
	statEls.ctx.title = `上下文占用 ${percent.toFixed(1)}%${detail}`;
}

function showEmptyState() {
	const div = doc.createElement("div");
	div.className = "empty-state";
	div.id = "empty-state";
	div.innerHTML = '<div class="empty-mark">π</div>';
	messagesEl.append(div);
}

function removeEmptyState() {
	$("empty-state")?.remove();
}

// ------------------------------------------------------------ tool cards

function toolArgSummary(name, args) {
	if (!args || typeof args !== "object") return "";
	if (typeof args.command === "string") return args.command;
	if (typeof args.path === "string") return args.path;
	if (typeof args.file_path === "string") return args.file_path;
	if (typeof args.pattern === "string") return args.pattern;
	if (typeof args.query === "string") return args.query;
	if (typeof args.url === "string") return args.url;
	const json = JSON.stringify(args);
	return json === "{}" ? "" : json.length > 160 ? `${json.slice(0, 160)}…` : json;
}

/**
 * 半截调用参数：流式中途 / 被中止的工具调用，pi 只留下 `arguments: {}` 和一段
 * `argumentsError`（里面带着已经收到的 JSON 原文）。把它们抠出来，卡片就不至于
 * 只剩一个「运行中」的壳子——用户至少能看到想到一半的命令。
 */
function rawToolArgs(block) {
	if (!block || typeof block !== "object") return "";
	if (typeof block._raw === "string" && block._raw.trim()) return block._raw;
	const err = block.argumentsError;
	if (typeof err === "string") {
		const marker = "Received arguments:";
		const index = err.indexOf(marker);
		if (index !== -1) return err.slice(index + marker.length).trim();
	}
	return "";
}

/** 把半截 JSON 参数压成一行命令预览（优先取 `"command": "…` 之后的部分） */
function previewRawArgs(raw) {
	if (!raw) return "";
	const match = /"command"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw);
	const text = match ? match[1] : raw;
	return text
		.replace(/\\n/g, " ")
		.replace(/\\t/g, " ")
		.replace(/\\"/g, '"')
		.replace(/\\\\/g, "\\")
		.replace(/\s+/g, " ")
		.trim();
}

function ensureToolData(id, name, args, raw) {
	if (!id) return null;
	let state = toolData.get(id);
	if (!state) {
		state = { status: "running", output: "", name: name || "tool", durationMs: null, args: null, rawArgs: "" };
		toolData.set(id, state);
	}
	if (name) state.name = name;
	if (args) {
		// 流式重绘时 arguments 还是 {}：别拿空对象盖掉已经收到的完整参数
		const empty = typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 0;
		if (!empty || !state.args) {
			state.args = args;
			toolSummary.set(id, toolArgSummary(name || state.name, args));
		}
	}
	if (raw && !state.rawArgs) state.rawArgs = String(raw);
	return state;
}

/** 展开工具卡时显示的完整调用参数：bash 直接给命令，其余工具给格式化参数 */
function toolCallDetail(args, raw = "", status = "") {
	if (args && typeof args === "object" && typeof args.command === "string" && args.command.trim()) {
		return `$ ${args.command}`;
	}
	if (raw) {
		const preview = previewRawArgs(raw);
		const body = preview ? `$ ${preview}` : raw;
		return status === "aborted" ? `${body}\n\n（调用已中止，参数没有收完整）` : body;
	}
	if (!args || typeof args !== "object" || !Object.keys(args).length) {
		return status === "aborted" ? "（调用已中止，没有收到参数）" : "";
	}
	try {
		const json = JSON.stringify(args, null, 2);
		return json === "{}" ? "" : json;
	} catch {
		return "";
	}
}

function ensureToolCard(id) {
	const existing = toolEls.get(id);
	if (existing && existing.isConnected) return existing;
	const el = doc.createElement("div");
	el.className = "tool";
	el.dataset.toolId = id;
	el.innerHTML =
		'<div class="tool-head"><span class="tool-status"></span>' +
		'<span class="tool-name"></span><span class="tool-arg"></span>' +
		'<span class="tool-meta"></span></div>' +
		'<div class="tool-body"><div class="tool-cmd"></div><pre></pre></div>';
	el.querySelector(".tool-head").addEventListener("click", () => el.classList.toggle("open"));
	toolEls.set(id, el);
	updateToolCard(id);
	return el;
}

function ensureToolVisible(id) {
	const el = ensureToolCard(id);
	if (el.isConnected) return el;
	appendProcess(S.live?.turn || ensureTurn(), el);
	return el;
}

function updateToolCard(id) {
	const el = toolEls.get(id);
	const state = toolData.get(id);
	if (!el || !state) return;
	const status = el.querySelector(".tool-status");
	status.className = `tool-status ${state.status === "running" ? "running" : state.status}`;
	el.querySelector(".tool-name").textContent = state.name || "tool";
	// 中止 / 流式中途的调用没有完整参数，用收到的半截命令兜底，别留一行空白
	el.querySelector(".tool-arg").textContent = toolSummary.get(id) || previewRawArgs(state.rawArgs) || "";
	const seconds = state.durationMs != null ? `${(state.durationMs / 1000).toFixed(1)}s` : "";
	el.querySelector(".tool-meta").textContent =
		state.status === "running"
			? "运行中"
			: state.status === "aborted"
				? seconds
					? `${seconds} · 已中止`
					: "已中止"
				: seconds;
	// 展开后先把这次调用的完整命令摊开，再看输出
	const cmdEl = el.querySelector(".tool-cmd");
	if (cmdEl) {
		const detail = toolCallDetail(state.args, state.rawArgs, state.status);
		cmdEl.textContent = detail;
		cmdEl.hidden = !detail;
	}
	const pre = el.querySelector("pre");
	pre.textContent = state.output || "";
	pre.classList.toggle("error", state.status === "error");

	const body = el.querySelector(".tool-body");
	let imagesEl = body.querySelector(".tool-images");
	if (state.images?.length) {
		if (!imagesEl) {
			imagesEl = doc.createElement("div");
			imagesEl.className = "tool-images";
			body.append(imagesEl);
		}
		imagesEl.replaceChildren(...imageGrid(state.images).childNodes);
		el.classList.add("open");
	} else if (imagesEl) {
		imagesEl.remove();
	}
}

/** 把还在「运行中」的工具卡标成已中止：这些调用不会再跑完了，别让它们永远转圈 */
function markToolsAborted(ids) {
	let changed = false;
	for (const id of ids) {
		if (!id) continue;
		const state = toolData.get(id);
		if (!state || state.status !== "running") continue;
		state.status = "aborted";
		updateToolCard(id);
		changed = true;
	}
	return changed;
}

/** 一轮结束时的兜底：事件丢了 / 进程被杀了，卡片也可能还停在「运行中」 */
function abortStaleTools(scope = messagesEl) {
	markToolsAborted([...scope.querySelectorAll(".tool[data-tool-id]")].map((el) => el.dataset.toolId));
}

function toolResultText(result) {
	if (!result) return "";
	if (typeof result === "string") return result;
	const text = contentToText(result.content);
	if (text) return text;
	if (result.details && typeof result.details === "object") {
		if (typeof result.details.output === "string") return result.details.output;
		try {
			return JSON.stringify(result.details, null, 2);
		} catch {
			return "";
		}
	}
	return "";
}

// ------------------------------------------------------------ rendering

function setHeader() {
	const title = S.sessionName || "新对话";
	$("session-title").textContent = title;
	$("session-title").title = title;
}

/**
 * 一轮「助手输出」= 两条 user 消息之间的全部内容，渲染在同一个气泡里。
 *
 * 一个 turn 里可能有多条 assistant 消息（pi 每跑完一次工具调用就会再起一条），
 * 所以不能一条消息一个气泡，否则「这段正文之前的思考和工具调用」会散落在
 * 好几个气泡里，没法一起折叠。turn 内部按时间顺序排：
 *
 *   [过程]←思考和工具调用  [正文]  [过程]  [正文] …
 *
 * 模型每给出一次正文，它前面的过程就自动收起；点「过程」这一行展开看细节。
 */
function ensureTurn() {
	if (S.turn?.el?.isConnected) return S.turn;
	removeEmptyState();
	const el = doc.createElement("div");
	el.className = "msg assistant";
	const body = doc.createElement("div");
	body.className = "assistant-body";
	el.append(body);
	messagesEl.append(el);
	S.turn = { el, body, group: null, baseGroup: null, live: [], livePass: false };
	return S.turn;
}

/** 下一条 user 消息意味着新的一轮 */
function dropTurn() {
	S.turn = null;
}

function processCounts(group) {
	return {
		thinking: group.querySelectorAll(".thinking").length,
		tools: group.querySelectorAll(".tool").length,
	};
}

function updateProcessSummary(group) {
	const { thinking, tools } = processCounts(group);
	const parts = [];
	if (thinking) parts.push(`${thinking} 段思考`);
	if (tools) parts.push(`${tools} 次工具调用`);
	group.querySelector(".process-meta").textContent = parts.join(" · ") || "暂无内容";
}

/** 一段「过程」：从上一段正文之后到这里的所有思考与工具调用 */
function ensureProcessGroup(turn) {
	if (turn.group?.isConnected) return turn.group;
	const details = doc.createElement("details");
	details.className = "process live";
	details.open = true;

	const summary = doc.createElement("summary");
	summary.className = "process-head";
	const caret = doc.createElement("span");
	caret.className = "process-caret";
	caret.setAttribute("aria-hidden", "true");
	caret.textContent = "\u25b8";
	const label = doc.createElement("span");
	label.className = "process-label";
	label.textContent = "处理中";
	const meta = doc.createElement("span");
	meta.className = "process-meta";
	meta.textContent = "暂无内容";
	summary.append(caret, label, meta);

	// <summary> 的默认行为在事件派发完成后才切换 open，延后一拍读取结果
	summary.addEventListener("click", () => {
		setTimeout(() => {
			details.dataset.userOpen = details.open ? "1" : "0";
		}, 0);
	});

	const body = doc.createElement("div");
	body.className = "process-body";
	details.append(summary, body);
	turn.body.append(details);
	turn.group = details;
	return details;
}

/** 把一块思考 / 工具卡放进当前过程；流式中重绘时这些节点会被回收 */
function appendProcess(turn, el) {
	const previous = turn.group;
	const group = ensureProcessGroup(turn);
	group.querySelector(".process-body").append(el);
	group.classList.add("live");
	group.querySelector(".process-label").textContent = "处理中";
	updateProcessSummary(group);
	if (turn.livePass) {
		if (group !== previous) turn.live.push({ el: group });
		turn.live.push({ el });
	}
	return group;
}

/** 正文开始输出：把前面的过程折叠起来（用户手动展开过就尊重用户） */
function foldProcessGroup(turn) {
	const group = turn.group;
	turn.group = null;
	if (!group) return;
	group.classList.remove("live");
	group.querySelector(".process-label").textContent = "过程";
	updateProcessSummary(group);
	if (group.dataset.userOpen !== "1") group.open = false;
}

/**
 * 一轮结束（或历史渲染完）：剩下的过程块全部收起。
 * keepTail：历史回放后如果还有正在生成的那条消息，最后一段过程属于它，
 * 留着当接续目标（否则一条流会在历史/快照分界处断成两个折叠块）。
 */
function finishTurn(turn, { keepTail = false } = {}) {
	if (!turn) return;
	// 这一轮有没有正文？只跑了思考 / 工具调用、或者被中止的轮次没有正文，
	// 如果照样把「过程」折叠起来，整轮就只剩一行「▸ 过程 46 段思考 · 68 次工具调用」，
	// 打开历史会话看起来像是什么都没加载出来。这种轮次保持展开，让内容可见。
	const hasText = !!turn.el.querySelector(".md");
	for (const group of turn.el.querySelectorAll(".process")) {
		group.classList.remove("live");
		group.querySelector(".process-label").textContent = "过程";
		updateProcessSummary(group);
		if (hasText) {
			if (group.dataset.userOpen !== "1") group.open = false;
		} else if (group.dataset.userOpen !== "0") {
			group.open = true;
		}
	}
	const tail = turn.body.lastElementChild;
	if (keepTail && tail?.classList.contains("process")) {
		turn.group = tail;
		tail.classList.add("live");
		tail.querySelector(".process-label").textContent = "处理中";
		tail.open = true;
	} else {
		turn.group = null;
	}
	turn.baseGroup = turn.group;
	turn.live = [];
	turn.livePass = false;
}

/**
 * 开始流式重绘：先撤掉上一条 delta 渲染出来的节点，再从头按内容重建。
 * baseGroup 是「上一轮重绘提交下来的那个过程块」，跨消息延续（一条消息一个工具调用，
 * 下一次再进来时应该接着往同一个「处理中」里装，而不是另起一个）。
 */
function beginLivePass(turn) {
	for (const entry of turn.live.slice().reverse()) entry.el.remove();
	turn.live = [];
	turn.group = turn.baseGroup?.isConnected ? turn.baseGroup : null;
	turn.livePass = true;
}

/** 这条消息定格了：之后重绘的是下一条消息，已渲染的节点转为「已提交」 */
function endLivePass(turn) {
	turn.live = [];
	turn.livePass = false;
	turn.baseGroup = turn.group;
}

/** 取思考内容的第一行，作为折叠时的预览 */
function firstThinkingLine(text) {
	for (const raw of String(text ?? "").split(/\r?\n/)) {
		const line = raw.trim();
		if (line) return line.length > 160 ? `${line.slice(0, 160)}…` : line;
	}
	return "";
}

/**
 * 构建一个思考块：
 * - 正在流式输出且本轮未结束时默认展开（label 显示「思考中」）
 * - thinking_end / 历史消息则折叠，summary 里带上第一行内容做预览
 * - 用户手动开合会记录在 block._userOpen，不会被下一帧重绘覆盖
 */
function createThinkingBlock(block, streaming) {
	const active = streaming && !block._done;
	const details = doc.createElement("details");
	details.className = active ? "thinking live" : "thinking";
	details.open = block._userOpen ?? active;

	const summary = doc.createElement("summary");
	const caret = doc.createElement("span");
	caret.className = "thinking-caret";
	caret.setAttribute("aria-hidden", "true");
	caret.textContent = "\u25b8";
	const label = doc.createElement("span");
	label.className = "thinking-label";
	label.textContent = active ? "思考中" : "思考过程";
	const preview = doc.createElement("span");
	preview.className = "thinking-preview";
	preview.textContent = firstThinkingLine(block.thinking);
	summary.append(caret, label, preview);

	const bodyEl = doc.createElement("div");
	bodyEl.className = "thinking-body";
	bodyEl.textContent = block.thinking;

	// <summary> 的默认行为在事件派发完成后才切换 open，延后一拍读取结果
	summary.addEventListener("click", () => {
		setTimeout(() => {
			block._userOpen = details.open;
		}, 0);
	});

	details.append(summary, bodyEl);
	return details;
}

function renderAssistant(message, opts = {}) {
	const streaming = opts.streaming === true;
	const turn = opts.turn?.el?.isConnected ? opts.turn : ensureTurn();
	if (opts.live) beginLivePass(turn);
	const body = turn.body;
	const scrollTargets = [];
	let rendered = 0;

	const blocks = Array.isArray(message.content)
		? message.content
		: [{ type: "text", text: String(message.content ?? "") }];

	// 中止时 pi 给出的消息里只剩 arguments: {} + argumentsError：从流式累积的
	// 半截参数里也能找回那半条命令，比只显示「已中止」有用。
	const liveRaw = new Map();
	for (const liveBlock of S.live?.msg?.content || []) {
		if (liveBlock?.type === "toolCall" && liveBlock._raw) liveRaw.set(liveBlock.id, liveBlock._raw);
	}

	for (const block of blocks) {
		if (!block) continue;
		if (block.type === "text") {
			if (!block.text) continue;
			const div = doc.createElement("div");
			div.className = "md";
			div.innerHTML = renderMarkdown(block.text);
			// 正文出现 = 这段过程结束：先把它折叠，再放正文
			foldProcessGroup(turn);
			body.append(div);
			if (opts.live) turn.live.push({ el: div });
			rendered += 1;
		} else if (block.type === "thinking") {
			if (!block.thinking) continue;
			const details = createThinkingBlock(block, streaming);
			appendProcess(turn, details);
			// 流式展开时让内容始终跟着最新一行走
			if (details.open) scrollTargets.push(details.querySelector(".thinking-body"));
			rendered += 1;
		} else if (block.type === "toolCall") {
			ensureToolData(block.id, block.name, block.arguments, rawToolArgs(block) || liveRaw.get(block.id) || "");
			const card = ensureToolCard(block.id);
			// 已渲染过的工具卡（上一条消息里就提交了）不要重复插一次
			if (!card.isConnected) appendProcess(turn, card);
			rendered += 1;
		}
	}

	if (message.stopReason === "error" || message.stopReason === "aborted") {
		// 这条消息里的工具调用不可能再跑完了（被中止 / 报错）：卡片不能永远停在「运行中」。
		// 参数没收全的那种（arguments 还是 {}）到这里也会变成「已中止」，并把收到的半截命令摊出来。
		markToolsAborted(blocks.filter((block) => block?.type === "toolCall").map((block) => block.id));
		const note = doc.createElement("div");
		note.className = "error-box";
		note.textContent =
			message.stopReason === "aborted" ? "已中止。" : `请求失败：${message.errorMessage || "未知错误"}`;
		foldProcessGroup(turn);
		body.append(note);
		if (opts.live) turn.live.push({ el: note });
		rendered += 1;
	}

	if (!rendered) {
		const div = doc.createElement("div");
		div.className = "md";
		div.innerHTML = "<p>（空回复）</p>";
		body.append(div);
		if (opts.live) turn.live.push({ el: div });
	}

	// 元素已在文档里才有 layout，这里才能正确设置 scrollTop
	// 批量重绘时不读布局（history 里的思考块最后都会折叠，滚了也白滚）
	if (batchDepth === 0) {
		for (const el of scrollTargets) el.scrollTop = el.scrollHeight;
	}

	scrollToBottom();
	return turn;
}

/**
 * 历史回放里没有正文的轮次把「过程」展开。
 *
 * 同一轮里出现「已中止 / 请求失败」会先折叠一次过程块，之后这段过程块所在的
 * turn 已经被下一条 user 消息丢掉，finishTurn 不会再碰到它——所以历史重绘完
 * 要整体扫一遍：只留一行折叠标题的轮次，全展开。
 */
function revealTextlessTurns(scope = messagesEl) {
	for (const bubble of scope.querySelectorAll(".msg.assistant")) {
		if (bubble.querySelector(".md")) continue;
		for (const group of bubble.querySelectorAll(".process")) {
			if (group.dataset.userOpen !== "0") group.open = true;
		}
	}
}

function appendUser(message) {
	removeEmptyState();
	// 上一条 user 消息之后的内容已经属于上一轮，之后再有 assistant 输出就是新的一轮
	dropTurn();
	const wrap = doc.createElement("div");
	wrap.className = "msg user";
	const bubble = doc.createElement("div");
	bubble.className = "bubble";
	const text = userText(message.content);
	const images = messageImages(message.content);
	if (text) {
		const body = doc.createElement("div");
		body.className = "user-text";
		body.textContent = text;
		bubble.append(body);
	}
	if (images.length) bubble.append(imageGrid(images));
	if (!bubble.childElementCount) bubble.textContent = "（消息）";
	wrap.append(bubble);
	messagesEl.append(wrap);
	scrollToBottom(true);
}

function renderMessage(message) {
	if (!message || typeof message !== "object") return;
	switch (message.role) {
		case "user":
			appendUser(message);
			return;
		case "assistant":
			renderAssistant(message);
			return;
		case "toolResult":
			applyToolResult(message);
			return;
		case "custom":
		case "hookMessage": {
			const text = contentToText(message.content);
			if (text) renderAssistant({ content: [{ type: "text", text }] });
			return;
		}
		default:
			return;
	}
}

function applyToolResult(message) {
	const id = message.toolCallId;
	if (!id) return;
	const state = ensureToolData(id, message.toolName, null);
	state.output = contentToText(message.content) || state.output;
	state.status = message.isError ? "error" : "ok";
	const images = messageImages(message.content);
	if (images.length) state.images = images;
	updateToolCard(id);
}

// ------------------------------------------------------------ live streaming

function startLive() {
	if (S.live) return;
	S.live = { turn: ensureTurn(), msg: { role: "assistant", content: [] } };
}

let liveTimer = null;
function scheduleLiveRender() {
	if (liveTimer) return;
	liveTimer = setTimeout(() => {
		liveTimer = null;
		if (!S.live) return;
		renderAssistant(S.live.msg, { turn: S.live.turn, live: true, streaming: true });
		if (S.gen) paintStats();
	}, 60);
}

function onMessageUpdate(record) {
	const ev = record.assistantMessageEvent;
	if (!ev) return;
	if (!S.live) startLive();
	const msg = S.live.msg;
	const index = ev.contentIndex ?? 0;

	if (ev.delta) noteFirstToken();

	const blockFor = (type) => {
		let block = msg.content[index];
		if (!block || block.type !== type) {
			block =
				type === "text"
					? { type: "text", text: "" }
					: type === "thinking"
						? { type: "thinking", thinking: "" }
						: { type: "toolCall", id: ev.id, name: ev.toolName, arguments: {}, _raw: "" };
			msg.content[index] = block;
		}
		return block;
	};

	switch (ev.type) {
		case "text_delta": {
			blockFor("text").text += ev.delta || "";
			break;
		}
		case "text_end": {
			const block = blockFor("text");
			if (typeof ev.content === "string") block.text = ev.content;
			break;
		}
		case "thinking_delta": {
			blockFor("thinking").thinking += ev.delta || "";
			break;
		}
		case "thinking_end": {
			const block = blockFor("thinking");
			if (typeof ev.content === "string") block.thinking = ev.content;
			// 本轮思考结束：标记完成并强制折叠
			block._done = true;
			delete block._userOpen;
			break;
		}
		case "toolcall_start": {
			msg.content[index] = { type: "toolCall", id: ev.id, name: ev.toolName, arguments: {}, _raw: "" };
			break;
		}
		case "toolcall_delta": {
			const block = blockFor("toolCall");
			block._raw = (block._raw || "") + (ev.delta || "");
			try {
				block.arguments = JSON.parse(block._raw);
			} catch {
				/* partial JSON, keep previous */
			}
			break;
		}
		case "toolcall_end": {
			if (ev.toolCall) msg.content[index] = ev.toolCall;
			break;
		}
		case "start":
		case "done":
		case "error":
			return;
		default:
			return;
	}
	scheduleLiveRender();
}

// ------------------------------------------------------------ events

function onEvent(record) {
	switch (record.type) {
		case "bridge_snapshot":
			applySnapshot(record);
			break;

		case "agent_start":
			S.streaming = true;
			setBusy(true);
			setStatus("生成中…");
			refreshSessionList().catch(() => {});
			break;

		case "message_start":
			if (record.message?.role === "assistant") {
				startGenClock();
				startLive();
			}
			break;

		case "message_update":
			onMessageUpdate(record);
			break;

		case "message_end": {
			const message = record.message;
			if (!message) break;
			if (message.role === "assistant") {
				S.snapshot = null;
				noteUsage(message.usage);
				endGenClock(message.usage);
				paintStats();
				if (S.live) {
					const turn = S.live.turn;
					renderAssistant(message, { turn, live: true });
					endLivePass(turn);
					S.live = null;
				} else {
					renderAssistant(message);
				}
			} else if (message.role === "toolResult") {
				applyToolResult(message);
			} else if (message.role === "user") {
				if (S.awaitingEcho > 0) S.awaitingEcho -= 1;
				else appendUser(message);
			} else if (message.role === "custom" || message.role === "hookMessage") {
				const text = contentToText(message.content);
				if (text) renderAssistant({ content: [{ type: "text", text }] });
			}
			scrollToBottom();
			break;
		}

		case "tool_execution_start": {
			const state = ensureToolData(record.toolCallId, record.toolName, record.args);
			state.status = "running";
			toolSummary.set(record.toolCallId, toolArgSummary(record.toolName, record.args));
			// 记住目标草案：目标评审对话框（select）里要把正文显示出来
			if (record.toolName === "propose_goal_draft") S.goalProposal = goalProposalText(record.args);
			ensureToolVisible(record.toolCallId);
			updateToolCard(record.toolCallId);
			scrollToBottom();
			break;
		}

		case "tool_execution_update": {
			const state = ensureToolData(record.toolCallId, record.toolName, record.args);
			const text = toolResultText(record.partialResult);
			if (text) state.output = text;
			ensureToolVisible(record.toolCallId);
			updateToolCard(record.toolCallId);
			break;
		}

		case "tool_execution_end": {
			const state = ensureToolData(record.toolCallId, record.toolName, record.args);
			const text = toolResultText(record.result);
			if (text) state.output = text;
			state.status = record.isError ? "error" : "ok";
			state.durationMs = record.durationMs ?? null;
			ensureToolVisible(record.toolCallId);
			updateToolCard(record.toolCallId);
			scrollToBottom();
			// 目标工具改了目标状态：重读会话分支上的 goal-state
			if (GOAL_TOOL_NAMES.has(record.toolName)) {
				goalRefreshPending = true;
				scheduleGoalRefresh(150);
			}
			break;
		}

		case "turn_end":
			break;

		case "agent_end":
			S.streaming = false;
			break;

		case "agent_settled":
			S.streaming = false;
			S.snapshot = null;
			// 终止/出错时可能没有 message_end，测速窗口在这里兜底关掉
			S.gen = null;
			// 这一轮结束了：草案已经评审完（取消的目标留着也没用）
			S.goalProposal = null;
			// 一轮结束：把还开着的「过程」收起来，只留正文
			finishTurn(S.turn);
			// 终止 / 进程被杀时可能没有 tool_execution_end：别让卡片永远停在「运行中」
			abortStaleTools();
			setBusy(false);
			setStatus("");
			paintStats();
			refreshStats();
			refreshSessionList();
			// 这一轮跑过目标工具 / 发过 /goal：目标状态可能变了
			if (goalRefreshPending) scheduleGoalRefresh(150);
			break;

		case "auto_retry_start":
			setStatus(`重试中（第 ${record.attempt}/${record.maxAttempts} 次）…`);
			break;

		case "auto_retry_end":
			setStatus(record.success ? "" : `重试失败：${record.finalError || "未知错误"}`);
			if (!record.success) toast(`重试失败：${record.finalError || "未知错误"}`);
			break;

		case "compaction_start":
			setStatus("压缩上下文…");
			break;

		case "compaction_end":
			setStatus("");
			if (record.errorMessage) toast(`压缩失败：${record.errorMessage}`);
			break;

		case "session_info_changed":
			if (record.name) {
				S.sessionName = record.name;
				setHeader();
			}
			break;

		case "queue_update": {
			const pending = (record.steering?.length || 0) + (record.followUp?.length || 0);
			setStatus(pending ? `已排队 ${pending} 条消息` : "");
			break;
		}

		case "bridge_ui_resolved":
			dropUiDialog(record.id);
			break;

		case "extension_ui_request": {
			switch (record.method) {
				case "notify":
					if (record.message) toast(record.message, record.notifyType);
					break;
				case "setStatus":
					if (record.statusKey === undefined) setStatus(record.statusText || "");
					break;
				case "setTitle":
					if (record.title) {
						S.sessionName = record.title;
						setHeader();
					}
					break;
				case "setWidget":
					setExtensionWidget(record);
					break;
				case "set_editor_text":
					// 扩展要把内容填进输入框（例如它自己生成的 prompt）
					if (typeof record.text === "string") {
						inputEl.value = record.text;
						autoGrow();
						paintComposerAction();
						syncSlashButton();
					}
					break;
				case "select":
				case "confirm":
				case "input":
				case "editor":
					enqueueUiDialog(record);
					break;
				default:
					break;
			}
			break;
		}

		case "bridge_exit":
			S.streaming = false;
			S.live = null;
			S.snapshot = null;
			S.gen = null;
			finishTurn(S.turn);
			setBusy(false);
			resetExtensionUi();
			setStatus("");
			paintStats();
			toast(`pi 进程已退出${record.code != null ? `（code ${record.code}）` : ""}，下一条消息会重新启动。`);
			break;

		case "bridge_error":
			toast(record.message || "pi 桥接错误");
			break;

		default:
			break;
	}
}

/* ------------------------------------------------------------ 链路看门狗
 *
 * 痛点是：EventSource 在没有数据时完全静默。如果 Termux 进程被系统 SIGSTOP
 * （小米 HyperOS 后台冻结就是这么干的），TCP 还连着、EventSource 也不报错，
 * 界面看起来就是「一直不动」，跟「网络断了」分不开。
 *
 * 于是后端每 10s 发一个 bridge_ping 真事件，这里再配一个本机端口探针
 * /api/ping。本机 127.0.0.1 的请求不过任何网络，所以失败只能是进程层面的：
 *   心跳停了 + 探针有响应 → 只是事件流断了，强制重连
 *   心跳停了 + 探针超时     → 进程还在但不被调度 = 被冻结（SIGSTOP）
 *   心跳停了 + 探针被拒绝   → 进程已经退出
 */
const LINK = {
	mode: "connecting",
	lastSseAt: Date.now(),
	lastReconnectAt: 0,
	probing: false,
	pi: null,
};
// 阈值放对象里，测试可以在 import 之前用 __PI_WEB_LINK_CFG__ 压缩掉等待时间
const LINK_CFG = Object.assign(
	{ tickMs: 5000, stallMs: 25000, probeTimeoutMs: 4000, reconnectGapMs: 10000 },
	globalThis.__PI_WEB_LINK_CFG__ || {},
);
const LINK_LABELS = {
	connecting: "连接中…",
	ok: "已连接",
	reconnecting: "重连中…",
	stall: "事件流中断",
	frozen: "服务器被冻结",
	dead: "服务器已退出",
};
const LINK_DOT = { ok: "on", stall: "warn", frozen: "off", dead: "off" };

/** 统一改连接状态：状态点、文案、tooltip 只在这里写 */
function setLink(mode, detail = "") {
	LINK.mode = mode;
	const dot = $("conn-dot");
	const text = $("conn-text");
	if (!dot || !text) return;
	// 本机部署才谈得上"冻结"；远程部署只能说"无响应"
	const label = (mode === "frozen" && !isLoopbackHost() ? "服务器无响应" : LINK_LABELS[mode]) || mode;
	dot.className = `dot ${LINK_DOT[mode] || ""}`.trim();
	text.textContent = detail ? `${label} · ${detail}` : label;
	refreshLinkTitle();
}

function refreshLinkTitle() {
	const text = $("conn-text");
	if (!text) return;
	const ago = Math.max(0, Math.round((Date.now() - LINK.lastSseAt) / 1000));
	text.title = [
		`最后一条事件：${ago}s 前`,
		LINK.pi ? `pi 进程：${LINK.pi}` : null,
		LINK.mode === "frozen"
			? isLoopbackHost()
				? "本机端口在监听但不响应 → 后端进程被 SIGSTOP（系统后台冻结/省电策略）"
				: "服务器接受了连接但不回数据 → 进程卡住，或网络在中间被切断"
			: null,
		LINK.mode === "dead" ? "本机端口拒绝连接 → 后端进程已退出" : null,
		LINK.mode === "stall" ? "后端还活着，但事件流没有数据 → 已经强制重连" : null,
	]
		.filter(Boolean)
		.join("\n");
}

/**
 * 页面是不是从本机回环地址打开的。
 *
 * 决定了「探针超时」该翻译成什么：本机 → 进程被 SIGSTOP；远程 → 网络/服务卡住。
 * pi-web 默认只绑 127.0.0.1，但把它部署到远程服务器（SSH 隧道或反向代理）后，
 * 回路里多了网络这一段，就不能再断定是本机冻结了。
 */
function isLoopbackHost() {
	const host = window.location.hostname;
	return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/** 收到任何一条事件（含心跳）就算链路活着 */
function markSseAlive() {
	LINK.lastSseAt = Date.now();
	if (LINK.mode !== "ok") setLink("ok");
}

async function probeServer(timeoutMs = LINK_CFG.probeTimeoutMs) {
	const started = performance.now();
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetch(withBase(`/api/ping?client=${encodeURIComponent(clientId || "")}`), {
			cache: "no-store",
			signal: ctrl.signal,
		});
		const body = await res.json().catch(() => ({}));
		return { ok: true, ms: Math.round(performance.now() - started), body };
	} catch (err) {
		return {
			ok: false,
			timeout: ctrl.signal.aborted,
			ms: Math.round(performance.now() - started),
			error: err?.message || String(err),
		};
	} finally {
		clearTimeout(timer);
	}
}

let linkTicking = false;
async function linkTick() {
	if (linkTicking || !clientId) return;
	const idle = Date.now() - LINK.lastSseAt;
	if (idle < LINK_CFG.stallMs) {
		// 事件流是通的：如果之前诊断成故障，顺手把状态改回来
		if (LINK.mode === "stall" || LINK.mode === "frozen" || LINK.mode === "dead") setLink("ok");
		refreshLinkTitle();
		return;
	}
	linkTicking = true;
	const probe = await probeServer();
	linkTicking = false;
	LINK.pi = probe.ok ? probe.body?.pi ?? null : null;
	const secs = Math.round(idle / 1000);
	if (probe.ok) {
		setLink("stall", `${secs}s 无数据`);
		if (Date.now() - LINK.lastReconnectAt > LINK_CFG.reconnectGapMs) {
			LINK.lastReconnectAt = Date.now();
			connectEvents({ syncOnOpen: true });
		}
	} else if (probe.timeout) {
		// 握手成功但一个字都不回。本机部署几乎只能是 SIGSTOP 冻结；
		// 远程部署则可能是进程卡死、连接被墙、或服务在但事件循环堵住了。
		setLink(
			"frozen",
			isLoopbackHost()
				? `${probe.ms}ms 无响应（系统冻结/省电策略）`
				: `${probe.ms}ms 无应答（进程卡住或网络中断）`,
		);
	} else if (probe.ms < 800) {
		setLink("dead", "端口拒绝连接，后端已退出");
	} else {
		setLink("dead", probe.error || "连接失败");
	}
}

// 测试钩子：jsdom 里没法真等 25s，允许测试直接驱动一次巡检
if (globalThis.__PI_WEB_LINK_TEST__) {
	globalThis.__piWebLink = { LINK, linkTick, probeServer, markSseAlive, setLink };
}

function startLinkWatchdog() {
	setInterval(() => linkTick(), LINK_CFG.tickMs).unref?.();
	// 回到前台立刻探一次：设备解冻后能马上把状态和界面拉回来
	doc.addEventListener("visibilitychange", () => {
		if (doc.visibilityState === "visible") linkTick();
	});
	window.addEventListener("online", () => linkTick());
}

// 等 EventSource 打开的上限：超过就当作「事件流暂时不可用」，先继续渲染。
const SSE_OPEN_TIMEOUT_MS = 2000;

function connectEvents({ syncOnOpen = true } = {}) {
	eventSource?.close();
	const source = new EventSource(withBase(`/api/events?client=${encodeURIComponent(clientId)}`));
	eventSource = source;
	// EventSource 没有超时：连接被浏览器连接数打满、代理卡住、页面被冻结时，
	// onopen / onerror 都可能永远不来。切会话时如果在这里无限等下去，
	// switch_session 和 syncConversation 永远执行不到，页面就只剩空白。
	// 所以最多等 SSE_OPEN_TIMEOUT_MS，之后先继续走（历史先铺出来），
	// 连接晚到再补一次同步。
	let settle = () => {};
	let settled = false;
	let timedOut = false;
	let timer = null;
	const finish = () => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		settle();
	};
	const opened = new Promise((resolve) => {
		settle = resolve;
	});
	timer = setTimeout(() => {
		timedOut = true;
		finish();
	}, SSE_OPEN_TIMEOUT_MS);
	timer.unref?.();
	source.onopen = () => {
		const late = timedOut;
		finish();
		// 超时后连接才打开：补一次同步，别漏掉等待期间的事件
		if (S.everConnected && (syncOnOpen || late)) {
			syncConversation().catch((err) => toast(err.message));
			refreshSessionList().catch(() => {});
		}
		S.everConnected = true;
		markSseAlive();
	};
	source.onerror = () => {
		// 连不上也别让调用方（切会话）卡死：继续走，后续由看门狗重连
		finish();
		// 别把已经诊断出来的「被冻结 / 已退出」覆盖成含糊的「重连中」
		if (LINK.mode !== "frozen" && LINK.mode !== "dead") setLink("reconnecting");
	};
	source.onmessage = (event) => {
		markSseAlive();
		let record;
		try {
			record = JSON.parse(event.data);
		} catch {
			return;
		}
		onEvent(record);
	};
	return opened;
}

/** 接管一个已经在跑的 pi 进程（比如刚被关掉的标签页留下的那个） */
async function adoptClient(id) {
	if (!validClientId(id) || id === clientId) return false;
	await switchToClient(id);
	return true;
}

/** 把整个页面切到另一个 pi 进程（client id）上，界面状态全部重建 */
async function switchToClient(id) {
	if (!validClientId(id)) return false;
	// 换进程前作废还在飞的旧同步：它读的是上一个 pi 进程的会话。
	invalidateConversationSync();
	clientId = id;
	writeClientKey(id);
	// 旧进程的界面状态全部作废，由新连上的快照重建
	S.snapshot = null;
	S.live = null;
	dropTurn();
	S.streaming = false;
	S.busy = false;
	S.sessionFile = null;
	S.sessionName = null;
	S.awaitingEcho = 0;
	S.commands = [];
	S.commandsLoaded = false;
	resetStats();
	// 接管 / 换进程 = 换会话：从头看图，停在最新
	stickBottom = true;
	setBusy(false);
	setStatus("");
	hideCommandMenu();
	messagesEl.replaceChildren();
	denseMeasured = false;
	toolData.clear();
	toolEls.clear();
	toolSummary.clear();
	// 换完进程立刻铺会话，不等事件流打开：切换会话不能依赖 SSE 可用
	// （连接数打满 / 代理卡住时 onopen 可能很久都不来）。快照晚到会自己渲染。
	connectEvents({ syncOnOpen: false });
	await syncConversation();
	await refreshSessionList();
	return true;
}

// ------------------------------------------------------------ state sync

function setBusy(busy) {
	S.busy = busy;
	paintComposerAction();
	if (!busy) setStatus("");
}

function applyState(state) {
	if (!state) return;
	S.model = state.model || null;
	S.sessionFile = state.sessionFile || null;
	S.sessionName = state.sessionName || null;
	S.thinkingLevel = state.thinkingLevel || null;
	paintModelButton();
	setHeader();
	// pi 里可能已经有一个 run 在跑（刷新/重开页面时最常见的场景）。
	// 事件流只能补「之后的」增量，所以先把界面切回生成中，
	// 半截回复由 bridge_snapshot 回放。
	if (state.isStreaming) {
		S.streaming = true;
		setBusy(true);
		setStatus("生成中…");
	}
	if (state.pendingMessageCount > 0) setStatus(`已排队 ${state.pendingMessageCount} 条消息`);
}

/**
 * pi 里是不是正有一个 run 在跑。get_state 最权威（同步拉一次就知道），
 * 其次才是桥接快照 / 事件流里累积的 S.streaming（断线后会变旧）。
 */
function isRunActive(state, snapshot) {
	if (typeof state?.isStreaming === "boolean") return state.isStreaming;
	if (typeof snapshot?.running === "boolean") return snapshot.running;
	return S.streaming === true;
}

/**
 * 应用服务端回放的运行态：
 * - running：恢复「生成中」/停止按钮；
 * - message：把刷新前已经收到的半截回复重新渲染出来，后续 delta 接着往里加。
 */
function applySnapshot(snapshot) {
	if (!snapshot) return;
	S.snapshot = snapshot;
	syncUiDialogs(snapshot.pendingDialogs);
	if (snapshot.running) {
		S.streaming = true;
		setBusy(true);
		setStatus(snapshot.queued ? `已排队 ${snapshot.queued} 条消息` : "生成中…");
		refreshSessionList().catch(() => {});
	} else if (!snapshot.message && S.awaitingEcho === 0) {
		// 断线期间 run 已经跑完（agent_settled 事件丢了）：
		// 重连后不能还停在「生成中」，也不能留着一个「处理中」。
		S.streaming = false;
		setBusy(false);
		setStatus("");
		finishTurn(S.turn);
	}
	const message = snapshot.message;
	if (!message || !Array.isArray(message.content) || message.content.length === 0) return;
	if (!S.live) startLive();
	S.live.msg = message;
	renderAssistant(message, { turn: S.live.turn, live: true, streaming: true });
	// 快照也会在断线重连时重放：用户往上翻着看历史就别抢滚动条
	scrollToBottom();
}

async function loadModels() {
	try {
		const data = await api("get_available_models");
		S.models = data?.models || [];
	} catch {
		S.models = [];
	}
	paintModelButton();
}

/**
 * 拉取 pi 里可用的 /指令（扩展命令、提示模板、技能）。
 * 内置指令不在这里：pi 的 TUI 内置指令在 RPC 模式下不生效，
 * Web 端自己实现了一份（见 WEB_COMMANDS）。
 */
let commandsLoading = null;
function loadCommands({ force = false } = {}) {
	if (!force && S.commandsLoaded) return Promise.resolve();
	if (commandsLoading && !force) return commandsLoading;
	commandsLoading = api("get_commands")
		.then((data) => {
			S.commands = Array.isArray(data?.commands)
				? data.commands.filter((command) => command && typeof command.name === "string" && command.name)
				: [];
			S.commandsLoaded = true;
		})
		.catch(() => {
			// 旧版 pi 没有 get_commands：只保留 Web 内置指令，别每次敲 / 都重试
			S.commands = [];
			S.commandsLoaded = true;
		})
		.finally(() => {
			commandsLoading = null;
			if (!commandMenuEl.classList.contains("hidden")) renderCommandMenu();
		});
	return commandsLoading;
}

// ------------------------------------------------------------ 模型 / 思考强度

const THINKING_LABELS = {
	off: "关闭",
	minimal: "极简",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
	max: "最高",
};

const thinkingLabel = (level) => THINKING_LABELS[level] || level || "默认";
const modelKey = (model) => `${model?.provider || ""}\u0001${model?.id || ""}`;
const modelTitle = (model) => model?.name || model?.id || "默认模型";
const modelMeta = (model) => (model?.provider ? `${model.provider}/${model.id}` : String(model?.id || ""));

const modelMenu = { query: "", active: 0, models: [], rows: [] };

function thinkingLevels() {
	return S.thinkingLevels?.length ? S.thinkingLevels : ["off"];
}

function paintModelButton() {
	$("model-btn-label").textContent = S.model ? modelTitle(S.model) : "默认模型";
	modelBtn.title = S.model ? `${modelMeta(S.model)} · 点击切换模型` : "选择模型";
	paintThinkingControls();
	paintModelMenu();
}

/**
 * 模型列表：搜索为空时按 provider 分组，有搜索词时按模糊分数平铺。
 * 菜单关着也先把 DOM 画好（打开就不用等一帧），再定位到当前模型。
 */
function paintModelMenu() {
	const query = modelMenu.query.trim();
	const all = S.models || [];
	const list = query ? filterModels(query) : all;
	// 一个可选模型都没有时，至少把当前模型展示出来，不至于是一片空白
	const fallback = all.length ? null : S.model || { provider: "", id: "", name: "默认模型" };
	const models = fallback ? [fallback] : list;

	modelMenu.models = models;
	modelMenu.rows = [];
	const fragment = doc.createDocumentFragment();

	const addRow = (model, index) => {
		const selected = !!S.model && modelKey(S.model) === modelKey(model);
		const row = doc.createElement("button");
		row.type = "button";
		row.className = "model-item";
		row.id = `model-option-${index}`;
		row.setAttribute("role", "option");
		row.setAttribute("aria-selected", String(selected));
		row.classList.toggle("selected", selected);

		const check = doc.createElement("span");
		check.className = "model-item-check";
		check.innerHTML =
			'<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

		const text = doc.createElement("span");
		text.className = "model-item-text";
		const name = doc.createElement("span");
		name.className = "model-item-name";
		name.textContent = modelTitle(model);
		text.append(name);
		if (modelMeta(model)) {
			const meta = doc.createElement("span");
			meta.className = "model-item-meta";
			meta.textContent = modelMeta(model);
			text.append(meta);
		}
		row.append(check, text);

		// 按住列表时别把焦点从搜索框上抢走（触屏上也不会打断滚动）
		row.addEventListener("mousedown", (event) => event.preventDefault());
		row.addEventListener("pointermove", (event) => {
			if (event.pointerType !== "mouse" || modelMenu.active === index) return;
			modelMenu.active = index;
			paintModelMenuActive();
		});
		row.addEventListener("click", () => chooseModel(model));
		fragment.append(row);
		modelMenu.rows.push(row);
	};

	const groups = new Map();
	for (const model of models) {
		const key = model.provider || "other";
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(model);
	}

	let index = 0;
	if (!query && groups.size > 1) {
		for (const [provider, providerModels] of groups) {
			const head = doc.createElement("div");
			head.className = "model-group";
			head.textContent = provider;
			fragment.append(head);
			for (const model of providerModels) addRow(model, index++);
		}
	} else {
		for (const model of models) addRow(model, index++);
	}

	if (!models.length) {
		const empty = doc.createElement("div");
		empty.className = "model-empty";
		empty.textContent = query ? `没有匹配“${query}”的模型` : "没有可用模型";
		fragment.append(empty);
	}

	modelListEl.replaceChildren(fragment);
	if (modelMenu.active >= models.length) modelMenu.active = 0;
	paintModelMenuActive({ scroll: false });
}

function paintModelMenuActive({ scroll = true } = {}) {
	modelMenu.rows.forEach((row, index) => {
		const active = index === modelMenu.active;
		row.classList.toggle("active", active);
		if (!active) return;
		modelSearchEl.setAttribute("aria-activedescendant", row.id);
		if (!scroll || typeof row.scrollIntoView !== "function") return;
		try {
			row.scrollIntoView({ block: "nearest" });
		} catch {
			/* jsdom 等环境没有布局，忽略 */
		}
	});
	if (!modelMenu.rows.length) modelSearchEl.removeAttribute("aria-activedescendant");
}

function openModelMenu() {
	if (!modelMenuEl.classList.contains("hidden")) return;
	modelMenu.query = "";
	modelSearchEl.value = "";
	paintModelMenu();
	const current = modelMenu.models.findIndex((model) => S.model && modelKey(model) === modelKey(S.model));
	modelMenu.active = current >= 0 ? current : 0;
	paintModelMenuActive({ scroll: false });
	modelMenuEl.classList.remove("hidden");
	modelBtn.classList.add("open");
	modelBtn.setAttribute("aria-expanded", "true");
	// 触屏上不主动聚焦搜索框：软键盘会把整块布局顶上去
	if (isTouchDevice()) modelMenuEl.focus?.({ preventScroll: true });
	else modelSearchEl.focus({ preventScroll: true });
}

function closeModelMenu({ focus = false } = {}) {
	if (modelMenuEl.classList.contains("hidden")) return;
	modelMenuEl.classList.add("hidden");
	modelBtn.classList.remove("open");
	modelBtn.setAttribute("aria-expanded", "false");
	// 每次重新打开都从收起状态开始：思考强度不是默认可见的控件
	if (S.thinkingExpanded) {
		S.thinkingExpanded = false;
		paintThinkingControls();
	}
	if (focus && !isTouchDevice()) modelBtn.focus({ preventScroll: true });
}

async function chooseModel(model) {
	if (!model) return;
	closeModelMenu({ focus: true });
	if (!model.id) return;
	if (S.model && modelKey(S.model) === modelKey(model)) return;
	try {
		await applyModel(model.provider, model.id, modelTitle(model));
	} catch (err) {
		toast(`切换模型失败：${err.message}`);
		paintModelButton();
	}
}

/** 顶栏只留一个小圆点表示「思考开着」，具体强度收在菜单里 */
function paintThinkingControls() {
	const levels = thinkingLevels();
	const level = levels.includes(S.thinkingLevel) ? S.thinkingLevel : levels[0];
	const index = Math.max(0, levels.indexOf(level));
	const enabled = levels.length > 1;
	const on = enabled && level !== "off";

	$("thinking-block").classList.toggle("hidden", !enabled);
	$("model-btn-dot").classList.toggle("hidden", !on);

	const slider = $("thinking-slider");
	slider.min = "0";
	slider.max = String(levels.length - 1);
	slider.value = String(index);
	slider.disabled = !enabled;
	slider.setAttribute("aria-valuetext", thinkingLabel(level));

	$("thinking-current").textContent = thinkingLabel(level);
	$("thinking-panel").classList.toggle("hidden", !S.thinkingExpanded);
	$("thinking-toggle").setAttribute("aria-expanded", String(S.thinkingExpanded));
	$("thinking-block").classList.toggle("expanded", S.thinkingExpanded);
	paintThinkingTicks(index, levels);
}

function paintThinkingTicks(activeIndex, levels) {
	const ticks = $("thinking-ticks");
	ticks.replaceChildren();
	levels.forEach((level, index) => {
		const tick = doc.createElement("button");
		tick.type = "button";
		tick.className = "thinking-tick";
		tick.classList.toggle("active", index === activeIndex);
		tick.textContent = thinkingLabel(level);
		tick.title = `思考强度：${thinkingLabel(level)}`;
		tick.setAttribute("aria-label", tick.title);
		tick.addEventListener("click", () => chooseThinkingLevel(level));
		ticks.append(tick);
	});
}

/** 拖动中只预览标签，松手（change）才真正切换 */
function previewThinking(index) {
	const level = thinkingLevels()[index];
	if (!level) return;
	$("thinking-current").textContent = thinkingLabel(level);
	$("thinking-slider").setAttribute("aria-valuetext", thinkingLabel(level));
	[...$("thinking-ticks").children].forEach((tick, i) => tick.classList.toggle("active", i === index));
}

async function chooseThinkingLevel(level) {
	const levels = thinkingLevels();
	if (!level || !levels.includes(level) || level === S.thinkingLevel) return;
	const previous = S.thinkingLevel;
	S.thinkingLevel = level;
	paintThinkingControls();
	setStatus(`思考强度：${thinkingLabel(level)}`);
	try {
		await api("set_thinking_level", { level });
	} catch (err) {
		S.thinkingLevel = previous;
		paintThinkingControls();
		toast(`切换思考强度失败：${err.message}`);
		return;
	}
	setTimeout(() => {
		if (!S.streaming && !S.busy) setStatus("");
	}, 2000);
}

async function refreshStats() {
	try {
		applyStats(await api("get_session_stats"));
	} catch {
		/* stats are optional */
	}
}

function applyStats(stats) {
	if (!stats) return;
	S.stats.tokens = stats.tokens?.total || 0;
	S.stats.cost = typeof stats.cost === "number" ? stats.cost : 0;
	const ctx = stats.contextUsage;
	S.stats.context = ctx && ctx.percent != null ? { percent: ctx.percent, tokens: ctx.tokens, window: ctx.contextWindow } : null;
	paintStats();
}

// ------------------------------------------------------------ 同步的先后顺序
//
// pi 的 RPC 命令是**并发处理**的（每条命令各自 await），所以两次全量同步的
// 响应不保证按发起顺序回来：SSE 重连 / 回到前台触发的后台同步，可能在用户
// 切到历史会话之后才返回旧会话的 get_messages，把刚铺好的历史整段抹掉，
// 只剩一个空状态（刷新后又正常，因为刷新只发起一次同步）。
//
// 因此每次同步领一个编号，只有「最新的一次」且「期间没有换会话」才允许写 DOM。
let syncGen = 0;
let sessionEpoch = 0;

/** 换会话 / 换 pi 进程前调用：正在飞的旧同步结果一律作废 */
function invalidateConversationSync() {
	sessionEpoch += 1;
}

// get_state.messageCount 与 get_messages 取自同一次会话状态；两者不一致说明
// 这组命令中间夹了一次切会话（命令并发处理），补一次同步把历史读回来。
let resyncTimer = null;
let emptyResyncs = 0;
function scheduleResync(delayMs = 200) {
	if (resyncTimer) return;
	resyncTimer = setTimeout(() => {
		resyncTimer = null;
		syncConversation().catch(() => {});
	}, delayMs);
	resyncTimer.unref?.();
}

async function syncConversation() {
	const gen = ++syncGen;
	const epoch = sessionEpoch;
	// 这四个命令互不依赖：一起发出去，一次往返就能全部拿回来。
	// 切历史会话时不再 4 次串行等待（冷启动时尤其明显）。
	const [stateRes, messagesRes, levelsRes, statsRes] = await Promise.allSettled([
		api("get_state"),
		api("get_messages"),
		api("get_available_thinking_levels"),
		api("get_session_stats"),
	]);
	// 已经被更新的一次同步取代，或者期间换了会话：这份结果属于旧状态，不能画。
	if (gen !== syncGen || epoch !== sessionEpoch) return;
	if (stateRes.status === "rejected") throw stateRes.reason;
	if (messagesRes.status === "rejected") throw messagesRes.reason;

	const state = stateRes.value;
	applyState(state);

	if (levelsRes.status === "fulfilled") {
		const levels = levelsRes.value;
		S.thinkingLevels = levels?.levels?.length ? levels.levels : ["off"];
		paintThinkingControls();
	}

	const messages = messagesRes.value?.messages || [];

	// 防御：命令并发处理时，get_messages 可能读到切换前的旧会话（空），
	// 而 get_state 已经拿到新会话（messageCount > 0）。这时先按现有数据画，
	// 再补一次同步，别让历史会话停在「空」的状态。最多连补 3 次，避免空转。
	const expectedCount = typeof state?.messageCount === "number" ? state.messageCount : null;
	if (expectedCount > 0 && messages.length === 0 && emptyResyncs < 3) {
		emptyResyncs += 1;
		scheduleResync();
	} else if (messages.length > 0) {
		emptyResyncs = 0;
	}

	// 刷新/重连后没法重算速度，但缓存命中率可以从最后一条 assistant 的 usage 得到
	const latestAssistant = [...messages].reverse().find((m) => m.role === "assistant" && m.usage);
	if (latestAssistant) noteUsage(latestAssistant.usage);

	// get_messages 只含已完成的消息：正在流式渲染的那条（可能已经输出了几段）
	// 不能被这次全量重绘抹掉，否则要等下一条 delta 才重新出现，看起来像「输出丢了」。
	const liveMessage = S.live?.msg && S.live.msg.content?.length ? S.live.msg : null;

	// 用户正在上面翻历史（stickBottom=false）时，这次重绘多半是断线重连 / 回到前台：
	// 记住位置，重绘完放回原处，不要把人丢回顶部或拽回底部。
	const restoreTop = stickBottom ? null : messagesEl.scrollTop;

	beginBatchRender();
	try {
		// 很长的会话让屏外的消息跳过布局/绘制（见 styles.css 里的 .messages.dense）；
		// 要在最后滚动之前生效，否则会按旧布局滚一次再重排。
		// 阈值看「轮数」而不是原始 message 数：一个 turn 里可能有几十条
		// assistant/toolResult，但只渲染成一两个气泡；只有气泡够多时跳过布局才划算。
		// （几个巨大气泡反而会被 12rem 的估算高度坑得滚不到底。）
		const turnCount = messages.filter((message) => message.role === "user").length;
		messagesEl.classList.toggle("dense", turnCount >= 30);
		messagesEl.replaceChildren();
		denseMeasured = false;
		toolData.clear();
		toolEls.clear();
		toolSummary.clear();
		S.live = null;
		dropTurn();

		for (const message of messages) renderMessage(message);
		// 历史消息都是已完成的：过程块一律折叠，只留正文。
		// 例外：回到一个还在跑的会话（刷新 / 重连 / 接管别人的进程）时，
		// 最后那段过程就是这次 run 正在做的事，要展开并标成「处理中」——
		// 此刻 pi 多半在跑工具（快照里没有半截消息），别让用户回来只看到一坨折叠块。
		finishTurn(S.turn, { keepTail: Boolean(liveMessage) || isRunActive(state, S.snapshot) });
		revealTextlessTurns();
		// 没在跑的话，历史里那些没有 toolResult 的工具调用就是当时中断掉的：
		// 它们不能继续显示「运行中」（旧会话里被中止的 bash 卡就是这样）
		if (!liveMessage && !isRunActive(state, S.snapshot)) abortStaleTools();
		if (liveMessage) {
			startLive();
			S.live.msg = liveMessage;
			renderAssistant(liveMessage, { turn: S.live.turn, live: true, streaming: true });
		}
		if (!messages.length) showEmptyState();
		// 重连/刷新时 history 里没有正在生成的那条消息，快照把它补回来
		if (S.snapshot) applySnapshot(S.snapshot);
	} finally {
		endBatchRender();
	}

	if (restoreTop != null && !stickBottom) {
		messagesEl.scrollTop = restoreTop;
		updateJumpButton();
	}

	const firstUser = messages.find((m) => m.role === "user");
	if (firstUser && !S.sessionName) {
		const text = (typeof firstUser.content === "string" ? firstUser.content : contentToText(firstUser.content))
			.replace(/\s+/g, " ")
			.trim();
		if (text) {
			$("session-title").textContent = text.slice(0, 60);
			$("session-title").title = text.slice(0, 300);
		}
	}

	markActiveSession();
	if (statsRes.status === "fulfilled") applyStats(statsRes.value);
	// 换会话了：先把上一个会话的目标藏起来，再从新会话的分支读目标
	if (S.goalSession !== S.sessionFile) {
		S.goal = null;
		S.goalWidgetLines = null;
		S.goalSession = null;
		paintGoalBar();
	}
	loadGoalState().catch(() => {});
}

let sessionListFingerprint = null;

/** 只切换侧边栏高亮，用于列表内容没变 / 刚切完会话时 */
function markActiveSession(path = S.sessionFile) {
	for (const item of $("session-list").querySelectorAll(".session-item")) {
		item.classList.toggle("active", Boolean(path) && item.dataset.path === path);
	}
}

async function refreshSessionList() {
	const list = $("session-list");
	try {
		const payload = await fetch(withBase("/api/sessions"), { cache: "no-store" }).then((r) => r.json());
		const sessions = payload.sessions || [];
		// 内容没变就只改高亮：侧边栏没必要每 15 秒重建一遍 DOM
		const fingerprint = sessions
			.map((s) => [s.path, s.updatedAt, s.running ? 1 : 0, s.title].join("\u0000"))
			.join("\u0001");
		if (sessions.length && fingerprint === sessionListFingerprint) {
			markActiveSession();
			return;
		}
		sessionListFingerprint = fingerprint;
		list.replaceChildren();
		if (!sessions.length) {
			const empty = doc.createElement("div");
			empty.className = "session-empty";
			empty.textContent = "还没有会话";
			list.append(empty);
			return;
		}
		for (const session of sessions) {
			// 用 div + role="button"：里面还要放一个「删除」按钮，button 不能嵌套 button
			const item = doc.createElement("div");
			item.className = "session-item";
			item.dataset.path = session.path;
			item.setAttribute("role", "button");
			item.tabIndex = 0;
			if (session.path === S.sessionFile) item.classList.add("active");
			if (session.running) item.classList.add("running");
			// 单行标题会被省略号截断，完整标题放进 tooltip
			const label = session.title || "未命名会话";
			item.title = `${label}${session.running ? " · 运行中" : ""}\n${session.path}`;
			const head = doc.createElement("span");
			head.className = "session-head";
			if (session.running) {
				const dot = doc.createElement("span");
				dot.className = "session-running-dot";
				dot.setAttribute("aria-hidden", "true");
				head.append(dot);
			}
			const title = doc.createElement("span");
			title.className = "session-title";
			title.textContent = session.title || "（未命名会话）";
			head.append(title);
			const time = doc.createElement("span");
			time.className = "session-time";
			time.textContent = session.running ? "运行中" : relTime(session.updatedAt);
			if (session.running) item.setAttribute("aria-label", `${session.title}（运行中）`);

			const body = doc.createElement("span");
			body.className = "session-body";
			body.append(head, time);

			const remove = doc.createElement("button");
			remove.type = "button";
			remove.className = "session-delete";
			remove.textContent = "\u2715";
			remove.title = session.running ? "运行中的会话不能删除" : "删除会话";
			remove.setAttribute("aria-label", `删除会话：${session.title || "未命名会话"}`);
			remove.addEventListener("click", (event) => {
				event.stopPropagation();
				deleteSession(session).catch((err) => toast(err.message));
			});

			item.append(body, remove);
			item.addEventListener("click", () => {
				if (isNarrow()) setSidebar(false);
				openSession(session).catch((err) => toast(err.message));
			});
			// div 不是原生按钮：Enter / Space 手动打开会话（焦点在删除按钮时不拦）
			item.addEventListener("keydown", (event) => {
				if (event.target !== item) return;
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				if (isNarrow()) setSidebar(false);
				openSession(session).catch((err) => toast(err.message));
			});
			list.append(item);
		}
	} catch (err) {
		list.replaceChildren();
		const empty = doc.createElement("div");
		empty.className = "session-empty";
		empty.textContent = `会话列表加载失败：${err.message}`;
		list.append(empty);
	}
}

// ------------------------------------------------------------ actions

async function sendPrompt({ allowWebCommand = true } = {}) {
	const text = inputEl.value.trim();
	const attachments = pendingImages.slice();
	if (!text && !attachments.length) return;
	// /指令：Web 内置指令本地执行；其余（扩展命令 / 提示模板 / 技能）
	// 原样作为 prompt 发给 pi，由 pi 展开或交给扩展处理。
	// allowWebCommand=false：内部转发 /goal 子指令时不再回到 Web 指令处理，否则会递归。
	if (allowWebCommand && text.startsWith("/") && runWebCommand(text)) return;
	const streaming = S.streaming || S.busy;
	const images = attachments.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
	// pi rejects an empty text block on some providers, so an image-only prompt
	// goes out with a single space as its caption.
	const message = text || " ";

	appendUser({
		role: "user",
		content: [{ type: "text", text }, ...attachments.map((image) => ({ ...image, type: "image" }))],
	});
	inputEl.value = "";
	hideCommandMenu();
	clearPendingImages();
	autoGrow();
	scrollToBottom(true);
	S.awaitingEcho += 1;
	setBusy(true);
	setStatus(streaming ? "排队中…" : "发送中…");

	try {
		const params = { message };
		if (images.length) params.images = images;
		if (streaming) params.streamingBehavior = "steer";
		const data = await api("prompt", params);
		if (data?.disposition === "handled") {
			S.awaitingEcho = Math.max(0, S.awaitingEcho - 1);
			setBusy(false);
			setTimeout(() => {
				syncConversation().catch(() => {});
			}, 400);
		} else if (!streaming && data?.disposition === "started") {
			setStatus("生成中…");
		}
	} catch (err) {
		S.awaitingEcho = Math.max(0, S.awaitingEcho - 1);
		setBusy(false);
		setStatus("");
		// 发送失败：把图片放回待发送区，避免用户重选
		for (const image of attachments) pendingImages.push(image);
		renderAttachments();
		toast(err.message);
	}
}

async function abortRun() {
	try {
		await api("abort");
	} finally {
		S.streaming = false;
		setBusy(false);
	}
}

/**
 * 开一个新对话。
 *
 * 关键：当前会话正在跑 run 时**不能** abort —— pi 是一个会话一个进程，
 * 打断它就等于把任务杀了（点「新对话」只是想再开一个）。
 * 这时换一个新的 client id（新 pi 进程）开新对话，旧进程继续在后台跑，
 * 侧边栏里依旧是「运行中」，点一下就能回去。
 */
async function newChat() {
	invalidateConversationSync();
	if (S.busy || S.streaming) {
		try {
			// 静默换进程：新对话本身就是反馈，旧会话在侧边栏显示「运行中」，
			// 不需要再弹一条解释性提示。
			await switchToClient(randomClientId());
			focusInput({ caretToEnd: true });
		} catch (err) {
			toast(err.message);
		}
		return;
	}
	S.snapshot = null;
	S.live = null;
	resetStats();
	// 新对话 / 切会话：从最新（空）开始，不沿用上个会话的阅读位置
	stickBottom = true;
	try {
		const data = await api("new_session");
		if (data?.cancelled) {
			toast("扩展取消了新会话");
			return;
		}
		await syncConversation();
		await refreshSessionList();
		focusInput({ caretToEnd: true });
	} catch (err) {
		toast(err.message);
	}
}

async function switchSession(sessionPath) {
	if (sessionPath === S.sessionFile) return;
	// 从这一刻起，旧会话的同步结果全部作废（切会话命令是异步的，慢一点时
	// 后台同步可能带着旧会话的 get_messages 在之后返回）。
	invalidateConversationSync();
	// 当前会话还在跑 run：不打断它，换一个新进程去打开目标会话
	if (S.busy || S.streaming) {
		await switchToClient(randomClientId());
	} else {
		S.snapshot = null;
		S.live = null;
		resetStats();
	}
	// 切到另一个会话：直接停在最新一条（别把上一个会话的滚动位置带过来）
	stickBottom = true;
	try {
		const data = await api("switch_session", { sessionPath });
		if (data?.cancelled) {
			toast("扩展取消了会话切换");
			return;
		}
		await syncConversation();
		await refreshSessionList();
	} catch (err) {
		toast(err.message);
	}
}

/**
 * 侧边栏点击一个会话：
 * - 它正在另一个 pi 进程里跑：直接接管那个进程（不能另起一个去抢同一个会话文件）；
 * - 就是当前会话：只重新同步一下；
 * - 否则正常切换。
 */
async function openSession(session) {
	if (session.running && session.runningClient && session.runningClient !== clientId) {
		if (await adoptClient(session.runningClient)) {
			// 接管成功的提示就是界面本身（消息重新铺出来、状态变「生成中」），
			// 不再额外弹 toast —— 每次点回运行中的会话都弹一下太吵。
			return;
		}
	}
	if (session.path === S.sessionFile) {
		await syncConversation();
		return;
	}
	// 点击后立刻把高亮移过去、并给一句状态，别让长会话加载期间看着像卡住了
	markActiveSession(session.path);
	setStatus("加载会话…");
	try {
		await switchSession(session.path);
	} catch (err) {
		markActiveSession();
		throw err;
	} finally {
		if (!S.streaming && !S.busy) setStatus("");
	}
}

/**
 * 删除一个会话（先弹确认，不可恢复）。
 *
 * 当前会话要先让 pi 进程 `new_session` 离开那个文件，否则删掉之后
 * 下一次写入会把它重新建出来。服务端不会杀掉发起删除的这个 client 自己的
 * 进程（DELETE 带 client 参数），所以界面能以新会话的形式继续用。
 */
async function deleteSession(session) {
	if (session.running) {
		toast("会话正在运行，请先停止再删除");
		return;
	}
	const label = session.title || "未命名会话";
	const confirmed = await askConfirm({
		title: "删除会话",
		message: `确定删除「${label}」？会话文件会从磁盘移除，无法恢复。`,
		okText: "删除",
		danger: true,
	});
	if (!confirmed) return;

	const isCurrent = session.path === S.sessionFile;
	if (isCurrent) {
		invalidateConversationSync();
		resetStats();
		try {
			const data = await api("new_session");
			if (data?.cancelled) throw new Error("扩展取消了新会话");
		} catch (err) {
			toast(`无法离开当前会话：${err.message}`);
			return;
		}
	}

	try {
		const url = `/api/sessions?path=${encodeURIComponent(session.path)}&client=${encodeURIComponent(clientId)}`;
		const res = await fetch(withBase(url), { method: "DELETE" });
		const payload = await res.json().catch(() => ({}));
		if (!res.ok) {
			// 405 说明这个 server 还是没加删除接口的旧版（改完代码没重启）
			const hint = res.status === 405 ? "服务器版本较旧，请重启 node server.js 后再试" : payload.error || `HTTP ${res.status}`;
			throw new Error(hint);
		}
	} catch (err) {
		toast(`删除会话失败：${err.message}`);
		if (isCurrent) await syncConversation().catch(() => {});
		await refreshSessionList();
		return;
	}

	toast(`已删除会话：${label}`);
	if (isCurrent) await syncConversation().catch((err) => toast(err.message));
	await refreshSessionList();
}

async function applyModel(provider, modelId, label) {
	const model = await api("set_model", { provider, modelId });
	if (model?.id) {
		S.model = model;
	} else {
		S.model = { ...(S.model || {}), provider, id: modelId, name: label || modelId };
	}
	paintModelButton();
	setStatus(`已切换模型：${S.model?.name || label || modelId}`);
	setTimeout(() => {
		if (!S.streaming && !S.busy) setStatus("");
	}, 2500);
	refreshStats();
	return S.model;
}

// ------------------------------------------------------------ /指令

/**
 * pi 的 TUI 内置指令在 RPC 模式下不执行（见 pi 的 rpc-commands.md），
 * 所以 Web 端把常用的几个自己实现，其余扩展命令 / 提示模板 / 技能
 * 由 `get_commands` 发现后原样作为 prompt 发给 pi。
 */
const WEB_COMMANDS = [
	{ name: "new", description: "新建对话", run: () => newChat() },
	{ name: "model", description: "切换模型", argumentHint: "<provider/model>", run: (args) => runModelCommand(args) },
	{ name: "thinking", description: "设置思考强度", argumentHint: "<level>", run: (args) => runThinkingCommand(args) },
	{
		name: "goal",
		description: "查看或新建长任务目标（/goal 扩展）",
		// 不设 argumentHint：从列表选中就直接打开目标面板；手敲 `/goal ` 再出子指令菜单
		run: (args) => runGoalCommand(args),
	},
	{ name: "compact", description: "压缩上下文，减少 token 占用", argumentHint: "[说明]", run: (args) => runCompactCommand(args) },
	{ name: "settings", description: "打开设置", run: () => openSettings() },
	{ name: "stop", description: "停止当前生成", run: () => runStopCommand() },
	{ name: "help", description: "浏览全部指令", run: () => runHelpCommand() },
];

const COMMAND_SOURCE_LABELS = { extension: "扩展", prompt: "模板", skill: "技能" };

const commandMenu = { context: null, items: [], active: 0, signature: "", force: false };

/** 输入 / 或选中指令后隐藏入口按钮；清空输入后恢复 */
function syncSlashButton() {
	if (!slashBtn) return;
	slashBtn.classList.toggle("hidden", inputEl.value.startsWith("/"));
}

function setInputValue(value) {
	inputEl.value = value;
	try {
		inputEl.setSelectionRange(value.length, value.length);
	} catch {
		/* 未聚焦 / 不支持时忽略 */
	}
	autoGrow();
	paintComposerAction();
	syncSlashButton();
}

/** 模糊匹配打分：精确 > 前缀 > 子串 > 子序列；-1 表示不匹配 */
function fuzzyScore(text, query) {
	const value = String(text || "").toLowerCase();
	const q = String(query || "").toLowerCase();
	if (!q) return 0;
	if (value === q) return 1000;
	if (value.startsWith(q)) return 800 - Math.min(value.length, 80);
	const index = value.indexOf(q);
	if (index >= 0) return 600 - index * 2 - Math.min(value.length, 80);
	let at = 0;
	let score = 400;
	for (const char of q) {
		const found = value.indexOf(char, at);
		if (found < 0) return -1;
		score -= found - at;
		at = found + 1;
	}
	return score - Math.min(value.length, 80);
}

function allCommandEntries() {
	const names = new Set(WEB_COMMANDS.map((command) => command.name));
	const entries = WEB_COMMANDS.map((command) => ({ ...command, source: "web" }));
	for (const command of S.commands || []) {
		if (names.has(command.name)) continue;
		entries.push({
			name: command.name,
			description: command.description || "",
			source: command.source || "extension",
			external: true,
		});
	}
	return entries;
}

function filterCommands(query) {
	const entries = allCommandEntries();
	const q = String(query || "").trim();
	if (!q) return entries;
	return entries
		.map((entry) => ({
			entry,
			score: Math.max(fuzzyScore(entry.name, q), fuzzyScore(entry.description, q) * 0.6),
		}))
		.filter((item) => item.score >= 0)
		.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
		.map((item) => item.entry);
}

function findModel(query) {
	const q = String(query || "").trim().toLowerCase();
	if (!q) return null;
	const exact = S.models.find(
		(model) => `${model.provider}/${model.id}`.toLowerCase() === q || String(model.id).toLowerCase() === q,
	);
	if (exact) return exact;
	let best = null;
	let bestScore = -1;
	for (const model of S.models) {
		const score = Math.max(
			fuzzyScore(model.name || "", q),
			fuzzyScore(model.id, q),
			fuzzyScore(`${model.provider}/${model.id}`, q),
		);
		if (score > bestScore) {
			best = model;
			bestScore = score;
		}
	}
	return bestScore >= 0 ? best : null;
}

function filterModels(query) {
	const q = String(query || "").trim();
	if (!q) return S.models;
	return S.models
		.map((model) => ({
			model,
			score: Math.max(
				fuzzyScore(model.name || "", q),
				fuzzyScore(model.id, q),
				fuzzyScore(`${model.provider}/${model.id}`, q),
			),
		}))
		.filter((item) => item.score >= 0)
		.sort((a, b) => b.score - a.score)
		.map((item) => item.model);
}

function filterThinkingLevels(query) {
	const q = String(query || "").trim().toLowerCase();
	if (!q) return S.thinkingLevels;
	return S.thinkingLevels
		.map((level) => ({ level, score: fuzzyScore(level, q) }))
		.filter((item) => item.score >= 0)
		.sort((a, b) => b.score - a.score)
		.map((item) => item.level);
}

async function runModelCommand(args) {
	if (!args.trim()) {
		setInputValue("/model ");
		renderCommandMenu();
		focusInput({ caretToEnd: true });
		return;
	}
	if (!S.models.length) await loadModels();
	const model = findModel(args);
	if (!model) {
		toast(`没有找到模型：${args.trim()}`);
		return;
	}
	try {
		await applyModel(model.provider, model.id, model.name);
	} catch (err) {
		toast(`切换模型失败：${err.message}`);
	}
}

async function runThinkingCommand(args) {
	if (!args.trim()) {
		setInputValue("/thinking ");
		renderCommandMenu();
		focusInput({ caretToEnd: true });
		return;
	}
	const q = args.trim().toLowerCase();
	const level =
		S.thinkingLevels.find((item) => item.toLowerCase() === q) ||
		filterThinkingLevels(q)[0] ||
		null;
	if (!level) {
		toast(`没有这个思考强度：${args.trim()}（可用：${S.thinkingLevels.join(" / ")}）`);
		return;
	}
	await chooseThinkingLevel(level);
}

async function runCompactCommand(args) {
	if (S.streaming || S.busy) {
		toast("正在生成，先停止再压缩上下文");
		return;
	}
	setStatus("压缩上下文…");
	try {
		const data = await api("compact", args.trim() ? { customInstructions: args.trim() } : {});
		const before = data?.tokensBefore;
		const after = data?.estimatedTokensAfter;
		toast(before != null && after != null ? `已压缩上下文：${before} → ${after} tokens` : "已压缩上下文");
		await refreshStats();
		await syncConversation().catch(() => {});
	} catch (err) {
		toast(`压缩失败：${err.message}`);
	} finally {
		if (!S.streaming && !S.busy) setStatus("");
	}
}

function runStopCommand() {
	if (!S.streaming && !S.busy) {
		toast("当前没有正在生成的回复");
		return;
	}
	abortRun().catch((err) => toast(err.message));
}

function runHelpCommand() {
	setInputValue("/");
	renderCommandMenu();
	focusInput({ caretToEnd: true });
	setStatus("选择指令：↑↓ 选择，Enter 补全，Esc 关闭");
	setTimeout(() => {
		if (!S.streaming && !S.busy) setStatus("");
	}, 3000);
}

/** Web 内置指令：返回 true 表示已处理，不再作为 prompt 发给 pi */
function runWebCommand(text) {
	if (text.includes("\n")) return false;
	const match = /^\/([^\s]+)(?:[ \t]+([\s\S]*))?$/.exec(text);
	if (!match) return false;
	const command = WEB_COMMANDS.find((item) => item.name === match[1]);
	if (!command) return false;
	const args = (match[2] || "").trim();
	// 只清空文字，待发送图片保留（用户可能只是先执行一个指令）
	setInputValue("");
	hideCommandMenu();
	Promise.resolve()
		.then(() => command.run(args))
		.catch((err) => toast(`指令 /${command.name} 失败：${err.message}`));
	return true;
}

function currentCommandContext() {
	const value = inputEl.value;
	if (!value.startsWith("/") || value.includes("\n")) return null;
	// 只在光标位于末尾时补全：编辑已输入的参数时不要弹一个会改掉后半段的菜单
	const start = inputEl.selectionStart ?? value.length;
	const end = inputEl.selectionEnd ?? value.length;
	if (start !== value.length || end !== value.length) return null;
	const match = /^\/([^\s]*)(?:[ \t]+([\s\S]*))?$/.exec(value);
	if (!match) return null;
	if (match[2] === undefined) return { mode: "command", query: match[1] };
	return { mode: "argument", name: match[1], query: match[2] };
}

function buildCommandMenuItems(context) {
	if (context.mode === "command") {
		return filterCommands(context.query).map((command) => ({ kind: "command", command }));
	}
	if (context.name === "model") {
		return filterModels(context.query).map((model) => ({ kind: "model", model }));
	}
	if (context.name === "thinking") {
		return filterThinkingLevels(context.query).map((level) => ({ kind: "thinking", level }));
	}
	if (context.name === "goal") {
		return filterGoalSubcommands(context.query).map((subcommand) => ({ kind: "goal-sub", subcommand }));
	}
	return [];
}

function menuItemValue(item) {
	if (item.kind === "command") {
		return `/${item.command.name}${item.command.argumentHint ? " " : ""}`;
	}
	if (item.kind === "model") {
		return `/model ${item.model.provider}/${item.model.id}`;
	}
	if (item.kind === "goal-sub") {
		return `/goal ${item.subcommand.name}${item.subcommand.insertOnly ? " " : ""}`;
	}
	return `/thinking ${item.level}`;
}

function menuItemKey(item) {
	return menuItemValue(item).trim();
}

function menuItemName(item) {
	if (item.kind === "command") return `/${item.command.name}`;
	if (item.kind === "model") return item.model.name || item.model.id;
	if (item.kind === "goal-sub") return `/goal ${item.subcommand.name}`;
	return item.level;
}

function menuItemDescription(item) {
	if (item.kind === "command") return item.command.description || "";
	if (item.kind === "model") return `${item.model.provider}/${item.model.id}`;
	if (item.kind === "goal-sub") return item.subcommand.description;
	return "思考强度";
}

function menuItemSource(item) {
	if (item.kind === "command") {
		return item.command.source === "web" ? "内置" : COMMAND_SOURCE_LABELS[item.command.source] || "";
	}
	if (item.kind === "model") return "模型";
	if (item.kind === "goal-sub") return "目标";
	return "";
}

function paintCommandMenuActive() {
	const rows = [...commandMenuEl.children];
	rows.forEach((row, index) => {
		const active = index === commandMenu.active;
		row.classList.toggle("active", active);
		row.setAttribute("aria-selected", String(active));
	});
	const active = rows[commandMenu.active];
	if (!active) return;
	inputEl.setAttribute("aria-activedescendant", active.id);
	try {
		active.scrollIntoView?.({ block: "nearest" });
	} catch {
		/* jsdom / 旧浏览器没有 scrollIntoView */
	}
}

function hideCommandMenu() {
	commandMenuEl.classList.add("hidden");
	commandMenuEl.replaceChildren();
	commandMenu.context = null;
	commandMenu.items = [];
	commandMenu.active = 0;
	commandMenu.signature = "";
	commandMenu.force = false;
	inputEl.setAttribute("aria-expanded", "false");
	inputEl.removeAttribute("aria-activedescendant");
	syncSlashButton();
}

/** 附件按钮旁边的 / 按钮：带上草稿展示完整指令列表，不吞掉已输入的文字 */
function openSlashMenu() {
	commandMenu.force = true;
	renderCommandMenu();
	focusInput({ caretToEnd: true });
}

function renderCommandMenu() {
	// force：按钮打开列表时，不管输入框当前是什么都列出全部指令；
	// 选中后会正常写回输入框。
	const context = commandMenu.force ? { mode: "command", query: "" } : currentCommandContext();
	if (!context) return hideCommandMenu();
	const items = buildCommandMenuItems(context);
	if (!items.length) return hideCommandMenu();

	const signature = items.map(menuItemKey).join("\n");
	if (signature !== commandMenu.signature) commandMenu.active = 0;
	commandMenu.context = context;
	commandMenu.items = items;
	commandMenu.signature = signature;

	const fragment = doc.createDocumentFragment();
	items.forEach((item, index) => {
		const row = doc.createElement("div");
		row.className = "command-item";
		row.id = `command-option-${index}`;
		row.setAttribute("role", "option");
		row.setAttribute("aria-selected", "false");

		const name = doc.createElement("span");
		name.className = "command-name";
		name.textContent = menuItemName(item);

		const description = doc.createElement("span");
		description.className = "command-desc";
		description.textContent = menuItemDescription(item);

		const source = doc.createElement("span");
		source.className = "command-source";
		source.textContent = menuItemSource(item);

		row.append(name, description, source);
		let press = null;
		// 鼠标按下时不要让焦点从输入框离开（手机上也会收到兼容 mousedown，
		// 但不会阻止触摸滚动）。
		row.addEventListener("mousedown", (event) => event.preventDefault());
		row.addEventListener("pointerdown", (event) => {
			press = { x: event.clientX, y: event.clientY, moved: false, pointerId: event.pointerId };
		});
		row.addEventListener("pointermove", (event) => {
			if (press && press.pointerId === event.pointerId) {
				// 手指在菜单上滑动是在滚动，不要把手势当成点击
				if (Math.abs(event.clientX - press.x) > 8 || Math.abs(event.clientY - press.y) > 8) {
					press.moved = true;
				}
			}
			if (event.pointerType !== "mouse") return;
			if (commandMenu.active === index) return;
			commandMenu.active = index;
			paintCommandMenuActive();
		});
		row.addEventListener("pointercancel", () => {
			if (press) press.moved = true;
		});
		row.addEventListener("click", () => {
			const moved = press?.moved;
			press = null;
			if (moved) return;
			acceptCommandMenuItem(item, true);
		});
		fragment.append(row);
	});

	commandMenuEl.replaceChildren(fragment);
	commandMenuEl.classList.remove("hidden");
	inputEl.setAttribute("aria-expanded", "true");
	paintCommandMenuActive();
	syncSlashButton();
}

function acceptCommandMenuItem(item, execute) {
	if (!item) return;
	setInputValue(menuItemValue(item));
	// 目标 import 还需要一个路径：只补全，不直接执行
	if (item.kind === "goal-sub" && item.subcommand.insertOnly) {
		hideCommandMenu();
		focusInput({ caretToEnd: true });
		return;
	}
	// 需要参数的指令：补全后继续展示参数候选（/model、/thinking、/goal）
	if (item.kind === "command" && item.command.argumentHint) {
		renderCommandMenu();
		// 触屏点选后可能刚丢过焦点：把键盘/光标要回来
		focusInput({ caretToEnd: true });
		return;
	}
	hideCommandMenu();
	if (execute) sendPrompt();
}

/** Enter / 点击发送键：菜单开着时先采纳当前高亮项 */
function acceptHighlightedCommand() {
	const item = commandMenu.items[commandMenu.active];
	if (!item) return false;
	const context = commandMenu.context;
	const exact =
		context?.mode === "command" &&
		item.kind === "command" &&
		context.query.toLowerCase() === item.command.name.toLowerCase();
	// 参数候选（模型 / 思考强度）回车就直接执行；指令本身只有精确输入时才执行
	acceptCommandMenuItem(item, context?.mode === "argument" || exact);
	return true;
}

function handleCommandMenuKeydown(event) {
	// 输入法选词时的方向键 / 回车属于 IME，不要拿去操作菜单
	if (event.isComposing) return false;
	if (commandMenuEl.classList.contains("hidden") || !commandMenu.items.length) return false;
	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		const delta = event.key === "ArrowDown" ? 1 : -1;
		commandMenu.active = (commandMenu.active + delta + commandMenu.items.length) % commandMenu.items.length;
		paintCommandMenuActive();
		return true;
	}
	if (event.key === "Tab" && !event.shiftKey) {
		event.preventDefault();
		acceptCommandMenuItem(commandMenu.items[commandMenu.active], false);
		return true;
	}
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
		event.preventDefault();
		acceptHighlightedCommand();
		return true;
	}
	if (event.key === "Escape") {
		event.preventDefault();
		hideCommandMenu();
		return true;
	}
	return false;
}

// ------------------------------------------------------------ composer / UI

/**
 * 把焦点放进输入框，并且确保光标真的在里面。
 *
 * 手机上「点了输入框，键盘弹出来了，但没有闪烁的光标、也打不进字」有两种原因：
 *   1. 点的是输入框周围的空白（padding），浏览器不会自己聚焦，得这里补；
 *   2. 布局正在变（软键盘 / 全屏动画）时 focus() 可能只拿到了「键盘」，
 *      光标和输入法的连接并没真的建立。
 * 所以：先同步 focus（比等 click 早一步），必要时补光标位置，下一帧再确认一次，
 * 被别的东西抢走了就再抢回来。wantInputFocus 保证只在用户确实想输入时才补。
 */
let wantInputFocus = false;

function verifyInputFocus() {
	nextFrame(() => {
		if (!wantInputFocus || doc.activeElement === inputEl) return;
		inputEl.focus({ preventScroll: true });
	});
}

function focusInput({ caretToEnd = false } = {}) {
	if (!inputEl) return;
	wantInputFocus = true;
	const hadFocus = doc.activeElement === inputEl;
	if (!hadFocus) inputEl.focus({ preventScroll: true });
	if (doc.activeElement !== inputEl) return;
	if (!hadFocus && caretToEnd) {
		// 点空白处不会有原生的光标定位，默认放到末尾，行为最接近「接着写」
		const end = inputEl.value.length;
		try {
			inputEl.setSelectionRange(end, end);
		} catch {
			/* 没聚焦 / 不支持时会抛，忽略 */
		}
	}
	verifyInputFocus();
}

/**
 * 对话框右侧只保留一个按钮，含义随「是否在生成」和「有没有可发送内容」变化：
 * - 生成中 + 空输入 → 停止生成
 * - 生成中 + 有内容 → 排队发送（并入当前这一轮）
 * - 空闲 + 有内容 → 发送
 * - 空闲 + 空输入 → 发送（禁用，保留位置，避免输入时按钮闪现造成布局抖动）
 */
function paintComposerAction() {
	const hasContent = inputEl.value.trim().length > 0 || pendingImages.length > 0;
	const streaming = S.streaming || S.busy;
	const mode = streaming && !hasContent ? "stop" : "send";
	const label = mode === "stop" ? "停止生成" : streaming ? "排队发送" : "发送";
	composerActionMode = mode;
	composerAction.classList.toggle("stop", mode === "stop");
	sendIcon.classList.toggle("hidden", mode === "stop");
	stopIcon.classList.toggle("hidden", mode !== "stop");
	composerAction.disabled = mode === "send" && !hasContent;
	composerAction.setAttribute("aria-label", label);
	composerAction.title = label;
}

function autoGrow() {
	inputEl.style.height = "auto";
	// 上限跟着 DPI 缩放走（CSS 里换算成 rem 的 max-height）
	let limit = 220 * (settings.scale || 1);
	try {
		const max = Number.parseFloat(window.getComputedStyle(inputEl).maxHeight);
		if (Number.isFinite(max) && max > 0) limit = max;
	} catch {
		/* 拿不到计算样式时退回按缩放比例估算 */
	}
	inputEl.style.height = `${Math.min(inputEl.scrollHeight, limit)}px`;
}

function boot() {
	applySettings();
	// 旧版 { fontSize } 迁移成 scale 后立刻落盘，免得每次加载都重新换算
	if (settingsNeedPersist) {
		saveSettings();
		settingsNeedPersist = false;
	}
	watchViewport();
	watchToastOffset();

	$("composer").addEventListener("submit", (event) => {
		event.preventDefault();
		// 同一个按钮两种行为：生成中且没输入时就是「停止」，否则发送（含排队）
		if (composerActionMode === "stop") {
			abortRun().catch((err) => toast(err.message));
			return;
		}
		// 指令菜单开着时，发送键先把高亮项补全（精确输入时才直接执行）
		if (acceptHighlightedCommand()) return;
		sendPrompt();
	});

	inputEl.addEventListener("keydown", (event) => {
		if (handleCommandMenuKeydown(event)) return;
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			sendPrompt();
		}
	});
	inputEl.addEventListener("input", () => {
		autoGrow();
		paintComposerAction();
		// 手动输入 / 编辑时退出「按钮打开的完整列表」模式
		commandMenu.force = false;
		if (inputEl.value.startsWith("/")) {
			// 启动时没拉到指令也没关系：先展示内置指令，拉到了再重绘
			loadCommands();
			renderCommandMenu();
		} else {
			hideCommandMenu();
		}
	});

	// 手机上点击输入框周围的空白（padding / 行间距）也想直接开始输入，
	// 增加可靠的点按区域，避免「点了没反应」的错觉。
	// 用 pointerdown 而不是等到 click：早一步把光标放好，别让软键盘 / 全屏的
	// 布局动画跟这次点击抢（那正是「键盘弹了、光标没有、打不了字」的来源）。
	const composerControl = (target) =>
		!!target && typeof target.closest === "function" &&
		!!target.closest("button, input, textarea, a, .attachment");

	composerEl.addEventListener("pointerdown", (event) => {
		if (event.button > 0) return;
		if (composerControl(event.target)) return;
		focusInput({ caretToEnd: true });
	});
	composerEl.addEventListener("click", (event) => {
		if (composerControl(event.target)) return;
		focusInput({ caretToEnd: true });
	});

	// 点输入框本身走浏览器原生聚焦，这里只做“下一帧确认还在”：
	// 万一被别的控件 / 布局动画抢走，就抢回来，不让键盘白弹着。
	inputEl.addEventListener("focus", () => {
		wantInputFocus = true;
		verifyInputFocus();
	});
	// 用户去点别的地方（或者去开设置里的输入控件）就别再抢焦点
	doc.addEventListener(
		"pointerdown",
		(event) => {
			if (composerEl.contains(event.target)) return;
			wantInputFocus = false;
			hideCommandMenu();
		},
		true,
	);
	doc.addEventListener("focusin", (event) => {
		if (event.target !== inputEl && isEditable(event.target)) wantInputFocus = false;
	});

	// ---- 图片：按钮选择 / 粘贴 / 拖拽 ----
	const fileInput = $("file-input");
	$("attach").addEventListener("click", () => fileInput.click());
	// 附件按钮旁边的 /：打开完整指令列表（输入、草稿都保留）
	slashBtn?.addEventListener("click", openSlashMenu);
	fileInput.addEventListener("change", () => {
		addPendingImages([...fileInput.files]);
		fileInput.value = "";
	});

	inputEl.addEventListener("paste", (event) => {
		const data = event.clipboardData;
		if (!data) return;
		const files = imageFilesFrom(data.files?.length ? data.files : data.items);
		if (!files.length) return;
		event.preventDefault();
		addPendingImages(files);
	});

	const dragHasFiles = (event) => [...(event.dataTransfer?.types || [])].includes("Files");
	doc.addEventListener("dragover", (event) => {
		if (!dragHasFiles(event)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
		composerEl.classList.add("dragging");
	});
	doc.addEventListener("dragleave", (event) => {
		if (event.relatedTarget) return;
		composerEl.classList.remove("dragging");
	});
	doc.addEventListener("drop", (event) => {
		if (!dragHasFiles(event)) return;
		event.preventDefault();
		composerEl.classList.remove("dragging");
		addPendingImages([...(event.dataTransfer?.files || [])]);
	});

	const lightbox = $("lightbox");
	lightbox.addEventListener("click", closeLightbox);
	doc.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !lightbox.classList.contains("hidden")) closeLightbox();
	});

	// ---- 全屏 ----
	// 只保留按钮手动切换，不自动进入；不支持的浏览器（如 iPhone Safari 对普通元素）不显示按钮
	if (fullscreenSupported()) {
		$("toggle-fullscreen").classList.remove("hidden");
		syncFullscreenButton();
		doc.addEventListener("fullscreenchange", syncFullscreenButton);
		doc.addEventListener("webkitfullscreenchange", syncFullscreenButton);
		$("toggle-fullscreen").addEventListener("click", () => toggleFullscreen());
	}

	$("open-settings").addEventListener("click", openSettings);
	$("settings-close").addEventListener("click", closeSettings);
	$("settings-modal").addEventListener("click", (event) => {
		// 点遮罩关闭，点卡片内部不关
		if (event.target === $("settings-modal")) closeSettings();
	});
	$("scale-slider").addEventListener("input", (event) => setScale(event.target.value));
	$("scale-reset").addEventListener("click", () => setScale(SCALE_DEFAULT));
	$("deepseek-key-save").addEventListener("click", onSaveProviderKey);
	$("deepseek-key-clear").addEventListener("click", onClearProviderKey);
	// 输入框里回车 = 保存（别把 key 留在框里忘了点）
	$("deepseek-key").addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			onSaveProviderKey();
		}
	});

	// ---- 确认弹窗（删除会话等） ----
	$("confirm-ok").addEventListener("click", () => finishConfirm(true));
	$("confirm-cancel").addEventListener("click", () => finishConfirm(false));
	$("confirm-close").addEventListener("click", () => finishConfirm(false));
	$("confirm-modal").addEventListener("click", (event) => {
		if (event.target === $("confirm-modal")) finishConfirm(false);
	});

	// ---- 目标面板（/goal） ----
	$("goal-close").addEventListener("click", () => closeGoalModal());
	$("goal-modal").addEventListener("click", (event) => {
		if (event.target === $("goal-modal")) closeGoalModal();
	});
	doc.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || !goalModalOpen()) return;
		event.preventDefault();
		closeGoalModal();
	});

	// ---- 扩展对话（select / confirm / input / editor） ----
	$("ui-ok").addEventListener("click", submitUiDialog);
	$("ui-cancel").addEventListener("click", cancelUiDialog);
	$("ui-close").addEventListener("click", cancelUiDialog);
	$("ui-modal").addEventListener("click", (event) => {
		if (event.target === $("ui-modal")) cancelUiDialog();
	});
	$("ui-input").addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.isComposing) {
			event.preventDefault();
			submitUiDialog();
		}
	});
	$("ui-editor").addEventListener("keydown", (event) => {
		// 多行编辑器里 Enter 要换行，Ctrl / Cmd + Enter 才是提交
		if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			submitUiDialog();
		}
	});
	// 选项列表：↑↓ / Home / End 移动，数字键直接选第 n 项
	$("ui-options").addEventListener("keydown", (event) => {
		const options = [...$("ui-options").querySelectorAll(".ui-option")];
		if (options.length === 0) return;
		const index = options.indexOf(doc.activeElement);
		let next = index;
		if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % options.length;
		else if (event.key === "ArrowUp") next = index <= 0 ? options.length - 1 : index - 1;
		else if (event.key === "Home") next = 0;
		else if (event.key === "End") next = options.length - 1;
		else if (/^[1-9]$/.test(event.key) && Number(event.key) <= options.length) {
			event.preventDefault();
			options[Number(event.key) - 1].click();
			return;
		} else return;
		event.preventDefault();
		options[next]?.focus();
	});
	doc.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || !uiDialogCurrent) return;
		event.preventDefault();
		event.stopPropagation();
		cancelUiDialog();
	}, true);
	doc.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		if ($("confirm-modal").classList.contains("hidden")) return;
		event.preventDefault();
		finishConfirm(false);
	});
	doc.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !$("settings-modal").classList.contains("hidden")) {
			event.preventDefault();
			closeSettings();
		}
	});

	$("new-chat").addEventListener("click", () => {
		if (isNarrow()) setSidebar(false);
		newChat();
	});
	$("toggle-sidebar").addEventListener("click", toggleSidebar);
	$("sidebar-backdrop").addEventListener("click", () => setSidebar(false));
	let lastNarrow = isNarrow();
	doc.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && sidebarIsOpen() && isNarrow() && !doc.querySelector(".tool.open")) {
			// 先关闭侧边栏；已展开的工具卡由它们自己的 Esc 行为处理
			setSidebar(false);
		}
	});
	window.addEventListener("resize", () => {
		// 跨过断点时重置为合理默认：宽屏展开、窄屏收起
		const narrow = isNarrow();
		if (narrow === lastNarrow) return;
		lastNarrow = narrow;
		setSidebar(!narrow);
	});
	setSidebar(!isNarrow());
	lastNarrow = isNarrow();

	// ---- 模型选择器 / 思考强度 ----
	modelBtn.addEventListener("click", () => {
		if (modelMenuEl.classList.contains("hidden")) openModelMenu();
		else closeModelMenu({ focus: true });
	});
	modelSearchEl.addEventListener("input", () => {
		modelMenu.query = modelSearchEl.value;
		modelMenu.active = 0;
		paintModelMenu();
	});
	modelSearchEl.addEventListener("keydown", (event) => {
		if (event.isComposing) return;
		if (event.key === "Tab") return closeModelMenu();
		const count = modelMenu.models.length;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (!count) return;
			event.preventDefault();
			const delta = event.key === "ArrowDown" ? 1 : -1;
			modelMenu.active = (modelMenu.active + delta + count) % count;
			paintModelMenuActive();
			return;
		}
		if (event.key === "Home" || event.key === "End") {
			if (!count) return;
			event.preventDefault();
			modelMenu.active = event.key === "Home" ? 0 : count - 1;
			paintModelMenuActive();
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			chooseModel(modelMenu.models[modelMenu.active]);
		}
	});
	// 点菜单外面关闭（点在按钮上不算，交给按钮自己 toggle）
	doc.addEventListener(
		"pointerdown",
		(event) => {
			if (modelMenuEl.classList.contains("hidden")) return;
			if (modelPickerEl.contains(event.target)) return;
			closeModelMenu();
		},
		true,
	);
	doc.addEventListener(
		"keydown",
		(event) => {
			if (event.key !== "Escape" || modelMenuEl.classList.contains("hidden")) return;
			event.preventDefault();
			closeModelMenu({ focus: true });
		},
		true,
	);

	// 思考强度滑块：拖动时只预览，松手才提交；默认收起，不占顶栏空间
	$("thinking-toggle").addEventListener("click", () => {
		S.thinkingExpanded = !S.thinkingExpanded;
		paintThinkingControls();
	});
	$("thinking-slider").addEventListener("input", (event) => previewThinking(Number(event.target.value)));
	$("thinking-slider").addEventListener("change", (event) => {
		chooseThinkingLevel(thinkingLevels()[Number(event.target.value)]);
	});

	jumpBtn.addEventListener("click", () => {
		stickBottom = true;
		scrollToBottom(true);
	});
	messagesEl.addEventListener("scroll", () => {
		// 钉底部的过程中滚动是我们自己触发的，别把 stick 标记写坏
		if (!pinning) stickBottom = nearBottom();
		updateJumpButton();
	});
	// 滚轮 / 手指滑动 / 拖滚动条是明确的「我要看上面」：别再用 pinToBottom 拽回来
	for (const type of ["wheel", "touchmove"]) {
		messagesEl.addEventListener(type, cancelPin, { passive: true });
	}
	messagesEl.addEventListener("pointerdown", (event) => {
		if (event.target === messagesEl) cancelPin();
	});

	messagesEl.addEventListener("click", async (event) => {
		const button = event.target.closest("[data-copy]");
		if (!button) return;
		const code = button.closest(".codeblock")?.querySelector("code");
		const text = code?.textContent ?? "";
		try {
			await navigator.clipboard.writeText(text);
			button.textContent = "已复制";
		} catch {
			const area = doc.createElement("textarea");
			area.value = text;
			doc.body.append(area);
			area.select();
			doc.execCommand("copy");
			area.remove();
			// 临时 textarea 会把焦点从输入框抢走（键盘直接收起来）：抢回来
			if (wantInputFocus) focusInput();
			button.textContent = "已复制";
		}
		setTimeout(() => {
			button.textContent = "Copy";
		}, 1600);
	});

	(async () => {
		try {
			// 先决定接哪个 pi 进程，再建立事件流：关掉页面后重新打开时
			// 这一步会找回上次那个还在跑 run 的进程。
			clientId = await resolveClientId();
			connectEvents();
			startLinkWatchdog();
			// 信息/模型列表/会话内容互不依赖：并行拉，页面不用串着等
			const infoPromise = fetch(withBase("/api/info"))
				.then((r) => r.json())
				.catch(() => null);
			const modelsPromise = loadModels();
			// 指令发现不阻塞首屏：用户敲 / 时再重绘一次
			loadCommands({ force: true });
			const syncPromise = syncConversation();
			const info = await infoPromise;
			if (info) {
				$("cwd-label").textContent = info.cwd;
				$("cwd-label").title = info.cwd;
				$("cwd-label").dir = "ltr";
			}
			await syncPromise;
			await modelsPromise;
			await refreshSessionList();
			// 侧边栏开着时才轮询：其它标签页/窗口里的 run 开始时这里也要能亮「运行中」
			// （?.unref 只在 Node 的测试环境生效，浏览器里 setInterval 返回数字）
			setInterval(() => {
				if (doc.visibilityState === "hidden" || !sidebarEl.classList.contains("open")) return;
				refreshSessionList().catch(() => {});
			}, 15000).unref?.();
		} catch (err) {
			const box = doc.createElement("div");
			box.className = "error-box";
			box.textContent = `无法连接 pi：${err.message}。请确认服务器已启动、pi 已安装并配置好模型。`;
			messagesEl.replaceChildren(box);
		}
	})();

	paintComposerAction();
	syncSlashButton();
	// 手机上不自动聚焦：无手势的 focus() 只会把 activeElement 挪到输入框上，
	// 输入法并没有真的连上；之后用户点它时浏览器认为「已经聚焦」，容易变成
	// 「键盘弹出来了，但没有光标、打不了字」。留给第一次点按去做原生聚焦。
	if (!isTouchDevice()) focusInput();
}

boot();
