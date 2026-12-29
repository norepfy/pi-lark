import { randomBytes } from "node:crypto";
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

export const noManagementRequest = "No active administrator text request. Send plain text directly or reply to plain text, not a card. Nothing changed.";

function isManagementQuery(operation: string): operation is "target-status" | "help" {
  return operation === "target-status" || operation === "help";
}

/** Per live administrator conversation. Keep only verified mention bindings, never message or quote text. */
export class MentionHistory {
  private readonly turns: { order: number; expires: number; users: Map<string, string> }[] = [];

  constructor(readonly grant: symbol, readonly adminEpoch: object) {}

  record(order: number, users?: Record<string, string>): string | undefined {
    // Platform keys repeat across messages. A prefix identifies one set, not a moving "last" slot.
    const now = Date.now();
    while (this.turns.length > 16 || (this.turns.length && this.turns[0].expires <= now)) this.turns.shift();
    const bindings = new Map<string, string>();
    this.turns.push({ order, expires: now + 30 * 60_000, users: bindings });
    if (!users) return;
    const prefix = "m" + randomBytes(8).toString("hex") + ":";
    for (const [key, id] of Object.entries(users)) bindings.set(prefix + key, id);
    return prefix;
  }

  lookup(order: number, ref: string): string | undefined {
    const now = Date.now();
    for (const turn of this.turns) {
      if (turn.order <= order && turn.expires > now && turn.users.has(ref)) return turn.users.get(ref);
    }
  }
}

/** Bare keys and literal open_ids are local to the current verified body. */
export function resolveManagement(message: IncomingMessage, operation: string, targets?: string[],
  previous?: (ref: string) => string | undefined): ManagementIntent | undefined {
  const text = message.managementText;
  if (!text) return;
  const users = message.mentionedUsers ?? {};
  if (operation === "allow-user" || operation === "deny-user") {
    if (!Array.isArray(targets) || !targets.length || !targets.every(ref => typeof ref === "string")) return;
    const literals = new Set(literalOpenIds(text));
    const ids = targets.map(ref => Object.hasOwn(users, ref) ? users[ref] : literals.has(ref) ? ref : previous?.(ref) ?? "");
    if (!ids.every(isUserOpenId) || new Set(ids).size !== ids.length) return;
    return { action: operation === "allow-user" ? "allow" : "deny", scope: "user", ids };
  }
  if (targets !== undefined) return;
  if (isManagementQuery(operation)) return { action: operation };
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
  // Do not silently drop an invalid entry and apply a partial list.
  if (ids.length === candidates.length) return ids;
}

export function changeResult(change: ManagementChange, hasGroups: boolean, locale?: Locale): string {
  const t = ui(locale);
  if (change.action === "set-target") return t.targetSet;
  if (change.action === "stop-here" || change.action === "clear-target") return t.cleared;
  const who = change.scope === "group" ? t.thisGroup : change.ids.join(", ");
  if (change.action === "allow") return t.granted(who);
  return t.revoked(who) + (change.scope === "user" && hasGroups ? t.groupStill : "");
}
