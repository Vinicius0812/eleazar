import type { GoalAttention } from "../../../../src/core/goal-delivery-types.js";
import type { ControlRoomSnapshot } from "./contracts.js";
import type { DesktopBridge } from "./desktop.js";
import { needsYou, type InboxReason } from "./inbox.js";

export interface PendingNotification { tag: string; title: string; body: string; href: string; }

const reasonTitle: Record<InboxReason, string> = {
  permission: "O agente pede uma permissão",
  publication: "Entrega aguarda você",
  scope: "Pastas aguardam aprovação",
  failure: "Parou com erro",
  pull_request: "Pull request precisa de você",
};

type Facts = Pick<ControlRoomSnapshot, "tasks" | "runs"> & Partial<Pick<ControlRoomSnapshot, "actions" | "pullRequests">>;

/**
 * What changed for the operator between two snapshots: something new waits on them, or a turn
 * that was running finished. A first load (no previous snapshot) announces nothing.
 */
export function notificationsBetween(previous: Facts | null, next: Facts): PendingNotification[] {
  if (!previous) return [];
  const known = new Set(needsYou(previous).map((item) => `${item.task.id}:${item.reason}:${item.fact}`));
  const fresh = needsYou(next).filter((item) => !known.has(`${item.task.id}:${item.reason}:${item.fact}`)).map((item) => ({
    tag: `${item.task.id}:${item.reason}`, title: reasonTitle[item.reason], body: `${item.task.title} · ${item.fact}`, href: item.href,
  }));
  const wasWorking = new Set(previous.tasks.filter((task) => task.status === "planning" || task.status === "running").map((task) => task.id));
  const finished = next.tasks.filter((task) => task.status === "completed" && wasWorking.has(task.id)).map((task) => ({
    tag: `${task.id}:completed`, title: "Pronta para revisar", body: `${task.title} · o agente terminou`, href: `#/tasks/${encodeURIComponent(task.id)}`,
  }));
  return [...fresh, ...finished];
}

const goalTitle: Record<GoalAttention["reason"], string> = {
  plan: "Plano de meta aguarda você", approval: "Meta pede uma permissão", decision: "Meta aguarda sua conferência", stopped: "Uma meta parou", delivery: "Meta concluída: confira a entrega"
};

/** The same rule for the goals: a first reading announces nothing. */
export function goalNotificationsBetween(previous: readonly GoalAttention[] | null, next: readonly GoalAttention[]): PendingNotification[] {
  if (!previous) return [];
  const known = new Set(previous.map(({ key }) => key));
  return next.filter(({ key }) => !known.has(key)).map(({ goalId, reason, title, fact }) => ({
    tag: `goal:${goalId}`, title: goalTitle[reason], body: `${title} · ${fact}`, href: `#/goals/${encodeURIComponent(goalId)}`
  }));
}

export type NotificationSupport = "unsupported" | NotificationPermission;

export function notificationSupport(): NotificationSupport {
  return typeof window !== "undefined" && "Notification" in window ? window.Notification.permission : "unsupported";
}

/** In the desktop app, native notices that are on already tell the same facts: the page then stays quiet. */
export async function announce(items: readonly PendingNotification[], bridge?: Pick<DesktopBridge, "getSettings">): Promise<void> {
  if (!items.length) return;
  const native = await bridge?.getSettings().then((settings) => settings.notifications, () => false);
  if (!native) showNotifications(items);
}

/** Shows the notices with the browser's own API; clicking one brings the tab forward on the right screen. */
export function showNotifications(items: readonly PendingNotification[]): void {
  if (notificationSupport() !== "granted") return;
  for (const item of items) {
    try {
      const notice = new window.Notification(item.title, { body: item.body, tag: item.tag });
      notice.onclick = () => { window.focus(); window.location.hash = item.href.replace(/^#/, ""); notice.close(); };
    } catch { /* Some browsers only allow notifications from a service worker. */ }
  }
}
