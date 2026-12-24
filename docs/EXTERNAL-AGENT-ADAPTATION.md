# 外部 Agent（ACP / CLI / app-server）自适应接入约束

更新：2026-12-20（正文）；2026-12-21 补 Codex bundle 桌面落盘与重启后加载状态（§2.2）。适用：工程主控把任务派给外部 Agent，或 DSH worker 使用外部 Agent 所提供的模型/代理能力时。

用户约束原话（2026-12-20）：「记得考虑其他agent使用acp或cli接入时自适应（允许对方的系统提示词，但不要放过agent.md和mcp等一系列内容，在提供商官方允许的最大限度内）」

## 1. 总原则

外部 Agent 带自己的系统提示词、原生工具与限制，这是它的正常形态。**允许它保留自己的系统提示词；但工程侧的 `agent.md`、能力标签正文、已确认 `user.md`/引用内容、MCP 与所需工具定义必须照样送达或生效**——不能因为对方有系统提示词，就把这些内容丢掉或当成可省略项。一切投递都走提供商**官方公开**的接口与限制内，不用未证实的隐藏字段、不写猜测 config、不绕过对方限制。

拆成三条独立通道分别处理，互不替代：

| 通道 | 必须保住的内容 | 原则 |
|---|---|---|
| 系统/指令通道 | `agent.md`、所选能力标签正文、工程段行为约束 | 对方系统提示词保留；我方内容走官方**附加**指令槽（不是替换槽）。有长度限制就按官方限制装；装不下要明确 trace，不静默丢。 |
| 工具/MCP 通道 | 能力标签声明的 `dispatch`、`draft_*`、`mcp__sw__*`、其他允许工具 | 优先由 DSH 执行并保留审批/沙箱/工具白名单；用对方官方工具注入/桥接机制转发。对方原生工具不能替代我方受限工具面。 |
| 任务/引用通道 | 任务全文、`U#/I#/R#/M#/F:` 解析后的原文、附件块 | 作为本轮输入或首块上下文原文送达；不压缩成摘要，不依赖对方读我方本地文件（除非路径可见且明确说明）。 |

## 2. 各提供商的官方通道（按已验证/可查证据）

### 2.1 DSH 原生 worker（`engineering-worker` 预设）

- A 插件在 `agent/created` / `agent-preset/selected` 后注入完整系统段（`agent.md` + 能力正文），`tools.restrict` 只留本单/标签所需工具；`dispatch` 子会话由宿主按 preset 创建。
- 当前真实首跑暴露的 `agent-preset/selected` 缺口已补（见 `REAL-RUN-2026-12-20-session-e9da.md`）。2026-12-21 真实桌面 trace 已补验主控角色装配/工具面；**真实组长/执行者 turn 与回报**仍待验证（见 [FINAL-CONSTRUCTION-2026-12-21.md](./FINAL-CONSTRUCTION-2026-12-21.md) §5）。

### 2.2 Codex app-server（`dsh-bundle-codex`，provider `codex-local`）

- 官方字段：`thread/start` 同时有 `baseInstructions`（替换 Codex 自身 base prompt）与 `developerInstructions`（附加开发者指令）；工具用 `dynamicTools` 声明，由 DSH 执行后按原 RPC 回填。
- **本轮已改为**：不发送 `baseInstructions`，保留 Codex 原生系统提示词；把 DSH system 正文 + `options.system` + role=`developer` 文本按「system 在前」合并送 `developerInstructions`。`agent.md`/能力正文因此仍完整到达，都是附加而非替换。MCP/全部 DSH 工具仍原样进 `dynamicTools`。
- 离线：`node --test` **41/41 pass**（unit 用例断言 `baseInstructions===''`、system+developer 合并且不重复；adapter 用例断言 `thread/start` 不含 `baseInstructions`、`developerInstructions` 含系统正文、`dynamicTools` 仍含全部工具）。
- **未真实 Codex 验证**：真实 Codex 是否按预期保留原生 base prompt、认可 `developerInstructions`、优先调用 `dynamicTools` 均未知；旧版 `baseInstructions` 历史实测不适用。若真实行为不符合，按 Codex 官方能力回退/调整，不能假称已通。
- **2026-12-21 桌面落盘与重启后加载状态**：`plugin_manager install_bundle` 已把 `dsh-bundle-codex` 写入 desktop profile（依赖、bundles、lock、node_modules Junction）；安装当时返回 `application:"restart-required"`。**用户随后于 00:56:31、01:00:07 自行重启 DSH，重启后已加载**：`list_bundles` 显示 `dsh-bundle-codex enabled:true, installed:true`（含 `llm-codex-local` row），live loader 出现 `include:llm-codex-local`，DSH 宿主进程拉起 `codex.exe app-server --listen stdio://` 子进程（01:00:09 创建，pid 17240 存活）。但只读 `model/list` 实测本机仅有 `gpt-6.3-astra`、`gpt-6.2-sol`，**没有 `gpt-6-luna`**；未向 `allowedModels` 加入 `codex-local`、未改默认模型、未发真实 Codex turn。**加载/拉起不等于真实联调通过**，本节仍不能写成“Codex 已接通可用”。详见 B 侧 [README.md](../../dsh-bundle-codex/README.md) §0.1/§9 与 [FINAL-CONSTRUCTION-2026-12-21.md](./FINAL-CONSTRUCTION-2026-12-21.md) §3。

### 2.3 Antigravity ACP（第三方已装 `dsh-bundle-antigravity-acp@2.4.2`，本轮未改/未真跑）

- 从该包 README/docs/changelog 可查：它通过 `agy acp` 走 ACP；**保留 agy 自己的系统提示词**，并把 DSH 侧系统提示词经 `_meta.antigravity.systemPrompt.append` 附加；DSH 工具经本地 MCP 桥（`dsh_call_tool` 等）交回 DSH 审批/执行；对 MCP 工具有名称长度/描述预算与压缩策略（如 64 字符名、240/96/0 B 描述阶梯、超限收口到 `dsh_call_tool`），工具执行还有上游约 180 s 超时等已登记限制（详见该包 `docs/claims.md`、`docs/changelog.md`）。
- 这是「保留对方系统提示词 + 附加我方内容 + MCP 桥」的现成参考实现。**若工程派发路由到它**，需实测确认：
  1. 注入的 `agent.md`/能力正文确实出现在发往 `agy` 的 `systemPrompt.append` 中且未被其预算/压缩丢掉；
  2. `mcp__sw__*` 等工具经 MCP 桥可见，名称压缩/收口到 `dsh_call_tool` 后模型仍能正确调用；超时与本机 SW 实际耗时是否兼容；
  3. 工具白名单/能力标签限制在桥后仍有效（不能把整张工具表漏给只选了单项能力的子代理）。
- 以上仅为读包内文档的待验证事项，本轮没有启动 `agy`、没有改其代码或配置。

### 2.4 其他 ACP Agent（待接入时按 ACP 官方规范探测）

- 优先使用 ACP 官方提供的能力协商：初始化/会话创建时声明并传递 MCP server 配置（`mcpServers` 等官方字段）与提示词；若提供商官方支持系统提示词追加/会话指令就使用它；若只支持「首轮 prompt 内容」，把 `agent.md`+能力正文作为首个任务输入块的一部分（仍保留对方系统提示词），不伪造系统角色。
- 当对方官方不支持追加系统提示词、也不支持我方 MCP/工具桥时：不要硬塞或宣称成功；在能力探测中标为不可用并**退回 DSH 原生 worker**（保证 `agent.md`/能力标签/MCP 都生效），trace 原因。不得静默丢掉能力正文或 MCP 后仍把该单当作按标签装配。

### 2.5 CLI Agent（待接入时逐版本核对官方参数）

- 只用该 CLI 官方文档/`--help`/官方配置支持的机制（如官方的 append-system-prompt、系统提示词文件/扩展、MCP 配置传入方式）。不凭印象跨版本套用参数，不写未公开开关，不改用户全局 CLI 配置。
- 官方只能追加系统提示词 → 追加我方 `agent.md`/能力正文并保留对方提示词；官方只支持首条 user 消息传上下文 → 将我方内容作为明确标记的任务上下文原文；官方 MCP 只接受其自己的 server 配置 → 通过其官方 MCP 配置把这个受限工具面桥回 DSH 执行（或仅暴露本单允许的子集），而不是把全套 MCP 暴露给未授权能力。
- 长度/工具数/超时上限以该 CLI 官方限制为准；超限必须显式降级（保留 `agent.md` 行为约束与必需工具，其余按优先级裁剪并 trace），无法满足关键项则退回 DSH 原生 worker。

## 3. 严禁的做法

- 用对方「替换型」字段覆盖其原生系统提示词后宣称保留了对方提示词。
- 为了保留对方系统提示词而丢弃 `agent.md`、能力正文、`user.md`/引用原文、MCP 工具或工具白名单。
- 把 MCP 工具仅写入提示词文本而不真正挂载/桥接；或把未经本单能力裁剪的整张 MCP 工具表直接暴露给外部 Agent。
- 用未验证的隐藏配置/注入字段、修改用户全局 CLI 配置、或依赖某个版本的私有行为当作适配层。
- 在真实联调前把「离线 mock/读官方文档」写成「已通过 ACP/CLI 真测」。

## 4. 工程实现落点与当前缺口

- A 插件的 `dispatch` 负责标签解析、系统正文拼装、引用打包、工具计划与 worker 路由；它产出的是**与提供商无关的完整内容**（agent.md+能力正文、声明工具集、原文引用）。
- 提供方差异由**适配层**消化：DSH 原生预设 / 模型适配器（Codex app-server 等）/ ACP 桥 / CLI 包装器各自把上述三条通道翻译到官方字段。A 核心不应为了某个提供方删改内容；适配层也不应静默少送。
- 当前实际缺口：
  - `models.js` 的 provider/model 路由只选 DSH LLM provider；尚未实现「把整单交给外部 ACP/CLI Agent 执行」的驱动/能力探测与回退。现有 `engineering-worker` 仍是 DSH 原生 worker；外部 Agent 只是其模型/工具后端时，由对应适配器按本文件原则翻译。
  - `draft_*` 的 MCP/工具面很大（当前 worker 挂全量后 restrict）；外部桥接（如 Antigravity 的工具预算压缩、Codex `dynamicTools`）是否能在压缩后保持本单标签需要的工具仍可调用，需逐个真实验证。
  - `tools.restrict` 对经外部 MCP 桥暴露的工具是否同样生效未验证；若外部桥在 Agent 侧先暴露全量工具，必须由桥按本单 allowlist 二次过滤。
- 在新增任何 ACP/CLI 适配器前，先补该提供商的「系统提示词/工具/MCP 官方通道」实测记录（能否保留原生 prompt、能否附加、上限、桥接方式），并把它写入本文件；没有记录的适配器不得标为可用。
