# DSH 工程派发

从 **工程主控** 开始。**工程执行** 由上级按标签创建。试运行、真实派单和已有会话续办结果见 [使用与实测](../../交付报告-2026-12-21.md)。

主控读 `工程提示词/agent.md`、已确认的 `user.md` 以及公共库内的沟通与派发段。上级选择任务、标签和引用。子级系统段按标签依次拼接。模型路由可以逐单指定，省略时沿用上级选择。能力工具按名去重，缺少工具的标签会返回原因。

单项调用与批量调用使用同一个 `dispatch`。每个任务单独解析模型和工具，同批可以同时启动，回执依照输入顺序排列。执行者直接回复时，DSH 自动把结果投递给上级。补充问题可以用 `send_message` 唤醒之前的执行者。

```json
{
  "jobs": [
    { "tags": ["查阅项目"], "task": "查安装板孔位和止口。", "refs": ["U1"], "provider": "codex-local", "model": "gpt-6-luna", "effort": "low" },
    { "tags": ["SW 装配体"], "task": "激活装配和装配检查，返回可用工具。", "refs": ["U1"] }
  ]
}
```

## 1. 入口与配置

**使用入口**：新开一个 DSH 会话，手动选择预设 **「工程主控」**（preset id `engineering`）。它**不是**默认预设，默认项未改；新会话默认仍是原设置。不要手动选「工程执行」（`engineering-worker`），那是 `dispatch` 派生执行者用的预设，根会话误选会因没有订单而只得到“本单缺少装配快照”的提示。`工程执行` 仍显示在预设列表里。

**持久化位置**（桌面 profile 中 `engineering-dispatch.config`）：

| 键 | 当前值/默认 | 说明 |
|---|---|---|
| `promptsDir` | `C:/Users/mota/Desktop/工程自动化/工程提示词` | 读取 agent.md 与公共提示词.md |
| `projectDir` | `C:/Users/mota/Desktop/工程自动化` | `F:` 引用的根；“查阅项目”在项目根内。 |
| `userPath` | 默认使用 `promptsDir/user.md` | 记录已经确认的项目意图 |
| `traceFile` | `...\runtime\logs\desktop-dispatch-trace.jsonl` | 结构化 trace；默认同目录派生状态文件。 |
| `maxDepth` | `5` | 多级派发上限。 |
| `stateFile` | 未显式给 | 默认 `traceFile` 同目录 `dispatch-state.json`；全 null 时纯内存。 |
| `mainPresets` / `workerPresets` | `['engineering']` / `['engineering-worker']` | 可配置；派生子代理用的 worker 预设取 `workerPresets` 第一项。 |
| `suppressedHostInjections` | `['skill-catalog']` | 按宿主消息 `source.kind` 过滤。 |

主控预设挂文件读取、提问和协作。工程执行预设挂草稿、SW MCP、文件、命令行、联网、提问和协作，单次请求按标签过滤。SW MCP 只在需要时扩展对应的工具组。命令行单次运行器可用 `agent-preset-registry.default: engineering` 选择根会话，实际工具取决于 profile。

## 2. 角色与工具面

- **工程主控**（本插件管理的 `engineering` 根会话，或旧宿主无预设 registry 时的根兼容）：系统段 = `agent.md` 正文 + 默认标签（`与用户沟通`、`派发子代理`）正文 + 固定直读说明（`read` 实际可用时）；`user.md` 非空时逐字追加并标注。继承工具仅放行默认标签实际解析到的工具，**另加只读 `read`**（`glob/grep/edit/write/pwsh` 等仍不授予）；注册自有 `dispatch` 与（仅当「与用户沟通」标签有效时）`record_intent`。不调用 `suppressRuntimeContext`。
- **角色工具根与守卫（2026-12-21 新增，主控/组长/执行者通用）**：注入时在工程 Agent 作用域安装只投影「实时允许集（继承白名单 + 自有 + 已激活按需工具）」的原生根，并注册同允许集的 `tools.guard` 兜底。即使 CUA 提供者把 `cua_run_code` 放进 Agent 自身作用域层绕过 `tools.restrict`，也会被根过滤且被守卫拒绝。普通 standard/ptc/chat 等会话不安装；预设切走或插件卸载（`ctx.on('dispose')`）时随 cleanup 撤销并恢复宿主默认根。当前真实桌面 trace 已验证安装/可见面，模型新一轮行为见 §9。
- **组长/执行者**（`engineering-worker` 且能在订单表按 `agent.id` 找到订单）：只读订单里冻结的 prompt 段、工具计划、引用、能力库快照；继承白名单与当前实际可见工具求交，`ownTools` 也取冻结值（含 `dispatch` 才注册 `dispatch`，所以只有声明了「派发子代理」的组长能继续派）。调用 `systemPrompt.suppressRuntimeContext()`（失败只 trace）。
- **孤儿/误选**（`engineering-worker` 根会话或找不到订单）：不给任何继承工具、不给 `dispatch`；系统段明确提示“本单缺少装配快照，请向上级报告”。
- **普通预设**（standard/ptc/chat/coding 等）：`agent/created`、`agent/pre-step` 均不改动。

`resolveWorkerUniverse()` 在宿主支持 `agentPresets.acquireScope(workerPreset)` + `tools.getAll(lease.key)` 时读取**目标 worker 预设真实工具全集**来判定标签可用性（租约 `finally` 释放）；不支持或失败退回父作用域并 trace `source:"parent-scope-fallback"`。子代理物化时若仍有计划工具缺失，按交集降级并在 trace 记 `tool-plan-drift`、`snapshot.missingFromSnapshot`，**不会中止子会话启动**。

## 3. 提示词与能力标签（当前原稿状态）

- `公共提示词.md` 解析规则：只有 `## 能力` 下的 `###` 是候选；`## 待接通` 只记 pending；`## 交付参考` 下的是 `M#` 材料；其余节（含示例）只供人读。正文按选取顺序拼入系统段。
- **当前外部原稿（未改）**：15 个候选——
  与用户沟通、派发子代理、快速复核、搜索、选型、查阅项目、编码、文档编辑、读图、机械结构设计、草稿备料、SW 建模、SW 装配体、运动与干涉、工程图。
  其中 **「选型」当前不可派**：它声明需要 `浏览器` 资源，而 profile 未挂载浏览器页面工具（host 自带 `cua *` 工具不等于嘉立创/淘宝登录浏览器；`CUA` 相关能力不能替代）。其余 14 个在当前工具面下可解析。
- **3 个 `## 待接通`**：常用件组合、非标件建模、草稿装配。它们列出的 `draft*` 工具现在都由 `draft-tools` 注册（`draft`、`draft_peek`、`draft_order`、`draft_accept`、`draft_probe`、`draft_mech`、`draft_check` 等 14 个 `draft*` 工具）。但按当前解析器它们仍不是候选，主控不会看到、不能派。
- 移动标题只会改变标签是否可见。整套草稿流程还要分别验证原模型回交、点轴面绑定、逐步约束和冲突后的位姿恢复。
- **快照**：每个新订单在 `registerOrder` 时冻结整份能力库（含候选/正文/材料）；`dispatch.execute` 优先用订单快照，其次本进程注册时的能力快照；只有旧订单缺快照/快照坏时才回退 live 并 trace `capability-snapshot-missing` / `capability-snapshot-invalid`。主控的 `dispatch` 描述与执行使用同一份快照，避免“描述列旧库、执行读新库”。

## 4. `dispatch` 工具与引用

入参（单项或 `{jobs:[...]}` 批量；给出 `jobs` 时忽略顶层字段）：

- `tags: string[]` 能力标签，按首次出现去重。
- `task: string` 任务全文，原样作为子代理第一块 prompt。
- `refs?: string[]` 引用短 ID：`U#`（本会话直接用户原话）、`I#`（`user.md` 已确认意图段落）、`R#`（下级回报/结算）、`M#`（交付参考材料，也可写标签名）、`F:<项目内相对路径>[#L起-L止]` 文件片段（可加 `@mtime:size` 显式版本）。`Ulast`/`Ilast`/`Rlast` 取最新。
- `provider`+`model`（成对）、`effort`（可单独；也接受 `reasoningEffort`/`reasoning_effort` 别名）；由 `models.js` 解析，不写死某模型。
- 立即返回每单 `orderId` 等短回执；子代理结果由宿主按 `delivery=parent` 送回直接上级。多个 `jobs` 按输入顺序分配单号，并行解析和启动。

引用由程序用原文/附件块装配，不由模型手抄。图片、文件以宿主内容块（附件引用）随单转交；`F:` 只支持文本文件：整文件读上限 512 KiB，行范围读取顺序扫描上限 8 MiB（`#L起-L止` 可读大文件局部），最终引用文本上限 24,000 字符；含 NUL/非法 UTF-8 判为二进制拒绝；**`F:` 不支持图片/二进制**（图片请用会话附件/U# 等）。`F:` 词法根校验 + `realpath` 根校验；写时 `@mtime:size` 可发现选中后变化，但打开后到读完前仍有 TOCTOU 窗口（读取中文件被改写只能靠版本戳事后发现）。根目录含 `projectDir` 与 `allowedRoots`。

## 5. 订单、恢复与 fail-closed

- **订单（按 `agent.id`/`childId`/`orderId` 键控，schema 2）**：注册时冻结标签、系统正文、prompt 块（含附件引用）、引用原文/材料、工具计划、`route`（实际生效模型/agentOptions）、`workerPreset`、能力库快照。订单与计数器落盘到 `stateFile`；`traceFile` 只追加 trace。
- **存储 v2 + journal（2026-12-21 重构）**：主快照 `version:2` 用共享值表/能力库表（同内容只存一份），订单的重型字段（`assembly`/`promptBlocks`/`inheritedRefs`/材料/任务等）以 `$dsh$node`/`$dsh$cap` 引用；正常 `mark*` 与顶层字段修改只向 `stateFile + '.journal'` 追加 NDJSON（`add`/`patch`/`counters`），累计 `max(5, floor(snapshotBytes/4096))` 条或 journal ≥1MB 时压缩回主快照。内存 `listOrders()/getOrder()` 仍返回完整可变订单对象。直接改重型字段会回退一次全量快照。
- **冷恢复/再唤醒**：宿主再次 `agent/created` 时按订单重放冻结装配；`materializedAllowedInherited` 首次物化后**不可变**，恢复只把本次实际可见且仍在基线内的工具再求交，缺失工具记入 `lastReviveMissingInherited` 并 trace，**不回写基线**（旧版“一次缺工具永久缩水”已修）。旧状态若已被旧 bug 缩水则无法还原。
- **状态保护（本轮加固）**：状态文件不是 ENOENT 的读取错误、JSON 损坏、结构/版本无效时进入只读保护；`persistNow` 拒绝覆盖；`registerOrder` 抛 `STATE_READ_ONLY`；写盘失败回滚内存订单并抛 `STATE_PERSIST_FAILED`，调用方不启动子代理。`stateFile` 为 null 时保留纯内存模式。保护后不会用新空状态覆盖损坏文件。
- **迁移边界**：旧 v1 状态文件兼容读回并共享能力库，首次登记升级 v2；journal 绑定 epoch，旧 epoch 记录忽略；损坏的 journal/主快照同样 fail-closed。外部若绕过 `loadState()` 直接 `JSON.parse(stateFile).orders`，只能看到上次压缩点，需合并 `.journal` 或改走 `loadState()`。旧 bug 已缩水的基线不再还原；旧订单无能力快照时只能回退 live 并 trace。

## 6. 宿主注入

工程预设过滤可选的 `skill-catalog`，保留当前工作目录。普通执行者没有协作工具时，运行上下文只提示自动回传。主控和组长仍有协作能力。工具列表刷新后，插件等 DSH 注册完毕再结束 SW 激活调用。

## 7. `record_intent`（已确认意图）

- 仅主控可调，且只在「与用户沟通」标签实际有效时注册（当前 `ask_user_question` 可用才注册；否则 trace `intentGate` 说明未注册原因）。
- 参数 `append` / `replace:[{find,with}]` / `content` 三选一；`replace.find` 必须在当前 `user.md` 恰好出现一次；写入只接受非空陈述；成功后回执附当前 `user.md` 全文与 `bytes/mtimeMs`；写入路径是 profile 的 `userPath`（独立文件，不是外部原稿）。
- 程序负责限制写入角色和字段格式。是否形成项目决定由主控根据用户原话判断。

<details>
<summary>首轮装配及早期验证记录（历史存档，部分状态已更新）</summary>

# 多级工程派发（engineering-dispatch）当前交付说明

更新：2026-12-21（收尾施工）；原 2026-12-20 接入说明保留，过时状态已由本节与 [FINAL-CONSTRUCTION-2026-12-21.md](./FINAL-CONSTRUCTION-2026-12-21.md) 覆盖。适用于本目录 `dsh-engineering-suite` 2.0.0 叠加桌面 profile 内的增量接入。

**外部 Agent（ACP / CLI / app-server）约束**：允许对方保留自己的系统提示词，但 `agent.md`、能力正文、`user.md`/引用原文与 MCP/工具定义必须照样送达/生效，全部走提供商官方通道与官方限制，详见 [EXTERNAL-AGENT-ADAPTATION.md](./EXTERNAL-AGENT-ADAPTATION.md)。

## 0. 当前状态（2026-12-21 00:59，先看）

- **真实桌面已执行新代码**：`runtime/logs/desktop-dispatch-trace.jsonl` 在 00:46:22 记录 `state-loaded`，随后补接两个真实工程主控会话（`session-e9da3c5b…`、`session-38315d2a…`）：`agent-injected role=main, sectionChars=474`；`allowedInherited` 7 个（`ask_user_question, interrupt_agent, list_agents, list_subagent_models, read, send_message, wait_agent`）；`visibleAfter` 9 个（上述 7 个 + `dispatch, record_intent`）；**`cua_run_code` 已不在可见面**；`directTools:["read"]`；`roleToolRoot.installed=true, error=null`；`roleToolGuard.installed=true, error=null`。当前 `include:engineering-dispatch` 为 `enabled:true, fiberPhase:"active"`。
- **00:56 重启后的清理实测**：用户于 00:56:31 重启 DSH。重启前 **00:56:28** trace 记录两个真实主控会话 `agent-uninjected`，`reason=agent-disposed`，`disposed=[tool:record_intent, tool:dispatch, restrict, section, tool-guard, tool-root]`、`errors=[]`——角色根/守卫/段等随 Agent 销毁实际撤销成功；随后 00:56:38 `state-loaded loaded=false reason=absent`、00:56:39 prefetch 40 工具。重启后尚未出现新的 `agent-injected` 或模型 turn。
- **修复前真实失败已留证**：00:33:01 新会话（`session-a00b1381…`）的 `agent-injected` 为 `sectionChars=425`、`allowedInherited` 6 个，但 `visibleAfter` 9 个且含 `cua_run_code`；随后该会话模型确用 `cua_run_code` 列目录/读文件。根因是 CUA 把 `cua_run_code` 注册进 Agent 自身作用域层、`tools.restrict` 白名单不管自身层；已用「角色原生工具根 + 实时允许集守卫」修复（详见 FINAL 文档 §1）。该修复前测试会话已由用户在删除弹窗确认删除，不保留。
- **主控只读直读**：主控继承白名单新增 **仅 `read`**（无 `glob/grep/edit/write/pwsh`）；系统段由 425 增至 474 字符，追加“主控可直接用 `read` 读取文件（只读）；搜索、修改、执行和其他专用工具仍派给对应执行者”。组长/执行者仍不获得 `read`；其他执行标签不变。
- **仍未验证的真实环节**：重启后尚未在桌面工程主控发过新的真实模型消息，所以“模型看到 `read` 后实际用 `read`、不用 `cua_run_code`”没有新一轮真实输出证据；下一步见 §9 与 FINAL 文档 §5。旧“问候”会话在修复前用 `cua_run_code` 的结果不属于新验收。
- **离线验证（本轮实际）**：`node --test "test/*.test.mjs"` → **77/77 pass**，其中 `dispatch-hardening.test.mjs` **17/17**、`refs-multimodal.test.mjs` **9/9**、`state-journal.test.mjs` **12/12**。
- **Codex**：bundle 已落盘 desktop 且用户 00:56:31 重启后**已进入加载态**：`list_bundles` 显示 `dsh-bundle-codex enabled=true, installed=true`，live loader 出现 `include:llm-codex-local`，DSH 宿主进程已拉起 `codex.exe app-server --listen stdio://` 子进程（00:56:36 创建、仍存活）。只读 `model/list` 实测仅 `gpt-6.3-astra`、`gpt-6.2-sol`，无 `gpt-6-luna`；未加入 `allowedModels`、未改默认模型、**未做真实 Codex 对话**。加载/拉起不等于真实调用通过。
- 实时状态、完整证据、改动文件与边界统一以 [FINAL-CONSTRUCTION-2026-12-21.md](./FINAL-CONSTRUCTION-2026-12-21.md) 为准；下方 §1–§7 的接入/语义仍适用，§8–§10 已按本轮更新。


## 8. 验证清单（2026-12-21 本轮实际跑过的）

| 命令/位置 | 结果 |
|---|---|
| `dsh-engineering-suite`: `node --test "test/*.test.mjs"` | **77 tests / 77 pass / 0 fail** |
| 其中 `dispatch-hardening.test.mjs` | **17/17**（状态保护/损坏拒覆写、恢复基线不变、F: 大小/二进制/越界、标签名可变、worker 预设、能力快照、注入过滤、角色工具根/守卫/卸载清理等） |
| 其中 `refs-multimodal.test.mjs` | **9/9**（有序 blocks、图片/附件保留、转交引用快照不改入参） |
| 其中 `state-journal.test.mjs` | **12/12**（v2 值表/能力表共享、journal 增量、压缩、fail-closed、v1 兼容） |
| 其余既有离线测试 | 39/39（含原 workflow/SW/EPLAN 等安全离线项） |
| `dsh-bundle-codex`: `node --test "test/*.test.mjs"` | **41 tests / 41 pass / 0 fail**（unit 19 / adapter 18 / transport 4） |
| 真实桌面 | 见 §0 与 [FINAL-CONSTRUCTION-2026-12-21.md](./FINAL-CONSTRUCTION-2026-12-21.md) §1：00:46:22 新代码补接两条真实主控会话；**修复后没有模型新 turn** |
| 真实验证边界 | 未做：修复后模型新 turn、真实组长/执行者/回报/SW 按需工具激活、真实 `record_intent` 写入、Codex 真实对话 |

`dispatch-hardening.test.mjs` 使用假宿主/临时目录，不启动真实会话、不调用模型、不写桌面 runtime 状态；真实桌面 trace 单独列在 §0/FINAL，不与离线测试混算。

## 9. 仍未实测 / 已知边界

1. **修复后真实模型行为未验**：桌面 trace 已证明两条真实工程主控会话在新代码下获得 9 个可见工具（含 `read`、不含 `cua_run_code`），但没有新 turn 的模型输出；模型是否实际选择 `read`、是否遵守只读边界、是否冒用其它工具，需新开或继续一个工程主控会话实测。旧会话修复前用 `cua_run_code` 的记录只作为失败证据，不算通过。
2. **真实组长/执行者/按需工具/`record_intent` 未验**：离线证明角色根/守卫生效、组长/执行者工具面隔离与 SW 按需追加；真实组长派执行者、结果回流、SW `catalog.activate` 激活与真实 `record_intent` 写入仍待模型 turn 证据。
3. **卸载清扫已有真实销毁证据，插件级热重载仍待再测**：00:56:28 两个真实会话 `agent-disposed` 时 `agent-uninjected` 列出 6 项全部撤销且 `errors=[]`，离线生命周期测试也通过；但“新代码下的插件热重载（旧实例 dispose → 新实例 apply）不再遗留 duplicate `dispatch`、并自动补接已有会话”仍需下一次真实重载确认。重启后尚未出现新 `agent-injected`。
4. **自主选标签不稳定**是历史现象；本轮没有新模型行为证据，仍需真实验收。
5. **`工程执行` 误选死路 / 默认预设未改**：入口需手动选「工程主控」；若希望它成为默认或隐藏「工程执行」，是产品取舍，本轮未改默认项。
6. **静态全量挂载**：仍是预加载 + 运行时限制，不是按需动态启动 MCP；当前宿主下可见多个 SW server 子进程。
7. **提示词外部依赖**：`promptsDir` 指向带日期的 `outputs\提示词`；3 个草稿能力仍在 `待接通`，启用只差删 `## 待接通` 一行（见 §3）；「选型」缺真实浏览器能力；`UG` 无模块/标签。外部原稿本轮未改。
8. **`F:`** 不支持图片/二进制；整文件 512 KiB、范围扫描 8 MiB、输出 24k 字符；读时 TOCTOU 只能事后由版本戳发现。
9. **漂移不中止**：物化缺工具时降级（交集）并 trace，子会话仍启动；若缺失关键执行工具，需主控/组长看 trace 或子代理汇报发现。
10. **状态迁移与外部读盘**：损坏状态只读保护需人工修复/移走；旧 bug 已缩水的基线不再还原；旧订单缺快照回退 live；v2 外部若绕过 `loadState()` 直接读 `stateFile` 需自行合并 `.journal`/解码表。
11. **模型路由与 Codex**：`models.js` 只解析 provider/model/effort；当前桌面 `allowedModels` 仍是原 3 条，不含 `codex-local`。B 适配器离线 41/41；bundle 已落盘 desktop 并在 00:56:31 重启后进入加载态（`enabled/installed=true`、live loader `include:llm-codex-local`、宿主拉起 `codex.exe app-server` 子进程）。只读 `model/list` 实测仅 `gpt-6.3-astra`、`gpt-6.2-sol`，**无 `gpt-6-luna`**；未做真实 Codex turn，不能宣称真实调用或完整链路可用。

## 10. 文件索引

| 文件 | 说明 |
|---|---|
| `src/modules/dispatch/index.js` | 插件入口；配置、工具面、角色工具根/守卫、`dispatch`/`record_intent`、恢复、注入过滤（当前 84,304 B @ 2026-12-21 00:42:44） |
| `src/modules/dispatch/state.js` | 订单表、v2 值表/journal 持久化、只读保护、trace（54,471 B @ 00:38:53） |
| `src/modules/dispatch/refs.js` | 引用目录与解析、`F:` 边界、有序附件块（30,097 B @ 00:23:04） |
| `src/modules/dispatch/prompts.js` | 能力库解析、快照/还原、工具需求解析、系统段拼装（15,279 B @ 00:20:45） |
| `src/modules/dispatch/intent.js` / `models.js` | `user.md` 写入与模型路由（本轮未改） |
| `test/dispatch-hardening.test.mjs` | 离线加固测试 17 项（66,310 B @ 00:42:56） |
| `test/refs-multimodal.test.mjs` | 多模态/引用保序测试 9 项（18,710 B @ 00:23:13） |
| `test/state-journal.test.mjs` | v2 状态/journal 测试 12 项（40,860 B @ 00:39:26） |
| `runtime/logs/desktop-dispatch-trace.jsonl` | 真实桌面 trace（21,020 B @ 00:56:39，24 行；含修复前失败、修复后两条 `agent-injected`、00:56:28 两条 `agent-uninjected` 无错撤销） |
| `docs/FINAL-CONSTRUCTION-2026-12-21.md` | 本轮权威总报告、证据与剩余边界（[交付摘要](../../交付报告-2026-12-21.md)） |
| `README.md` | 顶部已加当前状态提示与文档链接 |
| `C:\Users\mota\.dsh\profiles\desktop\cordis.patch.yml` | 桌面接入（外部 profile；最终 39,573 B，mtime 00:46:53；本轮曾临时 disabled 并精准移除） |
| `C:\Users\mota\Documents\Codex\...\outputs\提示词\` | 外部提示词原稿（只读使用，未改） |

</details>
