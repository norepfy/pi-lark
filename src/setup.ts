import { ui, type Locale } from "./i18n.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, matchesKey } from "@earendil-works/pi-tui";
import { missingBotPermissions, registerBot, type PermissionFailure, type RegisteredBot } from "./registration.ts";
import { validateCredentials } from "./storage.ts";
import { renderQrCode } from "./qr.ts";

/** Verify grants independently of device authorization, using the original credentials. */
export async function requestBotPermissions(ctx: ExtensionContext, config: RegisteredBot, missing: string[], signal: AbortSignal,
  onRecheck?: (failure: PermissionFailure | undefined) => void, locale?: Locale) {
  const t = ui(locale);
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
    let text = t.gettingGrantQr;
    void registerBot({ brand: config.brand, appId: config.appId, scopes: missing, signal: controller.signal,
      onUrl(url, expiresIn) {
        if (controller.signal.aborted) return;
        text = `${t.grantQr(missing.join(", "), expiresIn)}\n${renderQrCode(url)}\n${t.clipped}\n${url}`;
        tui.requestRender();
      },
    }).then(() => {
      if (controller.signal.aborted) return;
      text = t.scanned;
      void check();
    }).catch(() => {
      if (controller.signal.aborted) return;
      text = t.grantFailed;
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
        const status = remaining ? t.waitingGrants : t.unavailable;
        return new Text(`${text}\n${status} · ${t.recheck}`, 0, 0).render(width);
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

export async function connectBot(ctx: ExtensionContext, signal: AbortSignal, locale?: Locale): Promise<RegisteredBot | undefined> {
  const t = ui(locale);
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
    let text = t.gettingQr;
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); }
    else void registerBot({ brand: "feishu", signal: controller.signal,
      // Let the official page offer both creation and selection after scanning.
      allowExistingApp: true,
      onUrl(url, expiresIn) {
        if (finished) return;
        text = `${t.scan(expiresIn)}\n${renderQrCode(url)}\n${t.clipLink}\n${url}`;
        tui.requestRender();
      },
    }).then((result) => {
      if (finished) return;
      validateCredentials(result);
      finish(result);
    }).catch(() => {
      if (finished) return;
      text = t.authFailed;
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
