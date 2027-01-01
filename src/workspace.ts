import { execFile } from "node:child_process";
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

function cliFailure(stderr: string, config: BotConfig, user: boolean, partial?: string, code?: string | number): WorkspaceError {
  // Progress and timezone warnings can precede the final (possibly multiline) JSON envelope.
  let error;
  try { error = JSON.parse(stderr.slice(stderr.lastIndexOf("\n{") + 1)).error; } catch { /* never forward raw stderr */ }
  const detail = Number.isSafeInteger(error?.code) ? "Lark API error " + error.code
    : typeof code === "number" ? "lark-cli exited with code " + code : "Could not run lark-cli";
  const confirmation = error?.type === "confirmation_required" || error?.subtype === "confirmation_required";
  if (partial?.trim() && (!error || confirmation))
    return new WorkspaceError("Possible partial success. Check the result and do not retry automatically:\n" + partial);
  if (confirmation) return new WorkspaceError("lark-cli requires --yes for this operation. Nothing executed.");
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
  return !calendar.trim() || calendar.trim().toLowerCase() === "primary";
}

async function execute(file: string, args: string[], config: BotConfig, token: string | undefined, user: boolean,
  signal: AbortSignal, downloads: string) {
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
      const { stdout } = await exec(file, args, { env, cwd: output ?? home, signal, timeout: 180_000, maxBuffer: 64_000 });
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
        throw new WorkspaceError("lark-cli timed out. Verify writes before retrying.");
      throw cliFailure(stderr ?? "", config, user, stdout && !signal.aborted ? clean(stdout) : undefined, code);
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

  constructor(stateDir: string) { this.downloads = join(stateDir, "downloads"); }

  forget(key: string) {
    for (const grant of this.grants.get(key)?.values() ?? []) clearTimeout(grant.expiry);
    this.grants.delete(key);
  }

  clear() { for (const key of this.grants.keys()) this.forget(key); }

  async run(
    config: BotConfig, transport: BotTransport, key: string, chat: string,
    { args: input, userScopes: explicitScopes }: WorkspaceCommand,
    check: () => Promise<void>, signal: AbortSignal,
  ): Promise<WorkerResponse> {
    try {
      await check();
      const args = [...input];
      const discovery = ["skills", "schema", "--help"].includes(args[0]) || args.includes("--help") || args.includes("-h");
      if (args.some(arg => /^--as(=|$)/.test(arg)))
        throw new WorkspaceError("Remove --as. For personal data in a DM, use schema (e.g. calendar.events.instance_view) to request minimal permissions via userScopes.");
      if (!domains.has(args[0]) || args.some(arg => /^--profile(=|$)/.test(arg) || arg.includes("\0")))
        throw new WorkspaceError("Only workspace commands, --help, schema and skills are supported. Omit --profile.");
      const user = explicitScopes !== undefined;
      if (user && key.startsWith("group:")) throw new WorkspaceError("Personal identity requires an authorized DM. Message the bot privately.");
      if (explicitScopes && (!explicitScopes.length || explicitScopes.length > 12 || !explicitScopes.every(validScope)))
        throw new WorkspaceError("Use schema to find the minimum userScopes required for this task.");
      if (!discovery && !user && primaryAgenda(args))
        throw new WorkspaceError("Default/primary calendar +agenda requires explicit personal userScopes in an authorized DM (use schema to find the minimum calendar read scope, or pass a shared --calendar-id for bot access).");
      const file = await (installing ??= installCli().finally(() => { installing = undefined; }))
        .catch(() => { throw new WorkspaceError("Could not prepare the official lark-cli. Check npm and network access, then retry."); });
      await check();
      if (discovery) return { ok: true, text: await execute(file, args, config, undefined, false, signal, this.downloads) };
      let token;
      if (explicitScopes !== undefined) {
        // Match the requested set, not incidental scopes the server adds to the token.
        const requested = [...new Set(explicitScopes)].sort().join(" ");
        let grant: UserGrant | undefined = this.grants.get(key)?.get(requested);
        if (!grant || grant.expiresAt <= Date.now()) {
          if (this.authorizing.has(key)) throw new WorkspaceError("Authorization already in progress in this DM. Try again later.");
          this.authorizing.add(key);
          try {
            grant = await authorizeUser(config, key, explicitScopes, async message => {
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
      await check();
      const text = await execute(file, args, config, token, user, signal, this.downloads);
      await check();
      return { ok: true, text };
    } catch (error) {
      if (error instanceof InvalidGrant) this.forget(key);
      return { ok: false, text: signal.aborted ? "Interrupted. Verify writes before retrying." :
        error instanceof WorkspaceError ? error.message : "No workspace result. Check the connection and account. Verify writes before retrying." };
    }
  }
}
