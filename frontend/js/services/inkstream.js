/**
 * 砚流（InkStream）· 落笔即所见
 *
 * 模型正在逐个 token 写工具参数时，用本地 schema 与前缀扫描推断「哪些字段已闭合、哪个字段正在写」，
 * 让参数成形过程可见。只做预览，绝不参与执行判定（半成品参数永不触发 execute）。
 */

import { t } from "./i18n.js?v=20261125-001";
import { setIconText } from "./icons.js?v=20261125-001";

const PAINT_THROTTLE_MS = 150;   // 合并重绘节律（设计 §4.8 规则 3）
const MAX_FIELDS = 4;            // 单行最多展示的闭合字段数
const INLINE_CHARS = 60;         // 超过此长度按「有界摘录」处理，不逐字铺开
const LAST_LINE_CHARS = 48;      // 末行摘录上限

// 内容型字段：值可能是几十 KB 正文，一律只显示行数/字数
const BIG_KEYS = new Set([
  "content", "markdown", "html", "code", "body", "text", "source", "script",
  "css", "csv", "json", "data", "slides", "edits", "steps", "items", "rows", "pages",
]);

const FILE_RAW_TOOLS = new Set(["file_create", "file_append"]);

// ── 容错前缀扫描 ──────────────────────────────

function skipWs(raw, i) {
  while (i < raw.length && (raw[i] === " " || raw[i] === "\n" || raw[i] === "\t" || raw[i] === "\r")) i += 1;
  return i;
}

function isWs(ch) {
  return ch === " " || ch === "\n" || ch === "\t" || ch === "\r";
}

function unescapeChar(ch) {
  if (ch === "n") return "\n";
  if (ch === "t") return "\t";
  if (ch === "r") return "\r";
  if (ch === "b") return "\b";
  if (ch === "f") return "\f";
  return ch; // " \ / 以及其他转义按原字符处理
}

/** 读取 JSON 字符串：raw[i] 必须是引号；截断时 complete=false 且 value 为已到达部分 */
function readJsonString(raw, i) {
  let j = i + 1;
  let value = "";
  while (j < raw.length) {
    const ch = raw[j];
    if (ch === "\\") {
      const next = raw[j + 1];
      if (next === undefined) break;
      if (next === "u") {
        const hex = raw.slice(j + 2, j + 6);
        if (hex.length < 4) return { value, end: raw.length, complete: false };
        const cp = Number.parseInt(hex, 16);
        if (Number.isNaN(cp)) return { value, end: raw.length, complete: false };
        value += String.fromCodePoint(cp);
        j += 6;
        continue;
      }
      value += unescapeChar(next);
      j += 2;
      continue;
    }
    if (ch === '"') return { value, end: j + 1, complete: true };
    value += ch;
    j += 1;
  }
  return { value, end: raw.length, complete: false };
}

/** 扫描一个值：返回闭合位置与是否完整；容器只统计顶层成员数，不做深解析 */
function scanJsonValue(raw, i) {
  const ch = raw[i];
  if (ch === '"') {
    const s = readJsonString(raw, i);
    return { kind: "string", value: s.value, end: s.end, complete: s.complete };
  }
  if (ch === "{" || ch === "[") {
    const kind = ch === "{" ? "object" : "array";
    const close = ch === "{" ? "}" : "]";
    let j = i + 1;
    let depth = 1;
    let commas = 0;
    let hasContent = false;
    while (j < raw.length) {
      const c = raw[j];
      if (c === '"') { hasContent = true; j = readJsonString(raw, j).end; continue; }
      if (c === ch) depth += 1;
      else if (c === close) {
        depth -= 1;
        if (depth === 0) return { kind, count: hasContent ? commas + 1 : 0, end: j + 1, complete: true };
      } else if (c === "," && depth === 1) commas += 1;
      else if (!isWs(c)) hasContent = true;
      j += 1;
    }
    return { kind, count: hasContent ? commas + 1 : 0, end: raw.length, complete: false };
  }
  const rest = raw.slice(i);
  for (const lit of ["true", "false", "null"]) {
    if (rest.startsWith(lit)) return { kind: "literal", value: lit === "null" ? null : lit === "true", end: i + lit.length, complete: true };
  }
  const num = /^(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rest);
  // 数字一直写到文本末尾时无法定界（3 还可能流成 30），值带出但不算闭合
  if (num) return { kind: "number", value: Number(num[1]), end: i + num[1].length, complete: i + num[1].length < raw.length };
  return { kind: "unknown", end: raw.length, complete: false };
}

function stripFence(s) {
  const trimmed = s.trimStart();
  if (!trimmed.startsWith("```")) return s;
  const nl = trimmed.indexOf("\n");
  if (nl < 0) return "";
  let body = trimmed.slice(nl + 1);
  const end = body.lastIndexOf("```");
  if (end >= 0) body = body.slice(0, end);
  return body;
}

function measureString(value) {
  const s = String(value ?? "");
  const lines = s.split("\n");
  return { chars: s.length, lines: lines.length, lastLine: lines[lines.length - 1] || "" };
}

/**
 * 扫描参数 JSON 前缀 → { fields, complete, started }
 * fields: [{ key, closed, kind, value, chars, lines, lastLine, count }]
 */
export function scanArgs(text) {
  const raw = stripFence(String(text || ""));
  const start = raw.indexOf("{");
  if (start < 0) return { fields: [], complete: false, started: false };
  const fields = [];
  let i = start + 1;
  let complete = false;
  while (i < raw.length) {
    i = skipWs(raw, i);
    if (i >= raw.length) break;
    if (raw[i] === "}") { complete = true; break; }
    if (raw[i] !== '"') {
      // 字段名正在写（模型漏了引号等情况）
      const partial = raw.slice(i).slice(0, 24);
      fields.push({ key: partial.replace(/[^\w.-]/g, ""), closed: false, kind: "key", chars: raw.length - i, lines: 1, lastLine: "", count: 0 });
      break;
    }
    const key = readJsonString(raw, i);
    if (!key.complete) {
      fields.push({ key: key.value, closed: false, kind: "key", ...measureString(key.value), count: 0 });
      break;
    }
    i = skipWs(raw, key.end);
    if (raw[i] !== ":") {
      fields.push({ key: key.value, closed: false, kind: "pending", chars: 0, lines: 0, lastLine: "", count: 0 });
      break;
    }
    i = skipWs(raw, i + 1);
    if (i >= raw.length) {
      fields.push({ key: key.value, closed: false, kind: "pending", chars: 0, lines: 0, lastLine: "", count: 0 });
      break;
    }
    const val = scanJsonValue(raw, i);
    const entry = { key: key.value, closed: val.complete, kind: val.kind, count: val.count || 0 };
    if (val.kind === "string") {
      Object.assign(entry, measureString(val.value), { value: val.value });
    } else if (val.kind === "number" || val.kind === "literal") {
      Object.assign(entry, measureString(val.value ?? ""), { value: val.value });
    } else {
      Object.assign(entry, { chars: val.end - i, lines: 1, lastLine: "" });
    }
    fields.push(entry);
    if (!val.complete) break;
    i = skipWs(raw, val.end);
    if (raw[i] === ",") { i += 1; continue; }
    if (raw[i] === "}") { complete = true; break; }
    break;
  }
  return { fields, complete, started: true };
}

/** 文本协议（◈◈◈）尾部尚未闭合的调用 */
export function scanOpenTextCall(content) {
  const s = String(content || "");
  const at = s.lastIndexOf("◈◈◈");
  if (at < 0) return null;
  const tail = s.slice(at);
  if (tail.includes("◈◆◆")) return null;
  const m = /^◈◈◈[ \t]*(\w+)[ \t]*\r?\n?([\s\S]*)$/.exec(tail);
  if (!m) return null;
  return { name: m[1], raw: m[2] };
}

/** 原样格式（file_create / file_append）：首行路径，其后为正文 */
function scanRawBody(body) {
  const nl = body.indexOf("\n");
  if (nl < 0) {
    return { fields: [{ key: "file_path", closed: false, kind: "string", ...measureString(body.trim()), count: 0 }], complete: false, started: true };
  }
  const path = body.slice(0, nl).trim();
  const content = body.slice(nl + 1);
  return {
    fields: [
      { key: "file_path", closed: true, kind: "string", value: path, ...measureString(path), count: 0 },
      { key: "content", closed: false, kind: "string", ...measureString(content), count: 0 },
    ],
    complete: false,
    started: true,
  };
}

// ── 预览判定与文案 ────────────────────────────

function clip(s, max) {
  const str = String(s ?? "").replace(/\s+/g, " ").trim();
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

/** 单字段摘要：闭合字段显示值，未闭合字段只显示字段名与体量，绝不显示半成品正文 */
function fieldChip(field) {
  if (field.kind === "key") {
    const writing = field.key ? ` ${field.key}` : "";
    return { text: `${t("正在写")}${writing}`, open: true };
  }
  if (field.kind === "array" || field.kind === "object") {
    return {
      text: field.closed ? `${field.key} · ${t("{n} 项", { n: field.count || 0 })}` : `${field.key} · ${t("正在写")}`,
      open: !field.closed,
    };
  }
  const big = BIG_KEYS.has(field.key) || (field.chars || 0) > INLINE_CHARS || (field.lines || 0) > 1;
  const metric = big ? ` · ${t("{n} 行", { n: field.lines || 1 })} · ${t("{n} 字", { n: field.chars || 0 })}` : "";
  if (!field.closed) return { text: `${field.key}${metric}`, open: true };
  if (big) return { text: `${field.key}: ${clip(field.lastLine, LAST_LINE_CHARS)}${metric}` };
  const val = field.kind === "string" ? clip(field.value, INLINE_CHARS) : String(field.value ?? "");
  return { text: `${field.key}: ${val}` };
}

function summarize(scan) {
  const chips = [];
  for (const f of scan.fields.slice(0, MAX_FIELDS + 1)) {
    if (f.key === "skill") continue; // 技能名进标题，不占字段位
    chips.push(fieldChip(f));
  }
  return {
    chips: chips.slice(0, MAX_FIELDS),
    truncated: chips.length > MAX_FIELDS,
    complete: scan.complete,
    skill: scan.fields.find(f => f.key === "skill" && f.closed)?.value || "",
    file: pathBase(scan.fields.find(f => ["file_path", "path", "relative_path"].includes(f.key))?.value || ""),
  };
}

function pathBase(value) {
  return String(value || "").split(/[\\/]/).pop();
}

// ── 渲染器 ────────────────────────────────────

/**
 * @param host     挂载宿主（助手气泡元素）
 * @param labelFor (name) => 一行标题
 * @param iconFor  (name) => 图标名
 */
export function createInkstream({ host, labelFor, iconFor } = {}) {
  let el = null;
  let header = null;
  let body = null;
  const items = new Map();
  const rows = new Map();
  let activeThoughtKey = "";
  let activeTextKey = "";
  let textSeq = 0;
  let thoughtSeq = 0;
  let pending = null;
  let timer = 0;
  let clockTimer = 0;
  let lastPaint = 0;
  let startedAt = 0;
  let finishedAt = 0;
  let finished = false;
  let cancelled = false;
  let destroyed = false;

  function place() {
    if (!el || !host?.isConnected) return false;
    const contentEl = host.querySelector(".msg-content");
    if (contentEl?.parentNode === host) {
      if (el.previousSibling !== contentEl) host.insertBefore(el, contentEl.nextSibling);
    } else if (el.parentNode !== host) {
      host.appendChild(el);
    }
    return true;
  }

  function mount() {
    if (el && place()) return el;
    if (!host?.isConnected) { destroy(); return null; }
    el = document.createElement("div");
    el.className = "inkstream";
    header = document.createElement("button");
    header.type = "button";
    header.className = "inkstream-header";
    header.setAttribute("aria-expanded", "true");
    const chevron = document.createElement("span");
    chevron.className = "inkstream-chevron";
    chevron.textContent = "▾";
    chevron.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "inkstream-header-label";
    const elapsed = document.createElement("span");
    elapsed.className = "inkstream-elapsed";
    header.append(chevron, label, elapsed);
    header.addEventListener("click", () => {
      const collapsed = el.classList.toggle("is-collapsed");
      header.setAttribute("aria-expanded", String(!collapsed));
      chevron.textContent = collapsed ? "▸" : "▾";
    });
    body = document.createElement("div");
    body.className = "inkstream-body";
    el.append(header, body);
    place();
    return el;
  }

  function durationText(ms) {
    const seconds = Math.max(0, ms) / 1000;
    return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds)}s`;
  }

  function updateHeader() {
    if (!header || destroyed) return;
    const all = [...items.values()];
    const active = all.some(item => ["thinking", "writing", "running"].includes(item.status));
    const tools = all.filter(item => item.kind === "tool").length;
    const label = finished
      ? (cancelled ? t("已停止") : tools ? t("执行完成") : t("已完成"))
      : t("正在执行");
    const labelEl = header.querySelector(".inkstream-header-label");
    const elapsedEl = header.querySelector(".inkstream-elapsed");
    if (labelEl.textContent !== label) labelEl.textContent = label;
    const end = finishedAt || Date.now();
    const elapsed = startedAt ? ` · ${durationText(end - startedAt)}` : "";
    if (elapsedEl.textContent !== elapsed) elapsedEl.textContent = elapsed;
    el.classList.toggle("is-running", active);
    el.classList.toggle("is-finished", finished);
    el.classList.toggle("has-thought", all.some(item => item.kind === "thought"));
    if (!finished && !clockTimer) {
      clockTimer = setInterval(updateHeader, 500);
    } else if (finished && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = 0;
    }
  }

  function ensureItem(item) {
    if (!startedAt) startedAt = Date.now();
    items.set(item.key, item);
    if (!finished && !clockTimer) clockTimer = setInterval(updateHeader, 500);
    return item;
  }

  function toolItem(key, name, data = {}) {
    const previous = items.get(key);
    const status = previous && ["running", "done", "error", "cancelled"].includes(previous.status)
      ? previous.status
      : "writing";
    return ensureItem({
      key,
      kind: "tool",
      name,
      skill: data.skill || previous?.skill || "",
      phase: data.phase || previous?.phase || "args",
      status,
      chips: data.chips || previous?.chips || [],
      file: data.file ?? (previous?.file || ""),
      detail: data.detail ?? (previous?.detail || ""),
      truncated: data.truncated || previous?.truncated || false,
      startedAt: previous?.startedAt || Date.now(),
      durationMs: previous?.durationMs || 0,
    });
  }

  function renderRow(row, item) {
    const isThought = item.kind === "thought";
    const active = ["thinking", "writing", "running"].includes(item.status);
    const title = isThought
      ? (item.status === "thinking" ? t("思考中") : t("已思考"))
      : (item.skill ? `${labelFor(item.name, item.skill)} · ${item.skill}` : labelFor(item.name));
    if (row.titleText !== title) {
      setIconText(row.line.querySelector(".inkstream-name"), isThought ? "message-circle" : iconFor(item.name), title);
      row.titleText = title;
    }
    row.line.classList.toggle("is-thought", isThought);
    row.line.classList.toggle("is-writing", item.status === "writing");
    row.line.classList.toggle("is-thinking", item.status === "thinking");
    row.line.classList.toggle("is-running", item.status === "running");
    row.line.classList.toggle("is-done", item.status === "done");
    row.line.classList.toggle("is-error", item.status === "error");
    row.line.classList.toggle("is-cancelled", item.status === "cancelled");
    row.line.classList.toggle("is-active", active);
    const stateText = item.status === "error" ? t("执行失败")
      : item.status === "cancelled" ? t("已停止")
      : item.status === "running" ? t("执行中")
      : item.status === "done" ? t("已执行") : "";
    const statusEl = row.line.querySelector(".inkstream-status");
    if (statusEl.getAttribute("aria-label") !== stateText) statusEl.setAttribute("aria-label", stateText);
    const fileEl = row.line.querySelector(".inkstream-file");
    const file = !isThought ? item.file : "";
    fileEl.hidden = !file;
    if (file && row.fileText !== file) {
      setIconText(fileEl, "file", file);
      row.fileText = file;
    }
    const fields = row.line.querySelector(".inkstream-fields");
    const bits = isThought ? [compact(item.text || "", 88)] : item.chips.map(chip => chip.text);
    const text = bits.filter(Boolean).join(" · ") + (item.truncated ? " …" : "");
    const display = isThought && text ? `· ${text}` : text;
    if (fields.dataset.sig !== display) {
      fields.textContent = display;
      fields.dataset.sig = display;
    }
    const detail = row.detail;
    if (!item.detail) detail.hidden = true;
    if (row.detailText !== item.detail) {
      detail.textContent = item.detail;
      row.detailText = item.detail;
    }
    row.line.classList.toggle("has-detail", !!item.detail);
    row.line.setAttribute("aria-expanded", String(!!item.detail && !detail.hidden));
  }

  function paint() {
    if (destroyed || !pending) return;
    pending = null;
    lastPaint = Date.now();
    if (el && !el.isConnected) { destroy(); return; }
    const target = mount();
    if (!target) return;
    for (const item of items.values()) {
      let row = rows.get(item.key);
      if (!row) {
        const wrap = document.createElement("div");
        wrap.className = "inkstream-item";
        const line = document.createElement("button");
        line.type = "button";
        line.className = "inkstream-row";
        line.dataset.key = item.key;
        const status = document.createElement("span");
        status.className = "inkstream-status";
        status.setAttribute("role", "img");
        const main = document.createElement("span");
        main.className = "inkstream-main";
        const name = document.createElement("span");
        name.className = "inkstream-name";
        const file = document.createElement("span");
        file.className = "inkstream-file";
        file.hidden = true;
        const fields = document.createElement("span");
        fields.className = "inkstream-fields";
        main.append(name, file, fields);
        const caret = document.createElement("span");
        caret.className = "inkstream-caret";
        caret.setAttribute("aria-hidden", "true");
        line.append(status, main, caret);
        const detail = document.createElement("pre");
        detail.className = "inkstream-detail";
        detail.hidden = true;
        line.addEventListener("click", () => {
          if (!items.get(item.key)?.detail) return;
          detail.hidden = !detail.hidden;
          line.setAttribute("aria-expanded", String(!detail.hidden));
        });
        wrap.append(line, detail);
        body.appendChild(wrap);
        row = { wrap, line, detail, titleText: "", fileText: "", detailText: "" };
        rows.set(item.key, row);
      } else if (row.wrap.parentNode !== body) {
        body.appendChild(row.wrap);
      }
      renderRow(row, item);
    }
    updateHeader();
    if (!items.size) { target.remove(); el = null; header = null; body = null; }
  }

  function refresh() {
    pending = true;
    const wait = PAINT_THROTTLE_MS - (Date.now() - lastPaint);
    if (wait <= 0) { paint(); return; }
    if (timer) return;
    timer = setTimeout(() => { timer = 0; paint(); }, wait);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (timer) clearTimeout(timer);
    if (clockTimer) clearInterval(clockTimer);
    timer = 0;
    clockTimer = 0;
    items.clear();
    rows.clear();
    el?.remove();
    el = null;
    header = null;
    body = null;
  }

  return {
    get destroyed() { return destroyed; },
    rehost(next) {
      if (destroyed || next === host || !next?.isConnected) return;
      host = next;
      if (el) place();
    },
    onCalls(calls) {
      if (destroyed) return;
      const seen = new Set();
      for (const call of (calls || []).filter(c => c?.name)) {
        const key = `n${call.index ?? 0}`;
        seen.add(key);
        const scan = scanArgs(call.arguments || "");
        const summary = summarize(scan);
        toolItem(key, call.name, {
          phase: "args",
          chips: summary.chips,
          file: summary.file,
          detail: summary.complete ? call.arguments : "",
          truncated: summary.truncated,
        });
      }
      for (const item of items.values()) {
        if (item.kind === "tool" && item.key.startsWith("n") && !seen.has(item.key) && item.status === "writing") {
          item.status = "done";
        }
      }
      refresh();
    },
    onTextContent(content) {
      if (destroyed) return;
      const open = scanOpenTextCall(content);
      if (!open) {
        activeTextKey = "";
        refresh();
        return;
      }
      const scan = FILE_RAW_TOOLS.has(open.name) ? scanRawBody(open.raw) : scanArgs(open.raw);
      const summary = summarize(scan);
      let key = activeTextKey;
      if (!key || !items.has(key) || items.get(key).status !== "writing") {
        textSeq += 1;
        key = `t${textSeq - 1}`;
        activeTextKey = key;
      }
      toolItem(key, open.name, {
        phase: "args",
        chips: summary.chips,
        file: summary.file,
        detail: summary.complete ? open.raw : "",
        truncated: summary.truncated,
      });
      refresh();
    },
    onReasoning(text) {
      if (destroyed || !text) return;
      if (!activeThoughtKey || !items.has(activeThoughtKey)) {
        thoughtSeq += 1;
        activeThoughtKey = `thought-${thoughtSeq}`;
      }
      const item = items.get(activeThoughtKey) || ensureItem({
        key: activeThoughtKey, kind: "thought", name: "reasoning", status: "thinking", text: "", detail: "", startedAt: Date.now(),
      });
      item.text += text;
      item.detail = item.text;
      item.status = "thinking";
      refresh();
    },
    onReasoningEnd() {
      const item = items.get(activeThoughtKey);
      if (!item) return;
      item.status = "done";
      activeThoughtKey = "";
      refresh();
    },
    onExecStart({ key, name, skill = "", params = {} } = {}) {
      if (!key || destroyed) return;
      const item = toolItem(key, name, { phase: "exec", skill, file: fileFromParams(name, params), detail: safeJson(params) });
      item.status = "running";
      item.chips = [];
      item.startedAt = Date.now();
      refresh();
    },
    onExecEvent(key, env) {
      const item = items.get(key);
      if (!item || !env?.type) return;
      const d = env.data || {};
      const bits = [];
      if (env.type === "call.progress") {
        if (d.progress != null && d.total != null) bits.push(`${d.progress}/${d.total}`);
        else if (d.pct != null) bits.push(`${d.pct}%`);
        if (d.message) bits.push(clip(d.message, LAST_LINE_CHARS));
      } else if (env.type === "call.output") {
        const chunk = String(d.chunk || "");
        if (!chunk) return;
        const lines = (chunk.match(/\n/g) || []).length;
        if (lines) bits.push(t("{n} 行", { n: lines }));
        else bits.push(t("{n} 字", { n: chunk.length }));
        const last = chunk.replace(/\s+$/, "").split("\n").pop();
        if (last) bits.push(clip(last, LAST_LINE_CHARS));
      } else {
        return;
      }
      item.chips = bits.map(text => ({ text }));
      refresh();
    },
    onExecEnd(key, result) {
      const item = items.get(key);
      if (!item) return;
      item.status = result === undefined || result?.success === false ? "error" : "done";
      item.durationMs = Math.max(0, Date.now() - item.startedAt);
      item.chips = [];
      item.file = fileFromResult(item.name, result) || item.file;
      const output = result?._structured ? safeJson(result._structured) : String(result?.output || "");
      if (output) item.detail = output;
      refresh();
    },
    finish(runCancelled = false) {
      if (destroyed || finished) return;
      finished = true;
      cancelled = runCancelled;
      finishedAt = Date.now();
      for (const item of items.values()) {
        if (!["thinking", "writing", "running"].includes(item.status)) continue;
        item.status = runCancelled || item.status === "writing" ? "cancelled" : "done";
        if (item.kind === "tool") item.durationMs = Math.max(0, finishedAt - item.startedAt);
      }
      activeThoughtKey = "";
      activeTextKey = "";
      refresh();
    },
    destroy,
  };
}

function compact(value, max) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function safeJson(value) {
  try { return JSON.stringify(value, null, 2); } catch { return ""; }
}

function fileFromParams(name, params = {}) {
  const p = name === "skill_run" ? (params.params || {}) : params;
  const raw = p.file_path || p.path || p.relative_path || params.file_path || params.path || "";
  return String(raw).split(/[\\/]/).pop();
}

function fileFromResult(name, result) {
  const s = result?._structured;
  if (s) return s.file_name || String(s.file_path_rel || s.file || "").split(/[\\/]/).pop();
  return fileFromParams(name, result || {});
}
