import { ui, type Locale } from "./i18n.ts";
import { randomUUID } from "node:crypto";
import { WorkspaceError } from "./oauth.ts";
import { DeliveryError, type BotTransport, type CardInput } from "./types.ts";

const lifetime = 120_000;
type Decision = number | "confirm" | "cancel" | "expired" | "aborted";
export class CardUnavailable extends WorkspaceError {}
export class CardStopped extends WorkspaceError {
  readonly reason: "cancelled" | "expired" | "interrupted";
  constructor(reason: CardStopped["reason"]) {
    super(ui("en")[reason]);
    this.reason = reason;
  }
}
type Question = CardInput & { locale?: Locale; chat: string; sender: string };

function card(request: Question, status: string, id?: string): object {
  const t = ui(request.locale);
  const details = [request.details, ...(request.choices ?? []).map((label, i) => (i + 1) + ". " + label)].filter(Boolean).join("\n");
  const plain = (content: string) => ({ tag: "plain_text", content });
  const button = (text: string, action: "confirm" | "cancel" | number) => ({
    tag: "button", text: plain(text), type: action === "confirm" ? "danger" : "default",
    behaviors: [{ type: "callback", value: { question: id, action } }],
  });
  return {
    schema: "2.0", config: { update_multi: true, enable_forward: false },
    header: { title: plain(request.title), template: id ? "red" : "grey" },
    body: { elements: [
      ...(details ? [{ tag: "div", text: plain(details) }] : []),
      { tag: "div", text: plain(status) },
      ...(id ? [...(request.choices?.map((_, i) => button(String(i + 1), i)) ?? [button(t.confirm, "confirm")]),
        button(t.cancel, "cancel")] : []),
    ] },
  };
}

/** A callback answers one question. It carries no command or credentials. */
export class InteractionCards {
  private readonly pending = new Map<string, {
    chat: string; sender: string; message: string; count?: number; decide: (decision: Decision) => void;
  }>();

  handle(message: string, chat: string, sender: string | undefined, value: unknown): boolean {
    if (!value || typeof value !== "object" || !("question" in value)) return false;
    const { question, action } = value as Record<string, unknown>;
    const item = typeof question === "string" && this.pending.get(question);
    if (item && item.message === message && item.chat === chat && item.sender === sender &&
        (action === "cancel" || (item.count === undefined ? action === "confirm" :
          typeof action === "number" && Number.isInteger(action) && action >= 0 && action < item.count))) item.decide(action as Decision);
    return true;
  }

  async ask(transport: BotTransport, request: Question, signal: AbortSignal, check: () => Promise<void>): Promise<number> {
    await check();
    if (!transport.sendCard) throw new CardUnavailable("Interactive cards are unavailable in this chat. No action taken.");
    signal.throwIfAborted();
    const t = ui(request.locale);
    const id = randomUUID();
    const message = await transport.sendCard(request.chat, card(request, request.choices ? t.chooseOne : t.onlySender, id))
      .catch(error => {
        const reason = error instanceof DeliveryError ? error.message + " " : "";
        throw new CardUnavailable("Could not send the card. " + reason + "No action taken.");
      });
    if (!message) throw new CardUnavailable("No card ID received. No action taken.");
    let status = t.interrupted;
    try {
      const deadline = Date.now() + lifetime;
      const decision = await new Promise<Decision>(resolve => {
        const abort = () => decide("aborted");
        const timer = setTimeout(() => decide("expired"), lifetime);
        const decide = (result: Decision) => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          resolve(Date.now() >= deadline ? "expired" : result);
        };
        this.pending.set(id, { chat: request.chat, sender: request.sender, message, count: request.choices?.length, decide });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      if (decision !== "confirm" && typeof decision !== "number") {
        const key = decision === "cancel" ? "cancelled" : decision === "expired" ? "expired" : "interrupted";
        status = t[key];
        throw new CardStopped(key);
      }
      signal.throwIfAborted();
      await check();
      status = request.choices ? t.selected : t.confirmedAction;
      return typeof decision === "number" ? decision : -1;
    } finally {
      void transport.updateCard?.(message, card(request, status)).catch(() => {});
    }
  }
}
