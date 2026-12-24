# 端到端调用链路与协议（CALL-FLOWS）

> **2.0.0 说明**：2.0 由 T3 Code（ACP）主控，套件只保留 `sw-native` / `sw-assembly` 两个默认启用预设及共享工作流引擎；下文包含 1.x 的 `composite` 编排链路，当前已不适用。SW 执行链路与工作流引擎仍可参考。

## 1. 全链路工程闭环（草稿 → 规格 → SW → EPLAN → 验收）

```mermaid
sequenceDiagram
    participant U as 用户
    participant L as composite (Lead)
    participant FC as freecad-draft 子代理
    participant WF as shared/workflow
    participant SW as sw-native / sw-assembly
    participant EP as eplan

    U->>L: 提出整机/模块设计目标
    L->>L: dispatch_plan(preset="freecad-draft", writeScope=["board:box1"])
    L->>FC: subagent(agent_preset="freecad-draft", 指示 board:"box1", create:true)
    FC-->>L: 交付 drafts/Box1.draftboard（独立子板，可与 box2 并行）
    L->>L: dispatch_release("draft-box1")

    L->>WF: eng_sync_draft({ boardPath, specPath })
    WF-->>L: 生成/增量合并 spec.json + checkSpec + 几何变更级联 stale

    loop 按依赖拓扑逐件闭环（solidworks 互斥串行）
        L->>WF: eng_next({ count: 1 })
        WF-->>L: <=500 字短单 + 结构化 SW slice (dims/at/rot/features/targetFile)
        L->>L: dispatch_plan(preset="sw-native", writeScope=[targetFile])
        L->>SW: subagent(agent_preset="sw-native", prompt=短单+slice)
        SW-->>L: 交付 .SLDPRT + 关闭重开回读实测值
        L->>L: verify_deliverable + dispatch_release
        L->>WF: eng_mark(id, "verified", { reopened:true, interference_mm3:0 })
    end

    L->>WF: eng_next() -> 返回 ASM-MAIN (sw-assembly + 全部组件路径与位姿)
    L->>SW: subagent(agent_preset="sw-assembly")
    Note over SW: componentRotate/Translate 自动触发<br/>transform-rename.mjs 恢复自定义实例名
    SW-->>L: 交付 .SLDASM + 重开回读组件数与零干涉
    L->>WF: eng_mark("ASM-MAIN", "verified", { reopened:true, interference_mm3:0 })

    opt 存在 spec.electrical[] 电气条目
        L->>EP: subagent(agent_preset="eplan", 附带纯净 electrical[] 列表)
        EP-->>L: 交付 EPLAN 原理图页与 validate 读数
    end
```

## 2. 父级动态白板注入流（`composite` → `composite-blank` / `composite-ro`）

1. **派工编排**：Lead 调用 `dispatch_plan({ taskId, goal, mode, fragments, rolePrompt, capabilities, writeScope, contextSegments })`：
   - 校验写锁重叠与单实例互斥（`solidworks` / `eplan` / `freecad-draft-root`）。
   - 解析模型路由：默认 `deepseek-v4.1-flash (high)`；高耦合或 2-strike 升级给 `gemini-4-neon (high)`（每根会话自动升级上限 3 次，超限返回 `ESCALATION_CAP` 触发 4 行 Decision Packet）。
   - 签发并持久化 `[COMPOSITE-TICKET: <taskId>]` 到内存与 `<dataDir>/tickets/<taskId>.json`。
2. **子白板激活**：Lead 调 `subagent` 发送包含 `[COMPOSITE-TICKET: <taskId>]` 的 prompt（若漏掉 Ticket，Lead 的 `ctx.tools.guard` 会硬拦截）。
3. **动态挂载**：
   - 子白板收到 `user/message` 事件提取 Ticket ID 并绑定到自身 `session.id`。
   - `composite:injected` 动态拼装 `promptStore.renderIds(ticket.fragments)` + `ticket.rolePrompt` + 边界说明。
   - 所有自定义工具通过 `when({ agent })` 按 `ticket.capabilities` 动态显隐。
   - `write` / `edit` / `pwsh` / `subagent` 受 `ctx.tools.guard` 硬保护（校验 `writeScope` 边界并禁止 Flash 越权自升 Neon）。

## 3. 并发与互斥契约

| 资源 / 预设 | 并发策略 | 触发条件 |
|---|---|---|
| `sw-native` / `sw-assembly` | 共享 `solidworks` 单实例互斥组 | 任一 SW 任务在跑时拒绝第二个 SW 派单 |
| `eplan` | `eplan` 单实例互斥组 | 同一时刻只允许一个 EPLAN 写图任务 |
| `freecad-draft`（默认根板） | `freecad-draft-root` 互斥组 | `writeScope` 未提供 `board:<name>` 时串行保护，防覆盖同一块根板 |
| `freecad-draft`（独立命名子板） | **允许并行** | 各自提供不同 `writeScope: ["board:box1"]` vs `["board:box2"]`，并在子代理指令中要求 `board + create:true`；相同 `board:box1` 仍触发 `WRITE_SCOPE_CONFLICT` |
| 通用文件写任务 | 路径前缀互斥 | 任两项 `writeScope` 存在父子或相等重叠时触发 `WRITE_SCOPE_CONFLICT` |

## 4. `spec.json` 核心契约要点

- **约束文本**：`draft2spec.mjs` 优先读取草稿器 `design.requirements.constraints[].statement`（兼容旧 `text` / `label`）。
- **纯净 `electrical[]`**：仅从 `label`/`id` 识别真实电气件（电机、传感器、开关、急停、电控箱、接线盒等），自动排除「电机安装座 / 传感器支架 / 电控箱安装板」等结构安装件与 `desc` 误命中；同时保留带「占位」标注的真实电机。
- **自动推导**：缺省 `dims_mm` 从 `params` / `bbox` 推导；缺省 `envelope_mm` 从所有非占位零件包围盒推导。
- **级联失效**：`mergeSpec` 与 `markItem` 检测到零件几何签名（2.0.0 为 `cad.geomKey`，旧称 `geomSig`）变化或显式标 `stale` 时，自动沿 `deps` 向下游零件及 `ASM-MAIN` 级联置 `stale` 并清空 `reopened`。
- **PTC 输出强校验铁律**：所有注册给 PTC 的自定义工具，凡 `output.schema` 声明为 `{ type: 'string' }` 的字段，返回值必须为字符串（缺省返 `''` 或省略键），绝不能返回 `null`。
