import { ui, UiError, type Locale } from "./i18n.ts";
import type { BotConfig, BotCommandConfig, CommandAction, IncomingMessage } from "./types.ts";

const bundled: Record<string, BotCommandConfig> = {
  new: { action: "session.new" },
  stop: { action: "session.stop" },
  model: { action: "session.model" },
  thinking: { action: "session.thinking" },
  demo: { action: "example.pick", subcommands: { example: { action: "example.source" } } },
  help: { action: "session.help" },
};
const actions = ["new", "stop", "model", "thinking", "help"] as const;
export type SessionAction = typeof actions[number];
export function sessionAction(def: CommandAction) {
  return "action" in def ? actions.find(key => def.action === "session." + key) : undefined;
}
export interface ConfiguredCommandMatch { name: string; arg: string; def: BotCommandConfig; item?: CommandAction }

export function validateDefaults(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(k => typeof k !== "string" || !Object.hasOwn(bundled, k)))
    throw new UiError(t => t.badDefaults);
  return [...new Set(value)];
}

export function routes(config: BotConfig): Record<string, BotCommandConfig> {
  const entries = Object.entries(config.commands ?? {});
  const custom = new Set(entries.map(([name]) => name.toLowerCase()));
  return Object.fromEntries([
    ...(config.defaults ?? Object.keys(bundled)).filter(k => !custom.has(k)).map(k => [k, bundled[k]]),
    ...entries,
  ]);
}

const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function action(name: string, raw: unknown, root = false): CommandAction {
  const bad = () => new UiError(t => t.badAction(name));
  const fields = ["argv", "action", "description", "access", "ownerId", "account"];
  if (root) fields.push("subcommands");
  if (!object(raw) || Object.keys(raw).some(k => !fields.includes(k))) throw bad();
  const { description, argv, action } = raw;
  if (description !== undefined && (typeof description !== "string" || !description || description.length > 256 || /[\r\n]/.test(description))) throw bad();
  const { access, ownerId, account } = raw;
  if (access !== undefined && access !== "admin" && access !== "authorized") throw bad();
  if (ownerId !== undefined && (typeof ownerId !== "string" || !/^ou_[\w-]{1,125}$/.test(ownerId))) throw bad();
  if (account !== undefined && (!ownerId || typeof account !== "string" || !/^[\w.-]{1,128}$/.test(account))) throw bad();
  const info = { ...(description && { description }), ...(access && { access } as const),
    ...(ownerId && { ownerId }), ...(account && { account }) };
  if (action !== undefined) {
    if (argv !== undefined || typeof action !== "string" || !/^[\w.-]{1,128}$/.test(action)) throw bad();
    return { action, ...info };
  }
  if (!Array.isArray(argv) || !argv.length || argv.length > 64 ||
    argv.some(arg => typeof arg !== "string" || !arg || arg.length > 4096 || arg.includes("\0")))
    throw new UiError(t => t.badArgs(name));
  return { argv: [...argv], ...info };
}

export function validateCommands(value: unknown): Record<string, BotCommandConfig> {
  if (value === undefined) return {};
  if (!object(value)) throw new UiError(t => t.badCommands);
  const commands: Record<string, BotCommandConfig> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!COMMAND_NAME.test(name)) throw new UiError(t => t.badName);
    if (Object.hasOwn(bundled, name.toLowerCase()) && Object.keys(commands).some(k => k.toLowerCase() === name.toLowerCase()))
      throw new UiError(t => t.badDefaults);
    if (!object(raw)) throw new UiError(t => t.badAction(name));
    const def: BotCommandConfig = action(name, raw, true);
    if (raw.subcommands !== undefined) {
      if (sessionAction(def) || !object(raw.subcommands)) throw new UiError(t => t.badAction(name));
      def.subcommands = {};
      for (const [sub, item] of Object.entries(raw.subcommands)) {
        if (!COMMAND_NAME.test(sub) || sub.toLowerCase() === "help") throw new UiError(t => t.badAction(name));
        const child = action(name, item);
        if (sessionAction(child) || (def.ownerId && child.ownerId && def.ownerId !== child.ownerId) ||
            (def.account && child.account && def.account !== child.account)) throw new UiError(t => t.badAction(name));
        def.subcommands[sub] = child;
      }
    }
    commands[name] = def;
  }
  return commands;
}

export function hasContext(message: IncomingMessage): boolean {
  return !!(message.parentMessageId || message.quotedText || message.resourceReferences?.length || message.attachments?.length || message.mergedForward);
}

export function matchConfiguredCommand(message: IncomingMessage, config: BotConfig): ConfiguredCommandMatch | "help" | "silent" | undefined {
  const text = (message.commandText ?? message.text).trim();
  const token = text.match(/^\/([^\s]+)/)?.[1];
  if (!token) return;
  const raw = message.commandText === undefined && message.resourceReferences?.length
    ? token.split(/[^A-Za-z0-9_-]/, 1)[0] : token;
  if (!COMMAND_NAME.test(raw)) return;
  const commands = routes(config);
  const lower = raw.toLowerCase();
  const name = Object.hasOwn(bundled, lower) ? Object.keys(commands).find(k => k.toLowerCase() === lower) : raw;
  const fallbackHelp = (): "help" | "silent" => {
    const helpKey = Object.keys(commands).find(k => k.toLowerCase() === "help");
    if (!helpKey) return "help";
    const { root } = available(commands[helpKey]!, message, config);
    return root && sessionAction(root) === "help" ? "help" : "silent";
  };
  // An unbound command must not silently turn into an instruction to the agent.
  if (!name || !Object.hasOwn(commands, name)) return fallbackHelp();
  const def = commands[name]!;
  const { root, children } = available(def, message, config);
  if (!root && !Object.keys(children).length) return name.toLowerCase() === "help" ? "silent" : fallbackHelp();
  const arg = text.slice(1 + raw.length).trim();
  const item = !arg || sessionAction(def) ? root : Object.hasOwn(children, arg) ? children[arg] : undefined;
  return { name, arg, def, item };
}

// An additional gate after bot admission. An action can never grant access to the bot.
export function permitted(item: CommandAction, config: BotConfig, sender: string, group = false) {
  return (item.access !== "admin" || config.adminId === sender) &&
    (!item.ownerId || (!group && item.ownerId === sender));
}

function available(def: BotCommandConfig, message: IncomingMessage, config: BotConfig) {
  const canUse = (item: CommandAction) => permitted(item, config, message.userId, message.chatType === "group");
  const children: Record<string, CommandAction> = {};
  for (const [name, child] of Object.entries(def.subcommands ?? {})) {
    // Roles can be overridden. A root identity binding always restricts the whole tree.
    const item = { ...child, access: child.access ?? def.access,
      ownerId: def.ownerId ?? child.ownerId, account: def.account ?? child.account };
    if (canUse(item)) children[name] = item;
  }
  return { root: canUse(def) ? def : undefined, children };
}

export function help(message: IncomingMessage, config: BotConfig, locale?: Locale, only?: string) {
  const t = ui(locale);
  const all = routes(config);
  const hasHelpRoute = Object.keys(all).some(k => k.toLowerCase() === "help");
  const lines = only || hasHelpRoute ? [] : [t.helpText];
  for (const [name, def] of Object.entries(all)) {
    if (only && only !== name) continue;
    const { root, children } = available(def, message, config);
    const entry = (label: string, item: CommandAction) => {
      const action = sessionAction(item);
      const example = "action" in item && (item.action === "example.pick" ? "demo" : item.action === "example.source" ? "example" : undefined);
      const description = item.description ?? (action ? t.defaultHelp[action] : example ? t.defaultHelp[example] : undefined);
      const args = action === "model" ? " [provider/id]" : action === "thinking" ? " [level]" : "";
      lines.push(label + args + (description ? " — " + description : ""));
    };
    if (root) entry("/" + name, root);
    if (only) for (const [sub, item] of Object.entries(children)) entry("/" + name + " " + sub, item);
    if (Object.keys(children).length) lines.push("/" + name + " help");
  }
  return lines.join("\n");
}
