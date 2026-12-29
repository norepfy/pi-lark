import type { EventBus } from "@earendil-works/pi-coding-agent";
import { ApprovalStopped, ApprovalUnavailable, type ApprovalCards } from "./approval.ts";
import { ui, type Locale } from "./i18n.ts";
import type { BotTransport, IncomingMessage, ModelSpec, WorkerResponse } from "./types.ts";

/** pi:command:v1. Only locally installed extensions may offer handlers. */
interface Interaction {
  locale?: Locale;
  signal: AbortSignal;
  account?: string;
  input?: string;
  model(): Promise<ModelSpec | undefined>;
  check(): Promise<void>;
  committed(): void;
  select(title: string, options: string[]): Promise<number>;
  confirm(title: string, details: string): Promise<void>;
}
type Handler = (interaction: Interaction) => Promise<string>;

type FlowArgs = [events: EventBus | undefined, name: string, account: string | undefined,
  transport: BotTransport, message: IncomingMessage, approvals: ApprovalCards,
  locale: Locale | undefined, signal: AbortSignal, check: () => Promise<void>, confirmed: () => void,
  model: Interaction["model"]];
type Invocation = { input?: string };
type Step = "access" | "model" | "selection" | "confirmation";

export function runFlow(...args: FlowArgs): Promise<string>;
export function runFlow(...args: [...FlowArgs, Invocation]): Promise<WorkerResponse & { chatText: string }>;
export async function runFlow(...[events, name, account, transport, message, approvals, locale, signal,
  check, confirmed, model, invocation]: [...FlowArgs, Invocation?]) {
  const t = ui(locale);
  const fail = (render: (messages: typeof t) => string) => invocation
    ? { ok: false, text: render(ui("en")), chatText: render(t) } : render(t);
  const handlers: Array<{ handler: Handler; model?: boolean }> = [];
  try {
    events?.emit("pi:command:v1", { name, offer: (handler: Handler, options?: { model: boolean }) =>
      handlers.push({ handler, model: options?.model }) });
  } catch { return fail(t => t.missingAction); }
  const provider = handlers[0];
  if (handlers.length !== 1 || typeof provider?.handler !== "function") return fail(t => t.missingAction);
  // An ordinary fixed command does not opt in to receiving model-supplied arguments.
  if (invocation && provider.model !== true) return fail(t => t.modelNotOffered);

  let progress: "confirmed" | "committed" | undefined;
  // Preserve the original exception for providers. Attribute only errors that escape the handler.
  const failures = new Map<unknown, Step>();
  const during = async <T>(step: Step, run: () => Promise<T>) => {
    try { return await run(); }
    catch (error) {
      if (!failures.has(error)) failures.set(error, step);
      throw error;
    }
  };
  const verify = () => during("access", check);
  const prompt = (title: string, details: string, choices?: string[]) =>
    during(choices ? "selection" : "confirmation", async () => {
      await verify();
      signal.throwIfAborted();
      let selected = -1;
      await approvals.run(transport, { chat: message.chatId, sender: message.userId, locale,
        title, details, choices, button: t.confirm }, signal, async index => {
        await verify();
        selected = index;
        return { text: "", status: choices ? t.selected : t.confirmedAction };
      });
      return selected;
    });
  try {
    const text = await provider.handler({
      account, signal, check: verify, locale, input: invocation?.input, model: () => during("model", model),
      committed: () => { progress = "committed"; confirmed(); },
      select: (title, choices) => prompt(title, choices.map((label, i) => (i + 1) + ". " + label).join("\n"), choices),
      confirm: async (title, details) => { await prompt(title, details); progress ??= "confirmed"; confirmed(); },
    });
    if (typeof text !== "string") throw new TypeError();
    return invocation ? { ok: true, text, chatText: text } : text;
  } catch (error) {
    const step = failures.get(error) ?? "provider";
    return fail(t => {
      const f = t.flow;
      let detail = f[step];
      let outcome = step === "provider" ? t.unknown : f.uncommitted;
      if (step === "selection" || step === "confirmation") {
        const stopped = error instanceof ApprovalStopped ? error.reason
          : signal.aborted && error === signal.reason ? "interrupted" : undefined;
        detail += stopped ? t[stopped] : error instanceof ApprovalUnavailable ? f.unavailable : f.failed;
        outcome = stopped ? "" : f.noAction;
      }
      // A stopped card only settles its own step, not the outcome of earlier work.
      const parts = progress ? [detail, f[progress], t.unknown] : [detail, outcome];
      return parts.filter(Boolean).join(f.separator);
    });
  }
}
