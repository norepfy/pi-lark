import { type Locale } from "./i18n.ts";
export const MAX_PROMPT_BYTES = 64_000;
export const MAX_PUSH_BYTES = 64_000;

export class CardUpdateRateLimit extends Error {
  constructor() { super("Lark rate-limited card updates."); }
}

/** Fixed arguments only. Neither chat text nor a callback supplies an executable or action. */
export type CommandAction = ({ argv: string[] } | { action: string }) & {
  description?: string;
  access?: "authorized" | "admin";
  ownerId?: string;
  account?: string;
};
export type BotCommandConfig = CommandAction & {
  subcommands?: Record<string, CommandAction>;
};

/** .pi/lark/config.json is the sole source of truth. */
export interface BotConfig {
  version: 2;
  locale?: Locale;
  brand: "feishu" | "lark";
  /** Region used for long-connection discovery; defaults to brand when omitted. */
  domain?: "feishu" | "lark";
  appId: string;
  appSecret: string;
  adminId?: string;
  groups?: string[];
  allowlist: string[];
  pushTarget: PushTarget | null;
  defaults?: string[];
  /** Optional proof of account ownership for a tool, not a route or access grant. */
  accountBindings?: Record<string, { ownerId: string; account: string }>;
  commands: Record<string, BotCommandConfig>;
}

export function configuredPushTarget(config?: BotConfig): PushTarget | undefined {
  if (config && config.pushTarget?.appId === config.appId) return config.pushTarget;
}

/** The tenant brand, not the server region, determines the footer label. */
export function botBadge(icon: "🐥" | "🐤" | "🥚" | "🐣", brand: string | undefined): string {
  return `${icon} ${brand === "feishu" ? "Feishu" : "Lark"}`;
}

export type IncomingAttachment =
  | { status: "ready"; type: "file" | "image" | "audio" | "video"; path: string; name: string; size: number; sourceMessageId: string }
  | { status: "failed"; type: "file" | "image" | "audio" | "video"; name: string; sourceMessageId: string; error: "download_failed" };

export interface IncomingMessage {
  id: string;
  userId: string;
  chatId: string;
  text: string;
  /** Plain post text without rendered attachment markers, for configured-command matching only. */
  commandText?: string;
  chatType?: "p2p" | "group";
  mentionedBot?: boolean;
  /** Only direct plain-text events may supply management input. */
  managementText?: string;
  /** Verified platform mentions only, excluding the current bot. */
  mentionedUsers?: Record<string, string>;
  /** The directly quoted/replied-to message, if any. */
  parentMessageId?: string;
  /** Resolve a merged forward by its own event ID only after authorization. */
  mergedForward?: boolean;
  resourceReferences?: Array<{ key: string; name: string; type: IncomingAttachment["type"]; apiType: "file" | "image" }>;
  /** Text of the directly quoted/replied-to message, resolved after authorization. */
  quotedText?: string;
  attachments?: IncomingAttachment[];
  preparationWarning?: "referenced_message_unavailable";
  /**
   * Set when a message was addressed to the bot but carries nothing it can run.
   * It still travels the normal path so the allowlist decides who gets an answer:
   * an addressed message must never vanish without one.
   */
  unsupported?: "message_type" | "content" | "empty_text";
}

/** Keep existing private-session keys; group IDs occupy a distinct namespace. */
export function conversationKey(message: IncomingMessage): string {
  return message.chatType === "group" ? `group:${message.chatId}` : message.userId;
}

/** Global, single, optional push destination. Absent means pushing is disabled. */
export interface PushTarget {
  version: 1;
  appId: string;
  chatId: string;
  chatType: "p2p" | "group";
  /** Conversation key that set it, for local diagnostics only. */
  setBy: string;
  setAt: string;
}

export type Endpoint = { cwd: string; appId: string; token: string; socket: string; ownerToken: string };

/** Worker-initiated request over the controller IPC socket. */
export interface WorkspaceCommand {
  args: string[];
  userScopes?: string[];
}

/** Only these sanitized details may cross from the transport to the tool. */
export class DeliveryError extends Error {
  readonly uncertain: boolean;
  constructor(message: string, uncertain = false) {
    super(message);
    this.uncertain = uncertain;
  }
}

export interface ChatReply { text?: string; path?: string; name?: string }

// A one-use return can carry a whole answer; the controller chunks it for transport.
export function validReturn(text: unknown): text is string {
  return typeof text === "string" && !!text.trim() && Buffer.byteLength(text) <= 256_000;
}

// One text card, optionally preceded by one file. Never truncate a reply.
export function checkReply({ text, path, name }: ChatReply): string | undefined {
  if (text === undefined && path === undefined) return "Provide text or a file path.";
  if (text !== undefined && (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 12_000))
    return "Text must be nonempty and at most 12,000 bytes.";
  if (path !== undefined && (typeof path !== "string" || !path.trim() || path.length > 4096))
    return "Provide a valid file path.";
  if (name !== undefined && (!path || typeof name !== "string" || !name.trim() || name.length > 240))
    return "A file name requires a path and must be at most 240 characters.";
}

export type CardInput = { title: string; details?: string; choices?: string[] };

export type WorkerRequest<Origin = { senderId: string; chatId?: string }> =
  | ({ action: "manage"; operation: string; targets?: string[]; management?: IncomingMessage } & Origin)
  | ({ action: "command"; name: string; input?: string } & Origin)
  | ({ action: "card"; card: CardInput } & Origin)
  | ({ action: "entry"; replyText?: string; interrupted?: boolean } & Origin)
  | ({ action: "workspace" } & WorkspaceCommand & Origin)
  | { action: "push"; text: string }
  | ({ action: "reply" } & ChatReply & Partial<Origin>);
export interface WorkerResponse { ok: boolean; text: string }

/** Chat output only. `done` ends a reply bubble, not an input delivery or background task. */
export type WorkerEvent =
  | { type: "progress"; text: string }
  | { type: "text"; text: string }
  /** Empty successful text retires the current preview without posting an answer. */
  | { type: "done"; text: string; error?: boolean };

export type Sender = Pick<IncomingMessage, "userId" | "chatId" | "chatType"> & {
  /** Opaque prefix for referencing this turn's verified mentions later. */
  mentionPrefix?: string;
  /** Controller-only evidence for a single proposal, never supplied by the worker. */
  management?: IncomingMessage;
};

export interface ConversationWorker {
  isConnected?(): boolean;
  /** Check readiness without handing Pi a still-revocable input. */
  isIdle?(): Promise<boolean>;
  /** Resolves on Pi handoff, not completion. The sink receives chat-wide output until replaced/closed. */
  run(text: string, onEvent: (event: WorkerEvent) => void, signal?: AbortSignal, sender?: Sender): Promise<void>;
  /** Abort the current Pi operation without opening a new pane. */
  interrupt?(): Promise<void>;
  revokeReplies?(userId?: string): void;
  close(): Promise<void>;
}

export interface ModelSpec { provider: string; id: string }

export interface ThinkingChange { model: ModelSpec; level: string; runId?: string }
export interface ThinkingState {
  runId?: string;
  model?: ModelSpec;
  level: string;
  levels: string[];
  applied?: boolean;
}

export interface WorkerFactory {
  thinking?(key: string, change?: ThinkingChange): Promise<ThinkingState>;
  list?(): Array<{ userId: string; paneId?: string; sessionFile: string; connected: boolean }>;
  open(userId: string): Promise<ConversationWorker>;
  /** Delete only this conversation's saved Pi history and close its pane. */
  reset?(userId: string): Promise<void>;
  /** Read or change this conversation's saved Pi model selection. */
  getModel?(userId: string): Promise<ModelSpec | undefined>;
  setModel?(userId: string, model: ModelSpec): Promise<void>;
  close(): Promise<void>;
}

export interface ReplyStream {
  update(text: string): Promise<void>;
  /** Recall only the bot message created for this preview. */
  recall?(): Promise<void>;
  close(): Promise<void>;
}

/** Recheck access before each attempt, including after a slow file upload. */
export type BeforeSend = () => Promise<void>;

export interface BotTransport {
  readonly state?: string;
  tenantToken?(): Promise<string>;
  /** onDisconnect signals terminal connection loss after startup, not SDK reconnect attempts. */
  start(onMessage: (message: IncomingMessage) => Promise<void>, onDisconnect?: () => void,
    onRecall?: (messageId: string, chatId: string) => void): Promise<void>;
  stop(): Promise<void>;
  send(chatId: string, text: string, replyTo?: string, beforeSend?: BeforeSend): Promise<string>;
  startStream(chatId: string, text: string): Promise<ReplyStream>;
  /** Upload and deliver a local project file as a Feishu/Lark file message. */
  sendFile?(chatId: string, path: string, name?: string, beforeSend?: BeforeSend): Promise<string>;
  /** Resolve quoted resources only after sender authorization succeeds. */
  prepareMessage?(message: IncomingMessage, signal?: AbortSignal): Promise<IncomingMessage>;
  sendCard?(chatId: string, card: object, replyTo?: string): Promise<string>;
  updateCard?(messageId: string, card: object): Promise<void>;
}
