import { ui, type Locale } from "./i18n.ts";
import { randomUUID } from "node:crypto";
import { WorkspaceError } from "./oauth.ts";
import { DeliveryError, type BotTransport } from "./types.ts";

const lifetime = 120_000;
type Decision = number | "confirm" | "cancel" | "expired" | "aborted";
export class ApprovalUnavailable extends WorkspaceError {}
export class ApprovalStopped extends WorkspaceError {
  readonly reason: "cancelled" | "expired" | "interrupted";
  constructor(reason: ApprovalStopped["reason"]) {
    super(ui("en")[reason]);
    this.reason = reason;
  }
}
interface Approval {
  locale?: Locale;
  chat: string;
  sender: string;
  title: string;
  details: string;
  button: string;
  choices?: readonly string[];
}

function card(request: Approval, status: string, id?: string): object {
  const plain = (content: string) => ({ tag: "plain_text", content });
  const button = (text: string, action: "confirm" | "cancel" | number) => ({
    tag: "button", text: plain(text), type: action === "confirm" ? "danger" : "default",
    behaviors: [{ type: "callback", value: { approval: id, action } }],
  });
  return {
    schema: "2.0", config: { update_multi: true, enable_forward: false },
    header: { title: plain(request.title), template: id ? "red" : "grey" },
    body: { elements: [
      ...(request.details ? [{ tag: "div", text: plain(request.details) }] : []),
      { tag: "div", text: plain(status) },
      ...(id ? [...(request.choices?.map((_, i) => button(String(i + 1), i)) ?? [button(request.button, "confirm")]),
        button(ui(request.locale).cancel, "cancel")] : []),
    ] },
  };
}

/** Only the suspended controller call holds the operation. Callbacks carry no command or credentials. */
export class ApprovalCards {
  private readonly pending = new Map<string, {
    chat: string; sender: string; message: string; count?: number; decide: (decision: Decision) => void;
  }>();

  handle(message: string, chat: string, sender: string | undefined, value: unknown): boolean {
    if (!value || typeof value !== "object" || !("approval" in value)) return false;
    const { approval, action } = value as Record<string, unknown>;
    const item = typeof approval === "string" && this.pending.get(approval);
    if (item && item.message === message && item.chat === chat && item.sender === sender &&
        (action === "cancel" || (item.count === undefined ? action === "confirm" :
          typeof action === "number" && Number.isInteger(action) && action >= 0 && action < item.count))) item.decide(action as Decision);
    return true;
  }

  async run(transport: BotTransport, request: Approval, signal: AbortSignal,
    execute: (index: number) => Promise<{ text: string; status: string }>): Promise<string> {
    if (!transport.sendCard) throw new ApprovalUnavailable("Confirmation cards are unavailable in this chat. No action taken.");
    signal.throwIfAborted();
    const t = ui(request.locale);
    const id = randomUUID();
    const message = await transport.sendCard(request.chat, card(request, request.choices ? t.chooseOne : t.onlySender, id))
      .catch(error => {
        const reason = error instanceof DeliveryError ? error.message + " " : "";
        throw new ApprovalUnavailable("Could not send the confirmation card. " + reason + "No action taken.");
      });
    if (!message) throw new ApprovalUnavailable("No confirmation card ID received. No action taken.");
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
        throw new ApprovalStopped(key);
      }
      signal.throwIfAborted();
      status = t.unknown;
      const result = await execute(typeof decision === "number" ? decision : -1);
      status = result.status;
      return result.text;
    } finally {
      // A failed UI update cannot undo the action or make a consumed approval valid again.
      void transport.updateCard?.(message, card(request, status)).catch(() => {});
    }
  }
}
