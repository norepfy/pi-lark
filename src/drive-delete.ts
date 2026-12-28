import { ui, type Locale } from "./i18n.ts";
import { WorkspaceError } from "./oauth.ts";

export const deleteScopes = ["space:document:delete", "drive:drive.metadata:readonly"];

interface FileTarget { token: string; type: string }
const types = new Set(["docx", "doc", "sheet", "bitable", "file", "mindnote", "slides", "folder"]);

/** Never append --yes to model argv. Reconstruct a single, unambiguous operation. */
export function deletionTarget(args: string[]): FileTarget {
  const invalid = new WorkspaceError("High-risk deletion supports one target: drive +delete --file-token ID --type TYPE. Shortcuts and multiple targets are not supported.");
  const flags = new Map<string, string>();
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--yes" || arg === "--yes=true" || arg === "--json") continue;
    const match = /^--(file-token|type|format)(?:=(.*))?$/.exec(arg);
    if (!match || flags.has(match[1])) throw invalid;
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith("-")) throw invalid;
    flags.set(match[1], value);
  }
  const token = flags.get("file-token"), type = flags.get("type");
  if (!token || !/^[a-zA-Z0-9_-]{1,256}$/.test(token) || !type || !types.has(type) ||
      !["json", "pretty"].includes(flags.get("format") ?? "json")) throw invalid;
  return { token, type };
}

type Run = (args: string[]) => Promise<string>;

export async function fileTitle(run: Run, target: FileTarget): Promise<string> {
  const data = { request_docs: [{ doc_token: target.token, doc_type: target.type }] };
  const result = JSON.parse(await run(["drive", "metas", "batch_query", "--data", JSON.stringify(data)]));
  const files = result?.data?.metas;
  const file = Array.isArray(files) && files.length === 1 ? files[0] : undefined;
  if (result?.ok !== true || file?.doc_token !== target.token || file?.doc_type !== target.type ||
      typeof file.title !== "string" || !file.title.trim())
    throw new WorkspaceError("Could not verify the file name, type or ID. Nothing deleted. Check permissions and the target file.");
  return file.title;
}

export async function deleteConfirmed(run: Run, target: FileTarget, title: string, locale?: Locale) {
  if (await fileTitle(run, target) !== title)
    throw new WorkspaceError("File name changed. Nothing deleted. Verify the file again.");
  const text = await run(["drive", "+delete", "--file-token", target.token, "--type", target.type, "--yes"]);
  const result = JSON.parse(text);
  if (result?.ok !== true || result.data?.file_token !== target.token || result.data.type !== target.type)
    throw new WorkspaceError("Deletion uncertain. Check the file before proceeding. Do not retry automatically.");
  return { text, status: result.data.deleted === true ? ui(locale).deleted : ui(locale).deleting };
}
