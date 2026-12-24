# 首次真实桌面会话复核（session-e9da3c5b…）

时间：2026-12-20 23:18–23:27（America/Chicago）。对象：用户实际运行的桌面会话
`session-e9da3c5b-42d7-4cb3-8fd0-7c661c148916`（cwd `C:\Users\mota\Desktop\工程自动化`），以及它用原生 `subagent` 派生的子会话
`a8f2a868-af74-449b-a639-4fe2f811e8ea`。

证据只读来自：`~\.dsh\sessions\--C-Users-mota-Desktop-~5DE5~7A0B~81EA~52A8~5316--\<id>\session.v4.jsonl.zstd` 解帧、`runtime\logs\desktop-dispatch-trace.jsonl`、插件源与 DSH 安装包 `dsh-agent-preset-registry` / `dsh-agent` 源码。

## 1. 实际发生了什么

- 23:18:07 会话记录创建：`agentPreset: "standard"`（当时仍是默认 standard）。
- 23:18:13 会话追加 `agent-preset/selected: {agentPreset: "engineering"}`（用户首轮前切到「工程主控」）。
- 23:18:41 用户消息「派遣子代理，调研m2502电机」；首步请求使用 `dsh-opencode-go / deepseek-v4.1-flash / high`。
- 首步 `system/message` 文本 **22,780 字符**，`source.sections`：
  `harness:identity, deployment:persona-prefix, context:file-reference, tool:pwsh, tool:read, tool:write, tool:edit, tool:glob, tool:grep, tool:web_search, tool:web_fetch, tool:subagent, computer-use:dsh-cua, mcp-resource-servers, ui:deliverable-file-references, harness:source, app:web-surface`。
  **没有 `engineering:dispatch` 段**；`agent.md` 与默认能力正文（应约 425 字符）没有进入系统提示词。
  其中 `computer-use:dsh-cua` 单独 17,701 字符（占约 78%）；`ui:deliverable-file-references` 1,283；`app:web-surface` 1,002；`context:file-reference` 407；`harness:source` 325；各工具引导合计约 1,780；身份/人设 112；MCP resource 154。
- 另有原生 `runtime-context` 用户消息 **873 字符**（主控）/ **1,771 字符**（子代理），含 cwd、file policy、approval、root/subagent 身份提示、harness checkout、Web GUI URL 等。
- `request/header.tools` **43 个**（schema 摘要约 78 KB）：`ask_user_question, cua_run_code, draft(14 个 draft*), edit, glob, grep, interrupt_agent, list_agents, list_mcp_resource_templates, list_mcp_resources, list_subagent_models, load_workspace_dependencies, mcp__sw__(8 个), pwsh, read, read_image, read_mcp_resource, send_message, subagent, wait_agent, web_fetch, web_search, write`。
  **没有 `dispatch`，没有 `record_intent`**。
- 首步 usage：`inputTokens: 34401`、`outputTokens: 375`（随后步骤另有缓存读取）。
- `desktop-dispatch-trace.jsonl` 在 23:18–23:27 仍只有 3 行 `state-loaded`；无 `agent-injected`/`agent-preset-injected`/`batch`/`order-*`/`record-intent`。`dispatch-state.json`、`runtime\projects\gongcheng-zidonghua\user.md` 均不存在。

### 工具调用实况（截至 23:27）

- 主控 10 次 call / 9 个 result：
  `pwsh`×1（列工作区）、`list_agents`×1、`read`×2（`AGENTS.md`、`STATUS.md`）、`grep`×2、`subagent`×1（创建 `m2502-motor-research`，原生工具，参数只有 description/name/prompt，无 tags/refs/provider/model/effort）、`wait_agent`×2（第一次 240 s 返回 `{"timedOut":true}`；第二次 300 s 仍等待中）、`web_search`×1（等待超时后主控自己搜索）。无错误结果；截至 23:27 主控没有输出任何面向用户的文本，只有思考与工具调用。
- 子代理由原生 `subagent` 创建：session header `agentPreset: "engineering"`、`origin: "subagent"`、`parentSession: session-e9da…`、`delegationDepth: 1`。它的 system prompt 同为 22,780 字符、工具同为 43 个、`runtime-context` 1,771 字符；工单正文 1,166 字符（无能力标签/引用包装）。
- 子代理至 23:27 共 82 次 call / 82 个 result：`web_search`×18、`web_fetch`×53、`grep`×2、`pwsh`×4、`read_image`×5；**11 个错误**（全部是 `web_fetch` 报 DeepSeek API HTTP 404 / `https://api.deepseek.com/v1/tools/fetch`）。没有调用 `write`/`edit`/`dispatch`，尚未写出最终报告或面向用户的文本；最后事件是 `step/start`（第 32 步左右），任务仍在持续搜索。

## 2. 根因（已定位）

A 插件只注册了 `ctx.on('agent/created', …)`。DSH 的两个事实：

1. `dsh-agent-preset-registry` 的 `select()` 在首轮前切换 preset 时执行 `recompose(agent.ctx, agentPreset)`（就地换绑同一 agent 上下文的插件代际/工具/提示词作用域），然后 `agent.session.append("agent-preset/selected", …)`；**不会重新创建 agent、不会再次 emit `agent/created`**（安装包 `lib/index.js` select/recompose；README「`select` 重新装配 Agent 并追加 `agent-preset/selected`」）。
2. `agent/created` 只在 `agents.announce()` 新建/恢复时发一次。

本会话创建时是 `standard`，A 的 `agent/created` 回调识别为不受管预设后静默返回（正确跳过，但没留 trace）；23:18:13 切到 `engineering` 时只触发 `agent-preset/selected`，A 未监听 → 整个装配从未执行：无工程系统段、无 `dispatch`/`record_intent`、无 `tools.restrict`。

子代理为何同样没被管：它是原生 `subagent` 工具派生的，继承了父当前组合 `engineering`（不是 `engineering-worker`），且 A 只在 `agent/created` 判断；`engineering` + `parentSession` 既不算 main 根会话、也不算 worker（worker 只认 `engineering-worker`），于是静默跳过。父主控因未被限制而仍拥有原生 `subagent`，所以能绕过 `dispatch` 直接生出子代理。

结论：**本轮真实运行没有进入 engineering-dispatch 的任何一段装配逻辑**；看到的是 DSH 原生系统提示词 + `engineering` 预设的工具面（`draft_*`/`mcp__sw__*` 等已正常挂载），不是目标中的极简工程主控。

## 3. 已补的修复（离线验证，尚未重新真跑）

`src/modules/dispatch/index.js`：

- 新增 `injectedAgents`（按 agent 对象身份的 WeakSet）防重复注入；`onAgentCreated` 返回是否接管；`injectAgent` 统一包装并在失败时撤销标记。
- 新增监听 `ctx.on('agent-preset/selected', async (sessionId, agentPreset) => …)`：通过 `ctx.get('agents').get(sessionId)` 找回实时 agent，对受管角色（main/worker）补做同一套 `onAgentCreated` 装配；成功记 `agent-preset-injected`，失败记 `agent-inject-failed` 并吞掉错误（不让 preset 切换本身报错）；找不到实时 agent 时安全返回。
- 保留 `agent/created` 处理创建时就带受管预设的情况（未在真实 DSH 独立验证）。

`test/dispatch-hardening.test.mjs`：扩展假宿主 `ctx.get('agents')`；新增用例「首轮前切到工程主控：agent-preset/selected 补做注入/收紧/注册，且不重复注入」，断言 standard→engineering 后出现 1 个系统段、主控 `dispatch`+`record_intent`、继承工具收紧为 6 个沟通/派发工具（不含 pwsh/subagent）、重复事件/后续 `agent/created` 不二次注入、未知 session 安全。

验证：`node --test test/dispatch-hardening.test.mjs` **12/12 pass**；`node --test "test/*.test.mjs"` **51 tests / 51 pass / 0 fail**；`node --check` OK。仅假宿主离线证据。

**生效条件**：当前 DSH 进程在本轮编辑后尚未观察到插件重载（trace 仍 3 行）。需要重新打开/重启 DSH（或确认宿主热载了插件），再**新建**会话并选择「工程主控」；已运行的 `session-e9da…` 不会追溯生效。重试后应看到 trace：`agent-preset-injected`、`agent-injected`（`sectionChars≈425`、`allowedInherited` 收紧、`visibleAfter` 仅少量工具），随后用 `dispatch` 才会出现 `batch`/`order-registered`/`order-started`。

## 4. 修复后仍需真实首轮确认的点

- `ctx.on('agent-preset/selected')` 在真实宿主中是否按 `(sessionId, presetId)` 送达、`ctx.get('agents').get(sessionId)` 是否可取到实时 agent（DSH 源码显示 `agentPresets` 会 emit 该事件、`agents.get` 公开；本轮未真跑）。
- `onAgentCreated` 内部 `systemPrompt.section({complete:true})`、`tools.restrict`、`resolveWorkerUniverse`（`agentPresets.acquireScope` + `tools.getAll(lease.key)`）、`record_intent` 注册在真实宿主能否全部成功；失败会留下 `agent-inject-failed` trace。
- 注入后主控系统是否只剩 425 字符工程段（以及宿主是否仍保留 runtime-context 等全局消息）；本次 22,780 字符的 DSH 原生系统提示词是否被 `complete:true` 段抑制。
- 主控工具收紧后模型是否改用 `dispatch`、标签/引用是否正确、子代理是否以 `engineering-worker` + 订单创建；`record_intent` 是否只在确认后调用。
- 本次真实运行已证明的仅有：DSH 桌面/模型网关/工具执行链本身可用；`engineering` 预设的 `draft-tools`、`mcp-sw`、fs/pwsh/web/ask-user/delegation 工具能挂载并被模型看到/调用；模型会调用工具、能派原生子代理。**距你的设想仍有上述生命周期的硬缺口，需要重开验证，不能把本次当作通过。**
