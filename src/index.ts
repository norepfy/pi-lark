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
const help = [
  "/lark — Show project configuration, listener, sessions and push target",
  "/lark link — Connect a bot in herdr; scan the official QR code to bind its admin",
  "/lark push — Show the global push target",
  "Only the admin can change access or the push target, in Feishu/Lark chat.",
].join("\n");
const missingAdmin = "No administrator bound. Run /lark link locally, scan the QR code and confirm to start listening.";

function inHerdr(): boolean {
  return process.env.HERDR_ENV === "1" && !!process.env.HERDR_PANE_ID;
}

/** Loading only registers commands, tools and hooks; no sockets, timers or auth. */
export default function larkBot(pi: ExtensionAPI): void {
  if (process.env.PI_LARK_WORKER === "1") return;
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
      if (missingPermissions && config?.appId !== missingPermissions.appId) {
        missingPermissions = undefined;
        peerStatus = undefined;
        refreshBadge(ctx);
      }
      if (!config?.adminId) {
        stopPolling(ctx);
        if (config) ctx.ui.notify(missingAdmin, "warning");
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
    shuttingDown = true; setupAbort.abort(); clearInterval(statusTimer); unwatch?.();
    if (controller || peerStatus || missingPermissions) ctx?.ui.setStatus("lark", undefined);
    await restoringTask?.catch(() => {});
    await stop();
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.isProjectTrusted() || !inHerdr() || shuttingDown) return;
    try {
      const cwd = await realpath(ctx.cwd);
      const stateDir = join(cwd, CONFIG_DIR_NAME, STATE_DIR_NAME);
      if (shuttingDown) return;
      watchConfig(ctx, cwd, stateDir);
      if (started?.cwd === cwd || (statusCwd === cwd && (missingPermissions || peerStatus))) refreshBadge(ctx);
      await restore(ctx, cwd, stateDir);
    } catch {
      ctx.ui.notify("Could not restore the Lark bot. Run /reload to retry.", "error");
    }
  });
  // Every local Pi exposes the tool; non-owners send through the sole owner's
  // outbound endpoint, so the controller remains the authority for target and rate.
  registerPushTools(pi, { push: async (text, ctx) => {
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
    description: "Project-local Feishu/Lark bot: link, push",
    getArgumentCompletions(prefix) {
      return commands.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    handler: (args, ctx) => run(args, ctx),
  });
  async function run(args: string, ctx: ExtensionContext, restoreAppId?: string): Promise<void> {
      const automatic = restoreAppId !== undefined;
      if (ctx.mode !== "tui") { ctx.ui.notify("/lark requires an interactive Pi terminal.", "error"); return; }
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const [command] = parts;
      const rest = parts.slice(1).join(" ");
      if (command === "help") { ctx.ui.notify(help, "info"); return; }
      if (command && !commands.includes(command)) { ctx.ui.notify(help, "warning"); return; }
      if (!ctx.isProjectTrusted()) { ctx.ui.notify("Trust this project first.", "error"); return; }
      if (!inHerdr()) { ctx.ui.notify("Start Pi in Herdr before using /lark.", "error"); return; }
      if (operation || shuttingDown) { if (!automatic) ctx.ui.notify("Another operation is in progress. Try again later.", "warning"); return; }
      operation = true;
      let afterLink: (() => Promise<void>) | undefined;
      try {
        if (stopInFlight) await stopInFlight.catch(() => {});
        const cwd = await realpath(ctx.cwd);
        const stateDir = join(cwd, CONFIG_DIR_NAME, STATE_DIR_NAME);
        if (controller && !controller.status.active) await stop(controller).catch(() => {});
        if (!command && !automatic) {
          const config = await loadConfig(stateDir), status = controller?.status;
          const target = status?.pushTarget ?? configuredPushTarget(config);
          const lock = await inspectLock(stateDir);
          const listener = status?.active ? "enabled in this pi"
            : lock.state === "running" ? `another pi holds the project lock (PID ${lock.pid})`
            : lock.state === "none" ? "stopped"
            : lock.state === "stale" ? "dead owner; next start will verify and recover the lock"
            : "unverified project owner; inspect it manually before retrying";
          ctx.ui.notify([
            `Project: ${cwd}`,
            `Credentials: ${config ? `${config.brand} / ${config.appId}` : "not connected; run /lark link"}`,
            `Listener: ${listener} · Connection: ${status?.connection ?? "stopped"}`,
            ...(missingPermissions && missingPermissions.appId === config?.appId
              ? [`🥚 ${missingPermissions.policy?.message ?? ("App permissions pending" + (config.adminId ? "; checking in the background" : ""))}`] : []),
            `Admin: ${config?.adminId ?? "not bound; scan QR via /lark link"}`,
            `Authorized users: ${config?.allowlist.length ?? 0} · Groups: ${config?.groups?.length ?? 0} · Chats: ${status?.users ?? 0} · Pending handoffs: ${status?.queued ?? 0}`,
            `Push target: ${target ? `${target.chatType === "group" ? "group" : "direct chat"} ${target.chatId}` : "none (pushing disabled)"}`,
            ...(status?.sessions.map((session) => `${session.userId} → pane ${session.paneId ?? "starting"} · ${session.connected ? "connected" : "disconnected"}`) ?? []),
            `Storage: ${stateDir}`,
          ].join("\n"), "info");
          return;
        }
        if (command === "push") {
          if (rest) { ctx.ui.notify("Usage: /lark push. Only the administrator can change or clear the push target in Feishu or Lark chat.", "warning"); return; }
          const config = await loadConfig(stateDir);
          if (!config) throw new Error("Run /lark link to connect the bot first.");
          const current = controller?.status.pushTarget ?? configuredPushTarget(config);
          ctx.ui.notify(current
            ? `Push target: ${current.chatType === "group" ? "group" : "direct chat"} ${current.chatId}`
            : "No push target configured. The admin can set it in Feishu/Lark chat.", "info");
          return;
        }
        if (command === "link") {
          const owner = controller;
          let unlock: Awaited<ReturnType<typeof acquireLock>> | undefined;
          try {
            const previous = await readConfigSnapshot(stateDir, false);
            if (previous && await ctx.ui.select(
              "Reconnect or replace this project's bot?\nReconnecting the same bot keeps its existing admin. Existing sessions will be preserved.",
              ["Cancel", "Continue"], { signal: setupAbort.signal, blockedKind: "permission" },
            ) !== "Continue") return;
            if (!owner) {
              const { state } = await inspectLock(stateDir);
              if (state === "running" || state === "invalid")
                throw new ControllerBusy("Lark controller already running or ownership unverified. Check the owner session.");
            }
            const { connectBot, requestBotPermissions } = await import("./setup.ts");
            const config = await connectBot(ctx, setupAbort.signal);
            if (!config || shuttingDown) return;
            if (await ctx.ui.select(
              "Enable remote code execution?\nListening starts automatically. The admin and authorized users, including members of authorized groups, can read and modify project files and run code. Group replies are visible to all members.",
              ["Cancel", "Enable"], { signal: setupAbort.signal, blockedKind: "permission" },
            ) !== "Enable" || shuttingDown) return;
            // Do not create project files or recover a lock until setup is approved.
            await prepareState(cwd, CONFIG_DIR_NAME);
            if (!owner) unlock = await acquireLock(stateDir);
            if (shuttingDown) return;
            if (owner !== controller) throw new Error("Listener state changed. Run /lark link again.");
            if ((await readConfigSnapshot(stateDir))?.fingerprint !== previous?.fingerprint)
              throw new Error("Bot configuration changed. Run /lark link again.");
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
            ctx.ui.notify(`Credentials saved in project ${CONFIG_DIR_NAME}/${STATE_DIR_NAME}/. Checking bot permissions…`, "info");
            let permissionFailure: PermissionFailure | undefined;
            const recordFailure = (failure?: PermissionFailure) => { permissionFailure = failure; };
            const initialMissing = await missingBotPermissions(config, setupAbort.signal, recordFailure);
            const missing = initialMissing?.length && !shuttingDown
              ? await requestBotPermissions(ctx, config, initialMissing, setupAbort.signal, recordFailure)
              : initialMissing;
            if (shuttingDown) return;
            if (permissionFailure?.code === 21001) {
              const policy = new PermissionPolicyError(config, permissionFailure.stage);
              awaitGrants(ctx, config, policy);
              ctx.ui.notify(`Connection saved. ${policy.message}`, "warning");
            } else if (missing?.length === 0) {
              if (saved.adminId) ctx.ui.notify(`Admin: ${saved.adminId}. Required bot permissions are granted.`, "info");
            } else {
              // A transient error during the dialog does not erase confirmed missing grants.
              if (initialMissing?.length) awaitGrants(ctx, config);
              const title = missing ? "Bot permissions pending" : "Could not verify bot permissions";
              const note = missing ? permissionInstructions(config, missing)
                : `Connection saved. ${permissionFailure?.stage === "token" ? "Could not get an app access token" : "Permission check failed"}${permissionFailure?.code !== undefined ? ` (code ${permissionFailure.code})` : ""}. Check the network, credentials and app installation before retrying.`;
              ctx.ui.notify(`${title}\n${note}`, "warning");
            }
            if (!saved.adminId && !shuttingDown) ctx.ui.notify(missingAdmin, "warning");
          } finally {
            await unlock?.();
          }
          return;
        }
        const initial = await loadConfig(stateDir);
        if (!initial) throw new Error("Run /lark link to connect the bot first.");
        if (!initial.adminId) throw new Error(missingAdmin);
        if (initial.appId !== restoreAppId) throw new Error("Bot configuration changed. Try again later.");
        if (shuttingDown) return;
        release = await acquireLock(stateDir);
        try {
          const locked = await loadConfig(stateDir);
          if (!locked?.adminId) throw new Error(missingAdmin);
          if (locked.appId !== initial.appId || locked.adminId !== initial.adminId) throw new Error("Configuration changed. Review it and try again.");
          const domain = locked.domain ?? await probeRegistrationDomain(locked, locked.brand);
          const config = await updateConfig(stateDir, (current) => {
            if (!current.adminId) throw new Error(missingAdmin);
            if (current.appId !== initial.appId || current.adminId !== initial.adminId) throw new Error("Configuration changed. Review it and try again.");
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
            const known = error instanceof DeliveryError || (error instanceof Error &&
              /^(Lark (API|HTTP|connection)|herdr |Could not read the current Herdr workspace)/.test(error.message));
            ctx.ui.notify(known ? error.message.slice(0, 240) : "Lark bot operation failed. Check the connection and Herdr tab.", "error");
          };
          const transport = new LarkTransport(config, onError, undefined, join(stateDir, "attachments"), cwd, () => {
            if (!shuttingDown) ctx.ui.notify("Missing cardkit:card:write. Using regular cards. Reconnect the same bot with /lark link to grant access.", "warning");
          });
          // Worker requests cannot change management settings.
          let served: BotController | undefined;
          const workers = new HerdrWorkers({ cwd, stateDir, appId: config.appId, brand: config.brand, adminId: config.adminId,
            model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            thinkingLevel: pi.getThinkingLevel(),
            onRequest: (key, request, signal) => served
              ? served.handleWorkerRequest(key, request, signal)
              : Promise.resolve({ ok: false, text: "Lark controller not ready." }) });
          const instance = new BotController({ config, stateDir, transport, workers,
            defaultModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            availableModels: ctx.modelRegistry.getAvailable().map((model) => ({ provider: model.provider, id: model.id })),
            onError,
            onNotice: (text) => { if (!shuttingDown) ctx.ui.notify(text, "info"); },
            onStopped: () => {
              // Until the endpoint is published, run() owns cleanup (including a late servePush).
              if (controller !== instance || !started) return;
              void stop(instance).then(() => {
                if (shuttingDown) return;
                peerStatus = undefined;
                refreshBadge(ctx);
                ctx.ui.notify("Lark listener stopped. Local lock and push endpoint released. Will retry after the configuration is fixed.", "warning");
              }).catch((error) => {
                if (!shuttingDown) ctx.ui.notify(`Lark listener stopped but local cleanup failed: ${error instanceof Error ? error.message : "unknown error"}`, "error");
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
        const text = error instanceof Error ? error.message : "Lark bot operation failed. Check the configuration and try again.";
        // Automatic takeovers retry every poll: another Pi winning the lock is
        // expected, and a persistent failure is reported once.
        if (automatic && (error instanceof ControllerBusy || text === lastAutomaticError)) return;
        if (automatic) lastAutomaticError = text;
        ctx.ui.notify(text, "error");
      } finally {
        operation = false;
        try { await afterLink?.(); }
        catch { ctx.ui.notify("Could not restore the Lark bot. Check the configuration.", "error"); }
        finally { flushWake(); }
      }
  }
}
