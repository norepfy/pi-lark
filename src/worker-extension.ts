import { ui } from "./i18n.ts";
import { createConnection, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSendTool } from "./push-tools.ts";
import { botBadge, MAX_PROMPT_BYTES, type WorkerEvent, type WorkerRequest, type WorkerResponse } from "./types.ts";

const inputType = "lark";
const MAX_FRAME_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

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

/** A chat-bound bridge. Pi owns steering; the controller owns inputs until handoff. */
export default function larkWorkerExtension(pi: ExtensionAPI): void {
  let t = ui(process.env.PI_LARK_LOCALE === "en" ? "en" : "zh");
  const socketPath = process.env.PI_LARK_SOCKET;
  const runId = process.env.PI_LARK_RUN_ID;
  const token = process.env.PI_LARK_TOKEN;
  let socket: Socket | undefined, ctx: ExtensionContext | undefined, buffer = "";
  let stopping = false, forwardReply = false, outputOpen = false;
  let running = false, privateInput = false;
  let textTimer: NodeJS.Timeout | undefined, queuedText: string | undefined;
  const requests = new Map<string, (response: WorkerResponse) => void>();
  const send = (message: object): void => {
    if (socket && !socket.destroyed && !socket.writableEnded) socket.write(`${JSON.stringify(message)}\n`);
  };
  let deliveryId: string | undefined;
  let activeChatId: string | undefined;
  let activeUserId: string | undefined;
  let activeChatType: "p2p" | "group" | undefined;
  let continuations = new AbortController();
  const release = () => {
    if (deliveryId) send({ type: "release", id: deliveryId,
      background: Array.from(jobs.values()).some(job => job.deliveryId === deliveryId) });
    deliveryId = undefined;
    activeChatId = activeUserId = activeChatType = undefined;
  };
  const request = (payload: WorkerRequest<{ deliveryId: string }> | { action: "consume"; deliveryId: string }, signal?: AbortSignal): Promise<WorkerResponse> => new Promise((resolve) => {
    if (stopping || !socket || socket.destroyed || socket.writableEnded) {
      resolve({ ok: false, text: "Lark controller connection unavailable." }); return;
    }
    const id = randomBytes(12).toString("hex");
    const cancel = () => {
      send({ type: "cancel", id });
      const reason = signal?.aborted ? "Interrupted." : "Lark controller timed out.";
      const sending = payload.action === "send";
      const text = sending ? reason + " Delivery unknown. Check chat before retrying."
        : payload.action === "manage" || payload.action === "command" || payload.action === "workspace"
          ? reason + " No confirmed result. Verify the outcome before retrying." : reason;
      requests.get(id)?.({ ok: false, text });
      requests.delete(id);
    };
    const timeout = payload.action === "workspace" || payload.action === "command" ? 24 * 60_000
      : payload.action === "send" && payload.path ? 300_000
      : payload.action === "send" || payload.action === "card" ? 150_000 : REQUEST_TIMEOUT_MS;
    const timer = setTimeout(cancel, timeout);
    requests.set(id, (response) => {
      clearTimeout(timer); signal?.removeEventListener("abort", cancel); resolve(response);
    });
    signal?.addEventListener("abort", cancel, { once: true });
    send({ type: "request", id, ...payload });
  });
  // Track the originating bound Lark delivery ID for background tasks so a
  // revoked or reset source cannot fall through to an unrestricted send.
  // Explicit outbound sends never require job registration or one-shot tokens.
  type Job = { launch: string; deliveryId: string; pending?: () => boolean };
  type Offer = { id: string; job: Job; recurring: boolean };
  const jobs = new Map<string, Job>();
  const offers = new WeakMap<object, Offer>();
  let activeSource: string | undefined;
  function retire() {
    activeSource = undefined;
    for (const [id, job] of jobs)
      if (job.pending && !job.pending()) jobs.delete(id);
  }
  pi.events.on?.("pi:background-launch", raw => {
    const offer = raw as { ctx: ExtensionContext; register?(id: string, launch: string, pending?: () => boolean): void };
    const original = deliveryId;
    if (!ctx || offer?.ctx?.sessionManager !== ctx.sessionManager || !original || !forwardReply) return;
    offer.register = (id, launch, pending) => {
      if (!forwardReply || deliveryId !== original || !id || !launch || jobs.has(id) || jobs.size >= 256) return;
      jobs.set(id, { deliveryId: original, launch, pending });
    };
  });
  pi.events.on?.("pi:background-batch", raw => {
    const data = raw as { ctx: ExtensionContext; ids: string[]; isolate: Set<string> };
    if (ctx && data?.ctx?.sessionManager === ctx.sessionManager)
      for (const id of data.ids) if (jobs.has(id)) data.isolate.add(id);
  });
  pi.events.on?.("pi:background-events", raw => {
    const data = raw as { ctx: ExtensionContext; details: object; ids: string[]; launch?: string; tick?: number };
    if (!ctx || data?.ctx?.sessionManager !== ctx.sessionManager || data.ids?.length !== 1 || !data.details) return;
    const id = data.ids[0], job = jobs.get(id);
    if (job && job.launch === data.launch) offers.set(data.details, { id, job, recurring: data.tick !== undefined });
  });
  function enterJob(details: object) {
    const offer = offers.get(details);
    offers.delete(details);
    // An accepted one-shot can leave the queue before Pi consumes its message.
    if (!offer) return;
    if (!offer.recurring && jobs.get(offer.id) === offer.job) jobs.delete(offer.id);
    activeSource = offer.job.deliveryId;
  }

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
  // Pi has no selective undo for a queued steer. Keep one input revocable
  // until the tools finish; later inputs stay in the controller's queue.
  let staged: (() => Promise<void>) | undefined;
  async function steer() {
    if (!staged) return;
    try { await staged(); }
    finally { staged = undefined; }
  }
  pi.on("turn_end", event => event.message.role === "assistant" && event.message.stopReason === "aborted" ? undefined : steer());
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
      if (message.type === "readyForInput") {
        // Manual compaction and branch summaries are busy but cannot accept steering.
        send({ type: "accepted", id: message.id, ready: !staged && (running || ctx.isIdle()) && !ctx.hasPendingMessages() });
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
        // Native Esc: abort the current turn without cancelling pending jobs or timers.
        retire();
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
        const submit = () => pi.sendMessage({ customType: inputType, content, display: true,
          details: { history: { kind: "request" }, ...(sender && { deliveryId: message.id, chatId: sender.chatId, userId: sender.userId, chatType: sender.chatType }) },
        }, { triggerTurn: true, deliverAs: "steer" });
        if (running && sender) {
          if (staged) throw Error("Input already pending");
          staged = async () => {
            const result = await request({ action: "consume", deliveryId: message.id });
            if (!result.ok) { send({ type: "release", id: message.id }); return; }
            submit();
          };
        } else submit();
        send({ type: "accepted", id: message.id });
      } catch { send({ type: "rejected", id: message.id }); }
    }
  };

  async function inbound(action: WorkerRequest<{}>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!forwardReply || !deliveryId) throw Error("A current Lark message is required.");
    const response = await request({ ...action, deliveryId }, signal);
    if (!response.ok) throw Error(response.text);
    return { content: [{ type: "text" as const, text: response.text }], details: {} };
  }

  if (socketPath) pi.registerTool({
    name: "lark",
    label: "Lark Workspace",
    description: "Lark CLI argv (--help, schema, skills read). Bot by default. Personal data including primary +agenda: DM with minimal OAuth userScopes, not --as.",
    parameters: Type.Object({
      args: Type.Array(Type.String(), { minItems: 1 }),
      userScopes: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 12 })),
    }),
    execute: (_id, { args, userScopes }, signal) => inbound({ action: "workspace", args, userScopes }, signal),
  });
  if (socketPath) pi.registerTool({
    name: "lark_card", label: "Lark card",
    description: "Ask the current sender to confirm or pick one of choices. Returns their reply only.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 160 }),
      details: Type.Optional(Type.String({ minLength: 1, maxLength: 3000 })),
      choices: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { minItems: 1, maxItems: 20 })),
    }, { additionalProperties: false }),
    execute: (_id, card, signal) => inbound({ action: "card", card }, signal),
  });
  if (socketPath) pi.registerTool({
    name: "lark_manage",
    label: "Lark Bot Settings",
    description: "Admin only. help reads options. Change inbound access only on a direct, unambiguous request (never quotes, hypotheticals or one-offs). For allow-user/deny-user select only intended people (incl. clarified earlier mentions); exclude incidental/negated ones. Clarify if unclear. One op per call; group = whole group. Immediate effect, no confirmation; report actual result.",
    promptSnippet: "Manage Lark inbound access or read help",
    promptGuidelines: ["Use lark_manage for Lark inbound access, not verbal promises or file edits."],
    parameters: Type.Object({
      operation: Type.String({ enum: ["help", "allow-user", "deny-user", "allow-group", "deny-group"] }),
      targets: Type.Optional(Type.Array(Type.String({ description: "allow-user/deny-user only. Current: exact @_user_N or open_id. Earlier mention: header prefix m…:@_user_N. Never infer IDs or use quotes." }), { minItems: 1 })),
    }, { additionalProperties: false }),
    execute: (_id, { operation, targets }, signal) => inbound({ action: "manage", operation, targets }, signal),
  });
  if (socketPath) registerSendTool(pi, async (message, _ctx, signal) => {
    const isOriginChat = forwardReply && message.text !== undefined && (
      (activeChatId !== undefined && message.to === activeChatId) ||
      (activeChatType === "p2p" && activeUserId !== undefined && message.to === activeUserId)
    );
    if (isOriginChat)
      throw new Error("Text replies are automatic on this turn. Answer directly, or send only an image/file to this chat (or send text to a different chat_id/open_id). Nothing sent.");
    signal?.throwIfAborted();
    const source = deliveryId ?? activeSource;
    return request({ action: "send", ...message, ...(source && { deliveryId: source }) }, signal);
  });
  pi.on("session_start", (_event, eventCtx) => {
    ctx = eventCtx;
    ctx.ui.setStatus("lark", botBadge("🐣", process.env.PI_LARK_BRAND));
    if (!socketPath || !runId || !token) {
      ctx.ui.notify(t.reopen, "error"); ctx.shutdown(); return;
    }
    // Generic session entrance. Bind the request before any asynchronous
    // authorization.
    pi.events.emit("pi:session-entry", {
      ctx: eventCtx,
      current() {
        // A live registered job can recheck its original sender, never a sender claimed in event text.
        const source = () => forwardReply ? deliveryId : activeSource;
        const id = source();
        if (!id) throw Error("An active Lark message is required for a new request. Background events do not grant access.");
        function check() {
          if (id !== source() || stopping) throw Error("The Lark turn has ended.");
        }
        return {
          signal: continuations.signal,
          async command(name: string, input?: string, signal?: AbortSignal) {
            if (!forwardReply) throw Error("Commands require an active chat message.");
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
        };
      },
    });
    socket = createConnection(socketPath); socket.setEncoding("utf8");
    socket.on("connect", () => { send({ type: "hello", runId, token }); send({ type: "ready" }); });
    socket.on("data", receive);
    socket.on("error", () => socket?.destroy()); socket.on("close", shutdown);
  });
  // Pi can append hidden context to the initial prompt. Visible inputs
  // and registered jobs are separate sources even before the first reply.
  let initialLarkBatch = false;
  let openingJob: object | undefined;
  // Pi may continue a failed or truncated attempt without another input.
  // A new input, unlike another assistant attempt, ends the previous reply.
  let pendingEnd: Extract<WorkerEvent, { type: "done" }> | undefined;
  const finishPending = () => {
    if (pendingEnd) emit(pendingEnd);
    pendingEnd = undefined;
  };
  pi.on("before_agent_start", event => {
    initialLarkBatch = event.messageType === "custom" && event.message.customType === inputType;
    openingJob = event.messageType === "custom" ? event.message.details as object : undefined;
  });
  pi.on("message_start", (event) => {
    // Pi emits inputs here when consumed, not when queued.
    if (event.message.role === "user" || event.message.role === "custom") {
      const direct = event.message.role === "custom" && event.message.customType === inputType;
      if (!direct && event.message.role === "custom" && !event.message.display && !event.message.details &&
          ((initialLarkBatch && forwardReply) || (openingJob && activeSource))) return;
      retire();
      if (event.message.role === "custom" && !direct) enterJob(event.message.details as object);
      if (event.message.role !== "custom" || event.message.details !== openingJob) openingJob = undefined;
      finishPending();
      // Keep an unfinished delivery only for outbound revocation checks.
      // In either arrival order, never auto-forward a mixed run.
      if (direct || activeSource || (!forwardReply && !privateInput)) release();
      if (!direct) {
        privateInput = true;
        initialLarkBatch = false;
        discardText();
        if (outputOpen) emit({ type: "done", text: t.takenOver });
      }
      if (direct && event.message.role === "custom") {
        const details = event.message.details as { deliveryId?: string; chatId?: string; userId?: string; chatType?: "p2p" | "group" } | undefined;
        deliveryId = details?.deliveryId;
        activeChatId = details?.chatId;
        activeUserId = details?.userId;
        activeChatType = details?.chatType;
      }
      forwardReply = direct && !privateInput;
    }
    if (event.message.role === "assistant") {
      initialLarkBatch = false;
      openingJob = undefined;
      pendingEnd = undefined;
      emit({ type: "text", text: "" });
    }
  });
  pi.on("context_with_system", ({ messages }) => {
    if (!privateInput || !deliveryId || !activeChatId) return;
    messages.push({ role: "system", timestamp: Date.now(),
      content: `Mixed inputs: automatic Lark replies are off. Respect corrections and cancellations. If an answer is still due, use lark_send once to ${activeChatId} for the chat-safe answer only. Keep private input private. Check prior sends; never repeat an uncertain delivery.` });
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
  pi.on("agent_start", () => { running = true; });
  pi.on("agent_settled", async (event) => {
    running = privateInput = false;
    retire();
    release();
    // A tool or retry can be aborted without another assistant message.
    // Neither a partial snapshot nor a tool receipt is a final answer.
    if (event.aborted) pendingEnd = { type: "done", text: t.turnStopped };
    if (pendingEnd) finishPending();
    else if (outputOpen || queuedText !== undefined) emit({ type: "done", text: "" });
    initialLarkBatch = false;
    openingJob = undefined;
    forwardReply = false;
    await steer();
  });
  pi.on("ui_prompt_start", () => { if (outputOpen) emit({ type: "progress", text: t.waiting }); });
  const blockSwitch = () => {
    ctx?.ui.notify(t.boundTab, "warning");
    return { cancel: true as const };
  };
  pi.on("session_before_switch", blockSwitch); pi.on("session_before_fork", blockSwitch);
  pi.on("session_shutdown", () => { ctx?.ui.setStatus("lark", undefined); cleanup(); socket?.end(); });
}
