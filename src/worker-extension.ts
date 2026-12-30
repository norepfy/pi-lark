import { ui } from "./i18n.ts";
import { createConnection, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerPushTools } from "./push-tools.ts";
import { botBadge, MAX_PROMPT_BYTES, type WorkerEvent, type WorkerRequest, type WorkerResponse } from "./types.ts";

const inputType = "lark";
const MAX_FRAME_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
type ResumeRequest = { action: "resume"; token: string; text: string; next?: string }
  | { action: "check-return"; token: string; deliveryId?: string }
  | { action: "interrupted" | "end-return"; token: string };

function isCommentary(signature: unknown): boolean {
  if (typeof signature !== "string" || !signature.startsWith("{")) return false;
  try {
    const meta = JSON.parse(signature);
    return meta.v === 1 && typeof meta.id === "string" && meta.phase === "commentary";
  } catch { return false; }
}

function textFrom(message: { content: unknown }, commentary?: string[]): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  let body = "";
  for (const part of message.content) {
    if (part?.type !== "text" || typeof part.text !== "string") continue;
    if (commentary && isCommentary(part.textSignature)) {
      if (part.text.trim()) commentary.push(part.text);
    } else body += part.text;
  }
  return body;
}

/** A chat-bound bridge. The controller keeps waiting inputs until Pi is idle. */
export default function larkWorkerExtension(pi: ExtensionAPI): void {
  let t = ui(process.env.PI_LARK_LOCALE === "en" ? "en" : "zh");
  const socketPath = process.env.PI_LARK_SOCKET;
  const runId = process.env.PI_LARK_RUN_ID;
  const token = process.env.PI_LARK_TOKEN;
  let socket: Socket | undefined, ctx: ExtensionContext | undefined, buffer = "";
  let stopping = false, forwardReply = false, outputOpen = false;
  let textTimer: NodeJS.Timeout | undefined, queuedText: string | undefined;
  const requests = new Map<string, (response: WorkerResponse) => void>();
  const send = (message: object): void => {
    if (socket && !socket.destroyed && !socket.writableEnded) socket.write(`${JSON.stringify(message)}\n`);
  };
  let deliveryId: string | undefined;
  let reviewKey: object | undefined;
  const deferred = new WeakMap<object, string>();
  let continuations = new AbortController();
  const release = () => {
    if (deliveryId) send({ type: "release", id: deliveryId });
    deliveryId = undefined;
    reviewKey = undefined;
  };
  const request = (payload: WorkerRequest<{ deliveryId: string }> | ResumeRequest, signal?: AbortSignal): Promise<WorkerResponse> => new Promise((resolve) => {
    if (stopping || !socket || socket.destroyed || socket.writableEnded) {
      resolve({ ok: false, text: "Lark controller connection unavailable." }); return;
    }
    const id = randomBytes(12).toString("hex");
    const cancel = () => {
      send({ type: "cancel", id });
      const reason = signal?.aborted ? "Interrupted." : "Lark controller timed out.";
      const sending = payload.action === "reply" || payload.action === "push" || payload.action === "resume";
      const text = sending ? reason + " Delivery unknown. Check chat before retrying."
        : payload.action === "manage" || payload.action === "command" || payload.action === "workspace"
          ? reason + " No confirmed result. Verify the outcome before retrying." : reason;
      requests.get(id)?.({ ok: false, text });
      requests.delete(id);
    };
    const timeout = payload.action === "workspace" || payload.action === "command" ? 24 * 60_000
      : payload.action === "reply" && payload.path ? 300_000
      : payload.action === "reply" || payload.action === "resume" || payload.action === "card" ? 150_000 : REQUEST_TIMEOUT_MS;
    const timer = setTimeout(cancel, timeout);
    requests.set(id, (response) => {
      clearTimeout(timer); signal?.removeEventListener("abort", cancel); resolve(response);
    });
    signal?.addEventListener("abort", cancel, { once: true });
    send({ type: "request", id, ...payload });
  });
  const cleanup = (): void => {
    stopping = true; continuations.abort(); clearTimeout(textTimer); queuedText = undefined;
    for (const resolve of requests.values()) resolve({ ok: false, text: "Lark session closing." });
    requests.clear();
  };
  const shutdown = (): void => {
    if (stopping) return;
    cleanup();
    if (process.env.PI_LARK_WORKER === "1") setTimeout(() => process.exit(0), 5000).unref();
    void Promise.resolve(ctx?.abort()).catch(() => {}).finally(() => ctx?.shutdown());
  };
  const discardText = () => { clearTimeout(textTimer); textTimer = undefined; queuedText = undefined; };
  const flushText = (): void => {
    clearTimeout(textTimer); textTimer = undefined;
    if (queuedText === undefined || stopping) return;
    if (socket && socket.writableLength > 256 * 1024) {
      textTimer = setTimeout(flushText, 150); return;
    }
    outputOpen = true;
    send({ type: "text", text: queuedText }); queuedText = undefined;
  };
  const emit = (event: WorkerEvent): void => {
    if (!forwardReply || stopping) return;
    if (event.type === "text") {
      queuedText = event.text;
      if (!textTimer) textTimer = setTimeout(flushText, 150);
    } else {
      outputOpen = event.type !== "done";
      if (event.type === "done") discardText();
      send(event);
    }
  };
  const receive = (chunk: string): void => {
    if (stopping) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) { socket?.destroy(); return; }
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let message: any;
      try { message = JSON.parse(line); } catch { socket?.destroy(); return; }
      if (message?.type === "response" && typeof message.id === "string") {
        const resolve = requests.get(message.id);
        if (resolve) {
          requests.delete(message.id);
          const text = typeof message.text === "string" ? message.text : "";
          resolve(message.ok === true ? { ok: true, text } : { ok: false, text: text || "No error details from the Lark controller." });
        }
        continue;
      }
      if (!ctx || typeof message?.id !== "string" || !message.id) { socket?.destroy(); return; }
      if (message.type === "idle") {
        send({ type: "accepted", id: message.id, idle: ctx.isIdle() && !ctx.hasPendingMessages() });
        continue;
      }
      if (message.type === "thinking") {
        try {
          // The worker owns this live Pi session. Do not change listener/global settings.
          const model = ctx.model;
          const levels = model ? getSupportedThinkingLevels(model) : [];
          const change = message.change;
          const allowed = !!model && levels.length > 1 && levels.includes(change?.level)
            && (!change?.runId || change.runId === runId)
            && change?.model?.provider === model.provider && change.model.id === model.id;
          if (change && allowed) pi.setThinkingLevel(change.level);
          const level = pi.getThinkingLevel();
          send({ type: "accepted", id: message.id, state: {
            model: model && { provider: model.provider, id: model.id }, levels, level, runId,
            applied: change ? allowed && level === change.level : undefined,
          } });
        } catch { send({ type: "rejected", id: message.id }); }
        continue;
      }
      if (message.type === "abort") {
        // This is Pi's abort, not cancellation of a Lark-owned job/queue.
        continuations.abort();
        continuations = new AbortController();
        release();
        try { ctx.abort(); send({ type: "accepted", id: message.id }); }
        catch { send({ type: "rejected", id: message.id }); }
        continue;
      }
      if (message.type !== "prompt" || typeof message.text !== "string" || !message.text.trim() || Buffer.byteLength(message.text) > MAX_PROMPT_BYTES) {
        socket?.destroy(); return;
      }
      try {
        // Carry the sender with each queued input, never as mutable chat-wide state.
        const { sender } = message;
        t = ui(message.locale);
        const mentions = sender?.mentionPrefix ? " · Mention prefix: " + sender.mentionPrefix : "";
        const content = sender
          ? `${t.from} \`${sender.userId}\` · ${sender.chatType === "group" ? t.sourceGroup : t.sourceDM} \`${sender.chatId}\`${mentions}\n\n${message.text}`
          : message.text;
        pi.sendMessage({ customType: inputType, content, display: true,
          details: { history: { kind: "request" }, ...(sender && { deliveryId: message.id }) },
        }, { triggerTurn: true, deliverAs: "followUp" });
        // Only confirms handoff to Pi, never model completion. Do not retry an
        // uncertain delivery: Pi may have already queued or executed it.
        send({ type: "accepted", id: message.id });
      } catch { send({ type: "rejected", id: message.id }); }
    }
  };

  if (socketPath) pi.registerTool({
    name: "lark",
    label: "Lark Workspace",
    description: "Lark CLI argv; discover via --help, schema or skills read. Default bot. For personal data use minimal userScopes in DM, not --as. Primary +agenda uses personal OAuth. Arguments are passed as supplied.",
    parameters: Type.Object({
      args: Type.Array(Type.String(), { minItems: 1 }),
      userScopes: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 12 })),
    }),
    execute: async (_id, { args, userScopes }, signal) => {
      signal?.throwIfAborted();
      if (!forwardReply || !deliveryId) throw new Error("Workspace tools require a current Lark message.");
      const response = await request({ action: "workspace", deliveryId, args, userScopes }, signal);
      if (!response.ok) throw new Error(response.text);
      return { content: [{ type: "text", text: response.text }], details: {} };
    },
  });
  if (socketPath) pi.registerTool({
    name: "lark_card", label: "Lark card",
    description: "Ask the current sender for confirmation (title, optional details) or one choice (add choices). Returns the reply without performing any other action.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 160 }),
      details: Type.Optional(Type.String({ minLength: 1, maxLength: 3000 })),
      choices: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { minItems: 1, maxItems: 20 })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal) {
      signal?.throwIfAborted();
      if (!forwardReply || !deliveryId) throw Error("A current Lark message is required.");
      const response = await request({ action: "card", deliveryId, card: args }, signal);
      if (!response.ok) throw Error(response.text);
      return { content: [{ type: "text", text: response.text }], details: {} };
    },
  });
  if (socketPath) pi.registerTool({
    name: "lark_manage",
    label: "Lark Bot Settings",
    description: "Admin only. Read project push settings (target-status) or management help (help). Change settings only on a direct, unambiguous request, not discussion, quotes, hypotheticals or one-off updates. set-here makes this chat the project's only push target, replacing any previous one. It cannot select a different chat. stop-here affects this chat only. Use clear-target only for explicit project-wide removal, even if the destination is elsewhere. For allow-user or deny-user select only intended people, including earlier mentions clarified by this admin. Exclude incidental and negated mentions. Ask if unclear. Use a separate call for each distinct operation. Group = this entire group. All settings changes take effect immediately. Do not request confirmation. Report the actual result.",
    promptSnippet: "Inspect or change Lark push settings and bot access; management help",
    promptGuidelines: ["For Lark bot access or push settings use lark_manage, never a verbal promise or file edit. Clarify only ambiguous changes or scope."],
    parameters: Type.Object({
      operation: Type.String({ enum: ["target-status", "help", "set-here", "stop-here", "clear-target", "allow-user", "deny-user", "allow-group", "deny-group"] }),
      targets: Type.Optional(Type.Array(Type.String({ description: "Required only for allow-user and deny-user. Current message: exact @_user_N or complete open_id. Earlier actual mention: prepend the original message header's Mention prefix (m…:@_user_N). Never infer IDs or use quotes." }), { minItems: 1 })),
    }, { additionalProperties: false }),
    execute: async (_id, { operation, targets }, signal) => {
      signal?.throwIfAborted();
      if (!forwardReply || !deliveryId) throw new Error("This operation requires a current Lark message.");
      const response = await request({ action: "manage", deliveryId, operation, targets }, signal);
      if (!response.ok) throw new Error(response.text);
      return { content: [{ type: "text", text: response.text }], details: {} };
    },
  });
  if (socketPath) registerPushTools(pi, {
    push: (value) => request({ action: "push", text: value }),
    async reply(message, signal) {
      if (forwardReply && message.text !== undefined)
        throw new Error("Text replies are automatic on this turn. Answer directly or send just the file. Nothing sent.");
      signal?.throwIfAborted();
      return request({ action: "reply", ...message, deliveryId }, signal);
    },
  });
  pi.on("session_start", (_event, eventCtx) => {
    ctx = eventCtx;
    ctx.ui.setStatus("lark", botBadge("🐣", process.env.PI_LARK_BRAND));
    if (!socketPath || !runId || !token) {
      ctx.ui.notify(t.reopen, "error"); ctx.shutdown(); return;
    }
    // Generic session entrance. Bind the request before any asynchronous
    // authorization. Checking a deferred return never opens a new entrance.
    pi.events.emit("pi:session-entry", {
      ctx: eventCtx,
      current() {
        const id = deliveryId;
        if (!forwardReply || !id) throw Error("An active Lark message is required for a new request. Background events do not grant access. Reserve a peer continuation during the original request.");
        function check() {
          if (id !== deliveryId || stopping || !forwardReply)
            throw Error("The Lark turn has ended.");
        }
        return {
          signal: continuations.signal,
          reviewKey,
          async command(name: string, input?: string, signal?: AbortSignal) {
            check();
            signal?.throwIfAborted();
            const result = await request({ action: "command", deliveryId: id, name, input }, signal);
            check();
            if (!result.ok) throw Error(result.text);
            return result.text;
          },
          async authorize(signal?: AbortSignal) {
            check();
            signal?.throwIfAborted();
            const result = await request({ action: "entry", deliveryId: id }, signal);
            signal?.throwIfAborted();
            check();
            if (!result.ok) throw Error(result.text);
          },
          receipt(summary: string) {
            check();
            emit({ type: "progress", text: summary });
          },
          // Match two real deliveries in the pane, never sender IDs supplied by a tool.
          async verify(destination: object, signal?: AbortSignal) {
            check();
            const token = deferred.get(destination);
            if (!token) throw Error("Unknown deferred reply.");
            signal?.throwIfAborted();
            const result = await request({ action: "check-return", token, deliveryId: id }, signal);
            check();
            signal?.throwIfAborted();
            if (!result.ok) throw Error(result.text);
          },
          defer() {
            check();
            let token = randomBytes(16).toString("hex");
            send({ type: "defer", id: token, deliveryId: id });
            const run = async (payload: ResumeRequest, signal: AbortSignal) => {
              signal.throwIfAborted();
              const result = await request(payload, signal);
              if (!result.ok) throw Error(result.text);
            };
            const reply = Object.assign((text: string, signal: AbortSignal) => run({ action: "resume", token, text }, signal), {
              // Each direct report consumes its own token. Only the controller
              // can bind the successor to the original (still live) grant.
              async report(text: string, signal: AbortSignal) {
                const next = randomBytes(16).toString("hex");
                const previous = token;
                token = next;
                deferred.set(reply, next);
                await run({ action: "resume", token: previous, text, next }, signal);
              },
              discard: () => send({ type: "discard", token }),
              check: (signal: AbortSignal) => run({ action: "check-return", token }, signal),
              interrupted: (signal: AbortSignal, terminal = false) => run({ action: terminal ? "end-return" : "interrupted", token }, signal),
            });
            deferred.set(reply, token);
            return reply;
          },
        };
      },
    });
    socket = createConnection(socketPath); socket.setEncoding("utf8");
    socket.on("connect", () => { send({ type: "hello", runId, token }); send({ type: "ready" }); });
    socket.on("data", receive);
    socket.on("error", () => socket?.destroy()); socket.on("close", shutdown);
  });
  // Pi appends nextTurn and before_agent_start context to the initial
  // prompt batch. Only that batch, not later steering, inherits the trigger.
  let initialLarkBatch = false;
  // Pi may continue a failed or truncated attempt without another input.
  // A new input, unlike another assistant attempt, ends the previous reply.
  let pendingEnd: Extract<WorkerEvent, { type: "done" }> | undefined;
  const finishPending = () => {
    if (pendingEnd) emit(pendingEnd);
    pendingEnd = undefined;
  };
  pi.on("before_agent_start", event => {
    initialLarkBatch = event.messageType === "custom" && event.message.customType === inputType;
  });
  pi.on("message_start", (event) => {
    // Pi emits inputs here when consumed, not when queued.
    if (event.message.role === "user" || event.message.role === "custom") {
      const direct = event.message.role === "custom" && event.message.customType === inputType;
      if (!direct && event.message.role === "custom" && initialLarkBatch && forwardReply) return;
      finishPending();
      if (!direct) {
        initialLarkBatch = false;
        discardText();
        if (outputOpen) emit({ type: "done", text: t.takenOver });
      }
      release();
      if (direct && event.message.role === "custom") {
        deliveryId = (event.message.details as { deliveryId?: string } | undefined)?.deliveryId;
        reviewKey = {};
      }
      forwardReply = direct;
    }
    if (event.message.role === "assistant") {
      initialLarkBatch = false;
      pendingEnd = undefined;
      emit({ type: "text", text: "" });
    }
  });
  pi.on("message_update", (event) => {
    if (event.message.role === "assistant") emit({ type: "text", text: textFrom(event.message) });
  });
  pi.on("message_end", (event) => {
    if (!forwardReply || event.message.role !== "assistant") return;
    const reason = event.message.stopReason;
    if (reason === "error") {
      discardText();
      pendingEnd = { type: "done", text: t.failedTurn, error: true };
      return;
    }
    // Pi may only attach the phase at the end of a streamed block. Close its
    // bubble exactly once, not the turn: later progress opens the next card.
    const commentary: string[] = [];
    const text = textFrom(event.message, reason === "aborted" ? undefined : commentary);
    for (const note of commentary) emit({ type: "done", text: note });
    if (reason === "length") {
      pendingEnd = { type: "done", text: (text ? text + "\n\n" : "") + t.replyLimit };
      return;
    }
    if (commentary.length && !text.trim()) return;
    if (reason === "toolUse" || (reason !== "aborted" && event.message.content.some(part => part.type === "toolCall"))) {
      emit({ type: "text", text });
      return;
    }
    emit({ type: "done", text: reason === "aborted" ? t.turnStopped : text.trim() ? text : "", error: false });
    forwardReply = false;
  });
  pi.on("tool_execution_start", (event) => emit({ type: "progress", text: t.runningTool(event.toolName) }));
  pi.on("tool_execution_end", (event) => emit({ type: "progress", text: event.isError ? t.toolFailed(event.toolName) : t.toolFinished(event.toolName) }));
  pi.on("agent_settled", (event) => {
    release();
    // A tool or retry can be aborted without another assistant message.
    // Neither a partial snapshot nor a tool receipt is a final answer.
    if (event.aborted) pendingEnd = { type: "done", text: t.turnStopped };
    if (pendingEnd) finishPending();
    else if (outputOpen || queuedText !== undefined) emit({ type: "done", text: "" });
    initialLarkBatch = false;
    forwardReply = false;
  });
  pi.on("ui_prompt_start", () => { if (outputOpen) emit({ type: "progress", text: t.waiting }); });
  const blockSwitch = () => {
    ctx?.ui.notify(t.boundTab, "warning");
    return { cancel: true as const };
  };
  pi.on("session_before_switch", blockSwitch); pi.on("session_before_fork", blockSwitch);
  pi.on("session_shutdown", () => { ctx?.ui.setStatus("lark", undefined); cleanup(); socket?.end(); });
}
