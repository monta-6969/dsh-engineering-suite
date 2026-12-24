# 工程自动化收尾施工与真实桌面复核（2026-12-21）

> 本文是截至 **2026-12-21 01:03 本机时间** 的最新权威状态；`REAL-RUN-2026-12-20-session-e9da.md`、`ENGINEERING-DISPATCH.md` 中的旧“未注入 / 51 项 / 50 项 / 仅离线”段落属施工过程快照，以本文为准。  
> 口径：只写实际观察到的 trace、测试输出与文件状态；未做的真实验证单独列在 §5，不混入“通过”。

## 0. 结论摘要

| 项 | 当前结果 | 证据等级 |
|---|---|---|
| 桌面真实会话装配 | **已实测进入新代码**：00:46:22 重新加载后，两个已存在工程主控会话的 `agent-injected` 均显示 `sectionChars=474`、可见工具 9 个，含直读 `read`，**不含 `cua_run_code`**；`roleToolRoot.installed=true`、`roleToolGuard.installed=true` | 真实桌面宿主 trace |
| 主控多余工具泄漏 | **已定位并修复**：DSH CUA 提供者把 `cua_run_code` 注册进 Agent 自身作用域层，绕过 `tools.restrict`；现由角色工具根 + 共同允许集守卫拦截，并在预设切走/插件卸载时撤销 | 真实桌面 trace + 17 项离线 hardening |
| 主控直读文件 | 主控继承白名单新增 **仅 `read`**（无 `glob/grep/edit/write/pwsh`）；prompt 由 425/474 字符生成规则明确写着可直接 `read`，其他执行仍派单 | 真实桌面 trace（`directTools:["read"]`）+ 离线测试 |
| 真实模型新一轮调用 | **重启后尚未在桌面工程主控里发出新的真实模型消息**。00:40 的旧会话曾用 `cua_run_code` 读文件，那是修复前行为；修复前测试会话“问候”已删除。用户于 00:56:31、01:00:07 两次重启 DSH 后，trace 仅见 `state-loaded`/prefetch，尚无新 `agent-injected` 或模型输出 | 未验证（需新开/继续工程主控会话发一条消息） |
| 真实卸载清扫 | **00:56:28 实测**：两个已接管主控会话 `agent-uninjected`，`reason=agent-disposed`，`disposed=[tool:record_intent, tool:dispatch, restrict, section, tool-guard, tool-root]`，`errors=[]`；随后 00:56:38 `state-loaded loaded=false`、prefetch 40。插件级热重载（旧实例 dispose→新实例 apply）仍待再测 | 真实桌面 trace |
| 多模态引用保序 | `refs.js` 保序输出；新增 `refs-multimodal.test.mjs` **9/9** | 离线测试 |
| 状态存储 v2 + journal | 能力库/值表共享、订单增量 journal、压缩、fail-closed、旧 v1 兼容；新增 `state-journal.test.mjs` **12/12** | 离线测试 + 旧测试回放 |
| A 套件全量离线测试 | `node --test "test/*.test.mjs"` → **77 tests / 77 pass / 0 fail** | 本轮实际执行 |
| B Codex 适配器离线测试 | `node --test "test/*.test.mjs"` → **41 tests / 41 pass / 0 fail** | 本轮实际执行 |
| Codex 桌面接入 | bundle 已落盘 desktop；用户 00:56:31、01:00:07 两次重启后 **bundle 已进入加载态**：`list_bundles` 中 `dsh-bundle-codex enabled=true, installed=true`，live loader 出现 `include:llm-codex-local`，DSH 宿主进程拉起 `codex.exe app-server --listen stdio://` 子进程（01:00:09 创建）。但只读 `model/list` 仅 `gpt-6.3-astra`、`gpt-6.2-sol`，**无 `gpt-6-luna`**；`allowedModels` 仍只有原 3 条、未改默认模型、**未调用真实 Codex 模型** | 真实重启/加载观察 + 只读握手 + 离线测试 |

## 1. 真实桌面会话：失败证据 → 根因 → 修复后证据

### 1.1 修复前（真实失败）

- 00:33:01 新建工程主控（session `a00b1381…`），trace `agent-injected`：`sectionChars=425`，`allowedInherited` 六个协作工具，`ownTools=[dispatch,record_intent]`，但 **`visibleAfter` 9 个，包含 `cua_run_code`**。
- 用户指出“仍然注入了多余内容”；随后在“问候”会话中，主控确实调用了 `cua_run_code` 读取工作区目录/文件（用户提供的截图与 trace 的可见工具一致）。
- 根因（读 DSH 0.3.0-rc.4 安装内源码 `dsh-cua/lib/index.js`）：CUA 在 `createScope(agent.ctx, agent)` 中把 `cua_run_code` 的 PTC 注册表 `include` 到该 Agent 自己的作用域层；`tools.restrict` 的白名单只约束继承层，**不约束本作用域自身注册/包含**，所以单靠 `restrict({allow})` 无法遮住它。

### 1.2 修复（源码 `src/modules/dispatch/index.js`，84,304 B @00:42:44）

1. **角色工具根**：在工程 Agent 作用域调用 `tools.setRoot(createRoleToolRoot(roleAllowed))`。根是 `NativeToolRegistry` 包装，只投影「本角色实时允许集」；该集合 = 解析后的继承白名单 + 本插件自有工具；SW 按需工具激活时同步加入。它过滤 `get/getAll`，所以 `cua_run_code` 不进入工具 schema、不能被声明、直接调用按未知工具拒绝。
2. **单调守卫兜底**：对同一实时 `roleAllowed` 注册 `tools.guard`，任何不在允许集的调用（含根安装失败时的 `cua_run_code`）返回「工程角色边界」拒绝。标准/普通预设不安装；非本 Agent 调用不误伤。
3. **完整撤销**：根、守卫与段、restrict、dispatch、record_intent 一起进 `cleanup`，预设切走/角色变化时逆序释放；插件 `ctx.on('dispose')` 清扫全部接管会话，避免热重载遗留。
4. **补接已有会话**：插件 apply 末尾后台扫描仍存活的 Agent，对工程角色幂等注入（旧实例已撤销时）；trace 记录 `plugin-apply` 或失败原因。
5. **主控只读直读**：主控额外只授予 `read`（要求宿主当前可见），系统段追加直读说明；`dispatch` 描述改为“主控可直接用 read 只读文件……搜索、修改、执行和专用工具仍派给执行者”；`directTools:["read"]` 只在实际授予时写入 trace。**组长仍只保留协作面 + dispatch，不获得 read/执行工具**。
6. 未改 `ui-cua` 配置、未改标准/PTC/Chat 等其他预设的 CUA 行为；过滤只作用于工程插件接管的会话生命周期。

### 1.3 修复后真实桌面证据（trace `runtime/logs/desktop-dispatch-trace.jsonl`）

- 00:29:58 `install_bundle` 落盘 codex bundle 时，宿主配置观察器触发工程插件重合成；当时载入的是修复前代码，只出现 prefetch。
- **00:46:22** 经 `plugin_manager set_plugin` 重合成后，宿主实际执行了最新源码（`index.js` mtime 00:42:44 之后）：
  - `state-loaded`；`worker-tool-universe`（prefetch 40 工具）。
  - 会话 `session-e9da3c5b…`（**00:24 首次失败复核的旧真实会话**）与 `session-38315d2a…` 被 apply 补接为工程主控：
    - `agent-injected role=main … sectionChars=474`
    - `allowedInherited`（7）= `ask_user_question, interrupt_agent, list_agents, list_subagent_models, read, send_message, wait_agent`
    - `visibleAfter`（9）= `ask_user_question, dispatch, interrupt_agent, list_agents, list_subagent_models, read, record_intent, send_message, wait_agent`
    - `ownTools=[dispatch, record_intent]`；`directTools=["read"]`
    - `roleToolRoot={"installed":true,"error":null,"allowed":[…9 个…]}`；`roleToolGuard={"installed":true,"error":null}`；`restrictionError=null`
    - **`visibleAfter` 不含 `cua_run_code`**。
  - 旧测试会话 `session-a00b1381…` 的接管报 `agent-inject-failed … tool "dispatch" is already registered in this scope`：旧插件实例的遗留自有工具与新实例冲突；该会话是修复前创建的临时会话，随后由用户在删除确认弹窗确认删除（主窗口回到空白“新会话”）。新代码已加 `ctx.on('dispose')` 卸载清扫与幂等补接（离线生命周期测试覆盖）；**下一次真实插件热重载不再遗留仍需再次重载实测**。
- **00:56:28 真实销毁清扫**：用户于 00:56:31 关闭并重启 DSH。重启前 trace 记录两条主控会话 `agent-uninjected`（`agent-disposed`）：`disposed=[tool:record_intent, tool:dispatch, restrict, section, tool-guard, tool-root]`、`errors=[]`；随后 00:56:38 `state-loaded loaded=false reason=absent`、00:56:39 prefetch 40。证明新代码下角色根/守卫/段/restrict 随 Agent 销毁实际释放成功。
- **01:00:07 再次重启**：trace 在 01:00:10 `state-loaded loaded=false reason=absent`、01:00:11 prefetch 40；截至 01:03 尚未出现新的 `agent-injected` 或模型 turn。两次重启后 Codex bundle 均被宿主拉起（详见 §3）。trace 最终为 26 行、22,059 B @ 01:00:11。
- 当前 `plugin_manager list_plugins` 再查：`include:engineering-dispatch` 仍为 `enabled:true, fiberPhase:"active"`；桌面 profile `cordis.patch.yml` 为原来的 39,573 B（本轮曾由 `set_plugin enabled:false` 写入 `disabled: true` 覆写，返回 `application:"overridden"`；已精准移除该两行，mtime 00:46:53，未改其它配置/默认模型/allowedModels）。

> 说明：`set_plugin` 的 `application` 文案是 `overridden`，但 trace 显示 00:46:22 新代码确实装载并执行；后续以 live `list_plugins` 的 `active` 与 trace 为准，不把那句文案当“未加载”。本轮的自动重载行为暴露了旧版缺少 unload 撤销的缺口，现已补 `dispose` 清扫与补接。

### 1.4 真实模型行为的未闭环点（必须说明）

- 00:46:22 之后没有在桌面工程主控发过一条新的真实用户消息。因此「模型看到 9 个工具后是否用 `read`、不再走 `cua_run_code`、是否只读不乱写」尚**没有修复后的模型输出证据**。trace 证明工具面/守卫已就位；模型行为需下一次真实 turn 验收。
- 尝试用隔离 `dsh-c-integration headless` 做真实直读冒烟时，根会话实际走的是 headless 默认组合（非 `engineering`），虽真实模型成功用 `read` 读出临时文件内容（`final.text` 含 `read-direct-verified`，run 日志在 `%TEMP%\dsh-engineering-smoke\logs`），但**没有出现工程 `agent-injected`，故不计作本插件修复后的验收证据**，也未改 `dsh-c-integration`/desktop 既有 trace。该 smoke 仅留存为调试验证记录。

## 2. A 线其他施工内容

### 2.1 生命周期 / 角色 / 按需工具（`index.js` + `test/dispatch-hardening.test.mjs`，17 项）

- `agent-preset/selected` 同步补注（standard→engineering 首轮前切换）；预设切回普通时释放段、restrict、工具根、守卫、dispatch、record_intent；重复事件幂等；`agent/disposed` 清理。
- SW 按需工具：目录将 `sw/assembly`、`sw/assembly_inspect` 等标为「按需激活」；订单冻结 `onDemand`，执行者初始只拿静态能力工具 + catalog；`tools/change` 后逐个追加已激活组；计划外工具/核心工具不越权。主控与组长的执行工具不授予本人，只留派发菜单给下级。
- 浏览器能力识别：`cua_run_code` 不再被当作已登录浏览器；仅真实 browser/playwright/chrome/chromium/page/tab 工具命中；缺浏览器时「选型」不可派；当前桌面 `worker-tool-universe` 40 工具无真实浏览器工具，因此「选型」仍不可派，待接 3 个草稿标签仍为 `## 待接通`。
- 插件卸载清扫 + 重载补接（§1.2）。

### 2.2 多模态引用保序（`refs.js` + `test/refs-multimodal.test.mjs`，9 项）

- `readSessionSources` 为 user/agent-message/subagent-settled 保留原始有序 `blocks`（文本、图片、文件/附件）；`resolveRefs` 的 U#/R#（含 Rloc#、继承快照）带克隆 blocks；`refsToBlocks` 按原序逐块输出，不合并、不丢空串、不追加换行；无 blocks 旧 item 与 M#、F: 兼容；不修改入参/共享快照。
- 限制：订单注册时已冻结的 `promptBlocks` 不回溯重排；未知块类型跳过。

### 2.3 状态存储 v2 + journal（`state.js` + `test/state-journal.test.mjs`，12 项）

- 磁盘 v2：共享值表/能力库表，重型字段 `$dsh$node/$dsh$cap` 引用；正常 `mark*`/顶层字段修改追加 NDJSON journal（`stateFile + '.journal'`），不在每次变更重写整份；`max(5, floor(snapshotBytes/4096))` 条或 journal ≥1MB 时压缩；首单/v1/重型直接改字段回退全量 v2。
- 内存 API 不变：`getOrder/listOrders` 返回完整可变订单；同能力库多单共享同一冻结快照按内容去重。
- fail-closed：主快照或 journal 损坏/读取失败 → 只读保护、拒绝覆盖；`registerOrder` 写盘失败回滚内存并抛 `STATE_PERSIST_FAILED`；旧 v1 兼容升级；旧 epoch journal 忽略；纯内存模式保留。
- 限制：外部若绕过 `loadState()` 直接读 `stateFile`，需合并 journal 并解码表；同步 append 无 fsync/多进程锁（单写者假设）。

## 3. Codex 桌面接入（B 线）实测状态

- 操作：`plugin_manager action:install_bundle` target=`C:\Users\mota\Desktop\工程自动化\dsh插件\dsh-bundle-codex`；落盘 `desktop\package.json`（1,610 B @00:29:58，dependency `link:` + bundles 末尾 `dsh-bundle-codex`）、`pnpm-lock.yaml`（61,482 B）、`node_modules\dsh-bundle-codex` Junction。`pnpm` 摘要 `+2 -10`；复查 12 个 direct dependencies 的 `node_modules/<pkg>/package.json` 均可解析。
- 生效：安装当时（00:29:58）返回 `application:"restart-required", restartReason:"package-moved"`；`cordis_inspect` 当时 0 条 live 行。**用户随后于 00:56:31、01:00:07 自行重启 DSH**，lead 只读核对：
  - `plugin_manager list_bundles`：`dsh-bundle-codex` 为 `enabled:true, installed:true`，rows 含 `llm-codex-local`；同时 `dsh-engineering-suite` 为 `enabled:true, installed:true`。
  - `cordis_inspect`（host Runtime）：DSH `0.3.0-rc.4`；`Config.listConfigs name=dsh-bundle-codex` 返回 live entry `include:llm-codex-local`（无 config 覆盖，status absent）。
  - 进程：01:00:07 新 DSH 主进程 `DeepSeek Harness.exe` pid 21796（00:56 那次 pid 21432 已退出），其子宿主 node 进程 pid 20824，后者于 **01:00:09** 拉起 `C:\Users\mota\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe app-server --listen stdio://`（pid 17240，仍存活）；00:56:36 上次重启也曾拉起同类子进程 pid 14332。说明 bundle 在重启后已加载并走到 app-server 子进程的启动路径，**不等于真实模型对话已验证**。
  - `allowedModels`（`cordis.patch.yml` 第 723 行附近）仍只有原 3 条（`dsh-opencode-go/deepseek-v4.1-flash`、`antigravity-acp/gemini-4-neon`、`antigravity-acp/gemini-4-hydrogen`），无 `codex-local`；默认模型未改；`cordis.patch.yml` 仍 39,573 B @ 00:46:53。
- 未做真实 Codex 调用；未自行重启或杀任何 DSH/Codex 进程。
- 只读模型目录：直连本机 `Codex\bin\codex.exe`（0.178.0），`initialize` 487ms、`model/list` 5ms；模型 `gpt-6.3-astra`（isDefault=true；efforts low/medium/high/xhigh/max/ultra/persistent）与 `gpt-6.2-sol`（efforts low/medium/high/xhigh/max/ultra）；**`gpt-6-luna` 不存在/不可见**。未发 thread/start、turn/start、steer；自启 app-server 已退出，无残留进程。
- 因为 luna 不可见，**未加入 `allowedModels`、未改默认模型**；astra/sol 仅目录可见且未获准真实调用，也不能宣称可用。真实 Codex 对话/图片/steer/登录全链路仍未验证。断网或重启后若 bundle 加载异常，可先以 `plugin_manager` 禁用/移除该 bundle；bundle 自带 README §0.1/§6 记录细节。

## 4. 本轮实际执行过的命令与结果

| 命令（cwd 见右） | 结果 |
|---|---|
| `node --test "test/*.test.mjs"`（`dsh-engineering-suite`） | **77 pass / 0 fail**（含 hardening 17、refs-multimodal 9、state-journal 12、既有 39） |
| `node --test "test/*.test.mjs"`（`dsh-bundle-codex`） | **41 pass / 0 fail**（unit 19 / adapter 18 / transport 4） |
| `node --check src/modules/dispatch/index.js` | 通过 |
| `node tools/probe-model-list.mjs`（codex bundle，只读） | 成功，2 模型，无 luna；详见 Codex README §0.1 |
| `plugin_manager list_bundles` / `cordis_inspect Runtime` / `Config`（只读） | 重启后 `dsh-bundle-codex enabled:true installed:true`，live entry `include:llm-codex-local`；DSH 0.3.0-rc.4 |
| `Get-CimInstance Win32_Process`（只读） | 01:00:07 新宿主 pid 21796 / 宿主 node 20824；01:00:09 其子进程 `codex.exe app-server --listen stdio://` pid 17240 |

未由 lead 执行：真实修复后桌面模型 turn、真实 SW MCP 激活/装配、真实 Codex 对话、真实 CAD、重启/杀用户进程、备份/快照、哈希、`git diff`。用户自行重启 DSH 两次（00:56:31、01:00:07）未被 lead 干预。

## 5. 仍未验证 / 下一步验收（请按此复测）

1. **桌面新一轮模型验收**：DSH 已于 00:56/01:00 重启，旧会话已在 00:56:28 销毁；请在重启后的 DSH 里新开一个空白会话 → 预设选「工程主控」→ 发一条小任务，例如“请直接用读文件工具读取 `AGENTS.md` 开头，并报告你用的工具名”。预期：系统段约 474 字符；工具 9 个（含 `read`、`dispatch`、`record_intent` 等，**无 `cua_run_code`**）；模型实际调用 `read` 而非 `cua_run_code`；`desktop-dispatch-trace.jsonl` 新增 `agent-injected`（`visibleAfter` 无 cua）。若要测派发，再让它派一个「查阅项目」子代理并观察 `order-registered/order-started/order-settled` 与子代理白名单。旧“问候”会话已删除；不要把修复前它读文件的记录当新验收。
2. **组长/执行者真实 turn**：离线已验证组长只收协作面、不带 cua/read，执行者按单收工具；尚未在真实模型上跑一轮组长→执行者→回报（包括 SW `catalog.activate` 按需工具追加）。这是下一个真实验收点。
3. **Codex**：用户已两次重启 DSH，bundle 已加载并拉起 app-server 子进程；但若要真实试用，仍需明确选择/授权（`allowedModels` 目前没有 `codex-local`，默认模型未改），并接受额度/网络风险。本机 `gpt-6-luna` 不存在；`gpt-6.3-astra`/`gpt-6.2-sol` 未经真实调用，不能当已验证路由。**lead 侧真实 Codex 调用为零**；加载/子进程存活不等于真实对话通过。
4. **提示词原稿**：`待接通` 3 个能力（常用件组合、非标件建模、草稿装配）仍留原稿未动；如用户决定启用，需另行授权改原稿/派生副本；「选型」需挂真实浏览器工具后才可用。
5. **状态 v2 外部消费者**：若还有脚本直接 `JSON.parse(stateFile).orders` 而期望全部最新状态，应改走 `loadState()`/合并 journal，否则只能看到上次压缩点。
6. **未改/只读边界**：`D:\to real`、`coding-next` 共享源码、原始 CAD 原稿、`垃圾/` 全程未触碰；未做备份/哈希/`git diff`。改动仅限工程套件源码/测试/文档、Codex bundle README+探测脚本、desktop 的 codex 安装落盘与自动 lock/junction；desktop cordis.patch.yml 仅临时 disabled 覆写并已还原为 39,573 B。

## 6. 当前文件索引（路径、字节数、mtime）

| 文件 | 当前状态 |
|---|---|
| `dsh插件/dsh-engineering-suite/src/modules/dispatch/index.js` | 84,304 B @ 00:42:44（本轮主改：角色根/守卫/read/卸载清扫/按需/提示词） |
| `.../dispatch/state.js` | 54,471 B @ 00:38:53（v2 表 + journal；由 state-journal 子代理完成并复核） |
| `.../dispatch/refs.js` | 30,097 B @ 00:23:04（保序 blocks；由 refs-order 子代理完成） |
| `.../dispatch/prompts.js` | 15,279 B @ 00:20:45（浏览器识别等） |
| `.../test/dispatch-hardening.test.mjs` | 66,310 B @ 00:42:56（17 项） |
| `.../test/state-journal.test.mjs` | 40,860 B @ 00:39:26（12 项） |
| `.../test/refs-multimodal.test.mjs` | 18,710 B @ 00:23:13（9 项） |
| `.../runtime/logs/desktop-dispatch-trace.jsonl` | 22,059 B @ 01:00:11（26 行）；含修复前失败、00:46 两条新代码 `agent-injected`、00:56:28 两条 `agent-uninjected` 无错撤销、两次重启的 prefetch；尚无重启后新 `agent-injected`/turn |
| `dsh插件/dsh-bundle-codex/README.md` | 60,579 B @ 00:33:20；§0.1 记录安装与 model/list |
| `dsh插件/dsh-bundle-codex/tools/probe-model-list.mjs` | 7,743 B @ 00:33:36（只读探测脚本） |
| `C:\Users\mota\.dsh\profiles\desktop\package.json` | 1,610 B @ 00:29:58（含 codex bundle） |
| `C:\Users\mota\.dsh\profiles\desktop\cordis.patch.yml` | 39,573 B @ 00:46:53（原配置大小；仅恢复 mtime 变化） |
| `dsh插件/交付报告-2026-12-21.md` | 本轮用户交付报告（摘要、验收步骤、残余边界） |
| `dsh插件/dsh-engineering-suite/README.md` | 顶部更新为 2026-12-21 当前状态并链接本文；导航表新增本文 |
| `dsh插件/dsh-engineering-suite/docs/EXTERNAL-AGENT-ADAPTATION.md` | §2.2 补 Codex 落盘 desktop、待重开、无 `gpt-6-luna`、未真实调用状态 |
| `dsh插件/dsh-bundle-codex/README.md` | §0.1 记录安装与只读 `model/list`；§9/§8 的 `cordis.patch.yml` 状态更新为最终恢复 39,573 B @ 00:46:53 |
| `dsh插件/交付报告-2026-12-20.md` | 顶部加历史报告提示并链接 2026-12-21 报告，正文保留历史记录 |
