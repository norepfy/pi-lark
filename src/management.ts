import { isUserOpenId } from "./storage.ts";
import type { IncomingMessage } from "./types.ts";

export type ManagementChange =
  | { action: "allow" | "deny"; scope: "user" | "group"; id: string }
  | { action: "set-target" }
  | { action: "clear-target" };
export type ManagementIntent = ManagementChange | { action: "target-status" } | { action: "help" };

/** The model chooses an operation, never an identity or destination. */
export function resolveChange(message: IncomingMessage, operation: string): ManagementChange | undefined {
  const text = message.managementText;
  if (!text) return;
  const users = message.mentionedUsers ?? [];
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
  if (users.length || ids.length || text.includes("@")) return;
  if (operation === "set-here") return { action: "set-target" };
  if (operation === "stop-here") return { action: "clear-target" };
  if ((operation === "allow-group" || operation === "deny-group") && message.chatType === "group")
    return { action: operation === "allow-group" ? "allow" : "deny", scope: "group", id: message.chatId };
}

export function describeChange(change: ManagementChange, chat: string): string {
  if (change.action === "set-target") return "将本聊天 " + chat + " 设为项目唯一的推送目标，替换原目标。";
  if (change.action === "clear-target") return "停止向本聊天 " + chat + " 发送项目推送。";
  const subject = (change.scope === "group" ? "本群全体成员 " : "用户 ") + change.id;
  return change.action === "allow"
    ? "允许" + subject + " 使用机器人，包括运行本机命令和读写文件。"
    : "撤销" + subject + " 的" + (change.scope === "group" ? "整群" : "个人") + "授权，其他授权不变。";
}

// These are the complete, standalone commands documented in SETUP.md. No fuzzy
// matching: an inferred change must go through the sender's confirmation card.
const commands = new Map([
  ["授权 @user 使用你", "allow-user"], ["撤销 @user 的授权", "deny-user"],
  ["允许本群使用你", "allow-group"], ["撤销本群授权", "deny-group"],
  ["以后把消息推送到这里", "set-here"],
]);

export function parseManagement(message: IncomingMessage): ManagementIntent | undefined {
  const input = message.managementText?.trim();
  if (!input) return;
  const operation = commands.get(input);
  if (operation) return resolveChange(message, operation);
  if (message.mentionedUsers?.length) return;

  // Unlike stopping delivery here, this explicit project-wide command can clear a different chat.
  if (input === "清除推送目标") return { action: "clear-target" };

  // Read-only queries cannot change configuration.
  if (/^(?:管理帮助|管理命令|授权帮助|admin help|management help)[?？]?$/i.test(input)) {
    return { action: "help" };
  }
  if (/^(?:查看|查询|显示)?(?:当前的?)?推送目标(?:是哪里|在哪里|在哪儿?|是什么|状态)?[?？]?$/.test(input)
    || /^(?:show |check |what is )?(?:the )?(?:current )?push target(?: status)?[?？]?$/i.test(input)) {
    return { action: "target-status" };
  }
}
