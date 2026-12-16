# 技术架构说明（ARCHITECTURE）

> **2.0.0 说明**：本套件已精简为 `sw-native` / `sw-assembly` 两个默认启用预设，旧 `composite*` 编排模块已移除，FreeCAD / EPLAN 仅保留源码并默认停用。下文部分章节仍包含 1.x 的完整模块描述；2.0 的实际入口与配置以 README 和 `cordis.patch.yml` 为准。

## 1. 分层总览

`dsh-engineering-suite` 按 **运行时边界** 划分为 5 层：共享基础设施层、统一宿主入口层、统一浏览器客户端层、7 预设隔离作用域层、外部 CAD/ECAD 进程桥接层。

```mermaid
flowchart TD
    subgraph Client["浏览器客户端层（单一合并包 src/client.js）"]
        C1["composite 设置页<br/>/api/composite-prompt/*"]
        C2["freecad 右栏画板 & .draftboard 预览<br/>/api/freecad-draft/* (SSE)"]
        C3["sw-3d-preview 3D 成果预览<br/>/sw3d/* (内置 three.cjs)"]
    end

    subgraph Host["DSH Host 层（单一裸名入口 src/index.js）"]
        H0["engineering-suite-host<br/>挂载三套同源 HTTP/SSE 面"]
        H1["composite-checkpoint-compact<br/>仅对 composite* 生效的 120k 检查点压缩"]
        H2["composite-translator<br/>片段中英对照翻译"]
    end

    subgraph Shared["共享核心库（src/shared/）"]
        S1["http-guard.js<br/>统一宿主准入 + 环回同源校验"]
        S2["preset-surface.js<br/>统一提示词遮蔽 + 弹性 tools.restrict"]
        S3["mcp-launcher.js<br/>统一 stdio MCP 节点定位与挂载"]
        S4["experience-nudge.js<br/>统一目标/交付收尾经验提醒"]
        S5["workflow/<br/>draft2spec.mjs + runner.mjs + spec.schema.json"]
    end

    subgraph Presets["7 个隔离预设作用域（cordis.patch.yml）"]
        P1["composite / composite-blank / composite-ro<br/>order 3..5"]
        P2["freecad-draft<br/>order 6"]
        P3["sw-native / sw-assembly<br/>order 7..8"]
        P4["eplan<br/>order 9"]
    end

    subgraph Bridges["外部本地进程（stdio MCP + C# COM/API）"]
        B1["SW MCP Server -> Broker -> SwBridge.exe -> SOLIDWORKS"]
        B2["EPLAN MCP Server -> EplanBridge -> EPLAN P8 2.9"]
    end

    Client <--> Host
    Host --> Shared
    Presets --> Shared
    P3 <--> B1
    P4 <--> B2
```

## 2. 合并后的核心架构约束

### 2.1 裸名宿主行与单一浏览器包契约
DSH 的 `dsh-client-modules` 仅将 `cordis.patch.yml` 中 **行名等于裸包名**（`name: 'dsh-engineering-suite'`）的行作为 `dsh.client` 来源，且每个包只能暴露一份 `./client`。

- **Host 侧（`src/index.js`）**：单一裸名行通过 `ctx.plugin(...)` 依次挂载 `composite-prompt`、`freecad-draft`、`sw-3d-preview` 三个子插件，每个子插件捕获异常互不拖垮，路由前缀完全正交：
  - `/api/composite-prompt/*`
  - `/api/freecad-draft/*`
  - `/sw3d/*`
- **Client 侧（`scripts/build-client.mjs` → `src/client.js`）**：构建脚本将三份独立子客户端源码以同步 `__ModuleLoader__` 劫持闭包包裹进同一个 `window.__ModuleLoader__.load({ id: 'dsh-engineering-suite', ... })`。
  - 顶层只声明最小公共依赖 `inject: ['slots']`；
  - 每个子客户端按各自声明的额外服务（如 `locale`、`documentPreviews`）通过 `ctx.inject(extra, ...)` 独立延迟挂载，避免一个可选服务缺席阻塞其余两套 UI。

### 2.2 预设级工具与提示词严格隔离
所有专业工具都注册在各自 `@deepseek-ai/dsh-agent-preset` 的 `plugins:` 子作用域内，绝不污染其他模式：

- `composite-checkpoint-compact` 虽为全局行，但通过 `isCompositePreset(presetOf(ctx, session))` 严格门控，仅对 `composite` / `composite-blank` / `composite-ro` 生效，绝不干预 `freecad-draft`、`sw-*`、`eplan`、`ptc`、`cordis` 等其他预设或 `dsh-native-pack` 的压缩面板。
- `sw-native` / `sw-assembly` 与 `eplan` 各自通过 `shared/mcp-launcher.js` 在预设作用域内挂载 MCP 客户端，工具面互不可见。
- `composite-blank` 与 `composite-ro` 采用 **父级 Ticket 动态注入架构**：基础提示词极简无废话，自定义工具按 `when({ agent })` 动态显隐，写工具与 Neon 升级通过 `ctx.tools.guard` 在运行期硬拦截。

### 2.3 共享核心库设计（`src/shared/`）

| 模块 | 解决的原痛点 | 复用方 |
|---|---|---|
| `src/shared/http-guard.js` | 原 3 个插件各自拷贝 `hostRejection` / `isTrusted` / `writeJson` | `composite/index.js`、`freecad/index.js`、`sw/preview/index.js` |
| `src/shared/preset-surface.js` | 原 3 个插件重复手写 `systemPrompt` 遮蔽与异步 `bili` 工具重扫 | `composite/preset-prompt.js`、`sw/preset/*`、`eplan/preset/*` |
| `src/shared/mcp-launcher.js` | 原 SW/EPLAN 各自维护 Node/Electron 解释器探测与动态 `import('@deepseek-ai/dsh-mcp-client')` | `sw/preset/sw-mcp-link.js`、`eplan/preset/mcp-link.js` |
| `src/shared/experience-nudge.js` | 原 SW/EPLAN 重复编写 `tools/execute` 收尾钩子 | `sw/preset/experience-nudge.js`、`eplan/preset/experience-nudge.js` |
| `src/shared/workflow/` | 原通过脆弱相对路径 `../../../工作流本体/工具/` 引用 | `composite/spec-bridge.js` 及独立 CLI |

### 2.4 数据目录零迁移兼容
合并为 `dsh-engineering-suite` 后，所有既有运行态目录均保持原路径，升级无需迁移历史数据：

- **复合提示词片段库与副手记忆**：`<profile>/composite-prompt/`（`data-dir.js` 同时识别 `dsh-engineering-suite` 与历史 `dsh-composite-preset`）
- **FreeCAD 草稿板**：`$DSH_HOME/draft/boards/<boardKey>/` 与工作区 `drafts/*.draftboard`
- **SW MCP 状态与 3D 预览缓存**：`%LOCALAPPDATA%\sw-mcp`、`%LOCALAPPDATA%\sw-3d-preview`
- **EPLAN 知识库与桥接状态**：模块内置 `src/modules/eplan/knowledge/` 与本机 EPLAN 目录
