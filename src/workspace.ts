import { execFile } from "node:child_process";
import type { ApprovalCards } from "./approval.ts";
import { deletionTarget, deleteScopes, fileTitle, deleteConfirmed } from "./drive-delete.ts";
import { access, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { authorizeUser, type UserGrant, WorkspaceError } from "./oauth.ts";
import { scopeApplyUrl } from "./registration.ts";
import { privateDir } from "./storage.ts";
import type { BotConfig, BotTransport, WorkerResponse, WorkspaceCommand } from "./types.ts";

const exec = promisify(execFile);
const version = "1.0.101";
const domains = new Set("approval attendance base calendar contact docs drive mail markdown mindnote minutes note okr sheets slides task vc whiteboard wiki schema skills --help".split(" "));
let installing: Promise<string> | undefined;

// Use a known CLI with strict identity support, never a PATH shim from a project.
// Publish atomically so separate Pi processes cannot see a half-installed CLI.
async function installCli(): Promise<string> {
  const root = join(homedir(), ".cache", "pi-lark");
  const target = join(root, version + "-" + process.platform + "-" + process.arch);
  const binary = join("node_modules", "@larksuite", "cli", "bin", "lark-cli");
  await privateDir(root);
  try { await access(join(target, binary)); return join(target, binary); } catch { /* first use */ }
  const cwd = await mkdtemp(join(root, "install-"));
  try {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(?:PI_LARK|LARK|LARKSUITE|FEISHU)_/.test(key)) delete env[key];
    await exec("npm", ["install", "--prefix", cwd, "--no-fund", "--no-audit", "--ignore-scripts", "@larksuite/cli@" + version],
      { cwd, env, timeout: 90_000 });
    // The official launcher downloads its platform binary when install scripts were skipped.
    await exec(process.execPath, [join(cwd, "node_modules/@larksuite/cli/scripts/run.js"), "--version"],
      // Three possible sources (GitHub, registry mirror, npmmirror), 120 s each.
      { cwd, env: { ...env, HOME: cwd, LARKSUITE_CLI_CONFIG_DIR: join(cwd, ".lark-cli") }, timeout: 390_000 });
    try { await rename(cwd, target); } catch { await access(join(target, binary)); }
    return join(target, binary);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

class InvalidGrant extends WorkspaceError {}

const highRisk = "Cannot safely confirm this high-risk action. Nothing executed. Remove --yes and specify the target and arguments inline.";
class ConfirmationRequired extends WorkspaceError {}

/** Display the exact operation, not a model-authored summary. Never approve mutable file inputs. */
function operationDetails(args: string[], token: string, secret: string): string {
  for (const arg of args) {
    if (/(?:^|=)(?:@|-{1,2}$)|^--(?:file|input|body-file|data-file)(?:=|$)/.test(arg))
      throw new WorkspaceError("High-risk actions require inline arguments, not files or external input.");
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(arg.replace(/[\t\r\n\u200d]/g, "")))
      throw new WorkspaceError("Invisible control characters prevent a safe preview of this high-risk action.");
    if (arg.includes(token) || arg.includes(secret) || /(?:password|authorization|(?:access|refresh)[_-]?token|app[_-]?secret|api[_-]?key|bearer\s)/i.test(arg))
      throw new WorkspaceError("Arguments may contain credentials. Remove sensitive information before requesting a confirmation card.");
  }
  const details = JSON.stringify(args);
  if (Buffer.byteLength(details) > 2400) throw new WorkspaceError("Arguments too long for a complete preview. Split this high-risk action into smaller requests.");
  return details;
}

// The raw endpoint is a plain write in the CLI, unlike calendar +delete.
// Only allow canonical positions and a real boolean preview, never an option value.
function calendarDeletion(args: string[]): "preview" | "confirm" | undefined {
  if (args[0] !== "calendar" || !args.includes("events") || !args.includes("delete")) return;
  if (args[1] !== "events" || args[2] !== "delete") throw new WorkspaceError(highRisk);
  let preview = false;
  for (let i = 3; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--dry-run" && !preview) { preview = true; continue; }
    if (flag === "--json") continue;
    if (!/^--(?:calendar-id|event-id|need-notification|params|data|format)(?:=.+)?$/.test(flag))
      throw new WorkspaceError(highRisk);
    if (!flag.includes("=") && (!args[++i] || args[i].startsWith("-"))) throw new WorkspaceError(highRisk);
  }
  return preview ? "preview" : "confirm";
}

function cliFailure(stderr: string, config: BotConfig, user: boolean, confirmed: boolean, partial?: string, code?: string | number): WorkspaceError {
  // Progress and timezone warnings can precede the final (possibly multiline) JSON envelope.
  let error;
  try { error = JSON.parse(stderr.slice(stderr.lastIndexOf("\n{") + 1)).error; } catch { /* never forward raw stderr */ }
  const detail = Number.isSafeInteger(error?.code) ? "Lark API error " + error.code
    : typeof code === "number" ? "lark-cli exited with code " + code : "Could not run lark-cli";
  if (confirmed) return new WorkspaceError(detail + ".");
  if (code === 10) {
    if (!partial?.trim() && error?.type === "confirmation" && error.subtype === "confirmation_required" &&
        error.risk === "high-risk-write" && typeof error.action === "string" && error.action)
      return new ConfirmationRequired(highRisk);
    return new WorkspaceError(highRisk);
  }
  // Partial batch results live on stdout. A progress line on stderr is not an error envelope.
  if (!error && partial) return new WorkspaceError("Possible partial success. Check the result and do not retry automatically:\n" + partial);
  if (error?.type === "confirmation_required" || error?.subtype === "confirmation_required")
    return new WorkspaceError(highRisk);
  // The CLI reports alternatives, not a list of cumulative requirements.
  const choices: string[] = Array.isArray(error?.missing_scopes) ? error.missing_scopes.filter(validScope) : [];
  const need = choices.find(s => /[:.]read$/.test(s)) ?? choices.find(s => /[:.]readonly$/.test(s)) ?? choices[0];
  if (user && ["missing_scope", "token_scope_insufficient"].includes(error?.subtype))
    return new InvalidGrant("Insufficient personal permissions. Verify and authorize again with " + (need ?? "the required scopes") + " in userScopes.");
  if (need) {
    return new WorkspaceError("Ask the app administrator to enable and publish the permissions, then retry: " + scopeApplyUrl(config, [need]) +
      (user ? ". Personal authorization also requires " + need : ""));
  }
  if (error?.type === "authorization" || error?.type === "permission")
    return new WorkspaceError("Check app permissions and share the resource with " + (user ? "the current user" : "the bot") + " before retrying.");
  if (error?.type === "authentication" && user)
    return new InvalidGrant("Personal authorization expired. Restart the task to authorize again.");
  if (error?.type === "validation") return new WorkspaceError("Invalid arguments. Check the command with --help or schema.");
  return new WorkspaceError(detail + ". Verify writes before retrying.");
}

function validScope(s: unknown): s is string {
  return typeof s === "string" && /^[a-z0-9_]+:[a-z0-9_.:-]+$/.test(s) && s.length <= 128;
}

// Bot primary calendars can return a misleading successful empty agenda.
function primaryAgenda(args: string[]): boolean {
  if (args[0] !== "calendar" || args[1] !== "+agenda") return false;
  let calendar = "";
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--calendar-id") calendar = args[++i] ?? "";
    else if (args[i].startsWith("--calendar-id=")) calendar = args[i].slice("--calendar-id=".length);
  }
  return !calendar.trim() || calendar.trim() === "primary";
}

async function execute(file: string, args: string[], config: BotConfig, token: string | undefined, user: boolean,
  signal: AbortSignal, downloads: string, confirmed = false) {
  const home = await mkdtemp(join(tmpdir(), "pi-lark-cli-"));
  let output: string | undefined;
  try {
    if (token) {
      await privateDir(downloads);
      output = await mkdtemp(join(downloads, "files-"));
    }
    const identity = user ? "user" : "bot";
    const env = {
      HOME: home, LARKSUITE_CLI_CONFIG_DIR: join(home, ".lark-cli"),
      ...(token ? {
        LARKSUITE_CLI_APP_ID: config.appId, LARKSUITE_CLI_BRAND: config.brand,
        LARKSUITE_CLI_STRICT_MODE: identity, LARKSUITE_CLI_DEFAULT_AS: identity,
        [user ? "LARKSUITE_CLI_USER_ACCESS_TOKEN" : "LARKSUITE_CLI_TENANT_ACCESS_TOKEN"]: token,
      } : {}),
    };
    const clean = (text: string) => token ? text.replaceAll(token, "[REDACTED]").replaceAll(config.appSecret, "[REDACTED]") : text;
    try {
      // Drive and Wiki poll async tasks with up to 58 seconds of sleep alone.
      const timeout = confirmed ? 180_000 : 60_000;
      const { stdout } = await exec(file, args, { env, cwd: output ?? home, signal, timeout, maxBuffer: 64_000 });
      if (output && (await readdir(output)).length) {
        const text = clean(stdout.trimEnd()) + "\nDownload directory: " + output;
        output = undefined; // Retain only completed downloads; never retain the CLI home.
        return text;
      }
      return clean(stdout);
    } catch (error) {
      const { stdout, stderr, code, killed } = error as { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
      if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        throw new WorkspaceError("Output too large. Narrow the query with --jq. Verify writes before retrying.");
      if (killed && !signal.aborted)
        throw new WorkspaceError(confirmed ? "lark-cli timed out." : "lark-cli timed out. Verify writes before retrying.");
      throw cliFailure(stderr ?? "", config, user, confirmed, stdout && !signal.aborted ? clean(stdout) : undefined, code);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
    if (output) await rm(output, { recursive: true, force: true });
  }
}

/** One per controller. No refresh token, personal CLI profile or worker-supplied destination. */
export class Workspace {
  private readonly downloads: string;
  private readonly grants = new Map<string, Map<string, UserGrant & { expiry: NodeJS.Timeout }>>();
  private readonly authorizing = new Set<string>();

  constructor(stateDir: string, private readonly approvals: ApprovalCards) { this.downloads = join(stateDir, "downloads"); }

  forget(key: string) {
    for (const grant of this.grants.get(key)?.values() ?? []) clearTimeout(grant.expiry);
    this.grants.delete(key);
  }

  clear() { for (const key of this.grants.keys()) this.forget(key); }

  async run(
    config: BotConfig, transport: BotTransport, key: string, chat: string,
    { args: input, userScopes: explicitScopes, senderId }: WorkspaceCommand & { senderId: string },
    check: () => Promise<void>, signal: AbortSignal,
  ): Promise<WorkerResponse> {
    let submitted = false;
    try {
      const args = [...input];
      const discovery = ["skills", "schema", "--help"].includes(args[0]) || args.includes("--help") || args.includes("-h");
      if (args.some(arg => /^--as(=|$)/.test(arg)))
        throw new WorkspaceError("Remove --as. For personal data in a DM, use schema (e.g. calendar.events.instance_view) to request minimal permissions via userScopes.");
      const calendarDelete = !discovery && calendarDeletion(args);
      const target = !discovery && args[0] === "drive" && args[1] === "+delete" && !args.includes("--dry-run")
        ? deletionTarget(args) : undefined;
      if (!target && args.some(arg => /^--yes(=|$)/.test(arg))) throw new WorkspaceError(highRisk);
      if (!domains.has(args[0]) || args.some(arg => /^--profile(=|$)/.test(arg) || arg.includes("\0")))
        throw new WorkspaceError("Only workspace commands, --help, schema and skills are supported. Omit --profile.");
      const userScopes = target && explicitScopes ? deleteScopes :
        explicitScopes ?? (!discovery && primaryAgenda(args) ? ["calendar:calendar.event:read"] : undefined);
      const user = userScopes !== undefined;
      if (user && key.startsWith("group:")) throw new WorkspaceError("Personal identity requires an authorized DM. Message the bot privately.");
      if (explicitScopes && (!explicitScopes.length || explicitScopes.length > 12 || !explicitScopes.every(validScope)))
        throw new WorkspaceError("Use schema to find the minimum userScopes required for this task.");
      await check();
      const file = await (installing ??= installCli().finally(() => { installing = undefined; }))
        .catch(() => { throw new WorkspaceError("Could not prepare the official lark-cli. Check npm and network access, then retry."); });
      await check();
      if (discovery) return { ok: true, text: await execute(file, args, config, undefined, false, signal, this.downloads) };
      let token;
      if (user) {
        // Match the requested set, not incidental scopes the server adds to the token.
        const requested = [...new Set(userScopes)].sort().join(" ");
        let grant: UserGrant | undefined = this.grants.get(key)?.get(requested);
        if (!grant || grant.expiresAt <= Date.now()) {
          if (this.authorizing.has(key)) throw new WorkspaceError("Authorization already in progress in this DM. Try again later.");
          this.authorizing.add(key);
          try {
            grant = await authorizeUser(config, key, userScopes, async message => {
              await check();
              await transport.send(chat, message);
            }, signal);
            await check();
            const ttl = grant.expiresAt - Date.now();
            if (ttl > 0) {
              const cache = this.grants.get(key) ?? new Map();
              this.grants.set(key, cache);
              clearTimeout(cache.get(requested)?.expiry);
              const expiry = setTimeout(() => {
                cache.delete(requested);
                if (!cache.size) this.grants.delete(key);
              }, ttl).unref();
              cache.set(requested, { ...grant, expiry });
            }
          } finally { this.authorizing.delete(key); }
        }
        token = grant.token;
      } else token = await transport.tenantToken?.();
      if (!token) throw new WorkspaceError("Could not obtain bot credentials. Check app status and try again.");
      const run = async (argv: string[], confirmed = false) => {
        await check();
        submitted = confirmed || argv.includes("--yes");
        const text = await execute(file, argv, config, token, user, signal, this.downloads, submitted);
        await check();
        return text;
      };
      const identity = user ? "your personal account" : "the bot";
      if (!target) {
        if (calendarDelete !== "confirm") {
          try { return { ok: true, text: await run(args) }; }
          catch (error) {
            if (!(error instanceof ConfirmationRequired) || args.includes("--dry-run") || (args.includes("+delete") && args[0] === "drive"))
              throw error;
          }
        }
        await check();
        const details = operationDetails(args, token, config.appSecret);
        const text = await this.approvals.run(transport, {
          chat, sender: senderId, title: "Confirm high-risk Lark action?", button: "Confirm",
          details: `Acting as: ${identity}\nFull command arguments: ${details}\nThis may affect others or be irreversible. Check all targets.`,
        }, signal, async () => ({
          text: await run(calendarDelete ? args : [...args, "--yes"], true),
          status: "Command returned. Verify the result and do not resubmit.",
        }));
        return { ok: true, text };
      }
      const title = await fileTitle(run, target);
      const label = title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 200);
      const text = await this.approvals.run(transport, {
        chat, sender: senderId, title: target.type === "folder" ? "Delete the entire folder and its contents?" : "Delete this Lark file?", button: "Delete",
        details: `File: ${label}\nType: ${target.type}\nID: ${target.token}\nActing as: ${identity}`,
      }, signal, () => deleteConfirmed(run, target, title));
      return { ok: true, text };
    } catch (error) {
      if (error instanceof InvalidGrant) this.forget(key);
      if (submitted) {
        const reason = error instanceof WorkspaceError ? error.message : "No confirmed result from lark-cli.";
        return { ok: false, text: reason + " This may have run. Verify the result and do not resubmit." };
      }
      return { ok: false, text: signal.aborted ? "Interrupted. Not retried automatically." :
        error instanceof WorkspaceError ? error.message : "No workspace result. Check the connection and account. Verify writes before retrying." };
    }
  }
}
