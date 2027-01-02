import { extname } from "node:path";
import { DeliveryError, type BeforeSend, type BotTransport, type WorkerResponse } from "./types.ts";

export const MAX_SEND_BYTES = 64_000;
const MAX_CARD_BYTES = 12_000;

export type SendTarget = { id: string; type: "chat_id" | "open_id"; label: "group" | "DM" };

export interface SendMessage {
  to: string;
  text?: string;
  path?: string;
  name?: string;
  as?: "image" | "file";
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif", ".ico"]);

export function parseSendTarget(to: unknown): SendTarget | undefined {
  if (typeof to !== "string") return undefined;
  if (/^oc_[A-Za-z0-9_-]{1,125}$/.test(to)) return { id: to, type: "chat_id", label: "group" };
  if (/^ou_[A-Za-z0-9_-]{1,125}$/.test(to)) return { id: to, type: "open_id", label: "DM" };
  return undefined;
}

export function checkSend(input: SendMessage): string | undefined {
  if (!parseSendTarget(input.to))
    return "Provide an explicit chat_id (oc_…) or user open_id (ou_…). Do not guess names. Nothing sent.";
  const { text, path, name, as } = input;
  if (text === undefined && path === undefined) return "Provide text or a file/image path. Nothing sent.";
  if (text !== undefined && (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > MAX_SEND_BYTES))
    return `Text must be nonempty and at most ${MAX_SEND_BYTES} UTF-8 bytes. Nothing sent.`;
  if (path !== undefined && (typeof path !== "string" || !path.trim() || path.length > 4096))
    return "Provide a valid file or image path. Nothing sent.";
  if (name !== undefined && (!path || typeof name !== "string" || !name.trim() || name.length > 240))
    return "A file name requires a path and must be at most 240 characters. Nothing sent.";
  if (as !== undefined && (!path || (as !== "image" && as !== "file")))
    return "The 'as' option requires a path and must be 'image' or 'file'. Nothing sent.";
}

function deliveryFailure(error: unknown): string {
  if (error instanceof DeliveryError && !error.uncertain) return "Not sent. " + error.message;
  const reason = error instanceof DeliveryError ? error.message : "No confirmation from Lark.";
  return "Delivery unknown. " + reason + " Check chat before retrying.";
}

function breakPoint(part: string): number {
  for (const pattern of [/\n\s*\n/g, /\n/g, /[。！？；.!?;]\s*/g]) {
    let end = -1;
    for (const match of part.matchAll(pattern)) end = match.index! + match[0].length;
    if (end >= part.length / 2) return end;
  }
  return part.length;
}

/**
 * Card markdown reads ![alt](target) as an uploaded image key; any other target
 * (a local path or URL) rejects the whole card with 200570. Degrade those to text
 * or a link, leaving fenced code untouched.
 */
export function cardMarkdown(text: string): string {
  return text.split(/(```[\s\S]*?(?:```|$))/).map((part, index) => index % 2 ? part : part.replace(
    /!\[([^\]\n]*)\]\(([^)\n]*)\)/g, (match, alt: string, inner: string) => {
      const target = inner.trim().replace(/\s+"[^"]*"$/, "");
      if (/^img_[\w-]+$/.test(target)) return match;
      const label = alt.trim() || "Image";
      return /^https?:\/\//i.test(target) ? `[${label}](${target})` : `🖼️ ${label} (${target})`;
    })).join("");
}

function splitBytes(text: string, maxBytes = MAX_CARD_BYTES): string[] {
  const parts: string[] = [];
  let part = "", bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) {
      const end = breakPoint(part);
      parts.push(part.slice(0, end));
      part = part.slice(end); bytes = Buffer.byteLength(part);
      if (bytes + size > maxBytes) { parts.push(part); part = ""; bytes = 0; }
    }
    part += char; bytes += size;
  }
  if (part) parts.push(part);
  // IM encodes the card as a JSON string inside a second JSON request.
  // Leave 2 KB for the envelope, including IDs. Keep ordinary text intact.
  return parts.flatMap(part => {
    const encoded = JSON.stringify(JSON.stringify(cardMarkdown(part)));
    return Buffer.byteLength(encoded) > 28_000 ? splitBytes(part, maxBytes / 2) : [part];
  });
}

/** Count Markdown header/separator pairs, not pipes in data or fenced examples. */
export function splitText(body: string): string[] {
  const lines = body.split("\n"), parts: string[] = [];
  let start = 0, tables = 0, fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (fence) {
      if (line.startsWith(fence) && [...line].every(c => c === fence[0])) fence = "";
      continue;
    }
    fence = line.match(/^(?:`{3,}|~{3,})/)?.[0] ?? "";
    if (fence || !line.includes("|") || !lines[i + 1]?.includes("|")) continue;
    const cells = lines[i + 1].trim().replace(/^\||\|$/g, "").split("|");
    if (!cells.every(cell => /^:?-+:?$/.test(cell.trim()))) continue;
    if (++tables > 4) {
      parts.push(...splitBytes(lines.slice(start, i).join("\n") + "\n"));
      start = i;
      tables = 1;
    }
    i++;
  }
  return parts.concat(splitBytes(lines.slice(start).join("\n")));
}

export async function deliverSend(
  transport: BotTransport,
  input: SendMessage,
  beforeSend?: BeforeSend,
  onError: (error: unknown) => void = () => {},
): Promise<WorkerResponse> {
  const error = checkSend(input);
  if (error) return { ok: false, text: error };
  const target = parseSendTarget(input.to)!;
  const { path, name, as, text } = input;
  const mediaKind = path ? as ?? (IMAGE_EXTENSIONS.has(extname(path).toLowerCase()) ? "image" : "file") : undefined;
  if (mediaKind === "image" && !transport.sendImage)
    return { ok: false, text: "Images are not supported by this transport. Nothing sent." };
  if (mediaKind === "file" && !transport.sendFile)
    return { ok: false, text: "Files are not supported by this transport. Nothing sent." };

  const mediaLabel = mediaKind === "image" ? "Image" : "File";
  let mediaSent = false;
  let textPartsSent = 0;
  const parts = text !== undefined ? splitText(text) : [];

  try {
    if (path) {
      await beforeSend?.();
      if (mediaKind === "image") await transport.sendImage!(target.id, path, beforeSend);
      else await transport.sendFile!(target.id, path, name, beforeSend);
      mediaSent = true;
    }
    for (const part of parts) {
      await beforeSend?.();
      await transport.send(target.id, part, undefined, beforeSend);
      textPartsSent++;
    }
  } catch (err) {
    onError(err);
    const status = deliveryFailure(err);
    if (mediaSent) {
      const progress = parts.length > 1 ? `${textPartsSent}/${parts.length} parts sent. Part ${textPartsSent + 1}: ` : "";
      return { ok: false, text: `${mediaLabel} sent. Text: ${progress}${status}` };
    }
    if (path && text !== undefined) {
      return { ok: false, text: `${mediaLabel}: ${status} Text not sent.` };
    }
    const progress = parts.length > 1 ? `${textPartsSent}/${parts.length} sent. Part ${textPartsSent + 1}: ` : "";
    return { ok: false, text: progress + status };
  }

  const dest = `${target.label} ${target.id}`;
  if (mediaSent && parts.length > 0)
    return { ok: true, text: `${mediaLabel} and text sent to ${dest}${parts.length > 1 ? ` (${parts.length} text cards)` : ""}.` };
  if (mediaSent)
    return { ok: true, text: `${mediaLabel} sent to ${dest}.` };
  return { ok: true, text: `Sent to ${dest}${parts.length > 1 ? ` (${parts.length} cards)` : ""}.` };
}
