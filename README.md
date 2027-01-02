<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-lark.svg" width="96" height="96" alt="pi-lark"></a>
</p>

<h1 align="center">pi-lark</h1>

<p align="center">
  <a href="README.zh.md">简体中文</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

Turn Feishu / Lark DMs and group `@mentions` into isolated local [Pi](https://pi.dev) sessions inside [herdr](https://herdr.dev). Replies return to the originating chat without touching your main local Pi session.

> **No sandbox.** Only authorize people you trust with your local OS account. Each chat gets its own history, but any authorized user can ask Pi to run shell commands, edit files, and read files or credentials accessible to the same OS user. Verify every member before authorizing an entire group.

## Quick start

Requires Node.js 22+, Pi with a configured model, and [herdr](https://herdr.dev). Install inside a trusted target project:

```sh
pi install --local git:github.com/norepfy/pi-lark
```

This is the Git source used by `pibuff`. For npm, use `pi install --local npm:pi-buff-lark` (version 0.12.0 or later). Update Peer and Lark together. **Choose npm or Git. Do not mix them across global and project installs.** Pi 1.10 and 1.12 treat mixed sources as separate packages in trusted projects, which can cause a missing `/lark` command and duplicate action providers. Before switching sources, remove the old one first in its original scope (`pi remove --local npm:pi-buff-lark` or `pi remove --local git:github.com/norepfy/pi-lark`).

<details>
<summary>Install from a local checkout instead</summary>

Replace the paths with real absolute paths:

```sh
cd /absolute/path/to/pi-lark
npm ci --omit=dev --omit=peer
cd /absolute/path/to/target-project
pi install -l /absolute/path/to/pi-lark
```

</details>

Start an interactive Pi session in `herdr` from the target project and trust it (run `/reload` first if Pi is already open). In the local terminal, run `/lark link` and scan the QR code to bind the admin. Once permissions, event subscriptions, and app publishing are complete, trusted projects with a bound admin listen automatically. See [initial setup](SETUP.md).

**UI language:** Chinese by default. For English, add `"locale": "en"` to the top level of the existing `.pi/lark/config.json`. Set `"locale": "zh"` or remove the field to switch back. This changes local prompts and chat cards, not model replies. No relinking needed.

## Try it

- **DM:** “What meetings do I have tomorrow?” — default/primary calendar lookups require explicit personal OAuth scopes (`userScopes`) in an authorized DM instead of switching implicitly or falling back to the bot’s calendar; shared calendars can still use bot identity via an explicit `--calendar-id`.
- **DM or group:** Ask the bot to summarize a shared document, send images or files, or reply to an attachment with instructions.
- **Additional messages:** Pi steers an active turn at its next input boundary without interrupting a tool in progress. If the bot receives the recall event before the message reaches the Pi session, only that message is skipped. To interrupt work already in progress, use the configured stop command (default `/stop`). Neither action undoes completed work.
- **Direct sending (`lark_send`):** Both chat-bound sessions and independent local Pi sessions (including non-listeners) expose only `lark_send`. Pass an explicit group `chat_id` (`oc_…`) or user `open_id` (`ou_…`), plus `text` (up to 64,000 UTF-8 bytes), an image (`path`, ≤10 MB, sent natively for image extensions or with `as: "image"`), or a file (`path`, ≤30 MB, optional `name`, or `as: "file"`). There is no preconfigured push target, outbound allowlist, approval card, or `lark_push`/`lark_reply` alias. Never guess names; if the destination is unclear, Pi asks first. Plain chat answers are still automatic to the originating chat without duplicating text; local conversations and background events are never auto-forwarded.
- **Session lifecycle:** `/stop` acts like native Esc and does not cancel pending timers or suppress subsequent valid reports. `/new` or revocation permanently closes old bound-conversation report routes even after regrant. Independent jobs running in other sessions are not tied to the originating chat's lifecycle.
- **Bot settings (admin only):** Ask “How do I manage bot access?” in plain text, including threads and replies to plain-text messages. To manage settings after a bot card, send a new text message instead of replying to the card. Quoted text provides neither instructions nor targets. Rich posts, forwards and attachments cannot change settings. Each operation is checked separately. A later failure does not undo earlier changes.
- **Grant or revoke inbound access:** An admin can say “@bot let @Alice use you” or “Revoke @Alice’s access”. **Changes take effect immediately, without a card.** Pi selects the requested targets. Use actual mentions or complete open_ids in this message. To clarify “the second person”, Pi can also use verified mentions from your previous 16 admin inputs in this live chat, for up to 30 minutes. If unclear, Pi asks. An expired reference needs a fresh mention. Check the list before sending. For a batch, select each mention in the client or list complete user open_ids separately. Group access applies only in that group and survives removal of an individual grant. This controls inbound remote use of Pi only—not outbound `lark_send`.

Always `@mention` the current bot in groups—even for admins and after group-wide authorization.

## Commands & status

| Where | Command | What it does |
| --- | --- | --- |
| Chat | `/help` | Show built-ins and custom commands for this sender and chat |
| Chat | `/new` | Reset conversation history (only when sent alone, with no arguments, quotes, or attachments) |
| Chat | `/stop` | Interrupt the current task or cancel a pending OAuth wait |
| Chat | `/model` | Open the latest picker and choose a provider to view models. Only selecting a model switches it. Buttons require `card.action.trigger`. |
| Chat | `/thinking` | Check this chat's effective level and select a supported level |
| Chat | `/demo` | Choose and confirm a sample drink, or cancel. No order, charge or configuration change. |
| Local | `/lark` | Check connection status |

### Customize the chat menu

Missing `defaults` enables all six default commands: `["new","stop","model","thinking","demo","help"]`; set it to `[]` to remove all six. Keep only the names you want. Add a name back to restore it. An explicit entry in `commands` (including `help`) takes precedence over a bundled name regardless of case, and can configure `access`, `ownerId`, `account`, `description`, `argv`, `action`, or `subcommands` independently of models. When `help` is restricted to admins, non-admins running `/help` or unknown commands do not receive restricted help. To keep a default disabled after deleting an override, omit its name from the list. Reloads and relinking keep this list. A leading slash word such as `/tmp` is treated as a command even with arguments. Put prose first when discussing a path.

Example: rename new and stop. Merge these fields into `.pi/lark/config.json`, keeping other commands:

```json
{
  "defaults": ["model", "thinking", "demo"],
  "commands": {
    "fresh": { "action": "session.new" },
    "halt": { "action": "session.stop" }
  }
}
```

The trusted top-level actions are `session.new`, `session.stop`, `session.model`, and `session.thinking`. The stop action skips the queue and cancels pending authorization or a prompt, even when renamed. Keep an interrupt action for remote cancellation. It cannot undo a request already submitted. Reset clears only this chat's history and model/level choices. Model and thinking cards control the current chat (shared in groups). Checking thinking may start a Pi tab, not an inference request. Only levels supported by the active model are offered. Select one or send e.g. `/thinking high`; the result is read back from Pi. No private reasoning is shown. Changing models can change the effective level; switching back does not restore a separate per-model choice.

Try `/demo help` → `/demo example` for a copyable definition and the actual [provider](src/demo.ts). A second command can reference `example.pick` directly. To customize it, copy the provider into a trusted Pi extension, change the action name in both places and reload Pi. Do not register a second handler for the same action. The demo uses the same selection and confirmation interface as any extension.

### Custom commands

Merge e.g. `"status": {"argv":["git","status","--short"],"description":"Changes","subcommands":{"branch":{"argv":["git","branch","--show-current"]}}}` into `commands` in `.pi/lark/config.json`. Use `/status`, `/status branch` or `/status help`. Extra arguments do not run the default. Configuration reloads automatically. No chat text is appended to argv.

`access` restricts actions **after** bot authorization. The default, `"authorized"`, includes the admin, individually authorized users and members acting in an authorized group. Group messages must still mention the bot. Use `"admin"` for the actual administrator only. A subcommand inherits the root role unless it sets either value explicitly. For example, add `"access":"admin"` to just `branch` above, or restrict the root and explicitly allow `"access":"authorized"` on `branch`. Both help views show only usable entries. Restrict or remove every alternate entry for the same operation, including bundled names. This controls chat commands, not access to the host through Pi.

`ownerId` additionally restricts an action to that authorized user's DM. `account` requires `ownerId` at the same level. A root binding applies to the entire tree and cannot be replaced by a child. Bind only the child for a shared query with an owner-only operation. An admin does not stand in for the owner.

Instead of `argv`, any action may name a local extension via `"action":"project.pick"`. No model is used. A trusted provider subscribes to `pi:command:v1`, synchronously calls `offer` for its name and returns text:

```ts
pi.events.on("pi:command:v1", ({ name, offer }) => {
  if (name !== "project.pick") return;
  offer(async ({ select, confirm, check, signal, account }) => {
    const items = ["Alpha", "Beta"];
    const i = await select("Pick one", items); // zero-based
    await confirm("Confirm choice", items[i]);
    await check(); // revalidate access and config before acting
    return "Selected: " + items[i];
  });
});
```

A chat model can only invoke an extension action when its provider opts in with `offer(handler, { model: true })`. A trusted worker extension calls `current().command(name, input?, signal?)` through [session entry](https://github.com/norepfy/pi-buff#session-entry). Admitted users and groups can use enabled tools regardless of slash commands, their names or access rules. The controller rechecks session access. For tools requiring proof of ownership, a top-level `accountBindings` entry keyed by action supplies `flow.account` only in the bound owner’s DM; see [setup](SETUP.md#自定义命令). The handler must validate `input` (optional string, up to 128 characters) and use `await check()` before effects. After committing a change without a confirmation, call `flow.committed()` so a stop cannot hide an already committed outcome. Revocation still withholds the result. `await flow.model()` returns the chat's model reference when available. No shell arguments or session actions are exposed.

**Interactive cards.** The model can ask the sender for confirmation with `lark_card({title, details?})` or add `choices` for a single selection. This only returns feedback to the model. It does not run another action or issue an approval token. The model decides whether to ask and what to do next. Explicit commands can use `select` and `confirm` without a model.

Exactly one matching provider must respond. Providers must validate account bindings, honor cancellation and stop on any rejected interaction. Only the sender can use a selection or confirmation in the original chat, once within two minutes. Installed extensions run as trusted local code; this is not a sandbox. See [authorization examples, custom commands, and troubleshooting](SETUP.md#授权与推送).

## Workspace, files & safety details

<details>
<summary>Workspace access, files, and progress forwarding</summary>

- **Optional integrations:** Authorized DMs and groups provide the [`pi:session-entry` event](https://github.com/norepfy/pi-buff/blob/main/README.md#session-entry) to trusted extensions. With `pi-peer`, you can list online peers, message them and follow up without approval cards. Setting or changing the current session’s peer name takes effect without a confirmation card. Peer messages reach the Pi session and are not automatically forwarded to chat.
- **Sessions & tabs:** Each DM user and each group gets its own Pi session and `herdr` tab. Authorized members in the same group share context while Pi distinguishes who spoke.
- **Workspace CLI & identity:** The official `lark-cli` downloads via npm on first use without touching local CLI logins. Bot identity is the default and the only option in groups. Personal identity is never enabled implicitly: requests for personal data—including default/primary `calendar +agenda`—must pass explicit `userScopes` in an authorized DM (omitting `userScopes` returns an actionable request without starting OAuth, reusing cached grants, or falling back to the bot calendar; shared calendars with an explicit `--calendar-id` still use bot identity). When explicit `userScopes` are provided in an authorized DM, the bot sends an official link to your DM—approve on your phone with the same account while Pi stays online. Use the configured interrupt (default `/stop`) to cancel, or ask again after expiry or denial. App permissions may need admin approval and publication; share resources with the acting identity.
- **Personal token lifetime:** Only approve your own requests and never forward the link. Matching requests reuse valid in-memory tokens. Restart, access removal, or `/new` clears them without revoking consent on Lark. Results may enter local chat history.
- **Workspace changes:** Pi decides when to ask you. Deleting a Drive file, a folder and its contents, or a calendar event can take effect without a card. The extension passes the supplied arguments to `lark-cli` once. If the CLI requires `--yes`, Pi receives that requirement; the extension never adds the flag or retries on its own. Group cards are visible to the group—use DMs for sensitive tasks.
- **Downloads:** Relative downloads stay under `.pi/lark/downloads/` in the project. Ask Pi to send them back and remove them when no longer needed.
- **Incoming media & voice:** Rich links, videos, readable card text, and merged forwards (up to 100 messages and 10 attachments) are supported; reply to a message with your request (still `@mention` in groups). Voice notes arrive as audio attachments without automatic transcription.
- **Progress & streaming:** Updates explicitly marked `commentary` stay as separate messages without being overwritten. Text streams in place. Tool status and progress receipts stay out of the final answer. Model thinking and raw tool outputs are not forwarded. A successful silent turn adds no placeholder. If a progress card was already opened, Pi never auto-recalls it just to clean up; it finishes that card cleanly in place instead. Errors and stops are reported separately. Normal text answers are automatic; during those turns `lark_send` accepts only an image or file for the originating chat (both `oc_…` and equivalent `ou_…` in DMs). If Peer or local input overlaps a chat request, Pi still steers normally. Automatic forwarding and sender privileges are off for the rest of that run. The model is told to send any outstanding chat-safe answer once via `lark_send` to the original chat. A local answer alone does not reach the chat. Ordinary chat replies resume on the next independent request. After upgrading, run `/lark link` with the same bot to grant `cardkit:card:write`; without it, replies fall back to ordinary cards with a local notice on first denial.
- **Outbound (`lark_send`):** Replaces both `lark_push` and `lark_reply`. There are no aliases, no single push target, no outbound allowlist, and no `/lark push` command. Call `lark_send({ to, text?, path?, name?, as? })` with an explicit `oc_…` group `chat_id` or `ou_…` user `open_id`. Images (≤10 MB) and files (≤30 MB) are sent before text (up to 64,000 UTF-8 bytes, split across cards automatically). Local conversations are not mirrored. During a direct Lark turn, plain text replies to the originating chat are automatic and duplicate text to that same chat is rejected; images/files to that chat and messages to other explicit `oc_…`/`ou_…` destinations are allowed. `/stop` acts like native Esc and does not cancel pending timers or suppress subsequent valid reports. After `/new` or revocation, old bound-conversation reports are permanently fenced even after regrant. If delivery is uncertain, verify in chat before retrying.
- **Migration from `lark_push` / `lark_reply`:** Replace `lark_push({ text })` with `lark_send({ to: "oc_…", text })` (or `"ou_…"`). Replace `lark_reply({ text, path, name })` with `lark_send({ to: "<origin oc_… or ou_…>", text, path, name })`. Any legacy `pushTarget` field in `.pi/lark/config.json` is ignored and stripped on save; it never silently selects a destination.

</details>

## Limits & disabling

- Do not listen with the same app from multiple machines or projects at the same time.
- Only version 2 of `.pi/lark/config.json` is supported. If the version is rejected, move the file to a private backup, run `/lark link`, then configure access again. No grants are imported from other files.
- Credentials and chat transcripts are stored in plaintext under `.pi/lark/` in the project—do not share or commit them.
- To disable, turn off the extension in `pi config` and run `/reload` (or exit) in every open Pi session for that project.
