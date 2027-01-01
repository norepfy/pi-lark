import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkSend, MAX_SEND_BYTES, type SendMessage } from "./send.ts";
import type { WorkerResponse } from "./types.ts";

/**
 * Outbound tool registration. Bound worker panes hold no credentials and forward
 * over controller IPC; local sessions send directly using the project bot config.
 */
export function registerSendTool(
  pi: ExtensionAPI,
  send: (message: SendMessage, ctx: ExtensionContext, signal?: AbortSignal) => Promise<WorkerResponse>,
): void {
  pi.registerTool({
    name: "lark_send",
    label: "Lark Send",
    description: `Send text (≤${MAX_SEND_BYTES} B) and/or local image (≤10 MB) or file (≤30 MB). Never guess IDs, duplicate auto-replies or retry uncertain sends.`,
    promptSnippet: "Send Lark text or media by ID",
    parameters: Type.Object({
      to: Type.String({ description: "Exact chat_id (oc_…) or open_id (ou_…)." }),
      text: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      name: Type.Optional(Type.String({ description: "Filename." })),
      as: Type.Optional(Type.Union([Type.Literal("image"), Type.Literal("file")], {
        description: "Defaults by extension.",
      })),
    }, { additionalProperties: false }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      signal?.throwIfAborted();
      const { to, text, path, name, as } = params;
      const message = { to, text, path, name, as };
      const error = checkSend(message);
      if (error) throw new Error(error);
      const response = await send(message, ctx, signal);
      if (!response.ok) throw new Error(response.text);
      return { content: [{ type: "text", text: response.text }], details: {} };
    },
  });
}
