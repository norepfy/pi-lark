import { isUserOpenId } from "./storage.ts";
import type { IncomingMessage } from "./types.ts";

export type ManagementChange =
  | { action: "allow" | "deny"; scope: "user" | "group"; id: string }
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
    if (users.length + ids.length !== 1) return;
    const id = users[0] ?? ids[0];
    if (!isUserOpenId(id)) return;
    // Mention placeholders are authenticated by the transport. A typed ID must be a complete token.
    if (users.length ? !text.includes("@user") :
      !/(?<![\w./-])ou_[\w-]{6,120}(?![\w/-]|\.\w)/.test(text)) return;
    return { action: operation === "allow-user" ? "allow" : "deny", scope: "user", id };
  }
  if (users.length || ids.length) return;
  if (operation === "set-here") return { action: "set-target" };
  if (operation === "stop-here" || operation === "clear-target") return { action: operation };
  if ((operation === "allow-group" || operation === "deny-group") && message.chatType === "group")
    return { action: operation === "allow-group" ? "allow" : "deny", scope: "group", id: message.chatId };
}

export function describeChange(change: ManagementChange, chat: string, target: string): string {
  if (change.action === "set-target") return "Make this chat (" + chat + ") the project's only push target, replacing the existing one.";
  if (change.action === "stop-here") return "Stop project pushes to this chat (" + chat + ").";
  if (change.action === "clear-target") return "Turn off pushes for the entire project.\n" + target;
  const subject = (change.scope === "group" ? "everyone in group " : "user ") + change.id;
  return change.action === "allow"
    ? "Allow " + subject + " to use the bot, including running local commands and reading and writing files."
    : "Revoke " + (change.scope === "group" ? "group" : "individual") + " access for " + subject + ". Other grants remain unchanged.";
}
