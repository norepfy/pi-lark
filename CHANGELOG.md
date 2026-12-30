## [0.12.0]

- Recalling a queued message in Feishu or Lark prevents delivery to Pi. Other messages keep their place. For an existing bot, check that it subscribes to `im.message.recalled_v1` in the developer console.
- Workspace actions no longer force a confirmation card. The model can still ask, and platform permissions and CLI requirements still apply.

## [0.11.0]

- Models can ask the sender for a choice or confirmation with an optional card. Custom commands can also interact without a model. Command access does not govern model tools.
- Session authorization rechecks access without prompting. Update companion extensions using the session entry together.

## [0.8.0]

- Bot management uses model-selected operations instead of fixed phrases. Ask in your own words for help, the current push target, access or push changes; changes still require confirmation on a card.
- Project-wide push disabling is separate from stopping pushes to the current chat.
- Interface messages are in English. Reconnect and setup prompts default to Cancel, and setup and locking races are handled safely.

## [0.7.0]

- `lark_reply` 取代 `lark_send_file`：向当前私聊或群聊发送文件，也可在回合结束后主动发送文字和附件。正常对话仍自动回复，不使用全局推送目标。

## [0.6.0]

- Compatible extensions can deliver a single delayed result to the originating admin DM without a push target, sharing local prompts, or restoring sender permissions.

## [0.4.1]

- 语音消息直接作为音频附件交给 Pi，不再读取 `PI_LARK_TRANSCRIBE` 或调用外部转写程序。

## [0.4.0]

- 将飞书确认卡片扩展到官方 CLI 要求确认的高风险写入、日历事件删除和已核实的云盘文件夹删除。
- 支持语音消息、视频、富文本链接、合并转发与卡片正文。语音自动转写需要管理员显式配置，默认不外发音频。

## [0.3.0]

- 可在飞书卡片核对并确认删除单个云盘文件。仅发起人可确认，有效期 2 分钟；取消、超时或中断不会启动删除。

## [0.2.0]

- 飞书聊天可按需调用官方 lark-cli 操作工作区，复用已绑定机器人，无需本机手动安装或配置 CLI。
- 私聊支持手机点击官方链接授权，核对账号后自动继续。群聊仅用机器人身份，不借用本机个人登录。
