import { ui, type Locale } from "./i18n.ts";
import { isUserOpenId } from "./storage.ts";
import type { IncomingMessage } from "./types.ts";

export type ManagementChange =
  | { action: "allow" | "deny"; scope: "group"; id: string }
  | { action: "allow" | "deny"; scope: "user"; ids: string[] }
  | { action: "set-target" }
  | { action: "stop-here" }
  | { action: "clear-target" };
type ManagementIntent = ManagementChange | { action: "target-status" } | { action: "help" };

export function isManagementQuery(operation: string): operation is "target-status" | "help" {
  return operation === "target-status" || operation === "help";
}

/** The model chooses an operation, never an identity or destination. */
export function resolveManagement(message: IncomingMessage, operation: string): ManagementIntent | undefined {
  const text = message.managementText;
  if (!text) return;
  if (isManagementQuery(operation)) return { action: operation };
  const users = message.mentionedUsers ?? [];
  if (operation === "allow-user" || operation === "deny-user") {
    // Platform mentions are the entire list when present. Prose cannot add
    // targets to that list or veto it. Text IDs are a separate input mode.
    const ids = users.length ? users : literalOpenIds(text);
    if (!ids?.length || !ids.every(isUserOpenId) || new Set(ids).size !== ids.length) return;
    return { action: operation === "allow-user" ? "allow" : "deny", scope: "user", ids };
  }
  // These operations bind to the incoming chat or the configured push
  // target. Only real person mentions can conflict with that scope.
  if (users.length) return;
  if (operation === "set-here") return { action: "set-target" };
  if (operation === "stop-here" || operation === "clear-target") return { action: operation };
  if ((operation === "allow-group" || operation === "deny-group") && message.chatType === "group")
    return { action: operation === "allow-group" ? "allow" : "deny", scope: "group", id: message.chatId };
}

function literalOpenIds(text: string): string[] | undefined {
  const candidates = text.match(/\bou_[\w-]*/gi) ?? [];
  const ids = text.split(/[\s,;()[\]{}、，；：（）【】。！？]+/)
    .map(token => token.replace(/\.$/, ""))
    .filter(token => /^ou_[\w-]{6,120}$/.test(token));
  // Do not silently drop an invalid entry and propose a partial list.
  if (ids.length === candidates.length) return ids;
}

export function describeChange(change: ManagementChange, chat: string, target: string, locale?: Locale): string {
  const t = ui(locale);
  if (change.action === "set-target") return t.replaceTarget(chat);
  if (change.action === "stop-here") return t.stopHere(chat);
  if (change.action === "clear-target") return t.clearAll + "\n" + target;
  const group = change.scope === "group";
  const subject = group ? t.everyone(change.id) : change.ids.map(id => t.individual(id)).join(", ");
  return change.action === "allow" ? t.allowSubject(subject)
    : t.denySubject(group ? t.groupAccess : t.individualAccess, subject);
}

export function changeResult(change: ManagementChange, hasGroups: boolean, locale?: Locale): string {
  const t = ui(locale);
  if (change.action === "set-target") return t.targetSet;
  if (change.action === "stop-here" || change.action === "clear-target") return t.cleared;
  const who = change.scope === "group" ? t.thisGroup : change.ids.join(", ");
  if (change.action === "allow") return t.granted(who);
  return t.revoked(who) + (change.scope === "user" && hasGroups ? t.groupStill : "");
}
