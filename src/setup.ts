import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, matchesKey } from "@earendil-works/pi-tui";
import { missingBotPermissions, registerBot, type PermissionFailure, type RegisteredBot } from "./registration.ts";
import { validateCredentials } from "./storage.ts";
import { renderQrCode } from "./qr.ts";

/** Verify grants independently of device authorization, using the original credentials. */
export async function requestBotPermissions(ctx: ExtensionContext, config: RegisteredBot, missing: string[], signal: AbortSignal,
  onRecheck?: (failure: PermissionFailure | undefined) => void) {
  if (signal.aborted) return undefined;
  return ctx.ui.custom<string[] | undefined>((tui, _theme, _keys, done) => {
    const controller = new AbortController();
    let remaining: string[] | undefined = missing;
    let checking = false;
    let timer: ReturnType<typeof setTimeout>;
    const dispose = () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      signal.removeEventListener("abort", finish);
      controller.abort();
    };
    function finish() {
      if (controller.signal.aborted) return;
      dispose();
      done(remaining);
    }
    const deadline = setTimeout(finish, 180_000);
    signal.addEventListener("abort", finish, { once: true });
    let text = "Getting the Feishu / Lark authorization QR code…";
    void registerBot({ brand: config.brand, appId: config.appId, scopes: missing, signal: controller.signal,
      onUrl(url, expiresIn) {
        if (controller.signal.aborted) return;
        text = `Ask the app administrator to scan, grant permissions, approve or publish as needed: ${missing.join(", ")} · QR code expires in ${expiresIn}s (this screen waits up to 3 minutes)\n${renderQrCode(url)}\nIf the QR code is clipped, open:\n${url}`;
        tui.requestRender();
      },
    }).then(() => {
      if (controller.signal.aborted) return;
      text = "Scan complete. Checking permissions.";
      void check();
    }).catch(() => {
      if (controller.signal.aborted) return;
      text = "Scan failed, declined or expired. You can grant permissions manually and recheck. Press Esc to go back.";
      tui.requestRender();
    });
    async function check() {
      if (checking || controller.signal.aborted) return;
      clearTimeout(timer);
      checking = true;
      let failure: PermissionFailure | undefined;
      const result = await missingBotPermissions(config, controller.signal, value => { failure = value; });
      if (controller.signal.aborted) return;
      checking = false;
      remaining = result;
      onRecheck?.(failure);
      if (failure?.code === 21001 || result?.length === 0) return finish();
      timer = setTimeout(check, 5000);
      tui.requestRender();
    }
    timer = setTimeout(check, 5000);
    if (signal.aborted) queueMicrotask(finish);
    return {
      render(width: number) {
        const status = remaining ? "Waiting for permissions" : "Permission check unavailable";
        return new Text(`${text}\n${status} · Rechecking every 5 seconds for up to 3 minutes · Enter to check now · Esc for later`, 0, 0).render(width);
      },
      invalidate() {},
      handleInput(data: string) {
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) finish();
        else if (matchesKey(data, "enter")) void check();
      },
      dispose,
    };
  });
}

export async function connectBot(ctx: ExtensionContext, signal: AbortSignal): Promise<RegisteredBot | undefined> {
  if (signal.aborted) return;
  return ctx.ui.custom<RegisteredBot | undefined>((tui, _theme, _keys, done) => {
    const controller = new AbortController();
    const abort = () => { controller.abort(); finish(undefined); };
    let finished = false;
    const finish = (value: RegisteredBot | undefined) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", abort);
      done(value);
    };
    let text = "Getting the Feishu / Lark QR code… · Esc to cancel";
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); }
    else void registerBot({ brand: "feishu", signal: controller.signal,
      // Let the official page offer both creation and selection after scanning.
      allowExistingApp: true,
      onUrl(url, expiresIn) {
        if (finished) return;
        text = `Scan with Feishu / Lark to create or connect a bot · ${expiresIn}s · Esc to cancel\nThe first account to scan becomes the administrator. Do not share the QR code or link.\n${renderQrCode(url)}\nIf clipped, widen the terminal or open:\n${url}`;
        tui.requestRender();
      },
    }).then((result) => {
      if (finished) return;
      validateCredentials(result);
      finish(result);
    }).catch(() => {
      if (finished) return;
      text = "Authorization failed, declined or expired. Press Esc to go back and scan again.";
      tui.requestRender();
    });
    return {
      render: (width: number) => new Text(text, 0, 0).render(width),
      invalidate() {},
      handleInput(data: string) { if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) abort(); },
      dispose() { controller.abort(); signal.removeEventListener("abort", abort); },
    };
  });
}
