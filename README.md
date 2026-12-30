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

- **DM:** “What meetings do I have tomorrow?” — primary calendar lookups use your personal identity, not the bot’s calendar.
- **DM or group:** Ask the bot to summarize a shared document, send images or files, or reply to an attachment with instructions.
- **Queued messages:** If the bot receives the recall event before the message reaches the Pi session, only that message is skipped. To interrupt work already in progress, use the configured stop command (default `/stop`). Neither action undoes completed work.
- **Later replies:** “When the tests finish, send the results and report here.” Pi can use `lark_reply` after the turn ends to send text, a file, or both to this DM or group. No project push target is needed. Background events are not automatically forwarded.
- **Bot settings (admin only):** Ask “Where do project notifications go?” or “How do I manage bot access?” in plain text, including threads and replies to plain-text messages. To manage settings after a bot card, send a new text message instead of replying to the card. Quoted text provides neither instructions nor targets. Rich posts, forwards and attachments cannot change settings. You can combine checks and changes, e.g. “Check the target, stop pushes here if it’s this group, then check again.” Each operation is checked separately. A later failure does not undo earlier changes.
- **Grant or revoke access:** An admin can say “@bot let @Alice use you” or “Revoke @Alice’s access”. **Changes take effect immediately, without a card.** Pi selects the requested targets. Use actual mentions or complete open_ids in this message. To clarify “the second person”, Pi can also use verified mentions from your previous 16 admin inputs in this live chat, for up to 30 minutes. If unclear, Pi asks. An expired reference needs a fresh mention. Check the list before sending. For a batch, select each mention in the client or list complete user open_ids separately. Group access applies only in that group and survives removal of an individual grant.
- **Change the push target:** Say “Send future notifications to this group”. An explicit admin request makes this chat the project's only push target immediately, replacing any previous target. No confirmation card. Pi asks for clarification only when the destination or scope is unclear. Discussion, quotations and one-off messages do not change the target.
- **Stopping pushes:** “Stop pushing here” leaves a destination elsewhere alone. To remove the project's only destination from any chat, ask “Clear the project push target”. Both operations take effect without a second confirmation.
- **Recurring reports:** `/new` does not inherit old replies or stop tasks running in other sessions. Local Pi sessions expose `lark_push` only inside `herdr`, including sessions that do not own the listener. For ongoing reports, verify the project's single push destination and explicitly ask the session running the task to use `lark_push`. Changing the destination affects the whole project. Never redirect private replies there automatically. Disabling pushes does not stop the scheduled task.

Always `@mention` the current bot in groups—even for admins and after group-wide authorization.

## Commands & status

| Where | Command | What it does |
| --- | --- | --- |
| Chat | `/help` | Show built-ins and custom commands for this sender and chat |
| Chat | `/new` | Reset conversation history (only when sent alone, with no arguments, quotes, or attachments) |
| Chat | `/stop` | Interrupt the current task or cancel a pending OAuth wait |
| Chat | `/model` | View or switch models |
| Chat | `/thinking` | Check this chat's effective level and select a supported level |
| Chat | `/demo` | Choose and confirm a sample drink, or cancel. No order, charge or configuration change. |
| Local | `/lark` | Check connection status |
| Local | `/lark push` | Inspect the project's single proactive push target |

### Customize the chat menu

Only `/help` is reserved. Missing `defaults` enables `["new","stop","model","thinking","demo"]`; set it to `[]` to remove all five. Keep only the names you want. Add a name back to restore it. An explicit command takes precedence over a bundled name regardless of case. To keep a default disabled after deleting an override, omit its name from the list. Reloads and relinking keep this list. A leading slash word such as `/tmp` is treated as a command even with arguments. Unknown names show help instead of invoking a model. Put prose first when discussing a path.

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

- **Optional integrations:** Authorized DMs and groups provide the [`pi:session-entry` event](https://github.com/norepfy/pi-buff/blob/main/README.md#session-entry) to trusted extensions. With `pi-peer`, you can list online peers, message them and follow up without approval cards. The same sender can revise or cancel an unsent peer return and arrange a follow-up for a scheduled job. Setting or changing the current session’s peer name takes effect without a confirmation card. Direct reports can follow a first answer. Each checks the original sender’s access again; stopping or revoking access closes the route. Group replies are visible to everyone in the group. Long answers are split across messages. Unconfirmed deliveries are not retried automatically.
- **Sessions & tabs:** Each DM user and each group gets its own Pi session and `herdr` tab. Authorized members in the same group share context while Pi distinguishes who spoke.
- **Workspace CLI & identity:** The official `lark-cli` downloads via npm on first use without touching local CLI logins. Bot identity is the default and the only option in groups. For personal access, the bot sends an official link to your DM—approve on your phone with the same account while Pi stays online. Use the configured interrupt (default `/stop`) to cancel, or ask again after expiry or denial. App permissions may need admin approval and publication; share resources with the acting identity.
- **Personal token lifetime:** Only approve your own requests and never forward the link. Matching requests reuse valid in-memory tokens. Restart, access removal, or `/new` clears them without revoking consent on Lark. Results may enter local chat history.
- **Workspace changes:** Pi decides when to ask you. Deleting a Drive file, a folder and its contents, or a calendar event can take effect without a card. The extension passes the supplied arguments to `lark-cli` once. If the CLI requires `--yes`, Pi receives that requirement; the extension never adds the flag or retries on its own. Group cards are visible to the group—use DMs for sensitive tasks.
- **Downloads:** Relative downloads stay under `.pi/lark/downloads/` in the project. Ask Pi to send them back and remove them when no longer needed.
- **Incoming media & voice:** Rich links, videos, readable card text, and merged forwards (up to 100 messages and 10 attachments) are supported; reply to a message with your request (still `@mention` in groups). Voice notes arrive as audio attachments without automatic transcription.
- **Progress & streaming:** Updates explicitly marked `commentary` stay as separate messages without being overwritten. Text streams in place. Tool status and progress receipts stay out of the final answer. Model thinking and raw tool outputs are not forwarded. A successful silent turn adds no placeholder. Pi recalls a visible progress card if possible, otherwise it tries to finish that card in place. Errors and stops are reported separately. Normal text answers are automatic; during those turns `lark_reply` accepts only a file. Extension context injected at Lark startup before the first assistant message (including simultaneous custom steering) belongs to that request and may influence the reply. After upgrading, run `/lark link` with the same bot to grant `cardkit:card:write`; without it, replies fall back to ordinary cards with a local notice on first denial.
- **Reply limits:** `lark_reply` replaces `lark_send_file`. Files (up to 30 MB) go first, then text (up to 12,000 UTF-8 bytes). Local conversations are not mirrored. When you explicitly request a send, `lark_reply` sends to the chat bound to this tab without a local confirmation prompt. After a stop, session change, or revocation, proactive replies require a new authorized chat prompt. If delivery is uncertain, verify it instead of resending or falling back to `lark_push`.
- **Push limits:** Each project has one proactive push target; changing it does not reroute normal replies. Proactive pushes are capped at 64,000 UTF-8 bytes per send, split by size and Markdown table count into at most four cards, with a warning if truncated.

</details>

## Limits & disabling

- Do not listen with the same app from multiple machines or projects at the same time.
- Only version 2 of `.pi/lark/config.json` is supported. If the version is rejected, move the file to a private backup, run `/lark link`, then configure access and the push target again. No grants are imported from other files.
- Credentials and chat transcripts are stored in plaintext under `.pi/lark/` in the project—do not share or commit them.
- To disable, turn off the extension in `pi config` and run `/reload` (or exit) in every open Pi session for that project.
