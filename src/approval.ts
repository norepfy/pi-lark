import { ui, type Locale } from "./i18n.ts";
import { randomUUID } from "node:crypto";
import { WorkspaceError } from "./oauth.ts";
import { DeliveryError, type BotTransport } from "./types.ts";

const lifetime = 120_000;
type Decision = "confirm" | "cancel" | "expired" | "aborted";
interface Approval {
  locale?: Locale;
  chat: string;
  sender: string;
  replyTo?: string;
  title: string;
  details: string;
  button: string;
}

function card(request: Approval, status: string, id?: string): object {
  const plain = (content: string) => ({ tag: "plain_text", content });
  const button = (text: string, action: "confirm" | "cancel") => ({
    tag: "button", text: plain(text), type: action === "confirm" ? "danger" : "default",
    behaviors: [{ type: "callback", value: { approval: id, action } }],
  });
  return {
    schema: "2.0", config: { update_multi: true, enable_forward: false },
    header: { title: plain(request.title), template: id ? "red" : "grey" },
    body: { elements: [
      { tag: "div", text: plain(request.details) },
      { tag: "div", text: plain(status) },
      ...(id ? [button(request.button, "confirm"), button(ui(request.locale).cancel, "cancel")] : []),
    ] },
  };
}

/** Only the suspended controller call holds the operation. Callbacks carry no command or credentials. */
export class ApprovalCards {
  private readonly pending = new Map<string, {
    chat: string; sender: string; message: string; decide: (decision: Decision) => void;
  }>();

  handle(message: string, chat: string, sender: string | undefined, value: unknown): boolean {
    if (!value || typeof value !== "object" || !("approval" in value)) return false;
    const { approval, action } = value as Record<string, unknown>;
    const item = typeof approval === "string" && this.pending.get(approval);
    if (item && item.message === message && item.chat === chat && item.sender === sender &&
        (action === "confirm" || action === "cancel")) item.decide(action);
    return true;
  }

  async run(transport: BotTransport, request: Approval, signal: AbortSignal,
    execute: () => Promise<{ text: string; status: string }>): Promise<string> {
    if (!transport.sendCard) throw new WorkspaceError("Confirmation cards are unavailable in this chat. No action taken.");
    signal.throwIfAborted();
    const t = ui(request.locale);
    const id = randomUUID();
    const message = await transport.sendCard(request.chat, card(request, t.onlySender, id), request.replyTo)
      .catch(error => {
        const reason = error instanceof DeliveryError ? error.message + " " : "";
        throw new WorkspaceError("Could not send the confirmation card. " + reason + "No action taken.");
      });
    if (!message) throw new WorkspaceError("No confirmation card ID received. No action taken.");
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
        this.pending.set(id, { chat: request.chat, sender: request.sender, message, decide });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      if (decision !== "confirm") {
        const key = decision === "cancel" ? "cancelled" : decision === "expired" ? "expired" : "interrupted";
        status = t[key];
        throw new WorkspaceError(ui("en")[key]);
      }
      signal.throwIfAborted();
      status = t.unknown;
      const result = await execute();
      status = result.status;
      return result.text;
    } finally {
      // A failed UI update cannot undo the action or make a consumed approval valid again.
      void transport.updateCard?.(message, card(request, status)).catch(() => {});
    }
  }
}
