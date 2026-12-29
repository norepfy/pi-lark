// Copy this file into a trusted Pi project extension. Change the action name
// here and in commands, e.g. { "sample": { "action": "sample.pick" } }.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface Choice {
  locale?: string;
  select(title: string, options: string[]): Promise<number>;
  confirm(title: string, details: string): Promise<void>;
}

export default function demo(pi: ExtensionAPI) {
  let remove: (() => void) | undefined;
  pi.on("session_start", () => {
    remove?.();
    remove = pi.events.on("pi:command:v1", offer);
  });
  pi.on("session_shutdown", () => { remove?.(); });

  function offer(event: unknown) {
    const request = event as { name: string; offer(handler: (choice: Choice) => Promise<string>): void };
    if (request.name !== "example.pick") return;
    request.offer(async ({ select, confirm, locale }) => {
      const zh = locale !== "en";
      const items = zh ? ["茶", "咖啡", "果汁"] : ["Tea", "Coffee", "Juice"];
      const i = await select(zh ? "示例：选择饮品" : "Demo: choose a drink", items);
      const item = items[i]!;
      await confirm(zh ? "确认示例选择" : "Confirm sample choice",
        item + (zh ? " · 仅演示，不会下单或扣费。" : " · Sample only. No order or charge."));
      return zh ? "示例完成：" + item + "。未下单，未扣费。" : "Demo complete: " + item + ". No order or charge.";
    });
  }
}
