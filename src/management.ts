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
  if (users.length !== (text.match(/@/g)?.length ?? 0)) return;
  const ids = text.match(/(?:ou|oc|on)_[\w-]*/gi) ?? [];
  if (operation === "allow-user" || operation === "deny-user") {
    // Apply one operation to the entire verified list shown on the card.
    if (users.length && ids.length) return;
    const targets = users.length ? users : ids;
    if (!targets.length || !targets.every(isUserOpenId) || new Set(targets).size !== targets.length) return;
    if (users.length !== (text.match(/@user/g)?.length ?? 0)) return;
    const complete = text.match(/(?<![\w./-])ou_[\w-]{6,120}(?![\w/-]|\.\w)/g) ?? [];
    if (complete.length !== ids.length) return;
    return { action: operation === "allow-user" ? "allow" : "deny", scope: "user", ids: targets };
  }
  if (users.length || ids.length) return;
  if (operation === "set-here") return { action: "set-target" };
  if (operation === "stop-here" || operation === "clear-target") return { action: operation };
  if ((operation === "allow-group" || operation === "deny-group") && message.chatType === "group")
    return { action: operation === "allow-group" ? "allow" : "deny", scope: "group", id: message.chatId };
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
