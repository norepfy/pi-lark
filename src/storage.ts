import { UiError } from "./i18n.ts";
import { constants, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BotConfig, Endpoint } from "./types.ts";
import { validateCommands, validateDefaults } from "./commands.ts";

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export async function privateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe directory. Access denied: ${path}`);
  if ((stat.mode & 0o777) !== 0o700) await chmod(path, 0o700);
}

async function privateHandle(path: string, repairPermissions: boolean) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error(`Invalid or oversized private file: ${path}`);
    if (repairPermissions && (stat.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

export async function readPrivateJson(path: string, repairPermissions = true): Promise<unknown> {
  const handle = await privateHandle(path, repairPermissions);
  try {
    try { return JSON.parse(await handle.readFile("utf8")); }
    catch { throw new Error(`Invalid JSON in private file: ${path}`); }
  } finally { await handle.close(); }
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await privateDir(dirname(path));
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally { await handle.close(); }
  try { await rename(temp, path); }
  finally { await unlink(temp).catch(() => {}); }
}

export function isUserOpenId(value: unknown): value is string {
  return typeof value === "string" && /^ou_[A-Za-z0-9_-]{1,125}$/.test(value);
}

function validateAdminId(value: unknown): string | undefined {
  if (value === undefined || isUserOpenId(value)) return value;
  throw new UiError(t => t.badAdmin);
}

export function validateCredentials(value: unknown) {
  const c = value as Partial<Record<keyof BotConfig, unknown>> | null;
  if (!c || typeof c !== "object" || Array.isArray(c) ||
    (c.brand !== "feishu" && c.brand !== "lark") ||
    typeof c.appId !== "string" || !/^cli_[a-zA-Z0-9_-]+$/.test(c.appId) ||
    typeof c.appSecret !== "string" || !c.appSecret.trim() || c.appSecret.length > 4096) {
    throw new UiError(t => t.badConfig);
  }
  return { brand: c.brand, appId: c.appId, appSecret: c.appSecret } as const;
}

export function validateConfig(value: unknown): BotConfig {
  const credentials = validateCredentials(value);
  const c = value as Partial<Record<keyof BotConfig, unknown>>;
  if (c.version !== 2) throw new UiError(t => t.badVersion);
  const adminId = validateAdminId(c.adminId);
  if (c.groups !== undefined && (!Array.isArray(c.groups) ||
    c.groups.some((id) => typeof id !== "string" || !/^oc_[A-Za-z0-9_-]{1,125}$/.test(id)))) {
    throw new UiError(t => t.badGroups);
  }
  if (!Array.isArray(c.allowlist) || c.allowlist.some((user) => typeof user !== "string" || !user || user.length > 256)) {
    throw new UiError(t => t.badUsers);
  }
  const bindings = c.accountBindings;
  if (bindings !== undefined && (!bindings || typeof bindings !== "object" || Array.isArray(bindings) ||
    Object.entries(bindings).some(([name, item]) => !/^[\w.-]{1,128}$/.test(name) ||
      !isUserOpenId(item?.ownerId) || typeof item.account !== "string" || !/^[\w.-]{1,128}$/.test(item.account) ||
      Object.keys(item).some(key => key !== "ownerId" && key !== "account")))) throw new UiError(t => t.badConfig);
  return {
    version: 2, ...credentials,
    ...(c.locale === "en" || c.locale === "zh" ? { locale: c.locale } : {}),
    ...(c.domain === "feishu" || c.domain === "lark" ? { domain: c.domain } : {}),
    ...(adminId ? { adminId } : {}),
    ...(c.groups ? { groups: [...new Set(c.groups as string[])].sort() } : {}),
    allowlist: [...new Set(c.allowlist as string[])].filter((id) => id !== adminId).sort(),
    ...(c.defaults === undefined ? {} : { defaults: validateDefaults(c.defaults) }),
    ...(bindings && { accountBindings: bindings as BotConfig["accountBindings"] }),
    commands: validateCommands(c.commands),
  };
}

async function checkStateDirs(stateDir: string): Promise<void> {
  for (const dir of [dirname(stateDir), stateDir]) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe configuration directory. Access denied: ${dir}`);
  }
}

export async function loadConfig(stateDir: string): Promise<BotConfig | undefined> {
  return (await readConfigSnapshot(stateDir))?.config;
}

/** Read config.json and its fingerprint from the same file descriptor/version. */
export async function readConfigSnapshot(stateDir: string, repairPermissions = true): Promise<{ config: BotConfig; fingerprint: string } | undefined> {
  const path = join(stateDir, "config.json");
  try { await checkStateDirs(stateDir); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  for (let attempt = 0; attempt < 3; attempt++) {
    let handle;
    try { handle = await privateHandle(path, repairPermissions); }
    catch (error) { if (isMissing(error)) return undefined; throw error; }
    try {
      const before = await handle.stat(), raw = await handle.readFile("utf8"), after = await handle.stat();
      if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs ||
        before.size !== after.size || Buffer.byteLength(raw) !== after.size) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new UiError(t => t.badJson(path)); }
      const config = validateConfig(parsed);
      return { config, fingerprint: `${after.dev}:${after.ino}:${after.mtimeMs}:${after.size}` };
    } finally { await handle.close(); }
  }
  throw new Error("Configuration kept changing. Could not read a consistent snapshot.");
}

export const STATE_DIR_NAME = "lark";

async function ensureIgnore(parent: string): Promise<void> {
  await mkdir(parent, { recursive: true });
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("The project configuration directory cannot be a symlink.");
  const ignore = join(parent, ".gitignore");
  let content = "";
  try {
    if ((await lstat(ignore)).isSymbolicLink()) throw new Error("The project .gitignore in the configuration directory cannot be a symlink.");
    content = await readFile(ignore, "utf8");
  } catch (error) { if (!isMissing(error)) throw error; }
  const pattern = `/${STATE_DIR_NAME}/`;
  if (!content.split(/\r?\n/).includes(pattern)) {
    const handle = await open(ignore, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o644);
    try { await handle.writeFile(`${content && !content.endsWith("\n") ? "\n" : ""}${pattern}\n`); }
    finally { await handle.close(); }
  }
}

/** Add ignore before any credential is created; never modify global Git configuration. */
export async function prepareState(cwd: string, configDirName: string): Promise<string> {
  const parent = join(cwd, configDirName);
  await mkdir(parent, { recursive: true });
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("The project configuration directory cannot be a symlink.");
  await ensureIgnore(parent);
  const dir = join(parent, STATE_DIR_NAME);
  await privateDir(dir);
  return dir;
}

// Never unlink a mutex: every contender must lock the same inode. No data is
// stored in it. SQLite releases the reservation even on process death.
function reserve(path: string): DatabaseSync | undefined {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.uid !== process.getuid?.()))
    throw new Error("Unsafe Lark mutex.");
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined;
    throw error;
  }
}

async function withConfigLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  await checkStateDirs(stateDir);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const db = reserve(join(stateDir, "config.mutex"));
    if (db) {
      try { return await fn(); }
      finally { db.close(); }
    }
    if (Date.now() >= deadline) throw new UiError(t => t.configBusy);
    await sleep(10);
  }
}

async function cleanupStaleTemps(stateDir: string): Promise<void> {
  try {
    for (const name of await readdir(stateDir)) {
      if (/^config\.json\..*\.tmp$/.test(name)) await rm(join(stateDir, name), { force: true }).catch(() => {});
    }
  } catch (error) { if (!isMissing(error)) throw error; }
}

/** Atomic locked read-modify-write. Invalid mutations leave config.json untouched. */
export async function updateConfig(stateDir: string, mutate: (config: BotConfig) => void): Promise<BotConfig> {
  return withConfigLock(stateDir, async () => {
    const current = await loadConfig(stateDir);
    if (!current) throw new UiError(t => t.configMissing);
    const draft = structuredClone(current);
    mutate(draft);
    const next = validateConfig(draft);
    await ensureIgnore(dirname(stateDir));
    if (JSON.stringify(next) !== JSON.stringify(current)) await writePrivateJson(join(stateDir, "config.json"), next);
    await cleanupStaleTemps(stateDir);
    return next;
  });
}

export async function saveCredentials(stateDir: string, credentials: Pick<BotConfig, "brand" | "domain" | "appId" | "appSecret" | "adminId">): Promise<BotConfig> {
  const adminId = validateAdminId(credentials.adminId);
  return withConfigLock(stateDir, async () => {
    const existing = await loadConfig(stateDir);
    const sameApp = existing?.appId === credentials.appId ? existing : undefined;
    // Choose the first verified scanner under the same lock as the credential write.
    const next = validateConfig({
      version: 2, brand: credentials.brand, appId: credentials.appId, appSecret: credentials.appSecret,
      locale: existing?.locale, domain: credentials.domain ?? sameApp?.domain,
      adminId: sameApp?.adminId ?? adminId, groups: sameApp?.groups,
      allowlist: sameApp?.allowlist ?? [], accountBindings: sameApp?.accountBindings,
      defaults: existing?.defaults, commands: existing?.commands ?? {},
    });
    await ensureIgnore(dirname(stateDir));
    await writePrivateJson(join(stateDir, "config.json"), next);
    await cleanupStaleTemps(stateDir);
    return next;
  });
}

type Lock = { pid: number; token: string };
type Peer = Pick<Endpoint, "cwd" | "appId">;

async function probe(stateDir: string, lock: Lock): Promise<Peer | "dead" | "unknown"> {
  let endpoint: Endpoint;
  try { endpoint = await readPrivateJson(join(stateDir, "push-endpoint.json"), false) as Endpoint; }
  catch (error) { return isMissing(error) ? "dead" : "unknown"; }
  if (!endpoint || typeof endpoint.token !== "string" || typeof endpoint.ownerToken !== "string" || endpoint.ownerToken !== lock.token ||
    typeof endpoint.cwd !== "string" || typeof endpoint.appId !== "string" || typeof endpoint.socket !== "string" ||
    basename(endpoint.socket) !== "push.sock") return "unknown";
  try {
    const directory = await lstat(dirname(endpoint.socket));
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() ||
      (directory.mode & 0o777) !== 0o700) return "unknown";
    const socket = await lstat(endpoint.socket);
    if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o777) !== 0o600) return "unknown";
  } catch (error) { if (isMissing(error)) return "dead"; return "unknown"; }
  return new Promise((resolve) => {
    const socket = createConnection(endpoint.socket); let data = "", done = false;
    const finish = (state: Peer | "dead" | "unknown") => {
      if (done) return; done = true; clearTimeout(timer); socket.destroy(); resolve(state);
    };
    const timer = setTimeout(() => finish("unknown"), 1000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ type: "ping", token: endpoint.token, cwd: endpoint.cwd, appId: endpoint.appId }) + "\n"));
    socket.on("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "dead" : "unknown"));
    socket.on("close", () => finish("unknown"));
    socket.on("data", (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data) > 4096) { finish("unknown"); return; }
      const end = data.indexOf("\n"); if (end < 0) return;
      try {
        const response = JSON.parse(data.slice(0, end));
        finish(response.ok === true && response.type === "status" && response.ownerToken === lock.token &&
          response.cwd === endpoint.cwd && response.appId === endpoint.appId && response.socket === endpoint.socket
          ? { cwd: endpoint.cwd, appId: endpoint.appId } : "unknown");
      } catch { finish("unknown"); }
    });
  });
}

export async function inspectLock(stateDir: string): Promise<{ state: "none" | "running" | "stale" | "invalid"; pid?: number; peer?: Peer }> {
  try {
    const record = await readPrivateJson(join(stateDir, "controller.lock"), false) as Lock;
    if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.token !== "string") return { state: "invalid" };
    const peer = await probe(stateDir, record);
    if (typeof peer === "object") return { state: "running", pid: record.pid, peer };
    if (peer === "unknown") return { state: "invalid", pid: record.pid }; // unresponsive owners fail closed
    try { process.kill(record.pid, 0); return { state: "running", pid: record.pid }; }
    catch (error) { return { state: (error as NodeJS.ErrnoException).code === "ESRCH" ? "stale" : "running", pid: record.pid }; }
  } catch (error) { return { state: isMissing(error) ? "none" : "invalid" }; }
}

export class ControllerBusy extends UiError {}

/** The reservation is exclusive; the identity record is for status and endpoint ownership. */
export async function acquireLock(stateDir: string): Promise<(() => Promise<void>) & { token: string }> {
  const path = join(stateDir, "controller.lock");
  const token = randomUUID();
  await checkStateDirs(stateDir);
  const db = reserve(join(stateDir, "controller.mutex"));
  if (!db) throw new ControllerBusy(t => t.controllerBusy);
  try {
    const { state } = await inspectLock(stateDir);
    if (state === "running" || state === "invalid") throw new ControllerBusy(t => t.controllerBusy);
    if (state === "stale") {
      const before = await lstat(path);
      if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid?.() ||
        (before.mode & 0o777) !== 0o600) throw new Error("Unsafe controller lock file. Inspect it manually.");
      const record = await readPrivateJson(path, false) as Lock;
      const after = await lstat(path);
      if (before.ino !== after.ino || before.dev !== after.dev) throw new Error("Controller lock file changed during recovery. Check again.");
      const endpointPath = join(stateDir, "push-endpoint.json");
      try {
        const entry = await lstat(endpointPath);
        if (!entry.isFile() || entry.isSymbolicLink() || entry.uid !== process.getuid?.() ||
          (entry.mode & 0o777) !== 0o600) throw new Error("Unsafe controller endpoint file. Inspect it manually.");
        const endpoint = await readPrivateJson(endpointPath, false) as Endpoint;
        if (endpoint.ownerToken !== record.token) throw new Error("Could not verify controller endpoint ownership. Inspect it manually.");
        await unlink(endpointPath);
      } catch (e) { if (!isMissing(e)) throw e; }
    }
    await writePrivateJson(path, { pid: process.pid, token });
  } catch (error) { db.close(); throw error; }
  let released = false;
  return Object.assign(async () => {
    if (released) return;
    released = true;
    try {
      const record = await readPrivateJson(path, false) as Lock;
      if (record.token === token) await unlink(path);
    } catch (error) { if (!isMissing(error)) throw error; }
    finally { db.close(); }
  }, { token });
}
