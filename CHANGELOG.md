# 0.9.1-team.1

- Merge upstream 0.9.1: keep side sessions out of automatic archival and surface aggregate listener failures. Build with the split SDK while retaining the host-only controller path, >=0.2.2-rc.5 runtime floor, peer messages and tracked handoffs.

# 0.9.1

- **适配 DSH `0.2.3-alpha.4`（构建基线抬到 `0.2.3-alpha.4`，运行时下限仍是 `>=0.1.7-0`）。**
  这一版日志里点名的四处破坏/变更都逐条核过，能在旧宿主上继续工作的就做特性探测或放宽类型，
  **不抬下限**（`0.1.7-0` 起的 harness 仍可安装）。

- **`dsh-session` 拆包 + `Session.create` 移除（测试侧修复）。** `0.2.3-alpha.4` 把 `dsh-session` 拆成
  库 + `@deepseek-ai/dsh-session-store`（提供 `ctx.sessions`）与 `@deepseek-ai/dsh-session-data`
  （数据层），并移除 `Session.create` / `SessionStore.create` / `SessionStore.fork`（改为
  `ctx.sessionData.create` → `Session.fromData`；见官方
  `docs/upgrade-guide/v0.2.3-alpha.3/session-construction-data`）。本插件 `src/` 只从 `dsh-session`
  取**类型**（`Session` / `SessionEvent` / `SessionId`），运行时走 `agents.create()` / `agent.followup()`，
  所以**源码不受影响**；唯一用到 `Session.create` 的是 V3→V4 迁移回归 `scripts/test-v4.mjs`，已改成新
  三层构造：`checkSessionLog`（校验并冻结日志）→ `ArraySessionData`（可写数据）→
  `Session.fromData(data, { mode: 'restore' })`（恢复语义，仍会补 `session/end-seed` 生命周期标记，
  断言逐条保持：`maxSeq` 6→7、`foldMessages` 末段 seq 5、`openTurn=false`）。为此新增两个**仅构建/测试用**
  的 devDependency：`@deepseek-ai/dsh-session-data`、`@deepseek-ai/dsh-session-store`（不进 peer，
  不改变运行时承诺；`@deepseek-ai/dsh-session` 仍是唯一相关的 peer）。

- **`SessionOrigin` 从 `'subagent'` 扩成 `'subagent' | 'side'`（侧边会话）。** `session_bridge_find`
  的结果类型 `BridgeFindItem.origin` 与交接清单 `BridgeDescendantInfo.origin` 原先钉死 `'subagent'`，
  新宿主上直接类型检查失败（实测 `pnpm typecheck` / `pnpm check:compat` 报 TS2345）。现改为
  `'subagent' | 'side' | (string & {})`：已知值仍有补全，上游再新增来源时也能原样透传（live 与持久化
  两条路径都覆盖）。同时**自动归档把 `'side'` 与 `'subagent'` 一并跳过**——侧边会话是从主会话派生的
  实验特性，不是主会话，自动归档不该替用户把它从会话面板里藏掉；报告新增 `skipped.side` 计数键。
  回归：新增 `scripts/test-tools-find.mjs`（3 例：live 路径保留 `'side'`/`'subagent'`、离线路径保留
  `'side'` 与未知未来来源、`liveOnly` 只裁持久化半）；`scripts/test-auto-archive.mjs` 增加 `'side'` 跳过断言。

- **Cordis `ctx.emit()` 改为“跑完全部监听器再抛 `AggregateError`”。** 宿主的 `session/created` /
  `session/disposed` 都经 emit 派发，于是 `agents.create()`、`workspaceRegistry.archiveSession()` 失败时
  抛出的可能是一个 message 只有 `one or more listeners of event "session/created" failed` 的聚合错误，
  真正原因藏在 `.errors` 里。新增 `src/errors.ts` 的 `describeError()`：递归展开 `AggregateError`、去重后
  用 `; ` 连接，空 `.errors` 退回自身 message；非聚合错误**文案完全不变**（旧宿主行为不变）。已接入
  create/resume/read/archive/unarchive、自动归档报告、监控循环转移、模型选择安装失败等用户可见路径。
  回归：`scripts/test-bridge-core.mjs` 增加嵌套聚合错误用例。

- **构建基线与运行中的 harness 对齐。** devDependency `cordis` → `@deepseek-ai/cordis@4.2.0-alpha.3`、
  `@deepseek-ai/schemastery` → `3.20.0-alpha.3`（原先 4.0.6-alpha.2 / 3.18.6-alpha.2 是上一版 harness 的
  组合）。`pnpm check:compat` 的 provenance 现在两条都「matches the installed harness」（cordis 不再报
  drift 提示）。peer 声明不变（`cordis: ^4.0.0-rc.x`、`schemastery: ^3.18.4`）。
  按 CI 的真实策略（`--frozen-lockfile --config.minimumReleaseAge=1440`）本地复现后，
  `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 补 8 项：cordis 线的
  `cordis-plugin-group/include/loader@1.2.0-alpha.3`、`cosmokit@1.10.0-alpha.3`（钉版本 + `||`），
  以及 DSH 的 `dsh-error`、`dsh-native-command`、`dsh-session-data`、`dsh-session-store`（只写包名）。

- **顺带核对但无需改动**：工具定义新增的可选 `environment` 声明（未使用，非破坏性）；客户端
  React 模块加载方式调整（本插件仍只 `require('react')`）；目录选择器/用户操作扩展槽（未使用）；
  四个客户端投放面 `ctx.contextMenus`、`contextMenu.icon`、`sidebar.session.row.trailing`、
  `settings.section(.icon)` 在 `0.2.3-alpha.4` 的 client bundle 里实测仍存在；
  `session/created` 公告完成前会话只读（桥只走 `agents.create()` / `agent.followup()`，不受影响）。

- **验证**：`pnpm typecheck` / `pnpm check:compat` / `pnpm test` / `pnpm build` / `pnpm smoke` 全绿；
  另在干净目录复现了 CI 的 `pnpm install --frozen-lockfile`（含 24h 供应链策略）+ `pnpm build` +
  `pnpm test`（`scripts/build.sh` 的 junction 会掩盖 TS2742，必须用干净安装验）；
  用运行中 harness 的 `evaluatePluginCompatibility` 求值本 manifest：`0.2.3-alpha.4` **ACCEPTED**；
  发布前复验时运行中的 harness 已升到 `0.3.0-rc.1`，同一 manifest 同样 **ACCEPTED**，且
  `pnpm check:compat` 对 `0.3.0-rc.1` 的类型检查也通过（内联版本仍为 0.2.3-alpha.4，属允许的 drift）。

# 0.9.0-team.11

- Send plain text to a live, unarchived peer with `session_bridge_send({sessionId, message})`. The bridge preserves sender attribution, delivery placement and durable no-replay reservations without turning messages into assignments. Tracked operations remain explicit.

# 0.9.0-team.10

- Separate workspace grouping from the working directory. An explicit group can use directories belonging to other registered projects, including worktrees. Only passing a directory still infers its group.
- `sourceSeq` is optional for all coordination, including requests and guarded sends. References trace existing work, not authorization. Strict target cursors, delivery identities and no-replay behavior remain in force.

# 0.9.0-team.9

- **`session_bridge_send` explains and checks the conditional `sourceSeq` requirement before sending.** Requests and strict handoffs cite committed native input from the sender session; guarded continuations cite input from the receiving session. Missing, invalid or foreign sources return `native_work_input_required` with `dispatched: false` and separate recovery guidance. Ordinary handoff citations are still optional. A dispatched or uncertain operation must not be replayed.

# 0.9.0-team.8

- **`session_bridge_create` rejects a `workspaceId` and `cwd` that belong to different registered workspaces** before creating a session or dispatching its first task. Both forms use the same registered root, deepest enclosing workspace, and linked-worktree ownership resolution. An unowned task copy can still be explicitly grouped.

# 0.9.0-team.7

- **`session_bridge_send` declares explicit `maxLength` bounds and returns distinct over-length refusal reasons.** `nextAction` (`1600`), `evidence` (`1200`), `sessionId` / `sourceSessionId` / `messageId` (`256`), `workKey` (`200`), and `coordinationId` (`64`) now declare `maxLength` in the registered JSON Schema and parameter descriptions while preserving the full typed TypeScript signature in PTC `tools:sdk` assemblies. Over-length arguments return `dispatched: false` with `<field>_too_long` plus `{ field, maxLength, actualLength }` (rendered as `<field> length <actual> exceeds maxLength <max>`) before any storage reservation or dispatch, while missing required fields, self-send refusals, and idempotent no-replay behavior remain unchanged.

# 0.9.0-team.6

- **`session_bridge_send` now describes what it actually does.** The tool description said every recipient must be a live owner and told the model never to resume or unarchive one. In fact an ordinary handoff restores an existing offline recipient and unarchives an archived one before delivering. The description now says so. It also states that requests, answers, release notifications, continuations and strict sends reach only a live, unarchived owner. This wording was in the old team patch (`session-bridge-sender-patch`) and was lost when the fork replaced it. Text only; delivery behaviour is unchanged.
- **Unknown outcomes say "Do not resend" again.** When preparing the recipient (restore or unarchive) has an unknown result, or the delivery receipt could not be stored, the output prints an explicit do-not-resend line again. A delivered handoff that had to unarchive its recipient says so as well. These lines were lost in the same migration.
- `dsh.plugin.json` now lists `session_bridge_rename` under `contributes.tools`. The tool was already registered and covered by the smoke check; only the manifest list was missing it.
- README: unloading or reloading the plugin does not stop sessions created by `session_bridge_create`. They are created through the Host's native Session Controller, not under the plugin. Unloading stops only the plugin's own background work (monitor watchdogs, auto-archive schedule, answer-retry sweep).

# 0.9.0-team.5

- **An answer that could not be delivered is no longer treated as already sent.** Before, a coordination `answer` refused at dispatch time was still stored as the recorded decision, and every later call returned `already_recorded_do_not_send_again` from that stored receipt. The requester therefore never received the decision, and nothing in the record said it was undelivered.
  Now a receipt that proves nothing was sent (`dispatched: false`) is retryable, not final. The stored decision is re-attempted on the next call and by a background sweep while its author session is live, so it arrives without anyone remembering to retry. The retry reuses the same `messageId`, so native inbox de-duplication keeps it at-most-once. Outcomes that are dispatched or unknown are still never replayed.
- **A paused Goal no longer blocks delivery to that session.** A paused or loosely-armed Goal pauses the recipient's own automatic continuation; it does not make the agent unable to receive input. Answers and release notifications were refused with `target_paused`, which hid the decision behind a state the sender could not change. The pause is now left to the native input owner, as the ordinary handoff path already did. Archived, cancelled and unavailable targets are still refused. Receipts already stored with `target_paused` are healed by the retry instead of staying permanently lost.
- Fix a version mismatch that made the release check fail on its own: `dsh.plugin.json` still declared `0.9.0-team.3` after `package.json` moved to `0.9.0-team.4`.

# 0.9.0-team.4

- Act on handoffs without a courtesy receipt (commit `bf79a17`).

# 0.9.0-team.3

- **`session_bridge_create` no longer falls back to default model settings.** Before, leaving out `reasoningEffort` let the Host apply the model catalog's default effort. A new session could start at a low effort nobody had chosen, and that effort stayed with the session when it switched models. Now the creator must pass `provider` and `model`. `reasoningEffort` is also required for any model that offers efforts, and must be left out for a model that does not. The plugin checks the choice with the Host's own call-config resolution before anything is created. A missing, unsupported or silently defaulted choice is refused, with no session, registry record or first task left behind. After creation, the selection is read back and must match exactly.
- The loop-transfer successor continues the same task, so it gets the looping session's current route explicitly. If that route cannot be read, the transfer fails and the original monitor stays in place.
- The preset and Team mode still use the new-session defaults when left out.

# 0.9.0-team.2

- Fix `coordination_storage_unavailable` after upgrading with existing handoffs. The native v1 record schema now accepts the original citation-only and source-less handoff shapes without rewriting receipt identities. Requests and guarded continuations still require committed native input; unknown sends are not replayed.
- Handoffs share the active storage owner's one opening operation and cannot send through an owner that has closed. Native opening errors have a separate diagnostic code. The tool exposes the original session citation expected by Router handoffs; that citation does not grant authority.
- New ordinary handoffs can resolve an exact existing offline recipient, whether or not it was archived. A delivery ID already reserved for that recipient is not reusable under another work key, even after the inbox has consumed the original.

# Unreleased

- **Raise the DSH floor to `>=0.2.2-rc.1` and follow the native session lifecycle owner.**
  DSH 0.2.2-rc.1 removed the plain `agents.create` / `agents.resume` restore path this
  plugin used: sessions must be created and restored through the native Session
  Controller, which also owns model selection (`agent.model.current` / `.select`)
  and preset composition. Creating through `agents.create` additionally tied every
  new ordinary session to this plugin's own fiber, so unloading or reloading the
  plugin could stop sessions it did not really own.

  Create and resume now go through that one owner (new `src/session-lifecycle.js`);
  the inherited route and preset come from the native model owner instead of a
  request-header copy, and `sessionController` + `llm` are declared in the plugin's
  `inject` list. Every native capability is checked up front and fails with a clear
  message; there is no raw-restore fallback, because a silent fallback would publish
  an agent whose model route is unset.

  Because the new code cannot run on a harness without that owner, the runtime floor
  moves to `>=0.2.2-rc.1` in every place it is declared: the eight
  `@deepseek-ai/dsh*` peers, `engines.dsh` in `package.json` and in the legacy
  `dsh.plugin.json`, and the twelve dev ranges. Harnesses older than `0.2.2-rc.1` are
  no longer supported and are refused at install time with `incompatible-version`;
  that refusal is the intended behaviour, not a regression. The
  `installModelSelection` arity fallback is deleted together with its only caller:
  the controller owns selection now, so probing an obsolete installer would only mask
  a missing owner.
# 0.9.0

- **修复 `session_bridge_segments` 的 `limit` 不生效（用户反馈）。** 处理函数算了 `limit` 却没有使用它：
  `segmentsSince()` 的结果整份返回，长会话（一百多段）一次调用把全部段落塞进上下文（可达几万 token）；
  且 `nextCursorSeq` 取的是全量最后一段，`sinceSeq` 分页实际上翻不动。现在按"游标向后翻页"的语义取