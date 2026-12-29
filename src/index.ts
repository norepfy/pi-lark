import demo from "./demo.ts";
import { readFile } from "node:fs/promises";
import { ui, UiError } from "./i18n.ts";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { lstatSync, watch, type FSWatcher } from "node:fs";
import { acquireLock, ControllerBusy, inspectLock, loadConfig, prepareState, readConfigSnapshot, saveCredentials, STATE_DIR_NAME, updateConfig } from "./storage.ts";
import { botBadge, configuredPushTarget, DeliveryError } from "./types.ts";
import type { BotController } from "./controller.ts";
import { registerPushTools } from "./push-tools.ts";
import { pushViaOwner, servePush } from "./push-ipc.ts";
import { requireHerdr } from "./herdr.ts";
import { missingBotPermissions, permissionInstructions, probeRegistrationDomain, PermissionPolicyError, type PermissionFailure, type RegisteredBot } from "./registration.ts";

const GRANT_RECHECK_MS = 30_000;

const commands = ["link", "push", "help"];
function connectionLabel(state: string | undefined, t: ReturnType<typeof ui>) {
  switch (state) {
    case "starting": return t.starting;
    case "connected": return t.connected;
    case "reconnecting": return t.reconnecting;
    default: return t.stopped;
  }
}

function inHerdr(): boolean {
  return process.env.HERDR_ENV === "1" && !!process.env.HERDR_PANE_ID;
}

/** Loading only registers commands, tools and hooks; no sockets, timers or auth. */
export default function larkBot(pi: ExtensionAPI): void {
  if (process.env.PI_LARK_WORKER === "1") return;
  // Pi may preload a global copy before it selects the project extension.
  // Only the selected copy receives session_start on the shared event bus.
  demo(pi);
  let removeSource: (() => void) | undefined;
  let t = ui();
  let controller: BotController | undefined;
  let release: ((() => Promise<void>) & { token: string }) | undefined;
  let closePush: (() => Promise<void>) | undefined;
  let started: { cwd: string; appId: string; brand: RegisteredBot["brand"] } | undefined;
  let operation = false;
  let shuttingDown = false;
  let statusTimer: NodeJS.Timeout | undefined;
  let statusCwd: string | undefined;
  let peerStatus: string | undefined;
  // Late grants can be polled. An account/policy denial requires a new link instead.
  let missingPermissions: { appId: string; brand: RegisteredBot["brand"]; policy?: PermissionPolicyError; recheckAt: number } | undefined;
  // An authorization problem takes priority over the local session's role.
  function refreshBadge(ctx: ExtensionContext): void {
    if (shuttingDown) return;
    ctx.ui.setStatus("lark", missingPermissions ? botBadge("🥚", missingPermissions.brand)
      : started && controller?.status.active ? botBadge("🐥", started.brand) : peerStatus);
  }
  function awaitGrants(ctx: ExtensionContext, config: RegisteredBot, policy?: PermissionPolicyError): void {
    missingPermissions = { appId: config.appId, brand: config.brand,
      policy, recheckAt: policy ? Infinity : Date.now() + GRANT_RECHECK_MS };
    refreshBadge(ctx);
  }
  function stopPolling(ctx: ExtensionContext): void {
    clearInterval(statusTimer);
    statusTimer = undefined;
    statusCwd = undefined;
    if (peerStatus) {
      peerStatus = undefined;
      refreshBadge(ctx);
    }
  }
  // Watch directory entries (config writes are atomic renames). A peer can
  // predate even .pi/; idle projects must not create state or start a poller.
  let unwatch: (() => void) | undefined;
  let pendingWake: (() => void) | undefined;
  function flushWake(): void {
    if (restoring || operation || shuttingDown) return;
    const wake = pendingWake;
    pendingWake = undefined;
    wake?.();
  }
  function watchConfig(ctx: ExtensionContext, cwd: string, stateDir: string): void {
    unwatch?.();
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    const watchers: FSWatcher[] = [];
    const close = () => { for (const watcher of watchers.splice(0)) watcher.close(); };
    const wake = () => {
      if (!closed && !shuttingDown) void restore(ctx, cwd, stateDir).catch(() => {});
    };
    function changed() {
      if (closed || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (closed || shuttingDown) return;
        bind();
        pendingWake = wake;
        flushWake();
      }, 30);
      timer.unref();
    }
    function bind() {
      close();
      let dir = cwd;
      // Install the parent watch before checking for a child, so mkdir +
      // immediate config writes cannot fall between discovery and subscription.
      for (const name of [CONFIG_DIR_NAME, STATE_DIR_NAME, "config.json"]) {
        try {
          if (!lstatSync(dir).isDirectory()) break;
          const watcher = watch(dir, { persistent: false }, (_, entry) => {
            if (!entry || String(entry) === name) changed();
          });
          watcher.on("error", () => watcher.close());
          watchers.push(watcher);
          dir = join(dir, name);
        } catch { break; } // Missing directories are normal before linking.
      }
    }
    unwatch = () => {
      closed = true;
      clearTimeout(timer);
      if (pendingWake === wake) pendingWake = undefined;
      close();
    };
    bind();
  }
  let restoring = false;
  let restoringTask: Promise<void> | undefined;
  async function restore(ctx: ExtensionContext, cwd: string, stateDir: string): Promise<void> {
    if (restoring || operation || shuttingDown) return;
    const due = missingPermissions && Date.now() >= missingPermissions.recheckAt;
    if (!due && controller?.status.active && started?.cwd === cwd) return;
    restoring = true;
    const task = (async () => {
      if (!ctx.isProjectTrusted() || !inHerdr()) { stopPolling(ctx); return; }
      const config = await loadConfig(stateDir).catch((error) => {
        if (!missingPermissions) stopPolling(ctx);
        throw error;
      });
      if (shuttingDown || operation) return;
      t = ui(config?.locale);
      if (missingPermissions && config?.appId !== missingPermissions.appId) {
        missingPermissions = undefined;
        peerStatus = undefined;
        refreshBadge(ctx);
      }
      if (!config?.adminId) {
        stopPolling(ctx);
        if (config) ctx.ui.notify(t.missingAdmin, "warning");
        return;
      }
      // Only linked projects participate in owner election and takeover.
      if (statusCwd !== cwd) {
        stopPolling(ctx);
        requireHerdr();
        statusCwd = cwd;
        statusTimer = setInterval(() => { void restore(ctx, cwd, stateDir).catch(() => {}); }, 1500);
        statusTimer.unref();
      }
      // After the QR dialog closes, only recheck pending grants; never reopen the dialog.
      if (due && missingPermissions) {
        const pending = missingPermissions;
        let policy: PermissionPolicyError | undefined;
        const missing = await missingBotPermissions(config, setupAbort.signal, failure => {
          if (failure.code === 21001) policy = new PermissionPolicyError(config, failure.stage);
        });
        if (shuttingDown || operation || pending !== missingPermissions) return;
        if (policy) {
          awaitGrants(ctx, config, policy);
          ctx.ui.notify(policy.message, "warning");
        } else if (missing?.length === 0) {
          missingPermissions = undefined;
          refreshBadge(ctx);
        } else pending.recheckAt = Date.now() + GRANT_RECHECK_MS;
      }
      if (controller?.status.active && started?.cwd === cwd) return;
      const lock = await inspectLock(stateDir);
      if (shuttingDown || operation || statusCwd !== cwd) return;
      if (lock.state === "none" || lock.state === "stale") {
        // A denied scopes query still proves a token was issued.
        if (missingPermissions?.policy?.stage !== "token") await run("", ctx, config.appId);
      } else {
        // A live PID alone blocks takeover, but only a verified socket earns a status badge.
        const peer = lock.peer;
        const status = peer?.cwd === cwd && peer.appId === config.appId
          ? botBadge("🐤", config.brand) : undefined;
        if (!controller && status !== peerStatus) {
          peerStatus = status;
          refreshBadge(ctx);
        }
      }
    })();
    restoringTask = task;
    try { await task; }
    finally {
      if (restoringTask === task) restoringTask = undefined;
      restoring = false;
      flushWake();
    }
  }
  let lastAutomaticError: string | undefined;
  let stopInFlight: Promise<void> | undefined;
  const setupAbort = new AbortController();
  /** Unified idempotent shutdown: always clear refs, close IPC and release the lock. */
  async function stop(instance?: BotController): Promise<void> {
    if (instance && controller !== instance) return;
    if (stopInFlight) return stopInFlight;
    if (!controller && !closePush && !release) return;
    const old = controller; controller = undefined; started = undefined;
    const close = closePush; closePush = undefined;
    const unlock = release; release = undefined;
    const task = (async () => {
      let firstError: unknown;
      const closing = Promise.resolve().then(async () => {
        try { await close?.(); } catch (error) { firstError ??= error; }
      });
      try { await old?.stop(); } catch (error) { firstError ??= error; }
      try { await unlock?.(); } catch (error) { firstError ??= error; }
      await closing;
      if (firstError) throw firstError;
    })();
    stopInFlight = task;
    try { await task; } finally { if (stopInFlight === task) stopInFlight = undefined; }
  }
  pi.on("session_shutdown", async (event, ctx) => {
    removeSource?.();
    shuttingDown = true; setupAbort.abort(); clearInterval(statusTimer); unwatch?.();
    if (controller || peerStatus || missingPermissions) ctx?.ui.setStatus("lark", undefined);
    await restoringTask?.catch(() => {});
    await stop();
  });
  pi.on("session_start", async (_event, ctx) => {
    removeSource?.();
    removeSource = pi.events?.on("pi:command:v1", event => {
      const request = event as { name: string; offer(handler: () => Promise<string>): void };
      if (request.name !== "example.source") return;
      request.offer(async () => {
        const source = await readFile(new URL("./demo.ts", import.meta.url), "utf8");
        return '```json\n{"commands":{"sample":{"action":"example.pick"}}}\n```\n```ts\n' + source + '```';
      });
    });
    if (ctx.mode !== "tui" || !ctx.isProjectTrusted() || !inHerdr() || shuttingDown) return;
    try {
      const cwd = await realpath(ctx.cwd);
      const stateDir = join(cwd, CONFIG_DIR_NAME, STATE_DIR_NAME);
      if (shuttingDown) return;
      watchConfig(ctx, cwd, stateDir);
      if (started?.cwd === cwd || (statusCwd === cwd && (missingPermissions || peerStatus))) refreshBadge(ctx);
      await restore(ctx, cwd, stateDir);
    } catch (error) {
      ctx.ui.notify(error instanceof UiError ? error.render(t) : t.restoreFailed, "error");
    }
  });
  // Herdr non-owners can push via the owner even if binding happens after startup.
  if (inHerdr()) registerPushTools(pi, { push: async (text, ctx) => {
    if (!ctx.isProjectTrusted()) return { ok: false, text: "Trust the project before using Lark push." };
    if (!inHerdr() || shuttingDown) return { ok: false, text: "Run Pi in Herdr to use Lark push." };
    const cwd = await realpath(ctx.cwd);
    const stateDir = join(cwd, CONFIG_DIR_NAME, STATE_DIR_NAME);
    const config = await loadConfig(stateDir);
    if (!config?.adminId)
      return { ok: false, text: "The Lark bot is not listening for this project." };
    if (controller && started?.cwd === cwd && started.appId === config.appId) return controller.push(text);
    return pushViaOwner(stateDir, cwd, config.appId, text);
  } });
  pi.registerCommand("lark", {
    get description() { return t.description; },
    getArgumentCompletions(prefix) {
      return commands.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    handler: (args, ctx) => run(args, ctx),
  });
  async function run(args: string, ctx: ExtensionContext, restoreAppId?: string): Promise<void> {
      const automatic = restoreAppId !== undefined;
      if (ctx.mode !== "tui") { ctx.ui.notify(t.terminal, "error"); return; }
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const [command] = parts;
      const rest = parts.slice(1).join(" ");
      if (command === "help" || (command && !commands.includes(command))) {
        const stateDir = join(ctx.cwd, CONFIG_DIR_NAME, STATE_DIR_NAME);
        const snapshot = ctx.isProjectTrusted() ? await readConfigSnapshot(stateDir, false).catch(() => undefined) : undefined;
        ctx.ui.notify(ui(snapshot?.config.locale).help, command === "help" ? "info" : "warning");
        return;
      }
      if (!ctx.isProjectTrusted()) { ctx.ui.notify(t.trust, "error"); return; }
      if (!inHerdr()) { ctx.ui.notify(t.herdr, "error"); return; }
      if (operation || shuttingDown) { if (!automatic) ctx.ui.notify(t.busy, "warning"); return; }
      operation = true;
      let afterLink: (() => Promise<void>) | undefined;
      try {
        if (stopInFlight) await stopInFlight.catch(() => {});
        const cwd = await realpath(ctx.cwd);
        const stateDir = join(cwd, CONFIG_DIR_NAME, STATE_DIR_NAME);
        if (controller && !controller.status.active) await stop(controller).catch(() => {});
        if (!command && !automatic) {
          const config = await loadConfig(stateDir), status = controller?.status;
          t = ui(config?.locale);
          const target = status?.pushTarget ?? configuredPushTarget(config);
          const lock = await inspectLock(stateDir);
          const listener = status?.active ? t.active
            : lock.state === "running" ? t.otherOwner(lock.pid ?? "?")
            : lock.state === "none" ? t.stopped
            : lock.state === "stale" ? t.deadOwner
            : t.unverified;
          ctx.ui.notify([
            t.project + cwd,
            t.credentials + (config ? `${config.brand} / ${config.appId}` : t.notConnected),
            t.listener + listener + " · " + t.connection + connectionLabel(status?.connection, t),
            ...(missingPermissions && missingPermissions.appId === config?.appId
              ? ["🥚 " + (missingPermissions.policy?.message ?? (t.pending + (config.adminId ? t.backgroundCheck : "")))] : []),
            t.admin + (config?.adminId ?? t.notBound),
            t.users(config?.allowlist.length ?? 0, config?.groups?.length ?? 0, status?.users ?? 0, status?.queued ?? 0),
            t.target(target ? `${target.chatType === "group" ? t.group : t.dm} ${target.chatId}` : t.noPush),
            ...(status?.sessions.map((s) => `${s.userId} → ${t.pane}${s.paneId ?? t.starting} · ${s.connected ? t.connected : t.offline}`) ?? []),
            t.storage + stateDir,
          ].join("\n"), "info");
          return;
        }
        if (command === "push") {
          const config = await loadConfig(stateDir);
          t = ui(config?.locale);
          if (rest) { ctx.ui.notify(t.pushUsage, "warning"); return; }
          if (!config) throw new Error(t.linkFirst);
          const current = controller?.status.pushTarget ?? configuredPushTarget(config);
          ctx.ui.notify(current
            ? t.target(`${current.chatType === "group" ? t.group : t.dm} ${current.chatId}`)
            : t.noPushTarget, "info");
          return;
        }
        if (command === "link") {
          const owner = controller;
          let unlock: Awaited<ReturnType<typeof acquireLock>> | undefined;
          try {
            const previous = await readConfigSnapshot(stateDir, false);
            const locale = previous?.config.locale;
            const t = ui(locale);
            if (previous && await ctx.ui.select(
              t.relink,
              [t.cancel, t.continue], { signal: setupAbort.signal, blockedKind: "permission" },
            ) !== t.continue) return;
            if (!owner) {
              const { state } = await inspectLock(stateDir);
              if (state === "running" || state === "invalid")
                throw new ControllerBusy(t => t.controllerBusy);
            }
            const { connectBot, requestBotPermissions } = await import("./setup.ts");
            const config = await connectBot(ctx, setupAbort.signal, locale);
            if (!config || shuttingDown) return;
            if (await ctx.ui.select(
              t.remote,
              [t.cancel, t.enable], { signal: setupAbort.signal, blockedKind: "permission" },
            ) !== t.enable || shuttingDown) return;
            // Do not create project files or recover a lock until setup is approved.
            await prepareState(cwd, CONFIG_DIR_NAME);
            if (!owner) unlock = await acquireLock(stateDir);
            if (shuttingDown) return;
            if (owner !== controller) throw new Error(t.listenerChanged);
            if ((await readConfigSnapshot(stateDir))?.fingerprint !== previous?.fingerprint)
              throw new Error(t.settingsChanged);
            if (shuttingDown) return;
            afterLink = () => restore(ctx, cwd, stateDir);
            if (controller) {
              // Keep the project lock throughout replacement so peers cannot take over.
              unlock = release;
              release = undefined;
              ctx.ui.setStatus("lark", undefined);
              await stop();
              if (shuttingDown) return;
            }
            const saved = await saveCredentials(stateDir, config);
            lastAutomaticError = undefined;
            missingPermissions = undefined;
            ctx.ui.setStatus("lark", undefined);
            ctx.ui.notify(t.saved(`${CONFIG_DIR_NAME}/${STATE_DIR_NAME}`), "info");
            let permissionFailure: PermissionFailure | undefined;
            const recordFailure = (failure?: PermissionFailure) => { permissionFailure = failure; };
            const initialMissing = await missingBotPermissions(config, setupAbort.signal, recordFailure);
            const missing = initialMissing?.length && !shuttingDown
              ? await requestBotPermissions(ctx, config, initialMissing, setupAbort.signal, recordFailure, locale)
              : initialMissing;
            if (shuttingDown) return;
            if (permissionFailure?.code === 21001) {
              const policy = new PermissionPolicyError(saved, permissionFailure.stage);
              awaitGrants(ctx, config, policy);
              ctx.ui.notify(t.connectionSaved + policy.message, "warning");
            } else if (missing?.length === 0) {
              if (saved.adminId) ctx.ui.notify(t.ready(saved.adminId), "info");
            } else {
              // A transient error during the dialog does not erase confirmed missing grants.
              if (initialMissing?.length) awaitGrants(ctx, config);
              const title = missing ? t.permissionsPending : t.notVerified;
              const note = missing ? permissionInstructions(config, missing, locale)
                : `${t.connectionSaved}${permissionFailure?.stage === "token" ? t.noToken : t.checkFailed}${permissionFailure?.code !== undefined ? ` (${permissionFailure.code})` : ""}${t.checkHint}`;
              ctx.ui.notify(`${title}\n${note}`, "warning");
            }
            if (!saved.adminId && !shuttingDown) ctx.ui.notify(t.missingAdmin, "warning");
          } finally {
            await unlock?.();
          }
          return;
        }
        const initial = await loadConfig(stateDir);
        if (!initial) throw new Error(t.linkFirst);
        t = ui(initial.locale);
        if (!initial.adminId) throw new Error(t.missingAdmin);
        if (initial.appId !== restoreAppId) throw new Error(t.changed);
        if (shuttingDown) return;
        release = await acquireLock(stateDir);
        try {
          const locked = await loadConfig(stateDir);
          if (!locked?.adminId) throw new Error(t.missingAdmin);
          if (locked.appId !== initial.appId || locked.adminId !== initial.adminId) throw new Error(t.review);
          const domain = locked.domain ?? await probeRegistrationDomain(locked, locked.brand);
          const config = await updateConfig(stateDir, (current) => {
            if (!current.adminId) throw new Error(t.missingAdmin);
            if (current.appId !== initial.appId || current.adminId !== initial.adminId) throw new Error(t.review);
            if (domain) current.domain ??= domain;
          });
          const [{ LarkTransport }, { HerdrWorkers }, { BotController }] = await Promise.all([
            import("./lark.ts"), import("./panes.ts"), import("./controller.ts"),
          ]);
          if (shuttingDown) { await stop(); return; }
          let lastErrorAt = 0;
          let startupFinished = false;
          const onError = (error: unknown) => {
            // Startup failures are reported once by the automatic retry handler below;
            // a new transport is created on every retry, so a per-instance throttle cannot deduplicate them.
            if (!startupFinished || Date.now() - lastErrorAt < 5000 || shuttingDown) return;
            lastErrorAt = Date.now();
            // Only our sanitized transport and herdr errors may reach the UI.
            if (error instanceof UiError) { ctx.ui.notify(error.render(t).slice(0, 240), "error"); return; }
            const known = error instanceof DeliveryError || (error instanceof Error && /^Lark (API|HTTP|connection)/.test(error.message));
            ctx.ui.notify(known ? error.message.slice(0, 240) : t.operationFailed, "error");
          };
          const transport = new LarkTransport(config, onError, undefined, join(stateDir, "attachments"), cwd, () => {
            if (!shuttingDown) ctx.ui.notify(t.cardFallback, "warning");
          });
          // Worker requests cannot change management settings.
          let served: BotController | undefined;
          const workers = new HerdrWorkers({ cwd, stateDir, appId: config.appId, brand: config.brand,
            model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            locale: () => served?.locale,
            thinkingLevel: pi.getThinkingLevel(),
            onRequest: (key, request, signal) => served
              ? served.handleWorkerRequest(key, request, signal)
              : Promise.resolve({ ok: false, text: "Lark controller not ready." }) });
          const instance = new BotController({ config, stateDir, transport, workers, events: pi.events,
            defaultModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            availableModels: ctx.modelRegistry.getAvailable().map((model) => ({ provider: model.provider, id: model.id })),
            onError,
            onStatus: () => { t = ui(served?.locale); },
            onNotice: (text) => { if (!shuttingDown) ctx.ui.notify(text, "info"); },
            onStopped: () => {
              // Until the endpoint is published, run() owns cleanup (including a late servePush).
              if (controller !== instance || !started) return;
              void stop(instance).then(() => {
                if (shuttingDown) return;
                peerStatus = undefined;
                refreshBadge(ctx);
                ctx.ui.notify(t.listenerStopped, "warning");
              }).catch((error) => {
                if (!shuttingDown) ctx.ui.notify(t.cleanupFailed + (error instanceof Error ? error.message : t.unknownError), "error");
              });
            },
          });
          transport.setCardActionHandler((messageId, chatId, operatorId, value) => instance.handleCardAction(messageId, chatId, operatorId, value));
          served = instance;
          controller = instance;
          peerStatus = undefined;
          await instance.start();
          if (shuttingDown || !instance.status.active) { await stop(); return; }
          startupFinished = true;
          closePush = await servePush(stateDir, cwd, config.appId, release!.token, (text) => instance.push(text));
          if (shuttingDown || !instance.status.active) { await stop(); return; }
          started = { cwd, appId: config.appId, brand: config.brand };
          refreshBadge(ctx);
          lastAutomaticError = undefined;
        } catch (error) {
          if (!shuttingDown && error instanceof PermissionPolicyError) awaitGrants(ctx, initial, error);
          await stop();
          throw error;
        }
      } catch (error) {
        const text = error instanceof UiError ? error.render(t) : error instanceof Error ? error.message : t.checkConfig;
        // Automatic takeovers retry every poll: another Pi winning the lock is
        // expected, and a persistent failure is reported once.
        if (automatic && (error instanceof ControllerBusy || text === lastAutomaticError)) return;
        if (automatic) lastAutomaticError = text;
        ctx.ui.notify(text, "error");
      } finally {
        operation = false;
        try { await afterLink?.(); }
        catch { ctx.ui.notify(t.restoreCheck, "error"); }
        finally { flushWake(); }
      }
  }
}
