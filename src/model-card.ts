import { ui, type Locale } from "./i18n.ts";
import type { ModelSpec } from "./types.ts";

export type ModelCardAction = { action: "providers" } | { action: "models"; provider: string; page: number } | { action: "set_model"; key: string };

export function parseModelCardAction(value: unknown): ModelCardAction | undefined {
  if (!value || typeof value !== "object") return;
  const action = value as Record<string, unknown>;
  if (action.action === "providers") return { action: "providers" };
  if (action.action === "models" && typeof action.provider === "string" && action.provider) {
    // Callback fields may be strings. Accept only canonical non-negative page numbers.
    const raw = action.page;
    const page = typeof raw === "string" ? Number(raw) : raw;
    if (typeof page === "number" && Number.isSafeInteger(page) && page >= 0 && (raw === page || raw === String(page)))
      return { action: "models", provider: action.provider, page };
  }
  if (action.action === "set_model" && typeof action.key === "string") return { action: "set_model", key: action.key };
}

function button(text: string, value: ModelCardAction | { action: "set_thinking"; level: string }, primary = false): object {
  return { tag: "button", text: { tag: "plain_text", content: text }, type: primary ? "primary" : "default", behaviors: [{ type: "callback", value }] };
}

export function thinkingCard(text: string, levels: readonly string[] = [], current?: string): object {
  return { schema: "2.0", config: { update_multi: true, enable_forward: false }, body: { elements: [
    { tag: "div", text: { tag: "plain_text", content: text } },
    ...levels.map(level => button(level, { action: "set_thinking", level }, level === current)),
  ] } };
}

export function modelPickerCard(models: readonly ModelSpec[], current?: ModelSpec, provider?: string, page = 0, locale?: Locale): object {
  const t = ui(locale);
  const currentKey = current && `${current.provider}/${current.id}`;
  const elements: object[] = [{ tag: "markdown", content: t.currentModel(`**${currentKey ?? t.notSet}**`) }];
  if (!provider) {
    const keys = models.map((model) => `${model.provider}/${model.id}`).sort();
    const providers = [...new Set(keys.map((key) => key.split("/", 1)[0]!))];
    elements.push(...providers.map((name) => button(name, { action: "models", provider: name, page: 0 }, currentKey?.startsWith(`${name}/`))));
  } else {
    const order = new Intl.Collator("en", { numeric: true });
    const choices = models.filter(model => model.provider === provider).map(model => model.id)
      .sort((a, b) => order.compare(b, a));
    const pageSize = 8, pages = Math.max(1, Math.ceil(choices.length / pageSize)), safePage = Math.min(page, pages - 1);
    elements.push({ tag: "markdown", content: `**${provider}** · ${safePage + 1}/${pages}` });
    elements.push(...choices.slice(safePage * pageSize, (safePage + 1) * pageSize).map(id => {
      const key = `${provider}/${id}`;
      return button(id, { action: "set_model", key }, key === currentKey);
    }));
    if (safePage > 0) elements.push(button(t.previous, { action: "models", provider, page: safePage - 1 }));
    if (safePage + 1 < pages) elements.push(button(t.next, { action: "models", provider, page: safePage + 1 }));
    elements.push(button(t.providers, { action: "providers" }));
  }
  return { schema: "2.0", config: { update_multi: true }, header: { title: { tag: "plain_text", content: t.selectModel }, template: "blue" }, body: { elements } };
}

export function modelSelectedCard(model: ModelSpec, locale?: Locale): object {
  const t = ui(locale);
  return { schema: "2.0", header: { title: { tag: "plain_text", content: t.modelSwitched }, template: "green" }, body: { elements: [{ tag: "markdown", content: `**${model.provider}/${model.id}**` }] } };
}
