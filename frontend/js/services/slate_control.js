import { permissionModeFor } from "../store.js?v=20261128-001";
import { dlgConfirm } from "./dialog.js?v=20261128-001";
import { loadWorkflows } from "./workflow.js?v=20261128-001";

export const SLATE_CONTROL_SKILLS = ["slate_navigate", "slate_session", "slate_workflow"];

let navigateDispatcher = null;
let sessionDispatcher = null;
let workflowDispatcher = null;

function registerSlateNavigation(fn) {
  navigateDispatcher = typeof fn === "function" ? fn : null;
}

function registerSlateSession(fn) {
  sessionDispatcher = typeof fn === "function" ? fn : null;
}

function registerSlateWorkflow(fn) {
  workflowDispatcher = typeof fn === "function" ? fn : null;
}

function fail(message) {
  return { error: String(message || "操作失败") };
}

async function confirm(what, detail, callCtx, manual) {
  if (manual || permissionModeFor(callCtx.convId) !== "ask") return true;
  return await dlgConfirm(`模型要${what}：\n${detail}\n\n允许执行吗？`, { title: "SLATE 控制", danger: true });
}

async function runNavigate(params = {}, callCtx = {}) {
  if (!navigateDispatcher) return fail("界面导航通道未就绪，请确认 SLATE 主窗口已完成加载。");
  const panel = String(params.panel || "").trim();
  if (!["chat", "team", "whiteboard", "ext", "settings"].includes(panel)) {
    return fail("panel 必须是 chat/team/whiteboard/ext/settings 之一。");
  }
  return await navigateDispatcher(panel);
}

async function runSession(params = {}, callCtx = {}) {
  if (!sessionDispatcher) return fail("会话控制通道未就绪，请确认 SLATE 主窗口已完成加载。");
  const action = String(params.action || "").trim();
  if (!["list", "current", "create", "open", "rename", "archive"].includes(action)) {
    return fail("action 必须是 list/current/create/open/rename/archive 之一；删除会话不开放给模型。");
  }
  const id = String(params.id || "").trim();
  if (["open", "rename", "archive"].includes(action) && !id) return fail(`${action} 需要会话 id；先调用 action=list 查看。`);
  if (action === "rename" && !String(params.title || "").trim()) return fail("rename 需要非空 title。");
  if (["create", "rename", "archive"].includes(action)) {
    const detail = action === "create"
      ? `新建会话${params.title ? `「${String(params.title).trim()}」` : ""}`
      : `${action === "rename" ? "重命名" : "归档"}会话 ${id}${action === "rename" ? ` 为「${String(params.title).trim()}」` : ""}`;
    if (!(await confirm(detail, id || "当前项目", callCtx, callCtx.manual))) return fail("用户拒绝了这次会话操作。");
  }
  return await sessionDispatcher({ ...params, action, id }, callCtx);
}

function workflowLines(list) {
  if (!list.length) return "没有可用工作流。";
  return `共 ${list.length} 个工作流：\n${list.map(w =>
    `- ${w.id} | ${w.name || ""} | ${w.valid ? `${w.node_count || 0} 节点` : `定义非法：${w.error || "未知原因"}`}${w.description ? ` | ${w.description}` : ""}`
  ).join("\n")}`;
}

async function runControlWorkflow(params = {}, callCtx = {}) {
  if (!workflowDispatcher) return fail("工作流控制通道未就绪，请确认团队面板已完成加载。");
  const action = String(params.action || "status").trim();
  if (!["list", "status", "run", "stop"].includes(action)) {
    return fail("action 必须是 list/status/run/stop 之一。");
  }
  if (action === "list") return workflowLines(await loadWorkflows());
  if (action === "run") {
    const workflow = String(params.workflow || "").trim();
    const input = String(params.input || "").trim();
    if (!workflow) return fail("run 需要工作流 id；先调用 action=list 查看。");
    if (!input) return fail("run 需要非空 input，作为工作流的用户输入。");
    if (!(await confirm(`运行工作流 ${workflow}`, input.slice(0, 500), callCtx, callCtx.manual))) {
      return fail("用户拒绝了这次工作流运行。");
    }
    if (navigateDispatcher) await navigateDispatcher("team");
    const onAbort = () => workflowDispatcher({ action: "stop" });
    callCtx.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await workflowDispatcher({ action, workflow, input, onEvent: callCtx.onEvent });
    } finally {
      callCtx.signal?.removeEventListener("abort", onAbort);
    }
  }
  return await workflowDispatcher({ action });
}

async function runSlateControlSkill(skill, params = {}, callCtx = {}) {
  if (skill === "slate_navigate") return runNavigate(params, callCtx);
  if (skill === "slate_session") return runSession(params, callCtx);
  if (skill === "slate_workflow") return runControlWorkflow(params, callCtx);
  return fail(`未知 SLATE 控制技能：${skill}`);
}

export {
  registerSlateNavigation, registerSlateSession, registerSlateWorkflow,
  runSlateControlSkill,
};
