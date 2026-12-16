# 模块与源码定位图（MODULE-MAP）

> **2.0.0 说明**：`src/modules/composite/` 已删除；活跃模块为 `src/modules/sw/`（SW 执行预设与 3D 预览），`src/modules/freecad/` 与 `src/modules/eplan/` 仅保留源码并默认停用。下文关于 composite 的路径已不存在，2.0 实际入口见 README 与 `cordis.patch.yml`。

本手册按 **“要改什么 → 去哪个文件”** 组织，便于快速定位和二次优化。

## 1. 顶层骨架

```text
dsh-engineering-suite/
├── package.json                 # 统一清单、exports、dsh.client.inject、共享依赖与测试脚本
├── cordis.patch.yml             # 唯一装配清单：1 裸名宿主行 + 2 辅助行 + 7 个有序预设 (order 3..9)
├── icon.svg / locale/*.json     # 套件图标与中英元数据
├── scripts/
│   └── build-client.mjs         # 将 3 份子客户端确定性合成为 src/client.js（支持 --check）
├── src/
│   ├── index.js                 # 统一 Host 入口：挂载 composite / freecad / sw3d 三套路由
│   ├── client.js                # [自动生成] 统一浏览器客户端包（勿手改）
│   ├── shared/                  # 跨模块共享核心库与工作流引擎
│   └── modules/                 # 4 个工程业务子模块（各自内聚）
│       ├── composite/
│       ├── freecad/
│       ├── sw/
│       └── eplan/
├── test/                        # 共享库测试 + 全套件集成/客户端 VM/端到端测试
└── docs/                        # 本套技术文档
```

## 2. 共享核心库（`src/shared/`）

| 文件 | 核心职责 | 关键导出 |
|---|---|---|
| `src/shared/http-guard.js` | Host 准入与环回校验、JSON 读写 | `hostRejection`, `isTrustedLoopback`, `checkLoopbackAccess`, `writeJson`, `readJsonBody` |
| `src/shared/preset-surface.js` | 提示段遮蔽、异步工具 `tools.restrict` 重扫 | `shadowPromptSections`, `createToolRestrictor`, `unknownGlobalTools` |
| `src/shared/mcp-launcher.js` | Node/Electron 解释器解析与 stdio MCP 挂载 | `resolveNodeExecutable`, `buildStdioMcpConfig`, `mountStdioMcp` |
| `src/shared/experience-nudge.js` | `update_goal`/交付收尾经验提醒钩子工厂 | `createExperienceNudgePlugin` |
| `src/shared/workflow/draft2spec.mjs` | `.draftboard` → `spec.json` 转换、电气过滤、包络/尺寸推导、增量合并级联 `stale` | `convertDraftToSpec`, `mergeSpec`, `classifyCategory`, `computeGeomSig` |
| `src/shared/workflow/runner.mjs` | 依赖拓扑派单、单实例互斥、`<=500` 字短单、SW 切片、强校验 `markItem` | `checkSpec`, `pickNextTasks`, `buildBrief`, `buildTaskSlice`, `markItem`, `cascadeStale` |
| `src/shared/workflow/checklists/*.md` | 5 张按需附加的工程红线检查卡 | `01-原理与构型` … `05-采购与比价` |

## 3. 子模块精准定位

### 3.1 `src/modules/composite/`（调度与双白板）
- `preset-prompt.js`：三预设（`lead`/`blank`/`readonly`）基础提示词、片段目录渲染、Ticket 动态注入段、`run_code` 只读护栏与 Lead Ticket 强制拦截。
- `dispatch-engine.js`：`dispatch_plan` / `dispatch_release`、Flash/Neon 异构路由（自动升级上限 3 次）、写锁与 `solidworks` / `eplan` / `freecad-draft-root` 互斥、`board:<name>` 并行分板锁、白板 `capabilities`/`writeScope` 护栏。
- `spec-bridge.js`：`eng_sync_draft` / `eng_status` / `eng_check` / `eng_next`（带 SW `slice`） / `eng_mark`，直连 `src/shared/workflow/`。
- `context-ledger.js`：`ctx_index` / `ctx_pin` / `ctx_pack`（过滤 thinking、<=6KB 内联或落 `.dsh-handoffs/`、最多 6 张图）。
- `liveness-gate.js`：`agent_health`（四态分类，严禁误杀 `progressing`）与 `verify_deliverable`。
- `checkpoint-compact.js`：复合系专属 `120k + 检查点` / `220k 兜底` 轮末空闲 `/compact` 触发器。
- `deputy-memory.js`：个人工程副手偏好持久化（全局 + 项目级 `.dsh-deputy.md`）。
- `prompt-store.js` + `assets/prompt.default.json` + `index.js` + `client.js`：6 段精简可拼接片段库与设置页。

### 3.2 `src/modules/freecad/`（FreeCAD 实时草稿板）
- `tools.js`：全部 `draft*` 工具（含 `board` 跨会话读写、`create: true` 独立命名子板、批准构型不变量拦截、外包工单 `draft_order`/`draft_accept`）。
- `core.js` / `design.js` / `workflow.js` / `measure.js`：参数化几何内核、设计意图状态机、机构运动/装拆可行性探针。
- `export.js` / `brep.js` / `meshio.js` / `glb.js`：精确 STEP AP242 BREP 与 STL/OBJ/GLB/3MF 导出。
- `index.js` / `host.js` / `gaze.js`：`/api/freecad-draft/*` 路由、SSE 推送、多板存储与右栏视线同步。
- `bundle.mjs` + `build.mjs` → `meshcodec.js` / `worker.js` / `client.js`：渲染内核注入构建链路。
- `tools/swimport.cs`：将导出 STEP 交给本机 SOLIDWORKS 存盘为 `.sldasm` 的轻量 C# 工具。

### 3.3 `src/modules/sw/`（SOLIDWORKS 建模、装配与 3D 预览）
- `preset/`：`sw-mcp-link.js`、`prompt-surface.js`、`restrict-tools.js`、`bili-bypass.js`、`experience-nudge.js`、`experience-digest.js`、`review-gate.js`。
- `server/server.mjs`：SW MCP 服务端主入口。
- `server/transform-rename.mjs`：装配体 `componentRotate` / `componentTranslate` 发生 `instanceNameDropped` 后的自动 `componentRename` 保名模块。
- `server/broker/`：常驻 SOLIDWORKS 实例通道池（`SW_MCP_LANES=4`）与写锁。
- `bridge/src/*.cs` + `bridge/build.ps1` + `bridge/bin/SwBridge.exe`：C# COM 桥接器。
- `preview/index.js` + `preview/client.js` + `preview/lib/*`：`/sw3d/*` 后端与内置 `three.cjs` 的 3D 预览前端。

### 3.4 `src/modules/eplan/`（EPLAN 电气绘图自动化）
- `preset/`：`mcp-link.js`、`bootstrap.js`（开工环境注入）、`skill-docs.js`、`knowledge-tool.js`、`prompt-surface.js`、`restrict-tools.js`、`experience-nudge.js`、`video-digest.js`、`video-tool.js`、`image-budget.js`（6/8 图硬预算门控）。
- `server/server.mjs` + `server/video.mjs`：EPLAN MCP 服务端与录屏关键帧/语音摘要引擎。
- `native/`：C# 桥接与 EPLAN 插件脚本；`skills/` 与 `knowledge/`：按需加载的绘图技能与经验手册。
