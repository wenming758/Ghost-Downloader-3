"use strict";

const $ = id => document.getElementById(id);
const $$ = selector => Array.from(document.querySelectorAll(selector));
const ACTIVE_STATUSES = new Set(["running", "waiting", "paused"]);
const STATUS_NAMES = {
  waiting: "等待中", running: "下载中", paused: "已暂停", completed: "已完成",
  failed: "失败", error: "错误", seeding: "做种中", checking: "校验中",
};
const PACK_NAMES = {
  http: "HTTP 下载", https: "HTTP 下载", base: "通用下载", bittorrent: "BitTorrent",
  bili: "哔哩哔哩", bilibili: "哔哩哔哩", m3u8: "M3U8 / DASH", yt_dlp: "视频平台",
  youtube: "视频平台", arxiv: "arXiv", jack_yao: "资源下载", ftp: "FTP",
  ed2k: "ED2K", ffmpeg: "FFmpeg", zip: "压缩文件", github: "GitHub",
  huggingface: "Hugging Face", wrapped_link: "链接解析", fnos_web: "飞牛 Web",
};
const PAGE_INFO = {
  tasks: ["下载任务", "每一份期待，都稳稳下载"],
  new: ["新建任务", "解析链接，调整选项，然后开始下载"],
  runtimes: ["运行时", "保持下载组件健康运行"],
  updates: ["检测更新", "分别检查核心与飞牛程序版本"],
  settings: ["设置", "让 Ghost 按你的方式工作"],
};

const app = {
  state: { tasks: [], deletedTasks: [], roots: [], categories: [], packs: [], updates: {}, plan: {}, currentSpeed: 0 },
  page: "tasks",
  taskFilter: "all",
  sortKey: "createdAt",
  sortAsc: false,
  selectedTasks: new Set(),
  stateLoading: false,
  stateLoaded: false,
  stateError: "",
  stateTick: 0,
  detailId: "",
  detail: null,
  detailLoading: false,
  detailSelectionDirty: false,
  draft: { items: [], canConfirm: false, pending: false },
  draftDebounce: 0,
  draftPosting: false,
  draftPostAgain: false,
  draftWaiters: [],
  draftLoading: false,
  draftEditing: false,
  configItems: [],
  configLoaded: false,
  configLoading: null,
  configDirty: new Set(),
  runtimes: [],
  runtimesLoaded: false,
  runtimesLoading: false,
  runtimesError: "",
  folder: null,
  batchUrls: [],
  editor: null,
  confirmRequest: null,
  loadingCount: 0,
};

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}
function clamp(value, min, max) { return Math.min(max, Math.max(min, Number(value) || 0)); }
function fmtBytes(value) {
  let number = Math.max(0, Number(value) || 0);
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let index = 0;
  while (number >= 1024 && index < units.length - 1) { number /= 1024; index += 1; }
  const digits = index === 0 ? 0 : number >= 100 ? 0 : number >= 10 ? 1 : 2;
  return `${number.toFixed(digits)} ${units[index]}`;
}
function fmtSpeed(value) { return `${fmtBytes(value)}/s`; }
function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (!total) return "—";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  if (minutes) return `${minutes} 分 ${secs} 秒`;
  return `${secs} 秒`;
}
function fmtClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}
function fmtNumber(value) { return new Intl.NumberFormat("zh-CN").format(Number(value) || 0); }
function fmtDate(value) {
  if (!value) return "—";
  let date;
  if (typeof value === "number" || /^\d+(\.\d+)?$/.test(String(value))) {
    const number = Number(value);
    date = new Date(number < 100000000000 ? number * 1000 : number);
  } else date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false });
}
function timeValue(value) {
  if (!value) return 0;
  if (typeof value === "number") return value;
  if (/^\d+(\.\d+)?$/.test(String(value))) return Number(value);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed / 1000;
}
function versionText(value) {
  const text = String(value || "").trim();
  if (!text) return "待检测";
  return /^v/i.test(text) ? text : `v${text}`;
}
function packName(id) {
  const key = String(id || "base");
  return PACK_NAMES[key] || PACK_NAMES[key.toLowerCase()] || key.replace(/_/g, " ") || "通用下载";
}
function statusName(status) { return STATUS_NAMES[status] || String(status || "未知"); }
function statusClass(status) { return Object.hasOwn(STATUS_NAMES, status) ? `status-${status}` : "status-unknown"; }
function isActive(task) { return ACTIVE_STATUSES.has(task.status); }
function normalizeKey(value) { return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
function jsonText(value) { return JSON.stringify(value ?? null, null, 2); }
function lines(value) { return String(value || "").split(/\r?\n/).map(item => item.trim()).filter(Boolean); }
function unique(values) { return Array.from(new Set(values)); }
function openDialog(id) {
  const dialog = $(id);
  if (!dialog.open) {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }
}
function closeDialog(id) {
  const dialog = $(id);
  if (!dialog.open) return;
  if (typeof dialog.close === "function") dialog.close();
  else dialog.removeAttribute("open");
}
function setLoading(delta) {
  app.loadingCount = Math.max(0, app.loadingCount + delta);
  $("loadingBar").classList.toggle("active", app.loadingCount > 0);
}
async function api(path, options = {}) {
  const request = { method: options.method || "GET", credentials: "same-origin", cache: "no-store" };
  if (options.body !== undefined) {
    request.headers = { "Content-Type": "application/json" };
    request.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  const response = await fetch(path, request);
  const text = await response.text();
  let data = {};
  if (text) {
    try { data = JSON.parse(text); }
    catch { data = { error: text.slice(0, 500) }; }
  }
  if (!response.ok) throw new Error(data.error || `请求失败（HTTP ${response.status}）`);
  return data;
}
function toast(message, type = "info", duration = 3600) {
  const region = $("toastRegion");
  while (region.children.length >= 4) region.firstElementChild.remove();
  const item = document.createElement("div");
  item.className = `toast ${type === "error" ? "error" : type === "success" ? "success" : ""}`;
  item.textContent = String(message || "操作完成");
  item.setAttribute("role", type === "error" ? "alert" : "status");
  region.appendChild(item);
  const remove = () => {
    if (!item.isConnected) return;
    item.classList.add("leaving");
    setTimeout(() => item.remove(), 220);
  };
  item.addEventListener("click", remove);
  setTimeout(remove, type === "error" ? Math.max(duration, 6000) : duration);
}
async function guard(button, work, successMessage = "") {
  if (button && (button.disabled || button.dataset.busy === "1")) return undefined;
  const originallyDisabled = button ? button.disabled : false;
  if (button) { button.dataset.busy = "1"; button.disabled = true; button.setAttribute("aria-busy", "true"); }
  setLoading(1);
  try {
    const result = await work();
    if (successMessage) toast(successMessage, "success");
    return result;
  } catch (error) {
    toast(error.message || String(error), "error");
    return undefined;
  } finally {
    setLoading(-1);
    if (button && button.isConnected) {
      button.disabled = originallyDisabled;
      button.removeAttribute("aria-busy");
      delete button.dataset.busy;
    }
  }
}
function askConfirm({ title = "请确认", message, confirmText = "确认", danger = false, checkbox = "" }) {
  if (app.confirmRequest) app.confirmRequest.resolve({ ok: false, checked: false });
  $("confirmTitle").textContent = title;
  $("confirmMessage").textContent = message;
  $("confirmOkBtn").textContent = confirmText;
  $("confirmOkBtn").className = `btn ${danger ? "danger" : "primary"}`;
  $("confirmIcon").textContent = danger ? "!" : "?";
  const extra = $("confirmExtra");
  extra.replaceChildren();
  if (checkbox) {
    const label = document.createElement("label");
    label.className = "confirm-check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.id = "confirmCheckbox";
    const text = document.createElement("span");
    text.textContent = checkbox;
    label.append(input, text);
    extra.appendChild(label);
  }
  openDialog("confirmDialog");
  return new Promise(resolve => { app.confirmRequest = { resolve }; });
}
function settleConfirm(ok) {
  if (!app.confirmRequest) return;
  const checked = Boolean($("confirmCheckbox")?.checked);
  const request = app.confirmRequest;
  app.confirmRequest = null;
  request.resolve({ ok, checked });
}

async function refreshState(silent = true) {
  if (app.stateLoading) return;
  app.stateLoading = true;
  if (!silent) setLoading(1);
  try {
    const data = await api("/api/state");
    app.state = { ...app.state, ...data };
    app.state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
    app.state.deletedTasks = Array.isArray(data.deletedTasks) ? data.deletedTasks : [];
    app.state.categories = Array.isArray(data.categories) ? data.categories : [];
    app.state.packs = Array.isArray(data.packs) ? data.packs : [];
    app.stateLoaded = true;
    app.stateError = "";
    const existing = new Set(app.state.tasks.map(task => String(task.id)));
    app.selectedTasks.forEach(id => { if (!existing.has(id)) app.selectedTasks.delete(id); });
    renderHeader();
    renderTasks();
    if (app.page === "updates") renderUpdates();
    if (app.page === "settings") renderCategories();
    maybePromptStartupUpdate();
    app.stateTick += 1;
    if (app.detailId && app.stateTick % 2 === 0 && !app.detailLoading && !$("editDialog").open) loadTaskDetail(app.detailId, true);
    if (app.page === "runtimes" && app.runtimes.some(item => item.installing)) loadRuntimes(true);
  } catch (error) {
    app.stateError = error.message;
    renderHeader();
    if (!app.stateLoaded) renderLoadError("taskList", error.message, "refresh-state");
  } finally {
    app.stateLoading = false;
    if (!silent) setLoading(-1);
  }
}
const DAILY_GREETINGS = [
  [
    ["🌙", "夜深了，愿你带着好梦轻轻入眠"], ["⭐", "晚安，把星星和好梦都留给你"], ["🐻", "辛苦一天了，抱抱认真生活的自己"], ["🛌", "夜深啦，让疲惫停在今天，好梦相伴"], ["💤", "晚安，愿每一个心愿都在梦里发芽"],
    ["🌌", "星河滚烫，你也值得被温柔安放"], ["🦉", "夜再深，也有人和你一样在努力"], ["🍵", "喝口温水，把心事放一放再睡吧"], ["⛅", "把今天的烦恼叠好，放进梦里收起来"], ["📚", "今天辛苦啦，梦里给你发朵小红花"],
    ["🐑", "数到第三只羊，就该闭眼啦"], ["🎐", "晚风替我道一句，晚安，好梦"], ["🌟", "愿你梦里有光，醒来有盼"], ["🧸", "抱个软软的枕头，做个软软的梦"], ["🌃", "城市睡了，你也该好好歇一歇"],
    ["🌸", "睡前原谅一切，醒来便是重生"], ["☁️", "把疲惫交给云朵，带着轻松入睡"], ["🐱", "小猫都蜷成团睡了，你也快睡吧"], ["💌", "今夜的祝福，打包寄到你梦里"], ["🍬", "愿你的梦，是草莓味的甜"],
    ["🦋", "梦里见，想做的事都能成真"], ["🛏️", "躺下吧，全世界都为你静音了"], ["🌠", "许个愿再睡，说不定明天就实现了"], ["🎑", "把今天收进口袋，带着安心入睡"], ["🌙", "月亮会替我守着你，安心睡吧"],
  ],
  [
    ["🌞", "早上好，愿你今天满眼都是好天气"], ["🌈", "新的一天，把好心情和期待一起装满"], ["🐣", "早安呀，让每一件小事都可可爱爱"], ["🌷", "清晨送朵花，愿你今天轻松又闪亮"], ["☕", "早安，先来一口元气，再出发吧"],
    ["🌻", "向着阳光生长，今天也要加油鸭"], ["🐦", "小鸟都叫你起床啦，早安"], ["🍞", "吃饱饱，今天才能元气满满"], ["🌤️", "今天的天空，好像在对你说加油"], ["💪", "早安，你比昨天的自己更棒一点"],
    ["🌸", "清晨第一缕光，替我抱抱你"], ["🥛", "喝杯温水，唤醒身体和心情"], ["🌱", "新的一天，从一个微笑开始"], ["🎈", "把烦恼留在昨天，今天轻装上阵"], ["☀️", "太阳出来啦，好运也在路上啦"],
    ["🍀", "早安，愿今天的小幸运都砸向你"], ["🌊", "元气满满的一天，从现在开始"], ["🧸", "抱抱自己，你已经做得很好啦"], ["🐝", "勤劳的小蜜蜂，早安呀"], ["🌺", "愿你今天，被温柔和好事包围"],
    ["⭐", "早安，你就是自己的小太阳"], ["🍳", "好好吃早餐，才有底气打怪"], ["🦄", "今天也要做个闪闪发光的人"], ["🌼", "愿你的清晨，有花也有光"], ["🚀", "早安，今天也要一路向前冲呀"],
  ],
  [
    ["☀️", "下午好，愿阳光把烦恼晒得软软的"], ["🍰", "午后加点甜，今天也要开开心心"], ["🐱", "伸个懒腰吧，小猫也在为你加油"], ["🌻", "下午好，愿你忙着的事都有好结果"], ["🧃", "补充一点元气，继续闪闪发光吧"],
    ["🍵", "来杯下午茶，偷个小小的懒"], ["🌤️", "午后的风，吹走疲惫，留下轻松"], ["🐦", "下午好呀，记得喝口水歇一歇"], ["🍪", "吃块小饼干，给自己一点甜"], ["💪", "再坚持一下，胜利就在前方"],
    ["🌷", "愿你下午的效率，像开了倍速"], ["🐻", "忙碌的间隙，抱抱辛苦的自己"], ["🍵", "小憩五分钟，战斗力回满"], ["🎈", "下午好，今天的你也很了不起"], ["🌊", "深呼吸，把压力统统呼出去"],
    ["🍉", "来块西瓜，清凉一下午"], ["🌈", "熬过下午，傍晚的温柔就来啦"], ["📝", "下午好，愿你的方案一次就过"], ["🌻", "低头做事，也要抬头看看光"], ["🧋", "一杯奶茶，治愈整个下午"],
    ["🍃", "吹吹风，让思绪也跟着轻一轻"], ["🌟", "下午好，愿惊喜在傍晚前抵达"], ["☕", "续杯咖啡，把状态再拉满一点"], ["🎐", "午后的光正好，心情也跟着好"], ["🚲", "活动一下，给身体也充充电"],
  ],
  [
    ["🌇", "傍晚好，愿晚霞替今天画上彩色句号"], ["🌆", "辛苦啦，放慢脚步看看今天的温柔"], ["🦊", "晚上好，小狐狸把好运送到你身边"], ["🎈", "今天也很棒，给自己一点甜甜的奖励"], ["🌠", "晚上好，愿接下来的时光轻松自在"],
    ["🍜", "辛苦了一天，好好吃顿晚饭吧"], ["🌙", "夜幕降临，愿你被温柔包围"], ["🛋️", "窝进沙发，享受属于自己的夜晚"], ["🍷", "小酌一杯，敬努力的自己"], ["🌃", "晚安之前，先把今天好好收尾"],
    ["📖", "睡前读几页书，做个有梦的人"], ["🎵", "放点轻音乐，让夜晚慢下来"], ["🌌", "晚上好，愿星河入梦，烦恼消散"], ["🍵", "喝杯热牛奶，暖胃又暖心"], ["🌆", "今天的不开心，就止于此吧"],
    ["🌸", "晚上好，明天又是崭新的一天"], ["🛏️", "早点休息，把好状态留给明天"], ["🌙", "月亮出来了，替你守着夜晚的安宁"], ["💭", "复盘一下今天，给自己点个赞"], ["🍬", "夜晚是甜的，愿你也是"],
    ["🧸", "抱个抱枕，卸下一身的疲惫"], ["🌠", "许个愿望，晚安，好梦将至"], ["🌟", "晚上好，你已经很努力了，真的"], ["🎆", "给今天画个圆满的句号吧"], ["🌌", "把今天打包收藏，带着期待入睡"],
  ],
];
let lastGreeting = null;
function greetingSlot(date = new Date()) {
  const hour = date.getHours();
  return hour < 6 ? 0 : hour < 12 ? 1 : hour < 18 ? 2 : 3;
}
function pickGreeting(date = new Date(), avoid = null) {
  const slot = greetingSlot(date);
  const pool = DAILY_GREETINGS[slot] || [];
  if (!pool.length) return { emoji: "🌈", text: "愿你今天也被温柔以待", slot };
  let index = Math.floor(Math.random() * pool.length);
  if (avoid && avoid.slot === slot && pool.length > 1) {
    let guard = 0;
    while (pool[index][1] === avoid.text && guard++ < 20) index = Math.floor(Math.random() * pool.length);
  }
  const [emoji, text] = pool[index];
  return { emoji, text, slot };
}
function renderDailyGreeting(forceNew = false) {
  if (forceNew || !lastGreeting || lastGreeting.slot !== greetingSlot()) {
    lastGreeting = pickGreeting(new Date(), lastGreeting);
  }
  const emojiEl = $("greetingEmoji");
  const textEl = $("greetingText");
  const dateEl = $("greetingDate");
  const greetingEl = $("dailyGreeting");
  if (emojiEl) emojiEl.textContent = lastGreeting.emoji;
  if (textEl) textEl.textContent = lastGreeting.text;
  if (dateEl) {
    const dateLabel = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric", weekday: "long" }).format(new Date());
    dateEl.textContent = `${dateLabel} · 每日问候`;
  }
  if (greetingEl) greetingEl.title = `点击切换问候语：${lastGreeting.emoji} ${lastGreeting.text}`;
}
function renderHeader() {
  const speed = app.state.currentSpeed ?? app.state.speed ?? 0;
  $("sideSpeed").textContent = fmtSpeed(speed);
  $("topSpeed").textContent = fmtSpeed(speed);
  $("sideVersion").textContent = `Ghost ${versionText(app.state.version || "")}`;
  const connection = $("connectionState");
  connection.textContent = app.stateError ? "连接失败" : "服务已连接";
  connection.classList.toggle("offline", Boolean(app.stateError));
  connection.title = app.stateError || "与飞牛后端连接正常";
}
function navigate(page) {
  if (!PAGE_INFO[page]) return;
  app.page = page;
  $$('[data-nav]').forEach(button => button.classList.toggle("active", button.dataset.nav === page && button.classList.contains("nav-item")));
  $$('[data-page-panel]').forEach(panel => panel.classList.toggle("active", panel.dataset.pagePanel === page));
  $("pageTitle").textContent = PAGE_INFO[page][0];
  $("pageSubtitle").textContent = PAGE_INFO[page][1];
  if (window.innerWidth <= 860) window.scrollTo({ top: 0, behavior: "smooth" });
  if (page === "new") {
    ensureConfig().then(syncSpecialConfig).catch(error => toast(error.message, "error"));
    if (!$("draftDir").value) $("draftDir").value = app.state.defaultDir || "";
    loadDraft();
  } else if (page === "runtimes") loadRuntimes();
  else if (page === "updates") renderUpdates();
  else if (page === "settings") loadSettings();
}
function renderLoadError(id, message, retryAction) {
  $(id).innerHTML = `<div class="empty-state error-state"><span class="empty-illustration">!</span><h3>加载失败</h3><p>${esc(message)}</p><button class="btn secondary" type="button" data-action="${esc(retryAction)}" style="margin-top:14px">重试</button></div>`;
}

function filteredTasks() {
  const query = $("taskSearch").value.trim().toLowerCase();
  if (app.taskFilter === "deleted") {
    return (app.state.deletedTasks || []).filter(item => {
      if (!query) return true;
      return [item.name, item.url, item.dir, item.output, item.packId, item.category].some(value => String(value || "").toLowerCase().includes(query));
    });
  }
  const tasks = app.state.tasks.filter(task => {
    if (app.taskFilter === "active" && !isActive(task)) return false;
    if (app.taskFilter === "completed" && task.status !== "completed") return false;
    if (!query) return true;
    const category = app.state.categories.find(item => item.categoryId === task.category)?.name || task.category || "";
    return [task.name, task.url, task.dir, task.packId, category].some(value => String(value || "").toLowerCase().includes(query));
  });
  const order = new Map(app.state.tasks.map((task, index) => [String(task.id), index]));
  const waiting = Array.isArray(app.state.waitingOrder) ? app.state.waitingOrder : [];
  const direction = app.sortAsc ? 1 : -1;
  tasks.sort((a, b) => {
    let result = 0;
    if (app.sortKey === "name") result = String(a.name || "").localeCompare(String(b.name || ""), "zh-CN", { numeric: true });
    else if (app.sortKey === "size") result = (Number(a.size) || 0) - (Number(b.size) || 0);
    else if (app.sortKey === "queue") {
      const aq = Number(a.queuePosition) || (waiting.includes(a.id) ? waiting.indexOf(a.id) + 1 : 0) || 999999;
      const bq = Number(b.queuePosition) || (waiting.includes(b.id) ? waiting.indexOf(b.id) + 1 : 0) || 999999;
      result = aq - bq;
    } else result = timeValue(a[app.sortKey]) - timeValue(b[app.sortKey]);
    if (result === 0) result = (order.get(String(a.id)) || 0) - (order.get(String(b.id)) || 0);
    return result * direction;
  });
  return tasks;
}
function taskIcon(task) {
  const name = String(task.name || "").toLowerCase();
  if (/\.(mp4|mkv|avi|mov|webm|ts|m3u8)$/.test(name)) return "▶";
  if (/\.(mp3|flac|wav|aac|ogg|m4a)$/.test(name)) return "♫";
  if (/\.(zip|rar|7z|tar|gz)$/.test(name)) return "▣";
  if (/\.(jpg|jpeg|png|gif|webp)$/.test(name)) return "▧";
  if (/\.(pdf|docx?|txt|md)$/.test(name)) return "≡";
  return "↓";
}
function taskPrimaryAction(task) {
  if (["running", "waiting"].includes(task.status)) return { action: "pause", label: "Ⅱ 暂停", disabled: !task.canPause };
  if (task.status === "completed") return { action: "redownload", label: "↻ 重下", disabled: false };
  return { action: "resume", label: "▶ 继续", disabled: false };
}
function taskCardHtml(task) {
  const id = String(task.id);
  const selected = app.selectedTasks.has(id);
  const progress = clamp(task.progress, 0, 100);
  const category = app.state.categories.find(item => item.categoryId === task.category)?.name || (task.category ? task.category : "未分类");
  const primary = taskPrimaryAction(task);
  const completed = task.status === "completed";
  const durationSeconds = completed && task.createdAt && task.completedAt
    ? Math.max(0, Number(task.completedAt) - Number(task.createdAt)) : 0;
  const averageSpeed = completed && durationSeconds > 0
    ? (Number(task.downloaded) || Number(task.size) || 0) / durationSeconds : 0;
  const startedAtRaw = Number(task.createdAt) || 0;
  const startedAt = startedAtRaw > 1e11 ? startedAtRaw / 1000 : startedAtRaw;
  const elapsedSeconds = startedAt ? Math.max(0, Date.now() / 1000 - startedAt) : 0;
  const remainingBytes = Math.max(0, (Number(task.size) || 0) - (Number(task.downloaded) || 0));
  const speedNow = Number(task.speed) || 0;
  const etaSeconds = speedNow > 0 && remainingBytes > 0 ? remainingBytes / speedNow : 0;
  return `<article class="task-card card ${selected ? "selected" : ""}" data-task-card="${esc(id)}" tabindex="0" aria-label="打开任务 ${esc(task.name)} 的详情">
    <input class="task-check" type="checkbox" data-task-select="${esc(id)}" ${selected ? "checked" : ""} aria-label="选择任务">
    <div class="task-head"><span class="file-badge">${taskIcon(task)}</span><div class="task-title-wrap"><h3 class="task-name" title="${esc(task.name)}">${esc(task.name || "未命名任务")}</h3><span class="task-pack">${esc(packName(task.packId))}</span></div><span class="status-badge ${statusClass(task.status)}">${esc(statusName(task.status))}</span></div>
    <div class="progress-row"><div class="progress-track"><div class="progress-fill ${task.status === "completed" ? "green" : ""}" style="width:${progress}%"></div></div><span class="progress-text">${progress.toFixed(1)}%</span></div>
    <div class="task-metrics"><span>已下载 <strong>${esc(fmtBytes(task.downloaded))}</strong> / ${esc(fmtBytes(task.size))}</span>${completed ? `<span>用时 <strong>${esc(fmtDuration(durationSeconds))}</strong></span><span>平均速度 <strong>${esc(fmtSpeed(averageSpeed))}</strong></span>` : `<span class="task-speed">${esc(fmtSpeed(task.speed))}</span>${task.queuePosition ? `<span>队列 #${fmtNumber(task.queuePosition)}</span>` : ""}`}</div>
    ${completed ? "" : `<div class="task-timing"><span>已用时 <strong>${fmtClock(elapsedSeconds)}</strong></span><span>预计 <strong>${etaSeconds > 0 ? fmtClock(etaSeconds) : "--:--:--"}</strong> 完成</span></div>`}
    <p class="task-path" title="${esc(task.dir)}">目录：${esc(task.dir || "—")}</p>
    ${task.error ? `<div class="task-error">错误：${esc(task.error)}</div>` : ""}
    <div class="task-card-footer"><span class="task-category">分类：${esc(category)}</span><div class="task-actions"><button class="btn tiny secondary" type="button" data-task-action="${primary.action}" data-id="${esc(id)}" ${primary.disabled ? "disabled" : ""}>${primary.label}</button><button class="btn tiny danger-soft" type="button" data-task-action="delete" data-id="${esc(id)}">删除</button></div></div>
  </article>`;
}
function deletedCardHtml(item) {
  const id = String(item.id || "");
  const url = String(item.url || "");
  const size = Number(item.size) || 0;
  const downloaded = Number(item.downloaded) || 0;
  const deletedAt = item.deletedAt ? fmtDate(item.deletedAt) : "—";
  const createdAt = item.createdAt ? fmtDate(item.createdAt) : "—";
  const fileState = item.filesDeleted
    ? '<span class="file-state deleted">已删除下载文件</span>'
    : '<span class="file-state kept">未删除已下载文件</span>';
  return `<article class="task-card card deleted-card" data-deleted-card="${esc(id)}" tabindex="0">
    <div class="task-head"><span class="file-badge">${taskIcon(item)}</span><div class="task-title-wrap"><h3 class="task-name" title="${esc(item.name)}">${esc(item.name || "未命名任务")}</h3><span class="task-pack">${esc(packName(item.packId))} · ${esc(item.packId || "base")}</span>${fileState}</div><span class="status-badge deleted">已删除</span></div>
    <div class="task-metrics"><span>大小 <strong>${esc(fmtBytes(size))}</strong></span><span>已下载 <strong>${esc(fmtBytes(downloaded))}</strong></span><span>保存目录 <strong title="${esc(item.dir)}">${esc(item.dir || "—")}</strong></span></div>
    <p class="task-path" title="${esc(item.output)}">输出：${esc(item.output || "—")}</p>
    <div class="deleted-url"><span class="deleted-url-label">下载地址</span><code class="deleted-url-value" title="${esc(url)}">${esc(url || "—")}</code><button class="btn tiny secondary" type="button" data-deleted-copy="${esc(id)}">复制地址</button></div>
    <div class="task-card-footer"><span class="task-category">添加于 ${esc(createdAt)} · 删除于 ${esc(deletedAt)}</span><div class="task-actions">${item.filesDeleted ? "" : `<button class="btn tiny danger-soft" type="button" data-deleted-purge="${esc(id)}">删除文件</button>`}<button class="btn tiny danger-soft" type="button" data-deleted-remove="${esc(id)}">移除记录</button></div></div>
  </article>`;
}
function renderTasks() {
  const tasks = app.state.tasks;
  const deleted = app.state.deletedTasks || [];
  const activeCount = tasks.filter(isActive).length;
  const completedCount = tasks.filter(task => task.status === "completed").length;
  $("statAll").textContent = fmtNumber(tasks.length);
  $("statActive").textContent = fmtNumber(activeCount);
  $("statCompleted").textContent = fmtNumber(completedCount);
  $("filterAllCount").textContent = fmtNumber(tasks.length);
  $("filterActiveCount").textContent = fmtNumber(activeCount);
  $("filterCompletedCount").textContent = fmtNumber(completedCount);
  const deletedCountEl = $("filterDeletedCount");
  if (deletedCountEl) deletedCountEl.textContent = fmtNumber(deleted.length);
  const running = tasks.filter(task => task.status === "running").length;
  $("taskSummary").textContent = app.stateError && !app.stateLoaded ? app.stateError : tasks.length ? `${running} 个下载中，${activeCount} 个活动任务，总速度 ${fmtSpeed(app.state.currentSpeed || 0)}` : "暂无任务，点击“新建任务”开始吧";
  const isDeletedView = app.taskFilter === "deleted";
  const visible = filteredTasks();
  $("visibleCount").textContent = `${visible.length} ${isDeletedView ? "条记录" : "个任务"}`;
  $("selectedCount").textContent = fmtNumber(app.selectedTasks.size);
  const bulkBar = $("bulkBar");
  if (bulkBar) bulkBar.classList.toggle("hidden", isDeletedView || app.selectedTasks.size === 0);
  const selTools = document.querySelector(".selection-tools");
  if (selTools) selTools.classList.toggle("hidden", isDeletedView);
  const toolbarEl = $("deletedToolbar");
  if (toolbarEl) {
    toolbarEl.classList.toggle("hidden", !isDeletedView);
    toolbarEl.innerHTML = isDeletedView
      ? `<span class="deleted-toolbar-hint">已删除记录里可以查看文件名、保存目录、原始下载地址和文件状态</span><button class="btn tiny danger-soft" type="button" data-action="clear-deleted" ${deleted.length ? "" : "disabled"}>清空记录</button>`
      : "";
  }
  let html;
  if (isDeletedView) {
    if (!visible.length) {
      html = `<div class="empty-state"><span class="empty-illustration">🗑</span><h3>暂无已删除记录</h3><p>删除任务后，记录会自动出现在这里，方便回看下载地址</p></div>`;
    } else html = visible.map(deletedCardHtml).join("");
  } else if (!visible.length) {
    const message = tasks.length ? "没有符合当前筛选或搜索条件的任务" : "点击左侧“新建任务”，粘贴链接即可开始";
    html = `<div class="empty-state"><span class="empty-illustration">↓</span><h3>${tasks.length ? "没有找到任务" : "还没有下载任务"}</h3><p>${esc(message)}</p></div>`;
  } else html = visible.map(taskCardHtml).join("");
  if (app.taskListHtml !== html) {
    $("taskList").innerHTML = html;
    app.taskListHtml = html;
  }
}
async function taskAction(action, ids = [], extra = {}, button = null, success = "操作已完成") {
  return guard(button, async () => {
    await api("/api/tasks/action", { method: "POST", body: { action, ids: ids.map(String), ...extra } });
    await refreshState();
    if (app.detailId) await loadTaskDetail(app.detailId, true);
    return true;
  }, success);
}
async function deleteTasks(ids, button) {
  if (!ids.length) return;
  const idSet = new Set(ids.map(String));
  const selected = (app.state.tasks || []).filter(task => idSet.has(String(task.id)));
  const completedCount = selected.filter(task => task.status === "completed").length;
  const unfinishedCount = selected.length - completedCount;
  let message = `确定删除选中的 ${ids.length} 个任务吗？不勾选下方选项时，仅移除任务记录，保留本地文件。`;
  let checkbox = "同时删除已下载的文件（此操作无法撤销）";
  if (unfinishedCount && !completedCount) {
    message = `选中的 ${unfinishedCount} 个任务尚未完成。是否清除本地已下载的对应数据？不勾选时仅移除任务记录。`;
    checkbox = "同时清除已下载部分和 .ghd 临时数据（此操作无法撤销）";
  } else if (unfinishedCount) {
    message = `选中有 ${completedCount} 个已完成任务和 ${unfinishedCount} 个未完成任务。勾选后将同时删除已完成文件、未完成任务已下载部分及 .ghd 临时数据；不勾选则仅移除任务记录。`;
    checkbox = "同时删除本地文件和未完成任务的临时数据（此操作无法撤销）";
  } else if (completedCount) {
    message = `选中有 ${completedCount} 个已完成任务。是否同时删除已下载到本地授权目录中的文件？不勾选则仅移除任务记录。`;
  }
  const { ok, checked } = await askConfirm({
    title: unfinishedCount ? "删除任务及本地数据确认" : "删除下载任务",
    message,
    confirmText: "确认删除", danger: true,
    checkbox,
  });
  if (!ok) return;
  const deleted = await taskAction("delete", ids, { files: checked }, button, checked ? "任务及所选本地数据已删除" : "任务记录已删除，本地文件已保留");
  if (!deleted) return;
  ids.forEach(id => app.selectedTasks.delete(String(id)));
  if (ids.map(String).includes(app.detailId)) closeDrawer();
  renderTasks();
}
function visibleTaskIds() { return filteredTasks().map(task => String(task.id)); }
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      if (!copied) throw new Error("复制失败");
    }
    toast("链接已复制到剪贴板", "success");
  } catch (error) { toast(`复制失败：${error.message}`, "error"); }
}
function openAssignCategories() {
  if (!app.selectedTasks.size) return;
  $("assignCategorySelect").innerHTML = `<option value="">未分类</option>${app.state.categories.map(category => `<option value="${esc(category.categoryId)}">${esc(category.name)}</option>`).join("")}`;
  openDialog("assignCategoryDialog");
}

function openTaskDetail(id) {
  app.detailId = String(id);
  app.detailSelectionDirty = false;
  $("drawerBackdrop").classList.remove("hidden");
  $("taskDrawer").classList.add("open");
  $("taskDrawer").setAttribute("aria-hidden", "false");
  $("drawerContent").innerHTML = `<div class="empty-state"><span class="spinner"></span><h3>正在读取任务详情</h3></div>`;
  loadTaskDetail(id);
}
function closeDrawer() {
  app.detailId = "";
  app.detail = null;
  app.detailSelectionDirty = false;
  $("drawerBackdrop").classList.add("hidden");
  $("taskDrawer").classList.remove("open");
  $("taskDrawer").setAttribute("aria-hidden", "true");
}
async function loadTaskDetail(id, background = false) {
  if (!id || app.detailLoading || String(id) !== app.detailId) return;
  app.detailLoading = true;
  if (!background) setLoading(1);
  try {
    const detail = await api(`/api/tasks/detail?id=${encodeURIComponent(id)}`);
    if (String(id) !== app.detailId) return;
    app.detail = detail;
    if (!app.detailSelectionDirty) renderTaskDetail();
  } catch (error) {
    if (!background) $("drawerContent").innerHTML = `<div class="empty-state error-state"><h3>详情加载失败</h3><p>${esc(error.message)}</p></div>`;
  } finally {
    app.detailLoading = false;
    if (!background) setLoading(-1);
  }
}
function checksumHtml(value) {
  if (value === null || value === undefined || value === "") return "";
  let progress = null;
  if (typeof value === "number") progress = value;
  else if (typeof value === "object") {
    const raw = value.progress ?? value.percent ?? value.value;
    if (raw !== undefined && Number.isFinite(Number(raw))) progress = Number(raw);
  }
  const percent = progress === null ? null : clamp(progress <= 1 ? progress * 100 : progress, 0, 100);
  return `<div class="checksum-result">${percent !== null ? `<div class="progress-row"><div class="progress-track"><div class="progress-fill" style="width:${percent}%"></div></div><span>${percent.toFixed(1)}%</span></div>` : ""}<pre style="white-space:pre-wrap;margin:8px 0 0">${esc(typeof value === "string" ? value : jsonText(value))}</pre></div>`;
}
function renderTaskDetail() {
  if (!app.detail?.task) return;
  const task = app.detail.task;
  const primary = taskPrimaryAction(task);
  const category = app.state.categories.find(item => item.categoryId === task.category)?.name || task.category || "未分类";
  const files = Array.isArray(task.files) ? task.files : [];
  const steps = Array.isArray(task.steps) ? task.steps : [];
  const pack = String(task.packId || "").toLowerCase();
  $("drawerContent").innerHTML = `<section class="detail-title card"><span class="status-badge ${statusClass(task.status)}">${esc(statusName(task.status))}</span><h3 style="margin-top:10px">${esc(task.name)}</h3><div class="progress-row"><div class="progress-track"><div class="progress-fill ${task.status === "completed" ? "green" : ""}" style="width:${clamp(task.progress, 0, 100)}%"></div></div><span class="progress-text">${clamp(task.progress, 0, 100).toFixed(1)}%</span></div><p class="task-path">目录：${esc(task.dir)}</p>${task.error ? `<div class="task-error">${esc(task.error)}</div>` : ""}<div class="detail-actions"><button class="btn secondary" type="button" data-detail-action="${primary.action}" ${primary.disabled ? "disabled" : ""}>${primary.label}</button>${task.canEdit ? `<button class="btn secondary" type="button" data-action="edit-detail">✎ 编辑</button>` : ""}<button class="btn secondary" type="button" data-detail-action="redownload">↻ 重新下载</button><button class="btn danger-soft" type="button" data-detail-action="delete">删除</button>${task.canSeed ? `<button class="btn secondary" type="button" data-detail-action="${task.isSeeding ? "stop_seeding" : "start_seeding"}">${task.isSeeding ? "停止做种" : "开始做种"}</button>` : ""}${pack.includes("m3u8") && task.status === "running" ? `<button class="btn orange" type="button" data-detail-action="terminate_live">停止并定案</button>` : ""}</div></section>
    <section class="detail-section card"><h3>基本信息</h3><dl class="info-grid"><dt>任务 ID</dt><dd>${esc(task.id)}</dd><dt>功能包</dt><dd>${esc(packName(task.packId))}（${esc(task.packId)}）</dd><dt>分类</dt><dd>${esc(category)}</dd><dt>下载链接</dt><dd style="user-select:text">${esc(task.url)}</dd><dt>进度</dt><dd>${clamp(task.progress, 0, 100).toFixed(2)}%</dd><dt>下载量 / 总大小</dt><dd>${esc(fmtBytes(task.downloaded))} / ${esc(fmtBytes(task.size))}</dd><dt>当前速度</dt><dd>${esc(fmtSpeed(task.speed))}</dd><dt>输出路径</dt><dd>${esc(task.output || "—")}</dd><dt>添加时间</dt><dd>${esc(fmtDate(task.createdAt))}</dd><dt>完成时间</dt><dd>${esc(fmtDate(task.completedAt))}</dd><dt>队列位置</dt><dd>${task.queuePosition ? `#${fmtNumber(task.queuePosition)}` : "—"}</dd></dl></section>
    ${files.length ? `<section class="detail-section card"><div class="detail-section-title"><h3>文件列表（${files.filter(file => file.selected).length}/${files.length}）</h3><button class="btn tiny secondary" type="button" data-action="update-detail-selection">更新勾选</button></div><div class="file-check-list">${files.map(file => `<label class="file-check"><input type="checkbox" data-detail-file="${Number(file.index)}" ${file.selected ? "checked" : ""}><span>${esc(file.path)}${file.completed ? " ✓" : ""}</span><small>${esc(fmtBytes(file.downloaded))} / ${esc(fmtBytes(file.size))}</small></label>`).join("")}</div></section>` : ""}
    <section class="detail-section card"><h3>校验文件</h3><div class="checksum-controls"><select id="checksumAlgorithm" aria-label="校验算法"><option value="md5">MD5</option><option value="sha1">SHA1</option><option value="sha256" selected>SHA256</option><option value="sha512">SHA512</option></select><button class="btn secondary" type="button" data-action="start-checksum">开始校验</button><button class="btn ghost" type="button" data-action="cancel-checksum">取消校验</button></div>${checksumHtml(task.checksumProgress)}</section>
    <section class="detail-section card"><h3>各步骤状态（${steps.length}）</h3>${steps.length ? steps.map(step => `<div class="step-item"><div class="step-head"><strong>#${fmtNumber((Number(step.index) || 0) + 1)} · ${esc(step.id || "下载步骤")}</strong><span class="status-badge ${statusClass(step.status)}">${esc(statusName(step.status))}</span></div><div class="progress-track"><div class="progress-fill" style="width:${clamp(step.progress, 0, 100)}%"></div></div><div class="step-meta">${clamp(step.progress, 0, 100).toFixed(1)}% · ${esc(fmtBytes(step.downloaded))} · ${esc(fmtSpeed(step.speed))}${step.fileIndex !== null && step.fileIndex !== undefined ? ` · 文件 ${fmtNumber(Number(step.fileIndex) + 1)}` : ""}</div>${step.error ? `<div class="task-error">${esc(step.error)}</div>` : ""}</div>`).join("") : `<p class="field-help">此任务没有可显示的步骤。</p>`}</section>
    <section class="detail-section card"><h3>Raw 信息</h3><pre class="raw-view">${esc(jsonText(app.detail.raw))}</pre></section>`;
}
async function detailAction(action, button) {
  if (!app.detailId) return;
  if (action === "delete") { await deleteTasks([app.detailId], button); return; }
  if (action === "terminate_live") {
    const { ok } = await askConfirm({ title: "直播定案", message: "确定停止直播录制并对已下载内容定案吗？", confirmText: "停止并定案" });
    if (!ok) return;
  }
  await taskAction(action, [app.detailId], {}, button);
}

function parseHeaders(text) {
  const raw = String(text || "").trim();
  if (!raw) return {};
  if (raw.startsWith("{")) {
    const parsed = JSON.parse(raw);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("请求标头 JSON 必须是对象");
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]));
  }
  const result = {};
  for (const line of lines(raw)) {
    const match = line.match(/^([^:=]+)\s*[:=]\s*(.*)$/);
    if (!match) throw new Error(`请求标头格式无效：${line}`);
    result[match[1].trim()] = match[2].trim();
  }
  return result;
}
const OPTION_LABELS = {
  url: "下载链接", outputFolder: "选择下载路径", headers: "请求标头（JSON 或每行 Key: Value）",
  clientProfile: "模拟身份", userAgent: "User-Agent", subworkerCount: "预分配线程数",
  isSourceEnabled: "下载 TeX 源码", isBibtexEnabled: "下载 BibTeX", selectVideo: "视频轨 / 画质",
  selectAudio: "音轨 / 音质", subtitleLanguages: "字幕语言（逗号或换行分隔）",
  recordLimit: "直播录制时长（HH:MM:SS）", decryptionKeys: "解密密钥（每行 KID:KEY）",
  decryptionKeyFile: "KEY 文本文件路径", muxImports: "导入音轨 / 字幕（每行一项）",
};
const PROFILE_OPTIONS = [
  ["auto", "自动（匹配来源）"], ["raw", "不模拟（原样发送）"], ["chrome", "Chrome（最新）"],
  ["edge", "Edge（最新）"], ["firefox", "Firefox（最新）"], ["firefox-android", "Firefox Android"],
  ["safari", "Safari（最新）"], ["safari-ios", "Safari iOS"], ["safari-ipad", "Safari iPad"],
  ["okhttp", "OkHttp"], ["opera", "Opera"],
];
function detailDuration(task, raw, options) {
  const candidates = [
    task?.duration, options?.duration, raw?.duration, raw?.mediaInfo?.duration,
    raw?._mediaInfo?.duration, task?.files?.[0]?.duration, raw?.files?.[0]?.duration,
  ];
  const value = candidates.find(item => Number(item) > 0);
  return Number(value) || 0;
}
function optionChoices(task) {
  const fields = task?.draftFields || {};
  const result = {};
  for (const control of fields.controls || []) {
    const name = control.id === "video" ? "selectVideo" : control.id === "audio" ? "selectAudio" : "";
    if (!name) continue;
    const choices = (control.options || []).map(item => [String(item.key ?? ""), String(item.label ?? item.key ?? "")]);
    if (control.isOptional && !choices.some(([key]) => key === "none")) choices.push(["none", "不下载"]);
    result[name] = choices;
  }
  if (Array.isArray(fields.subtitles) && fields.subtitles.length) {
    result.subtitleLanguages = fields.subtitles.map(item => [String(item.key ?? ""), String(item.label ?? item.key ?? "")]);
  }
  return result;
}
function openEditor(kind, key) {
  let task, options, cards, raw = {}, duration = 0;
  if (kind === "task") {
    if (!app.detail?.task || app.detail.task.id !== key) return;
    task = app.detail.task;
    options = { ...(app.detail.task.editOptions || {}) };
    cards = app.detail.task.editCards || [];
    raw = app.detail.raw || {};
    if (options.url === undefined) options.url = task.url || "";
    if (options.outputFolder === undefined) options.outputFolder = task.dir || "";
    duration = detailDuration(task, raw, options);
  } else {
    const item = app.draft.items[Number(key)];
    if (!item?.task) return;
    task = item.task;
    options = { ...(task.options || {}) };
    cards = task.optionCards || [];
    key = item.url;
    if (options.outputFolder === undefined) options.outputFolder = task.dir || "";
    duration = detailDuration(task, {}, options);
  }
  app.editor = { kind, key, task, originalOptions: { ...options }, cards, duration, choices: optionChoices(task) };
  const known = ["url", "outputFolder", "headers", "clientProfile", "userAgent", "subworkerCount", "isSourceEnabled", "isBibtexEnabled", "selectVideo", "selectAudio", "subtitleLanguages", "recordLimit", "decryptionKeys", "decryptionKeyFile", "muxImports"];
  if (Object.hasOwn(options, "clientProfile") && !Object.hasOwn(options, "userAgent")) {
    options.userAgent = "";
    app.editor.originalOptions.userAgent = "";
  }
  if (kind === "draft") delete options.url;
  const present = known.filter(name => Object.hasOwn(options, name));
  const extra = Object.fromEntries(Object.entries(options).filter(([name]) => !known.includes(name) && !["startTime", "endTime", "timeRange", "duration"].includes(name)));
  app.editor.extra = extra;
  $("editTitle").textContent = kind === "task" ? "编辑任务参数" : "编辑草稿参数";
  $("editSubtitle").textContent = task.name || "修改任务选项";
  const parts = [`<h3 class="edit-section-title">常用选项${cards.length ? ` · ${esc(cards.map(card => String(card).replace(/Card$/, "")).join(" / "))}` : ""}</h3>`];
  for (const name of present) parts.push(optionFieldHtml(name, options[name], kind));
  if (duration > 0 && String(task.packId || "").toLowerCase().includes("m3u8")) {
    const start = Number(task.startTime ?? options.startTime ?? raw.startTime ?? 0) || 0;
    const end = Number(task.endTime ?? options.endTime ?? raw.endTime ?? 0) || 0;
    parts.push(`<h3 class="edit-section-title">M3U8 时间裁剪</h3><div class="edit-field wide"><label class="field-label">开始 / 结束秒数（总时长 ${duration} 秒；均为 0 表示不裁剪）</label><div class="time-range"><input id="editStartTime" type="number" min="0" max="${duration}" value="${start}" aria-label="开始秒数"><input id="editEndTime" type="number" min="0" max="${duration}" value="${end}" aria-label="结束秒数"></div></div>`);
  }
  parts.push(`<details class="edit-field wide" open><summary class="field-label">其他选项（通用 JSON 编辑）</summary><textarea id="editExtraJson" rows="8" spellcheck="false">${esc(jsonText(extra))}</textarea><p class="field-help">此处为 JSON 对象，保存时会与上方常用选项合并。</p></details>`);
  $("editBody").innerHTML = parts.join("");
  openDialog("editDialog");
}
function optionFieldHtml(name, value, kind) {
  const id = `option-${name}`;
  const label = OPTION_LABELS[name] || name;
  const wide = ["url", "headers", "subtitleLanguages", "decryptionKeys", "decryptionKeyFile", "muxImports", "outputFolder"].includes(name) ? "wide" : "";
  if (["isSourceEnabled", "isBibtexEnabled"].includes(name)) {
    return `<div class="edit-field"><label class="field-label">${esc(label)}</label><label class="switch-label"><input id="${id}" type="checkbox" data-opt="${name}" ${value ? "checked" : ""}><span class="switch"></span><span>${value ? "已启用" : "启用"}</span></label></div>`;
  }
  if (name === "outputFolder") {
    return `<div class="edit-field ${wide}"><label class="field-label" for="${id}">${esc(label)}</label><div class="path-input"><input id="${id}" type="text" data-opt="${name}" value="${esc(value || "")}"><button class="btn secondary" type="button" data-action="pick-folder" data-target="${id}">位置</button></div></div>`;
  }
  if (name === "clientProfile") {
    const options = [...PROFILE_OPTIONS];
    if (value && !options.some(([option]) => option === value)) options.push([String(value), String(value)]);
    return `<div class="edit-field"><label class="field-label" for="${id}">${esc(label)}</label><select id="${id}" data-opt="${name}">${options.map(([option, text]) => `<option value="${esc(option)}" ${option === value ? "selected" : ""}>${esc(text)}</option>`).join("")}</select></div>`;
  }
  const choices = app.editor?.choices?.[name] || [];
  if (["selectVideo", "selectAudio"].includes(name) && choices.length) {
    const allChoices = [...choices];
    if (value && !allChoices.some(([option]) => option === value)) allChoices.push([String(value), String(value)]);
    return `<div class="edit-field"><label class="field-label" for="${id}">${esc(label)}</label><select id="${id}" data-opt="${name}">${allChoices.map(([option, text]) => `<option value="${esc(option)}" ${option === value ? "selected" : ""}>${esc(text)}</option>`).join("")}</select></div>`;
  }
  if (name === "subtitleLanguages" && choices.length) {
    const selected = new Set(Array.isArray(value) ? value.map(String) : []);
    return `<div class="edit-field wide"><label class="field-label" for="${id}">${esc(label)}</label><select id="${id}" data-opt="${name}" multiple size="${Math.min(6, Math.max(3, choices.length))}">${choices.map(([option, text]) => `<option value="${esc(option)}" ${selected.has(option) ? "selected" : ""}>${esc(text)}</option>`).join("")}</select><p class="field-help">按 Ctrl 或 Shift 可选择多个字幕；不选择则不下载字幕。</p></div>`;
  }
  if (["headers", "decryptionKeys", "muxImports"].includes(name) || (name === "subtitleLanguages" && Array.isArray(value))) {
    const text = name === "headers" ? (typeof value === "string" ? value : jsonText(value || {})) : Array.isArray(value) ? value.join("\n") : String(value || "");
    const placeholder = name === "headers" ? '{"User-Agent":"Ghost-Downloader"}' : name === "decryptionKeys" ? "KID1:KEY1\nKID2:KEY2" : name === "muxImports" ? 'path="aud.m4a":lang=eng:name="Audio"' : "zh-CN\nen";
    return `<div class="edit-field wide"><label class="field-label" for="${id}">${esc(label)}</label><textarea id="${id}" data-opt="${name}" placeholder="${esc(placeholder)}" spellcheck="false">${esc(text)}</textarea></div>`;
  }
  const type = name === "subworkerCount" ? "number" : "text";
  const attributes = name === "subworkerCount" ? 'min="1" max="256"' : "";
  const readonly = name === "url" && kind === "draft" ? "readonly" : "";
  return `<div class="edit-field ${wide}"><label class="field-label" for="${id}">${esc(label)}</label><input id="${id}" type="${type}" data-opt="${name}" value="${esc(value ?? "")}" ${attributes} ${readonly}></div>`;
}
function readEditorOptions() {
  const extraText = $("editExtraJson")?.value || "{}";
  const extra = JSON.parse(extraText);
  if (!extra || Array.isArray(extra) || typeof extra !== "object") throw new Error("其他选项必须是 JSON 对象");
  const options = { ...extra };
  for (const input of $$('[data-opt]')) {
    const name = input.dataset.opt;
    const original = app.editor.originalOptions[name];
    if (["isSourceEnabled", "isBibtexEnabled"].includes(name)) options[name] = input.checked;
    else if (name === "headers") options[name] = parseHeaders(input.value);
    else if (name === "subtitleLanguages" && input.multiple) options[name] = Array.from(input.selectedOptions).map(option => option.value);
    else if (["decryptionKeys", "muxImports"].includes(name) || (name === "subtitleLanguages" && Array.isArray(original))) options[name] = lines(input.value);
    else if (name === "subworkerCount") {
      const value = Number(input.value);
      if (!Number.isInteger(value) || value < 1 || value > 256) throw new Error("预分配线程数应为 1 到 256 的整数");
      options[name] = value;
    } else options[name] = input.value.trim();
  }
  return options;
}
async function saveEditor(button) {
  if (!app.editor) return;
  await guard(button, async () => {
    let options;
    try { options = readEditorOptions(); }
    catch (error) { throw new Error(`选项格式错误：${error.message}`); }
    const { kind, key, duration } = app.editor;
    const payload = { options };
    if (kind === "task") payload.id = key;
    else payload.url = key;
    if ($("editStartTime") && $("editEndTime")) {
      const startTime = Number($("editStartTime").value || 0);
      const endTime = Number($("editEndTime").value || 0);
      if (!Number.isInteger(startTime) || !Number.isInteger(endTime) || startTime < 0 || endTime < 0 || startTime > duration || endTime > duration) throw new Error("裁剪时间必须是范围内的非负整数秒数");
      if ((startTime || endTime) && (!endTime || startTime >= endTime)) throw new Error("裁剪结束秒数必须大于开始秒数");
      payload.timeRange = { startTime, endTime };
    }
    if (kind === "task") {
      await api("/api/tasks/edit", { method: "POST", body: payload });
      closeDialog("editDialog");
      await refreshState();
      await loadTaskDetail(key, true);
    } else {
      const data = await api("/api/draft/item", { method: "POST", body: payload });
      app.draft = data;
      closeDialog("editDialog");
      renderDraft();
    }
    app.editor = null;
  }, "任务参数已保存");
}

function setDraft(data, preserveFocus = true) {
  app.draft = data && Array.isArray(data.items) ? data : { items: [], canConfirm: false, pending: false };
  renderDraft(preserveFocus);
}
async function loadDraft(background = false) {
  if (app.draftLoading || app.page !== "new") return;
  app.draftLoading = true;
  try {
    const data = await api("/api/draft");
    if (!$("draftUrls").value.trim() && Array.isArray(data.items) && data.items.length) $("draftUrls").value = data.items.map(item => item.url).join("\n");
    setDraft(data);
  }
  catch (error) { if (!background) toast(error.message, "error"); }
  finally { app.draftLoading = false; }
}
function renderDraft(preserveFocus = true) {
  const items = app.draft.items || [];
  const succeeded = items.filter(item => item.task).length;
  const failed = items.filter(item => item.error && !item.pending).length;
  const total = items.reduce((sum, item) => sum + Math.max(0, Number(item.task?.size) || 0), 0);
  $("draftStats").innerHTML = `<span>成功 ${succeeded}</span><span>失败 ${failed}</span><span>总大小 ${esc(fmtBytes(total))}</span>`;
  $("draftParseLine").classList.toggle("hidden", !(app.draft.pending || app.draftPosting));
  $("draftParseText").textContent = app.draftPosting ? "正在提交链接与下载设置…" : `正在解析链接… ${items.filter(item => item.pending).length} 个待完成`;
  $("retryFailedDraftBtn").classList.toggle("hidden", failed === 0);
  $("confirmDraftBtn").disabled = !app.draft.canConfirm || app.draftPosting;
  $("laterDraftBtn").disabled = !app.draft.canConfirm || app.draftPosting;
  const active = document.activeElement;
  if (preserveFocus && app.draftEditing || preserveFocus && $("draftCards").contains(active)) return;
  if (!items.length) {
    $("draftCards").innerHTML = "";
    return;
  }
  $("draftCards").innerHTML = items.map((item, index) => {
    if (item.pending && !item.task) return `<article class="draft-card"><div class="parse-line"><span class="spinner"></span><span>正在解析：${esc(item.url)}</span></div></article>`;
    if (!item.task) return `<article class="draft-card failed"><div class="draft-card-head"><span class="file-badge">!</span><div class="draft-card-main"><strong>解析失败</strong><p class="draft-url" title="${esc(item.url)}">${esc(item.url)}</p><div class="task-error">${esc(item.error || "未知解析错误")}</div></div><button class="btn tiny secondary" type="button" data-action="retry-draft" data-index="${index}">重试</button></div></article>`;
    const task = item.task;
    const files = Array.isArray(task.files) ? task.files : [];
    const categories = app.state.categories || [];
    return `<article class="draft-card" data-draft-card="${index}"><div class="draft-card-head"><span class="file-badge">${taskIcon(task)}</span><div class="draft-card-main"><strong>${esc(packName(task.packId))}</strong><p class="draft-url" title="${esc(item.url)}">${esc(item.url)}</p></div><span class="status-badge status-completed">解析成功</span></div><div class="draft-card-controls"><div><label class="field-label" for="draft-name-${index}">任务名称</label><input id="draft-name-${index}" class="draft-name-input" type="text" data-draft-name="${index}" value="${esc(task.name)}" data-original="${esc(task.name)}"></div><div><label class="field-label" for="draft-category-${index}">分类</label><select id="draft-category-${index}" data-draft-category="${index}"><option value="">未分类</option>${categories.map(category => `<option value="${esc(category.categoryId)}" ${category.categoryId === task.category ? "selected" : ""}>${esc(category.name)}</option>`).join("")}</select></div><button class="btn secondary" type="button" data-action="edit-draft" data-index="${index}">编辑任务参数</button></div><div class="draft-card-meta"><span>大小：${esc(fmtBytes(task.size))}</span><span>目录：${esc(task.dir)}</span><span>文件：${files.filter(file => file.selected).length}/${files.length}</span></div>${files.length ? `<details class="draft-files"><summary>选择下载文件（${files.filter(file => file.selected).length}/${files.length}）</summary><div class="file-check-list">${files.map(file => `<label class="file-check"><input type="checkbox" data-draft-file="${Number(file.index)}" ${file.selected ? "checked" : ""}><span>${esc(file.path)}</span><small>${esc(fmtBytes(file.size))}</small></label>`).join("")}</div></details>` : ""}</article>`;
  }).join("");
}
function draftPayload() {
  return {
    urls: lines($("draftUrls").value),
    dir: $("draftDir").value.trim(),
    subworkerCount: clamp($("draftThreads").value, 1, 256),
  };
}
async function submitDraftUrls() {
  clearTimeout(app.draftDebounce);
  app.draftDebounce = 0;
  if (app.draftPosting) {
    app.draftPostAgain = true;
    return new Promise(resolve => app.draftWaiters.push(resolve));
  }
  app.draftPosting = true;
  renderDraft();
  try {
    const data = await api("/api/draft/urls", { method: "POST", body: draftPayload() });
    setDraft(data);
  } catch (error) {
    toast(error.message, "error");
    $("draftParseLine").classList.remove("hidden");
    $("draftParseText").textContent = error.message;
  } finally {
    app.draftPosting = false;
    renderDraft();
    if (app.draftPostAgain) { app.draftPostAgain = false; await submitDraftUrls(); }
    app.draftWaiters.splice(0).forEach(resolve => resolve());
  }
}
function scheduleDraftParse(delay = 800) {
  clearTimeout(app.draftDebounce);
  app.draftDebounce = setTimeout(submitDraftUrls, delay);
}
async function editDraftItem(index, payload, button = null, preserveFocus = false) {
  const item = app.draft.items[Number(index)];
  if (!item?.task) return;
  const result = await guard(button, () => api("/api/draft/item", { method: "POST", body: { url: item.url, ...payload } }));
  if (result) setDraft(result, preserveFocus);
}
async function confirmDraft(autoStart, button) {
  await guard(button, async () => {
    if (app.draftDebounce || app.draftPosting) await submitDraftUrls();
    const data = await api("/api/draft/confirm", { method: "POST", body: { autoStart } });
    const count = Array.isArray(data.addedTaskIds) ? data.addedTaskIds.length : 0;
    app.draft = data;
    $("draftUrls").value = "";
    app.draft = { items: [], canConfirm: false, pending: false };
    await refreshState();
    navigate("tasks");
    toast(`已添加 ${count} 个任务${autoStart ? "并开始下载" : "，稍后可手动开始"}`, "success");
  });
}
async function cancelDraft(button) {
  clearTimeout(app.draftDebounce);
  await guard(button, async () => {
    await api("/api/draft/clear", { method: "POST", body: {} });
    app.draft = { items: [], canConfirm: false, pending: false };
    $("draftUrls").value = "";
    renderDraft(false);
    navigate("tasks");
  }, "已清空草稿");
}
function openBatch() {
  app.batchUrls = [];
  $("batchPreview").innerHTML = "";
  $("batchConfirmBtn").disabled = true;
  openDialog("batchDialog");
}
async function previewBatch(button) {
  const template = $("batchTemplate").value.trim();
  if (!template) { toast("请输入批量链接模板", "error"); return; }
  const data = await guard(button, () => api("/api/batch", { method: "POST", body: { template } }));
  if (!data) return;
  app.batchUrls = Array.isArray(data.urls) ? data.urls : [];
  const preview = app.batchUrls.slice(0, 10);
  const showLast = app.batchUrls.length > 10;
  $("batchPreview").innerHTML = `<p class="batch-count">共 ${fmtNumber(app.batchUrls.length)} 条链接，预览前 10 条${showLast ? "和最后一条" : ""}</p>${preview.map(url => `<div class="batch-url">${esc(url)}</div>`).join("")}${showLast ? `<div class="batch-url">…</div><div class="batch-url">${esc(app.batchUrls[app.batchUrls.length - 1])}</div>` : ""}`;
  $("batchConfirmBtn").disabled = app.batchUrls.length === 0;
}
function confirmBatch() {
  const merged = unique([...lines($("draftUrls").value), ...app.batchUrls]);
  $("draftUrls").value = merged.join("\n");
  closeDialog("batchDialog");
  scheduleDraftParse(50);
}

function supportedExtensions() {
  const result = new Set();
  for (const pack of app.state.packs || []) {
    for (const type of pack.fileTypes || []) {
      for (const extension of type.extensions || []) {
        const text = String(extension || "").toLowerCase();
        if (text) result.add(text.startsWith(".") ? text : `.${text}`);
      }
    }
  }
  return result;
}
function openFolderBrowser(mode, target = "", reparse = false) {
  app.folder = { mode, target, reparse, current: "", parent: "", selected: new Set(), loading: false };
  $("folderTitle").textContent = mode === "import" ? "导入文件" : mode === "file" ? "选择文件" : "选择下载位置";
  $("folderSubtitle").textContent = mode === "import" ? "可勾选飞牛授权目录中的文件，或从电脑上传" : "仅显示飞牛已授权的位置";
  $("folderConfirmBtn").textContent = mode === "import" ? "导入选中文件" : mode === "file" ? "选择文件" : "选择当前目录";
  const uploadBtn = $("folderUploadBtn");
  if (uploadBtn) uploadBtn.classList.toggle("hidden", mode !== "import");
  const uploadInput = $("uploadFilesInput");
  if (uploadInput) {
    if (mode === "import") {
      const extensions = Array.from(supportedExtensions());
      if (extensions.length) uploadInput.setAttribute("accept", extensions.join(","));
      else uploadInput.removeAttribute("accept");
    }
    uploadInput.value = "";
  }
  openDialog("folderDialog");
  loadFolders("");
}
async function loadFolders(path = "") {
  if (!app.folder || app.folder.loading) return;
  const context = app.folder;
  context.loading = true;
  setLoading(1);
  $("folderEntries").innerHTML = `<div class="empty-state"><span class="spinner"></span><p>正在读取授权目录…</p></div>`;
  try {
    const includeFiles = context.mode === "import" || context.mode === "file";
    const query = new URLSearchParams();
    if (path) query.set("path", path);
    if (includeFiles) query.set("files", "1");
    const data = await api(`/api/folders${query.size ? `?${query}` : ""}`);
    if (app.folder !== context) return;
    context.current = data.current || "";
    context.parent = data.parent || "";
    $("folderCurrent").textContent = data.current || "飞牛授权目录";
    $("folderCurrent").title = data.current || "飞牛授权目录";
    $("folderUpBtn").disabled = !data.parent;
    const extensions = context.mode === "import" ? supportedExtensions() : null;
    const files = (data.files || []).filter(file => !extensions || Array.from(extensions).some(extension => file.name.toLowerCase().endsWith(extension)));
    const entries = (data.entries || []).map(folder => `<button class="folder-entry" type="button" data-folder-path="${esc(folder.path)}"><span class="entry-icon">▰</span><span>${esc(folder.name)}</span><small>${folder.root ? "授权目录" : "文件夹"}</small><span>›</span></button>`).join("");
    const fileEntries = files.map(file => `<label class="folder-entry file"><input type="${context.mode === "file" ? "radio" : "checkbox"}" name="folder-file" data-folder-file="${esc(file.path)}" ${context.selected.has(file.path) ? "checked" : ""}><span class="entry-icon">≡</span><span>${esc(file.name)}</span><small>${esc(fmtBytes(file.size))}</small></label>`).join("");
    $("folderEntries").innerHTML = entries + fileEntries || `<div class="empty-state"><span class="empty-illustration">▰</span><h3>这里没有可显示的内容</h3><p>${context.mode === "import" ? "当前目录没有支持导入的文件或子目录" : "可以直接选择当前目录"}</p></div>`;
    renderFolderSelection();
  } catch (error) {
    $("folderEntries").innerHTML = `<div class="empty-state error-state"><h3>目录读取失败</h3><p>${esc(error.message)}</p></div>`;
    toast(error.message, "error");
  } finally {
    context.loading = false;
    setLoading(-1);
  }
}
function renderFolderSelection() {
  if (!app.folder) return;
  const count = app.folder.selected.size;
  $("folderSelection").classList.toggle("hidden", app.folder.mode === "dir");
  $("folderSelection").textContent = count ? `已选择 ${count} 个文件` : app.folder.mode === "import" ? "请勾选一个或多个文件" : "请选择一个文件";
  $("folderConfirmBtn").disabled = app.folder.mode === "dir" ? !app.folder.current : count === 0;
}
async function confirmFolder(button) {
  const context = app.folder;
  if (!context) return;
  if (context.mode === "dir") {
    const input = $(context.target);
    if (input && context.current) {
      input.value = context.current;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    closeDialog("folderDialog");
    return;
  }
  if (context.mode === "file") {
    const input = $(context.target);
    const path = Array.from(context.selected)[0];
    if (input && path) {
      input.value = path;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    closeDialog("folderDialog");
    return;
  }
  await guard(button, async () => {
    const data = await api("/api/draft/import", { method: "POST", body: { paths: Array.from(context.selected) } });
    app.draft = data;
    $("draftUrls").value = (data.items || []).map(item => item.url).join("\n");
    closeDialog("folderDialog");
    renderDraft(false);
  }, "文件已加入草稿");
}

function setFolderUploadState(active, text = "") {
  const button = $("folderUploadBtn");
  if (button) button.disabled = active;
  const confirm = $("folderConfirmBtn");
  if (confirm) confirm.disabled = active || !app.folder || app.folder.selected.size === 0;
  if (active) {
    const entries = $("folderEntries");
    if (entries) entries.innerHTML = `<div class="empty-state"><span class="spinner"></span><p>正在上传 ${esc(text)}</p></div>`;
  }
}

function uploadLocalFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/upload?name=${encodeURIComponent(file.name)}`);
    xhr.responseType = "json";
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      const data = xhr.response || {};
      if (xhr.status >= 200 && xhr.status < 300 && data.path) resolve(data);
      else reject(new Error(data.error || `上传失败（HTTP ${xhr.status}）`));
    };
    xhr.onerror = () => reject(new Error("上传失败，请检查网络连接"));
    xhr.send(file);
  });
}

async function uploadLocalFiles(input) {
  const files = Array.from(input.files || []);
  input.value = "";
  const context = app.folder;
  if (!files.length || !context || context.mode !== "import") return;
  const extensions = supportedExtensions();
  const accepted = files.filter(file => {
    const name = file.name.toLowerCase();
    const ok = !extensions.size || Array.from(extensions).some(extension => name.endsWith(extension));
    if (!ok) toast(`已跳过不支持的文件：${file.name}`, "error");
    return ok;
  });
  if (!accepted.length) return;
  const paths = [];
  try {
    for (let index = 0; index < accepted.length; index += 1) {
      const file = accepted[index];
      setFolderUploadState(true, `${index + 1}/${accepted.length} ${file.name}`);
      const data = await uploadLocalFile(file, ratio => {
        setFolderUploadState(true, `${index + 1}/${accepted.length} ${file.name} ${Math.round(ratio * 100)}%`);
      });
      paths.push(data.path);
    }
    const data = await api("/api/draft/import", { method: "POST", body: { paths: [...Array.from(context.selected), ...paths] } });
    app.draft = data;
    $("draftUrls").value = (data.items || []).map(item => item.url).join("\n");
    closeDialog("folderDialog");
    renderDraft(false);
    toast(`已导入 ${paths.length} 个本地文件`);
  } catch (error) {
    toast(error.message, "error");
    if (app.folder === context && $("folderDialog").open) await loadFolders(context.current || "");
  } finally {
    setFolderUploadState(false);
  }
}

function openPlan() {
  const plan = app.state.plan || {};
  $("planAction").value = plan.action || "shutdown";
  $("planFile").value = plan.filePath || "";
  $("planFileRow").classList.toggle("hidden", $("planAction").value !== "open_file");
  $("clearPlanBtn").disabled = !plan.action;
  openDialog("planDialog");
}
async function savePlan(button) {
  const action = $("planAction").value;
  const filePath = $("planFile").value.trim();
  if (action === "open_file" && !filePath) { toast("请选择计划打开的文件", "error"); return; }
  if (["shutdown", "restart", "sleep", "quit"].includes(action)) {
    const names = { shutdown: "关机", restart: "重启", sleep: "睡眠", quit: "退出应用" };
    const { ok } = await askConfirm({ title: `确认设置${names[action]}计划`, message: `全部下载任务完成后，系统将执行“${names[action]}”。这会影响 NAS 上的其他服务或当前工作，确定继续吗？`, confirmText: `确认${names[action]}`, danger: true });
    if (!ok) return;
  }
  await guard(button, async () => {
    const data = await api("/api/plan", { method: "POST", body: { operation: "set", action, filePath } });
    app.state.plan = data.plan;
    closeDialog("planDialog");
  }, "计划任务已保存");
}
async function clearPlan(button) {
  await guard(button, async () => {
    const data = await api("/api/plan", { method: "POST", body: { operation: "clear" } });
    app.state.plan = data.plan;
    closeDialog("planDialog");
  }, "计划任务已取消");
}

async function ensureConfig() {
  if (app.configLoaded) return app.configItems;
  if (app.configLoading) return app.configLoading;
  app.configLoading = api("/api/config").then(data => {
    app.configItems = Array.isArray(data.items) ? data.items : [];
    app.configLoaded = true;
    syncSpecialConfig();
    return app.configItems;
  }).finally(() => { app.configLoading = null; });
  return app.configLoading;
}
function findConfig(...names) {
  const wanted = names.map(normalizeKey);
  return app.configItems.find(item => wanted.includes(normalizeKey(item.key)) || wanted.includes(normalizeKey(item.name)) || wanted.some(name => normalizeKey(item.key).endsWith(name)));
}
function syncSpecialConfig() {
  const enabled = findConfig("isSpeedLimitEnabled");
  const limitation = findConfig("speedLimitation");
  if (enabled && document.activeElement !== $("rateEnabled")) $("rateEnabled").checked = Boolean(enabled.value);
  if (limitation && document.activeElement !== $("rateValue")) $("rateValue").value = Math.round((Number(limitation.value) || 4096) / 1024);
  const preBlock = findConfig("preBlockNum");
  if (preBlock) {
    const min = Number(preBlock.range?.[0]) || 1;
    const max = Number(preBlock.range?.[1]) || 256;
    for (const input of [$("draftThreads"), $("draftThreadsRange")]) { input.min = min; input.max = max; }
    if (!app.configDirty.has(preBlock.key) && document.activeElement !== $("draftThreads") && document.activeElement !== $("draftThreadsRange")) {
      const value = clamp(preBlock.value || 8, min, max);
      $("draftThreads").value = value;
      $("draftThreadsRange").value = value;
      $("draftThreadsValue").textContent = value;
    }
  }
  if (!$("draftDir").value && app.state.defaultDir) $("draftDir").value = app.state.defaultDir;
}
async function saveRate(button) {
  await ensureConfig();
  const enabled = findConfig("isSpeedLimitEnabled");
  const limitation = findConfig("speedLimitation");
  if (!enabled || !limitation) { toast("后端未提供限速配置", "error"); return; }
  const kb = Number($("rateValue").value);
  if (!Number.isFinite(kb) || kb <= 0) { toast("限速值必须是大于 0 的 KB/s 数值", "error"); return; }
  const low = Number(limitation.range?.[0] || 1024) / 1024;
  const high = Number(limitation.range?.[1] || 104857600) / 1024;
  if (kb < low || kb > high) { toast(`限速值应在 ${low} 到 ${high} KB/s 之间`, "error"); return; }
  await guard(button, async () => {
    const data = await api("/api/config", { method: "POST", body: { values: { [enabled.key]: $("rateEnabled").checked, [limitation.key]: Math.round(kb * 1024) } } });
    app.configItems = data.items || app.configItems;
    syncSpecialConfig();
  }, "下载限速已应用");
}

async function loadRuntimes(background = false) {
  if (app.runtimesLoading || app.page !== "runtimes") return;
  app.runtimesLoading = true;
  if (!background) {
    setLoading(1);
    if (!app.runtimesLoaded) $("runtimeList").innerHTML = `<div class="empty-state"><span class="spinner"></span><h3>正在检测运行时</h3></div>`;
  }
  try {
    const data = await api("/api/runtimes");
    app.runtimes = Array.isArray(data.runtimes) ? data.runtimes : [];
    app.runtimesLoaded = true;
    app.runtimesError = "";
    renderRuntimes();
  } catch (error) {
    app.runtimesError = error.message;
    if (!background || !app.runtimesLoaded) renderLoadError("runtimeList", error.message, "reload-runtimes");
  } finally { app.runtimesLoading = false; if (!background) setLoading(-1); }
}
function renderRuntimes() {
  if (!app.runtimes.length) {
    $("runtimeList").innerHTML = `<div class="empty-state"><span class="empty-illustration">▣</span><h3>没有需要管理的运行时</h3><p>当前功能包未声明运行时依赖。</p></div>`;
    return;
  }
  $("runtimeList").innerHTML = app.runtimes.map(runtime => {
    const status = runtime.installing ? "安装中" : runtime.isAppManaged ? "已安装 · 应用管理" : runtime.path ? "已发现 · 外部安装" : "未安装";
    return `<article class="runtime-card card"><div class="runtime-head"><span class="file-badge">▣</span><div><h3>${esc(runtime.title || runtime.name || runtime.id)}</h3><p>${esc(runtime.description || runtime.name || "下载组件运行时")}</p></div><span class="status-badge ${runtime.installing ? "status-running" : runtime.path ? "status-completed" : "status-waiting"}">${esc(status)}</span></div><dl class="runtime-meta"><div><dt>当前版本</dt><dd>${esc(runtime.version || "未检测")}</dd></div><div><dt>最新版本</dt><dd>${esc(runtime.latestVersion || "未检测")}</dd></div><div class="wide"><dt>路径</dt><dd>${esc(runtime.path || "未找到可执行文件")}</dd></div>${runtime.detail ? `<div class="wide"><dt>版本详情</dt><dd>${esc(runtime.detail)}</dd></div>` : ""}</dl>${runtime.installing ? `<div class="runtime-progress"><div class="progress-row"><div class="progress-track"><div class="progress-fill" style="width:${clamp(runtime.progress, 0, 100)}%"></div></div><span>${clamp(runtime.progress, 0, 100).toFixed(0)}%</span></div></div>` : ""}${runtime.error ? `<div class="task-error">${esc(runtime.error)}</div>` : ""}<div class="runtime-actions"><button class="btn secondary" type="button" data-runtime-action="probe" data-id="${esc(runtime.id)}" ${runtime.installing ? "disabled" : ""}>检测版本</button><button class="btn primary" type="button" data-runtime-action="install" data-id="${esc(runtime.id)}" ${!runtime.canInstall || runtime.installing ? "disabled" : ""}>${runtime.path ? "重新安装 / 更新" : "安装"}</button><button class="btn danger-soft" type="button" data-runtime-action="delete" data-id="${esc(runtime.id)}" ${!runtime.isAppManaged || runtime.installing ? "disabled" : ""}>删除</button></div></article>`;
  }).join("");
}
async function runtimeAction(action, id, button) {
  const runtime = app.runtimes.find(item => item.id === id);
  if (!runtime) return;
  if (action === "delete") {
    const { ok } = await askConfirm({ title: "删除运行时", message: `确定删除“${runtime.title || runtime.name}”吗？依赖它的下载功能可能无法使用。`, confirmText: "删除运行时", danger: true });
    if (!ok) return;
  }
  await guard(button, async () => {
    const data = await api(`/api/runtimes/${action}`, { method: "POST", body: { id, version: runtime.latestVersion || "" } });
    if (data.runtime) {
      const index = app.runtimes.findIndex(item => item.id === id);
      if (index >= 0) app.runtimes[index] = data.runtime;
    }
    renderRuntimes();
  }, action === "probe" ? "运行时版本检测完成" : action === "install" ? "运行时安装完成" : "运行时已删除");
}

const GROUP_NAMES = {
  GeneralDownload: "常规下载", Category: "分类管理", Browser: "浏览器扩展", Aria2Rpc: "Aria2 RPC 兼容",
  Personalization: "个性化", Software: "软件", Notice: "通知", Network: "网络与身份", UI: "界面",
  M3U8: "M3U8 功能包", Bilibili: "哔哩哔哩功能包", YtDlp: "视频平台功能包", Arxiv: "arXiv 功能包",
  BitTorrent: "BitTorrent 功能包", ED2k: "ED2K 功能包", FFmpeg: "FFmpeg 功能包", FTP: "FTP 功能包",
  HuggingFace: "Hugging Face 功能包", GitHub: "GitHub 功能包", WrappedLink: "链接解析功能包",
  Material: "资源下载功能包",
};
const CONFIG_NAMES = {
  downloadfolder: "下载路径", uselastfolder: "使用上次下载目录", maxtasknum: "最大同时下载数",
  nameconflict: "同名文件处理", removemissingtasks: "移除文件缺失的任务", isspeedlimitenabled: "启用下载限速",
  speedlimitation: "下载速度上限（字节/秒）", shouldverifyssl: "验证 SSL 证书", proxyserver: "代理服务器",
  recentcustomproxy: "最近自定义代理", preblocknum: "预分配线程数", autospeedup: "自动提速",
  preservelastmodified: "保留文件修改时间", deletefilesonremove: "删除任务时删除文件", maxreassignsize: "线程重分配阈值",
  enablecategory: "启用分类规则", categoryrules: "分类规则", enablebrowserextension: "启用浏览器扩展",
  browserextensionpairtoken: "浏览器扩展配对令牌", autoselectport: "自动选择端口", port: "监听端口",
  enableraisewindowwhenreceivemsg: "接管浏览器下载时弹出草稿", urlschemeregistered: "注册 URL 协议",
  enabled: "启用功能", token: "访问令牌", emulatefingerprint: "模拟 Aria2 指纹", thememode: "主题模式",
  backgroundeffect: "背景效果", dpiscale: "界面缩放", language: "界面语言", checkupdateatstartup: "启动时检查更新",
  autorun: "开机自动运行", closemode: "关闭窗口行为", clipboardlistener: "监听剪贴板", clipboardrequest: "响应剪贴板请求",
  style: "通知方式", soundenabled: "通知声音", taskpopupplace: "任务通知位置", clipboardignoredpacks: "忽略剪贴板的功能包",
  clientprofile: "默认模拟身份", shouldusesystemdns: "使用系统 DNS", headerspresets: "Headers 预设（JSON 高级编辑）",
  currentheaderspreset: "当前 Headers 预设", identitypresets: "网络身份预设（JSON 高级编辑）",
  installfolder: "运行时安装目录", associatefiletypes: "关联文件类型", associateurischemes: "关联链接协议",
  outputformat: "默认输出格式", subtitleformat: "字幕格式", defaultaudioselection: "默认音轨选择",
  subtitlelanguages: "默认字幕语言", adkeyword: "广告分片关键词", nodateinfo: "不写入日期信息",
  allowhlsmultiextmap: "允许 HLS 多重 EXT-MAP", threadcount: "下载线程数", retrycount: "重试次数",
  requesttimeout: "请求超时（秒）", concurrentdownload: "并发下载分片", checksegmentscount: "检查分片数量",
  appendurlparams: "附加 URL 参数", decryptionengine: "解密引擎", decryptionbinarypath: "解密程序路径",
  decryptionkeyfile: "默认 KEY 文本文件", mp4realtimedecryption: "MP4 实时解密", livewaittime: "直播等待时间",
  livetakecount: "直播录制分片数", usercookie: "用户 Cookie", defaultquality: "默认视频画质",
  defaultaudioquality: "默认音频质量", defaultdanmaku: "默认弹幕格式", alternativequality: "备用画质",
  embedmetadata: "嵌入元数据", embedchapters: "嵌入章节", videocodec: "视频编码", downloadsource: "下载 TeX 源码",
  downloadbibtex: "下载 BibTeX", enabledht: "启用 DHT", enablelsd: "启用本地服务发现", enableutp: "启用 uTP",
  encryptionmode: "加密模式", enablewebtrackers: "启用 Web Tracker", autorefreshwebtrackers: "自动更新 Web Tracker",
  parseonlinetorrent: "在线解析种子", savemagnettorrentfile: "保存磁力种子文件", seedratiolimitpercent: "做种分享率限制（%）",
  seedtimelimitminutes: "做种时间限制（分钟）", sharingtimelimitminutes: "做种时间限制（分钟）",
  connectionslimit: "最大连接数", uploadratelimit: "上传速度限制", listenport: "监听端口", metadatatimeout: "元数据超时",
  sequentialdownload: "顺序下载", storagemode: "存储模式", webtrackersources: "Web Tracker 来源",
  webtrackercustomlist: "自定义 Web Tracker 列表", enablekad: "启用 Kad 网络", enableupnp: "启用 UPnP",
  serverlistsources: "服务器列表来源", nodelistsources: "节点列表来源", shouldrefreshlists: "自动刷新列表",
  selectedsite: "下载站点", customsite: "自定义站点", accesstoken: "访问令牌",
};
function groupName(group) { return GROUP_NAMES[group] || `${String(group || "其他").replace(/([a-z])([A-Z])/g, "$1 $2")} 配置`; }
function configName(item) {
  const name = normalizeKey(item.name || String(item.key).split(".").pop());
  return CONFIG_NAMES[name] || `${String(item.name || item.key).replace(/([a-z])([A-Z])/g, "$1 $2")}`;
}
function isCategoryConfig(item) { return normalizeKey(item.key).endsWith("categoryrules") || normalizeKey(item.name) === "categoryrules"; }
function enumLabel(value) {
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  const labels = { keepBoth: "保留两者", overwrite: "覆盖", ask: "每次询问", auto: "自动", Auto: "自动", raw: "原始", best: "最佳", all: "全部", none: "无", None: "无", mp4: "MP4", mkv: "MKV" };
  return labels[value] || String(value);
}
async function loadSettings() {
  renderCategories();
  $("categoryManager").classList.remove("hidden");
  if (app.configLoaded) { renderSettings(); return; }
  $("settingsGroups").innerHTML = `<div class="empty-state"><span class="spinner"></span><h3>正在读取设置</h3></div>`;
  setLoading(1);
  try { await ensureConfig(); renderSettings(); }
  catch (error) { renderLoadError("settingsGroups", error.message, "reload-settings"); }
  finally { setLoading(-1); }
}
function isProxyConfig(item) { return normalizeKey(item.key).endsWith("proxyserver"); }
function isRecentProxyConfig(item) { return normalizeKey(item.key).endsWith("recentcustomproxy"); }
function proxyParts(value) {
  const match = String(value || "").match(/^(socks4|socks5|socks5h|https?):\/\/(?:([^:@]+):([^@]*)@)?([^:]+):(\d+)$/i);
  return match ? { protocol: match[1].toLowerCase(), user: match[2] || "", password: match[3] || "", host: match[4] || "", port: match[5] || "" } : { protocol: "http", user: "", password: "", host: "", port: "" };
}
function proxyControlHtml(item) {
  const key = esc(item.key);
  const mode = item.value === "Auto" || item.value === "Off" ? item.value : "Custom";
  const recent = findConfig("recentcustomproxy")?.value || (mode === "Custom" ? item.value : "");
  const parts = proxyParts(recent);
  const checked = value => mode === value ? "checked" : "";
  const disabled = mode !== "Custom" ? "disabled" : "";
  return `<div class="proxy-settings" data-proxy-root data-config-key="${key}"><input type="hidden" data-config-key="${key}" data-config-primary="1" value="${esc(item.value)}"><div class="proxy-modes"><label><input type="radio" name="proxyMode" value="Off" data-proxy-mode ${checked("Off")}> 不使用代理</label><label><input type="radio" name="proxyMode" value="Auto" data-proxy-mode ${checked("Auto")}> 自动检测系统代理</label><label><input type="radio" name="proxyMode" value="Custom" data-proxy-mode ${checked("Custom")}> 使用自定义代理</label></div><fieldset class="proxy-custom" data-proxy-custom ${disabled}><div class="proxy-address"><select data-proxy-field="protocol" aria-label="代理协议">${["http", "https", "socks4", "socks5", "socks5h"].map(value => `<option value="${value}" ${parts.protocol === value ? "selected" : ""}>${value}</option>`).join("")}</select><span>://</span><input type="text" data-proxy-field="host" value="${esc(parts.host)}" placeholder="代理 IP 地址" aria-label="代理 IP 地址"><span>:</span><input type="number" data-proxy-field="port" value="${esc(parts.port)}" min="1" max="65535" placeholder="端口" aria-label="代理端口"></div><div class="proxy-credentials"><input type="text" data-proxy-field="user" value="${esc(parts.user)}" placeholder="用户名（可选）" aria-label="代理用户名" autocomplete="off"><input type="password" data-proxy-field="password" value="${esc(parts.password)}" placeholder="密码（可选）" aria-label="代理密码" autocomplete="new-password"></div></fieldset><small class="proxy-help">使用 SOCKS5 可兼容全部下载方式；自定义内容会保存为最近使用的代理。</small></div>`;
}
function updateProxyVisibility(root) {
  const mode = root?.querySelector('[data-proxy-mode]:checked')?.value;
  const fieldset = root?.querySelector("[data-proxy-custom]");
  if (fieldset) fieldset.disabled = mode !== "Custom";
}
function markProxyDirty(element) {
  const root = element.closest("[data-proxy-root]");
  if (!root) return;
  updateProxyVisibility(root);
  const primary = root.querySelector('[data-config-primary="1"]');
  if (primary) markConfigDirty(primary);
}
function readProxyValue() {
  const root = document.querySelector("[data-proxy-root]");
  if (!root) throw new Error("找不到代理设置控件");
  const mode = root.querySelector('[data-proxy-mode]:checked')?.value || "Auto";
  if (mode === "Auto" || mode === "Off") return { server: mode, recent: null };
  const field = name => root.querySelector(`[data-proxy-field="${name}"]`)?.value.trim() || "";
  const protocol = field("protocol");
  const host = field("host");
  const port = Number(field("port"));
  const user = field("user");
  const password = field("password");
  if (!/^(socks4|socks5|socks5h|https?)$/.test(protocol)) throw new Error("请选择有效的代理协议");
  const isIpv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(host) && host.split(".").every(part => Number(part) <= 255);
  const isDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,6}$/i.test(host);
  if (!isIpv4 && !isDomain) throw new Error("代理地址应为有效 IPv4 地址或域名");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("代理端口应在 1 到 65535 之间");
  if (user && !/^\w+$/.test(user)) throw new Error("代理用户名只能包含字母、数字和下划线");
  if (password && !user) throw new Error("填写代理密码时也需要填写用户名");
  if (user && !password) throw new Error("填写代理用户名时也需要填写密码");
  if (password && !/^[\w!@#$%^&*()]+$/.test(password)) throw new Error("代理密码包含不支持的字符");
  const credential = user ? `${user}:${password}@` : "";
  const url = `${protocol}://${credential}${host}:${port}`;
  return { server: url, recent: url };
}
function configControlHtml(item) {
  if (isProxyConfig(item)) return proxyControlHtml(item);
  const key = esc(item.key);
  const common = `data-config-key="${key}" data-config-primary="1"`;
  if (item.type === "bool") return `<label class="switch-label"><input type="checkbox" ${common} ${item.value ? "checked" : ""}><span class="switch"></span><span>${item.value ? "已开启" : "已关闭"}</span></label>`;
  if (item.type === "enum") {
    const options = Array.isArray(item.options) ? item.options : [];
    return `<select ${common}>${options.map(option => `<option value="${esc(String(option))}" ${String(option) === String(item.value) ? "selected" : ""}>${esc(enumLabel(option))}</option>`).join("")}</select>`;
  }
  if (item.type === "range") {
    const min = Number(item.range?.[0]) || 0;
    const max = Number(item.range?.[1]) || 100;
    return `<div class="range-control"><input type="range" data-config-key="${key}" min="${min}" max="${max}" value="${esc(item.value)}" aria-label="${esc(configName(item))}滑块"><input type="number" ${common} min="${min}" max="${max}" value="${esc(item.value)}"></div>`;
  }
  if (item.type === "path") return `<div class="path-input"><input type="text" ${common} value="${esc(item.value || "")}"><button class="btn secondary" type="button" data-action="pick-config-folder" data-key="${key}">位置</button></div>`;
  if (["list", "dict"].includes(item.type)) return `<div class="json-control"><textarea ${common} rows="4" spellcheck="false">${esc(jsonText(item.value))}</textarea><small>${item.type === "list" ? "JSON 数组" : "JSON 对象"}</small></div>`;
  if (["int", "float"].includes(item.type)) return `<input type="number" ${common} value="${esc(item.value)}" ${item.type === "float" ? 'step="any"' : 'step="1"'}>`;
  return `<input type="text" ${common} value="${esc(item.value ?? "")}">`;
}
function renderSettings() {
  if (!app.configLoaded) return;
  const groups = new Map();
  for (const item of app.configItems) {
    if (isCategoryConfig(item) || isRecentProxyConfig(item)) continue;
    // 检测更新已集中到独立页面，设置里不再提供“启动时检查更新”。
    if (normalizeKey(item.key) === "checkupdateatstartup") continue;
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group).push(item);
  }
  $("settingsGroups").innerHTML = Array.from(groups.entries()).map(([group, items]) => `<section class="settings-group card" data-settings-group="${esc(group)}" data-group-search="${esc(`${groupName(group)} ${group}`.toLowerCase())}"><header><span class="group-icon">⚙</span><h3>${esc(groupName(group))}</h3><small>${items.length} 项</small></header><div>${items.map(item => `<div class="config-item ${app.configDirty.has(item.key) ? "dirty" : ""}" data-config-row="${esc(item.key)}"><div class="config-label"><strong>${esc(configName(item))}${item.restart ? '<span class="restart-badge">重启生效</span>' : ""}</strong><small>${esc(item.key)}</small></div><div class="config-control">${configControlHtml(item)}</div></div>`).join("")}</div></section>`).join("") || `<div class="empty-state"><h3>没有可修改的设置</h3></div>`;
  updateConfigDirtyUi();
}
function configInputs(key) { return $$('[data-config-key]').filter(input => input.dataset.configKey === key); }
function markConfigDirty(input) {
  const key = input.dataset.configKey;
  const item = app.configItems.find(candidate => candidate.key === key);
  if (!item) return;
  if (item.type === "range") {
    for (const pair of configInputs(key)) {
      if (pair !== input) pair.value = input.value;
    }
  }
  if (item.type === "bool") {
    const text = input.closest(".switch-label")?.querySelector("span:last-child");
    if (text) text.textContent = input.checked ? "已开启" : "已关闭";
  }
  app.configDirty.add(key);
  const row = $$('[data-config-row]').find(element => element.dataset.configRow === key);
  row?.classList.add("dirty");
  updateConfigDirtyUi();
}
function updateConfigDirtyUi() {
  const count = app.configDirty.size;
  $("configDirtyCount").textContent = count;
  $("configDirtyCount").classList.toggle("hidden", count === 0);
  $("settingsHint").textContent = count ? `${count} 项未保存更改` : "更改后请点击保存";
}
function readConfigValue(item) {
  if (isProxyConfig(item)) return readProxyValue().server;
  const input = configInputs(item.key).find(candidate => candidate.dataset.configPrimary === "1");
  if (!input) throw new Error(`找不到配置控件：${item.key}`);
  if (item.type === "bool") return input.checked;
  if (["list", "dict"].includes(item.type)) {
    let value;
    try { value = JSON.parse(input.value); }
    catch (error) { throw new Error(`${configName(item)} 的 JSON 无效：${error.message}`); }
    if (item.type === "list" && !Array.isArray(value)) throw new Error(`${configName(item)} 必须是 JSON 数组`);
    if (item.type === "dict" && (!value || Array.isArray(value) || typeof value !== "object")) throw new Error(`${configName(item)} 必须是 JSON 对象`);
    return value;
  }
  if (item.type === "enum") {
    const option = (item.options || []).find(candidate => String(candidate) === input.value);
    return option === undefined ? input.value : option;
  }
  if (["range", "int", "float"].includes(item.type)) {
    const value = Number(input.value);
    if (!Number.isFinite(value) || item.type !== "float" && !Number.isInteger(value)) throw new Error(`${configName(item)} 必须是有效${item.type === "float" ? "数字" : "整数"}`);
    if (item.type === "range" && item.range && (value < Number(item.range[0]) || value > Number(item.range[1]))) throw new Error(`${configName(item)} 应在 ${item.range[0]} 到 ${item.range[1]} 之间`);
    return value;
  }
  return input.value;
}
async function saveConfig(button) {
  if (!app.configDirty.size) { toast("没有需要保存的更改"); return; }
  const values = {};
  try {
    for (const key of app.configDirty) {
      const item = app.configItems.find(candidate => candidate.key === key);
      if (item) values[item.key] = readConfigValue(item);
    }
    const proxyItem = app.configItems.find(isProxyConfig);
    const recentItem = app.configItems.find(isRecentProxyConfig);
    if (proxyItem && recentItem && Object.hasOwn(values, proxyItem.key)) {
      const recent = readProxyValue().recent;
      if (recent !== null) values[recentItem.key] = recent;
    }
  } catch (error) { toast(error.message, "error"); return; }
  await guard(button, async () => {
    const data = await api("/api/config", { method: "POST", body: { values } });
    const restart = app.configItems.some(item => Object.hasOwn(values, item.key) && item.restart);
    app.configItems = Array.isArray(data.items) ? data.items : app.configItems;
    Object.keys(values).forEach(key => app.configDirty.delete(key));
    renderSettings();
    syncSpecialConfig();
    await refreshState();
    if (restart) toast("部分配置需要重启应用后生效", "info", 6000);
  }, "设置已保存");
}
function filterSettings() {
  const query = $("settingsSearch").value.trim().toLowerCase();
  for (const group of $$('[data-settings-group]')) {
    const itemText = Array.from(group.querySelectorAll(".config-label")).map(element => element.textContent.toLowerCase()).join(" ");
    group.classList.toggle("hidden", Boolean(query) && !`${group.dataset.groupSearch} ${itemText}`.includes(query));
  }
}

function renderCategories() {
  const categories = app.state.categories || [];
  $("categoryList").innerHTML = categories.length ? categories.map((category, index) => `<div class="category-row"><span class="category-symbol">${esc(category.name?.slice(0, 1) || "类")}</span><span class="category-name">${esc(category.name)}</span><span class="category-extensions">扩展名：${esc((category.extensions || []).join(", ") || "全部 / 其他")}</span><span class="category-folder">目录：${esc(category.folder || "跟随全局目录")}</span><div class="category-actions"><button class="icon-btn" type="button" data-category-action="up" data-index="${index}" title="上移" ${index === 0 ? "disabled" : ""}>↑</button><button class="icon-btn" type="button" data-category-action="down" data-index="${index}" title="下移" ${index === categories.length - 1 ? "disabled" : ""}>↓</button><button class="icon-btn" type="button" data-category-action="edit" data-index="${index}" title="修改">✎</button><button class="icon-btn" type="button" data-category-action="delete" data-index="${index}" title="删除">×</button></div></div>`).join("") : `<div class="empty-state"><p>暂无分类，点击“添加分类”或“恢复默认”。</p></div>`;
}
function openCategoryEditor(index = -1) {
  const category = app.state.categories[index] || { categoryId: "", name: "", icon: "DOCUMENT", extensions: [], folder: "{default}/" };
  $("categoryDialogTitle").textContent = index >= 0 ? "修改分类" : "添加分类";
  $("categoryId").value = category.categoryId || "";
  $("categoryName").value = category.name || "";
  $("categoryIcon").value = category.icon || "DOCUMENT";
  if ($("categoryIcon").selectedIndex < 0) $("categoryIcon").value = "DOCUMENT";
  $("categoryExtensions").value = (category.extensions || []).join(", ");
  $("categoryFolder").value = category.folder || "";
  openDialog("categoryDialog");
}
async function saveCategory(button) {
  const categoryId = $("categoryId").value;
  const name = $("categoryName").value.trim();
  if (!name) { toast("分类名称不能为空", "error"); return; }
  const category = {
    name, icon: $("categoryIcon").value,
    extensions: unique($("categoryExtensions").value.split(/[,，\s]+/).map(value => value.trim().replace(/^\./, "").toLowerCase()).filter(Boolean)),
    folder: $("categoryFolder").value.trim(),
  };
  if (categoryId) category.categoryId = categoryId;
  await guard(button, async () => {
    const data = await api(`/api/categories/${categoryId ? "update" : "add"}`, { method: "POST", body: { category } });
    app.state.categories = data.categories || [];
    closeDialog("categoryDialog");
    renderCategories();
    await refreshState();
  }, categoryId ? "分类已更新" : "分类已添加");
}
async function categoryAction(action, index, button) {
  const categories = app.state.categories || [];
  const category = categories[index];
  if (action === "edit") { openCategoryEditor(index); return; }
  if (action === "delete") {
    if (!category) return;
    const { ok } = await askConfirm({ title: "删除分类", message: `确定删除分类“${category.name}”吗？已有下载文件不会被删除。`, confirmText: "删除分类", danger: true });
    if (!ok) return;
    await guard(button, async () => {
      const data = await api("/api/categories/delete", { method: "POST", body: { categoryId: category.categoryId } });
      app.state.categories = data.categories || [];
      renderCategories();
    }, "分类已删除");
    return;
  }
  if (!["up", "down"].includes(action) || !category) return;
  const target = action === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= categories.length) return;
  const order = categories.map(item => item.categoryId);
  [order[index], order[target]] = [order[target], order[index]];
  await guard(button, async () => {
    const data = await api("/api/categories/reorder", { method: "POST", body: { categoryIds: order } });
    app.state.categories = data.categories || [];
    renderCategories();
  }, "分类顺序已更新");
}
async function resetCategories(button) {
  const { ok } = await askConfirm({ title: "恢复默认分类", message: "确定放弃当前全部分类配置并恢复默认吗？", confirmText: "恢复默认", danger: true });
  if (!ok) return;
  await guard(button, async () => {
    const data = await api("/api/categories/reset", { method: "POST", body: {} });
    app.state.categories = data.categories || [];
    renderCategories();
  }, "已恢复默认分类");
}

const UPDATE_KIND_LABEL = { core: "核心", program: "程序" };
const STARTUP_UPDATE_KEY = "ghost-downloader-update-prompt";

function maybePromptStartupUpdate() {
  const updates = app.state.updates || {};
  const kinds = ["program", "core"].filter(kind => updates[kind]?.hasUpdate);
  if (!kinds.length || app.updatePromptShown || app.confirmRequest) return;
  const signature = kinds.map(kind => `${kind}:${updates[kind].latest}`).join("|");
  try {
    if (sessionStorage.getItem(STARTUP_UPDATE_KEY) === signature) return;
    sessionStorage.setItem(STARTUP_UPDATE_KEY, signature);
  } catch (_) { /* 隐私模式下忽略 */ }
  app.updatePromptShown = true;
  const detail = kinds
    .map(kind => `${UPDATE_KIND_LABEL[kind]}更新 v${versionText(updates[kind].latest || "")}`)
    .join("、");
  askConfirm({
    title: "发现新版本",
    message: `检测到 ${detail} 可用，是否前往「检测更新」进行升级？`,
    confirmText: "去升级",
  }).then(({ ok }) => { if (ok) navigate("updates"); });
}


function updateStatusText(update) {
  const state = update.state || "idle";
  const messages = {
    idle: update.hasUpdate ? "发现新版本，可直接升级。" : update.checked ? "已是最新版本。" : "点击“检测更新”获取最新版本。",
    checking: "正在连接 GitHub 检测更新…",
    downloading: `正在下载更新… ${Math.round(Number(update.progress) || 0)}%`,
    applying: "下载完成，正在覆盖程序文件并重启…",
    failed: `更新失败：${update.error || "请稍后重试"}`,
  };
  return messages[state] || `当前状态：${state}`;
}

function renderUpdateNotes(el, text) {
  if (!el) return;
  const raw = String(text || "").trim();
  el.textContent = "";
  el.classList.toggle("is-empty", !raw);
  if (!raw) {
    el.textContent = "暂无更新说明。";
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = document.createElement("p");
    const heading = trimmed.match(/^#{1,6}\s*(.+)$/);
    if (heading) {
      row.className = "update-notes-heading";
      row.textContent = heading[1];
    } else if (/^[-*•]\s+/.test(trimmed)) {
      row.className = "update-notes-item";
      row.textContent = trimmed.replace(/^[-*•]\s+/, "");
    } else {
      row.textContent = trimmed;
    }
    el.appendChild(row);
  }
}

function renderUpdates() {
  const updates = app.state.updates || {};
  for (const kind of ["core", "program"]) {
    const update = updates[kind] || {};
    const currentEl = $(`${kind}Current`);
    if (currentEl) currentEl.textContent = versionText(update.current || "");
    const latestEl = $(`${kind}Latest`);
    if (latestEl) latestEl.textContent = update.latest ? versionText(update.latest) : "--";
    const statusEl = $(`${kind}UpdateStatus`);
    if (statusEl) statusEl.textContent = updateStatusText(update);
    const notesEl = $(`${kind}UpdateNotes`);
    if (notesEl) {
      const notes = String(update.notes || "");
      if (notesEl.dataset.raw !== notes) {
        notesEl.dataset.raw = notes;
        renderUpdateNotes(notesEl, notes);
      }
    }
    const state = update.state || "idle";
    const active = ["checking", "downloading", "applying"].includes(state);
    const progressWrap = $(`${kind}ProgressWrap`);
    if (progressWrap) progressWrap.classList.toggle("hidden", !["downloading", "applying"].includes(state));
    const progressBar = $(`${kind}Progress`);
    if (progressBar) progressBar.style.width = `${state === "applying" ? 100 : clamp(Number(update.progress) || 0, 0, 100)}%`;
    const checkBtn = $(`${kind}CheckBtn`);
    if (checkBtn) checkBtn.disabled = active;
    const upgradeBtn = $(`${kind}UpgradeBtn`);
    if (upgradeBtn) {
      upgradeBtn.classList.toggle("hidden", !update.hasUpdate || active);
      upgradeBtn.disabled = update.canSelfUpdate === false;
      upgradeBtn.title = update.canSelfUpdate === false ? "程序目录不可写，无法在线升级" : "";
      upgradeBtn.textContent = state === "failed" ? "重试立即升级" : "立即升级";
    }
    const link = $(`${kind}UpdateLink`);
    if (link && update.source) {
      link.href = update.source;
      link.textContent = String(update.source).includes("github.com") ? "GitHub 下载页 →" : "本地更新页 →";
    }
  }
}

async function checkUpdateKind(kind, button) {
  await guard(button, async () => {
    const data = await api("/api/update/check", { method: "POST", body: { kind } });
    app.state.updates = { ...(app.state.updates || {}), [kind]: data };
    renderUpdates();
  }, "已开始检测更新");
}

async function applyUpdateKind(kind, button) {
  const label = UPDATE_KIND_LABEL[kind] || "程序";
  const { ok } = await askConfirm({
    title: `立即升级${label}`,
    message: kind === "core"
      ? "将从上游 Ghost-Downloader 官方 Release 下载内核并覆盖程序文件，完成后自动重启。任务与配置会保留，确定现在升级吗？"
      : "将从你的 GitHub Release 下载程序包并覆盖程序文件，完成后自动重启。任务与配置会保留，确定现在升级吗？",
    confirmText: "立即升级", danger: true,
  });
  if (!ok) return;
  await guard(button, async () => {
    const data = await api("/api/update/apply", { method: "POST", body: { kind } });
    if (data.updates) app.state.updates = data.updates;
    renderUpdates();
  }, "开始下载更新，完成后会自动重启");
}

async function clearDeleted(element) {
  const deleted = app.state.deletedTasks || [];
  if (!deleted.length) return;
  const { ok } = await askConfirm({ title: "清空已删除记录", message: `确定清空全部 ${deleted.length} 条已删除记录吗？此操作仅清除记录，不影响本地文件。`, confirmText: "清空", danger: true });
  if (!ok) return;
  await guard(element, async () => {
    await api("/api/deleted/clear", { method: "POST", body: {} });
    await refreshState(false);
  }, "已清空已删除记录");
}
async function removeDeletedRecord(id, element) {
  await guard(element, async () => {
    await api("/api/deleted/delete", { method: "POST", body: { ids: [String(id)] } });
    await refreshState(false);
  }, "记录已移除");
}
async function purgeDeletedFiles(id, element) {
  const item = (app.state.deletedTasks || []).find(entry => String(entry.id) === String(id));
  const target = (item && (item.output || item.dir)) || "";
  const { ok } = await askConfirm({
    title: "删除下载文件",
    message: `确定删除${target ? `「${target}」` : "该任务"}的本地文件吗？未完成任务的临时数据也会一并删除，此操作无法撤销。`,
    confirmText: "删除文件", danger: true,
  });
  if (!ok) return;
  await guard(element, async () => {
    await api("/api/deleted/delete-files", { method: "POST", body: { ids: [String(id)] } });
    await refreshState(false);
  }, "下载文件已删除");
}
async function copyDeletedUrl(id, element) {
  const item = (app.state.deletedTasks || []).find(entry => String(entry.id) === String(id));
  if (!item || !item.url) { toast("没有可复制的下载地址", "error"); return; }
  await copyText(String(item.url));
}
async function handleAction(action, element) {
  switch (action) {
    case "refresh-state": await refreshState(false); break;
    case "start-all": await taskAction("start_all", [], {}, element, "已开始全部任务"); break;
    case "pause-all": await taskAction("pause_all", [], {}, element, "已暂停全部任务"); break;
    case "toggle-sort": app.sortAsc = !app.sortAsc; element.textContent = app.sortAsc ? "↑" : "↓"; element.setAttribute("aria-label", app.sortAsc ? "当前升序，点击切换" : "当前降序，点击切换"); renderTasks(); break;
    case "save-rate": await saveRate(element); break;
    case "open-plan": openPlan(); break;
    case "save-plan": await savePlan(element); break;
    case "clear-plan": await clearPlan(element); break;
    case "close-drawer": closeDrawer(); break;
    case "edit-detail": if (app.detailId) openEditor("task", app.detailId); break;
    case "save-edit": await saveEditor(element); break;
    case "update-detail-selection": {
      if (!app.detailId) break;
      const selectedIndexes = $$('[data-detail-file]:checked').map(input => Number(input.dataset.detailFile));
      const result = await taskAction("update_selection", [app.detailId], { selectedIndexes }, element, "文件勾选已更新");
      if (result !== undefined) app.detailSelectionDirty = false;
      await loadTaskDetail(app.detailId, true);
      break;
    }
    case "start-checksum": await taskAction("start_checksum", [app.detailId], { algorithm: $("checksumAlgorithm").value }, element, "已开始校验"); break;
    case "cancel-checksum": await taskAction("cancel_checksum", [app.detailId], {}, element, "已取消校验"); break;
    case "confirm-draft": await confirmDraft(true, element); break;
    case "later-draft": await confirmDraft(false, element); break;
    case "cancel-draft": await cancelDraft(element); break;
    case "open-batch": openBatch(); break;
    case "preview-batch": await previewBatch(element); break;
    case "confirm-batch": confirmBatch(); break;
    case "open-import":
      if (app.draftDebounce) await submitDraftUrls();
      openFolderBrowser("import");
      break;
    case "retry-draft": {
      const item = app.draft.items[Number(element.dataset.index)];
      if (item) await guard(element, async () => setDraft(await api("/api/draft/refresh", { method: "POST", body: { url: item.url } })), "已重新开始解析");
      break;
    }
    case "retry-failed-drafts": await guard(element, async () => setDraft(await api("/api/draft/refresh", { method: "POST", body: {} })), "已重试失败链接"); break;
    case "edit-draft": openEditor("draft", Number(element.dataset.index)); break;
    case "pick-folder": openFolderBrowser("dir", element.dataset.target, element.dataset.reparse === "1"); break;
    case "pick-plan-file": openFolderBrowser("file", "planFile"); break;
    case "folder-up": if (app.folder?.parent !== undefined) await loadFolders(app.folder.parent || ""); break;
    case "folder-confirm": await confirmFolder(element); break;
    case "folder-upload": $("uploadFilesInput").click(); break;
    case "reload-runtimes": await loadRuntimes(); break;
    case "reload-settings": app.configLoaded = false; await loadSettings(); break;
    case "save-config": await saveConfig(element); break;
    case "pick-config-folder": {
      const input = configInputs(element.dataset.key).find(candidate => candidate.dataset.configPrimary === "1");
      if (input) { if (!input.id) input.id = `config-path-${Math.random().toString(36).slice(2)}`; openFolderBrowser("dir", input.id); }
      break;
    }
    case "add-category": openCategoryEditor(); break;
    case "save-category": await saveCategory(element); break;
    case "reset-categories": await resetCategories(element); break;
    case "assign-category": {
      const categoryId = $("assignCategorySelect").value;
      await taskAction("set_category", Array.from(app.selectedTasks), { categoryId }, element, "任务分类已更新");
      closeDialog("assignCategoryDialog");
      break;
    }
    case "check-core": await checkUpdateKind("core", element); break;
    case "check-program": await checkUpdateKind("program", element); break;
    case "apply-core": await applyUpdateKind("core", element); break;
    case "apply-program": await applyUpdateKind("program", element); break;
    case "clear-deleted": await clearDeleted(element); break;
    default: break;
  }
}

function bindEvents() {
  // 问候语点击直接切换，不依赖冒泡，避免被其他处理器拦截。
  const greetingEl = $("dailyGreeting");
  if (greetingEl) {
    greetingEl.addEventListener("click", () => {
      console.debug("[greeting] click → 切换问候语");
      renderDailyGreeting(true);
    });
    greetingEl.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        console.debug("[greeting] keydown → 切换问候语");
        renderDailyGreeting(true);
      }
    });
  }
  document.addEventListener("click", async event => {
    const close = event.target.closest("[data-close]");
    if (close) { closeDialog(close.dataset.close); return; }
    const nav = event.target.closest("[data-nav]");
    if (nav) { navigate(nav.dataset.nav); return; }
    const filter = event.target.closest("[data-task-filter]");
    if (filter) {
      app.taskFilter = filter.dataset.taskFilter;
      $$('[data-task-filter]').forEach(button => button.classList.toggle("active", button === filter));
      renderTasks();
      return;
    }
    const selection = event.target.closest("[data-selection]");
    if (selection) {
      const ids = visibleTaskIds();
      if (selection.dataset.selection === "all") ids.forEach(id => app.selectedTasks.add(id));
      else if (selection.dataset.selection === "none") app.selectedTasks.clear();
      else ids.forEach(id => app.selectedTasks.has(id) ? app.selectedTasks.delete(id) : app.selectedTasks.add(id));
      renderTasks();
      return;
    }
    const taskButton = event.target.closest("[data-task-action]");
    if (taskButton) {
      event.stopPropagation();
      const id = taskButton.dataset.id;
      if (taskButton.dataset.taskAction === "delete") await deleteTasks([id], taskButton);
      else await taskAction(taskButton.dataset.taskAction, [id], {}, taskButton);
      return;
    }
    const detailButton = event.target.closest("[data-detail-action]");
    if (detailButton) { await detailAction(detailButton.dataset.detailAction, detailButton); return; }
    const bulk = event.target.closest("[data-bulk]");
    if (bulk) {
      const ids = Array.from(app.selectedTasks);
      if (!ids.length) return;
      const action = bulk.dataset.bulk;
      if (action === "delete") await deleteTasks(ids, bulk);
      else if (action === "copy") {
        const tasks = app.state.tasks.filter(task => app.selectedTasks.has(String(task.id)));
        await copyText(tasks.map(task => task.url).filter(Boolean).join("\n"));
      } else if (action === "category") openAssignCategories();
      else if (action === "redownload") {
        const { ok } = await askConfirm({ title: "重新下载", message: `确定重新下载选中的 ${ids.length} 个任务吗？`, confirmText: "重新下载" });
        if (ok) await taskAction("redownload", ids, {}, bulk, "已重新开始下载");
      } else await taskAction(action, ids, {}, bulk, "任务已移到队列最前");
      return;
    }
    const category = event.target.closest("[data-category-action]");
    if (category) { await categoryAction(category.dataset.categoryAction, Number(category.dataset.index), category); return; }
    const runtime = event.target.closest("[data-runtime-action]");
    if (runtime) { await runtimeAction(runtime.dataset.runtimeAction, runtime.dataset.id, runtime); return; }
    const folderPath = event.target.closest("[data-folder-path]");
    if (folderPath) { await loadFolders(folderPath.dataset.folderPath); return; }
    const deletedCopy = event.target.closest("[data-deleted-copy]");
    if (deletedCopy) { event.stopPropagation(); await copyDeletedUrl(deletedCopy.dataset.deletedCopy, deletedCopy); return; }
    const deletedPurge = event.target.closest("[data-deleted-purge]");
    if (deletedPurge) { event.stopPropagation(); await purgeDeletedFiles(deletedPurge.dataset.deletedPurge, deletedPurge); return; }
    const deletedRemove = event.target.closest("[data-deleted-remove]");
    if (deletedRemove) { event.stopPropagation(); await removeDeletedRecord(deletedRemove.dataset.deletedRemove, deletedRemove); return; }
    const actionElement = event.target.closest("[data-action]");
    if (actionElement) { await handleAction(actionElement.dataset.action, actionElement); return; }
    const card = event.target.closest("[data-task-card]");
    if (card && !event.target.closest("button,input,select,textarea,a,label")) openTaskDetail(card.dataset.taskCard);
  });
  document.addEventListener("keydown", event => {
    const card = event.target.closest("[data-task-card]");
    if (card && event.target === card && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); openTaskDetail(card.dataset.taskCard); }
    if (event.key === "Escape" && app.detailId) closeDrawer();
  });
  document.addEventListener("change", async event => {
    const target = event.target;
    if (target.matches("[data-task-select]")) {
      target.checked ? app.selectedTasks.add(target.dataset.taskSelect) : app.selectedTasks.delete(target.dataset.taskSelect);
      renderTasks();
    } else if (target.matches("[data-detail-file]")) app.detailSelectionDirty = true;
    else if (target.matches("[data-draft-file]")) {
      const card = target.closest("[data-draft-card]");
      const index = Number(card.dataset.draftCard);
      const selectedIndexes = Array.from(card.querySelectorAll("[data-draft-file]:checked")).map(input => Number(input.dataset.draftFile));
      app.draftEditing = true;
      await editDraftItem(index, { selectedIndexes }, target);
      app.draftEditing = false;
      renderDraft(false);
    } else if (target.matches("[data-draft-category]")) {
      app.draftEditing = true;
      await editDraftItem(Number(target.dataset.draftCategory), { category: target.value }, target);
      app.draftEditing = false;
      renderDraft(false);
    } else if (target.matches("[data-proxy-mode], [data-proxy-field]")) markProxyDirty(target);
    else if (target.matches("[data-config-key]")) markConfigDirty(target);
    else if (target.id === "taskSort") {
      app.sortKey = target.value;
      if (app.sortKey === "queue") app.sortAsc = true;
      $("sortDirection").textContent = app.sortAsc ? "↑" : "↓";
      renderTasks();
    }
    else if (target.id === "planAction") $("planFileRow").classList.toggle("hidden", target.value !== "open_file");
    else if (target.id === "draftDir") { if (app.folder?.reparse || target.value.trim()) scheduleDraftParse(50); }
    else if (target.id === "draftThreads" || target.id === "draftThreadsRange") {
      const value = clamp(target.value, Number(target.min) || 1, Number(target.max) || 256);
      $("draftThreads").value = value;
      $("draftThreadsRange").value = value;
      $("draftThreadsValue").textContent = value;
      scheduleDraftParse(300);
    } else if (target.matches("[data-folder-file]")) {
      if (!app.folder) return;
      if (app.folder.mode === "file") {
        app.folder.selected.clear();
        $$('[data-folder-file]').forEach(input => { if (input !== target) input.checked = false; });
      }
      target.checked ? app.folder.selected.add(target.dataset.folderFile) : app.folder.selected.delete(target.dataset.folderFile);
      renderFolderSelection();
    } else if (target.id === "rateEnabled") {
      // 开关与数值由“应用”统一提交，避免输入数值时产生多次写入。
    }
  });
  document.addEventListener("input", event => {
    const target = event.target;
    if (target.id === "taskSearch") renderTasks();
    else if (target.id === "settingsSearch") filterSettings();
    else if (target.id === "draftUrls") scheduleDraftParse(800);
    else if (target.id === "draftThreadsRange") {
      $("draftThreads").value = target.value;
      $("draftThreadsValue").textContent = target.value;
    } else if (target.id === "draftThreads") $("draftThreadsValue").textContent = target.value;
    else if (target.id === "batchTemplate") { app.batchUrls = []; $("batchConfirmBtn").disabled = true; $("batchPreview").innerHTML = ""; }
    else if (target.matches("[data-proxy-field]")) markProxyDirty(target);
    else if (target.matches("[data-config-key]") && !["checkbox", "range"].includes(target.type)) markConfigDirty(target);
    else if (target.matches("[data-config-key]") && target.type === "range") markConfigDirty(target);
  });
  document.addEventListener("focusin", event => {
    if (event.target.matches("[data-draft-name]")) app.draftEditing = true;
  });
  document.addEventListener("focusout", async event => {
    if (!event.target.matches("[data-draft-name]")) return;
    const input = event.target;
    const index = Number(input.dataset.draftName);
    const name = input.value.trim();
    if (name && name !== input.dataset.original) await editDraftItem(index, { name }, null, true);
    app.draftEditing = false;
    renderDraft(true);
  });
  $("confirmOkBtn").addEventListener("click", () => { settleConfirm(true); closeDialog("confirmDialog"); });
  $("confirmDialog").addEventListener("close", () => settleConfirm(false));
  const uploadInput = $("uploadFilesInput");
  if (uploadInput) uploadInput.addEventListener("change", () => uploadLocalFiles(uploadInput));
  $$('dialog').forEach(dialog => dialog.addEventListener("click", event => {
    if (event.target !== dialog || dialog.id === "confirmDialog") return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  }));
}

async function init() {
  bindEvents();
  renderDailyGreeting(true);
  renderHeader();
  renderTasks();
  renderUpdates();
  navigate("tasks");
  await refreshState(false);
  ensureConfig().catch(error => toast(`设置读取失败：${error.message}`, "error"));
  setInterval(() => { if (!document.hidden) refreshState(); }, 1000);
  setInterval(() => { if (!document.hidden) renderDailyGreeting(); }, 60000);
  setInterval(() => { if (!document.hidden) renderDailyGreeting(true); }, 3600000);
  setInterval(() => {
    if (!document.hidden && app.page === "new" && (app.draft.pending || app.draftPosting)) loadDraft(true);
  }, 700);
}

init().catch(error => {
  toast(error.message || String(error), "error");
  renderLoadError("taskList", error.message || String(error), "refresh-state");
});
