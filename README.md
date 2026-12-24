# 工程派发与 CAD 工具

在 DSH 的 **工程主控** 会话里描述目标。主控可以读文件、维护已确认的用户意图、按能力组队。执行者使用订单里的工具，组长可以继续分派。普通会话沿用 DSH 的原设置。

- [工程派发的配置与能力](./docs/ENGINEERING-DISPATCH.md)
- [演示输入、实测与完整回报](../交付报告-2026-12-21.md)
- 在本目录运行 `node scripts/verify-dsh.mjs`，用脚本驱动 DSH 文件工具和 SW 目录。加 `--luna-low` 让 GPT-6 Luna Low 读取两份文件，或加 `--luna-sw` 让它调用三次 SW 工具目录。这两种测试都在临时目录工作，无需启动 SOLIDWORKS。
- SW 预设和工程执行预设从 `sw-background.js` 进入后台服务。并发数沿用本机通道配置，每个实例按顺序处理写操作。工程执行预设预载装配、装配检查和质检，子代理只收到派单所选的工具。

以下默认项对应套件内置的 CAD 专项预设。工程主控和工程执行通过本机 profile 单独启用。

## 默认启用的预设

> 下表只描述本仓库自带 `cordis.patch.yml` 的默认项；桌面 profile 在它之上另加了工程主控/执行预设与若干既有专项预设，见 [docs/ENGINEERING-DISPATCH.md](./docs/ENGINEERING-DISPATCH.md)。

| Order | Preset ID | 名称 | 职责 |
|---:|---|---|---|
| 6 | `freecad-draft` | freecad 草稿 | FreeCAD 概念骨架、约束定位、功能探针（`draft_probe`）与装拆/行程可行性验证（`realize`）草稿板（+ 170k T3 压缩策略） |
| 7 | `sw-native` | sw建模自动化 | SOLIDWORKS 2026 零件建模、图纸与交付：后台实例 + 170k T3 压缩策略 |
| 8 | `sw-assembly` | sw装配体自动化 | SOLIDWORKS 2026 装配、配合、干涉检查与交付：后台实例 + 170k T3 压缩策略 |

三个预设都通过 `dsh-coding-next-preset/t3code-compaction.js` 挂载 170k / 20k / 220k 的 T3 Code（ACP）长会话压缩策略；`dsh-coding-next-preset`（`^0.7.6`）已写入 `dependencies`，安装本套件时会一并安装。SW 预设使用 `sw-background.js` 后台服务，同一实例的操作顺序执行。

**已停用但保留源码**（默认不挂载）：

- `eplan`：`src/modules/eplan/`

如需恢复 EPLAN：参照 git 历史 / `src/modules/eplan/cordis.patch.yml` 恢复 `preset-eplan` 预设行（并把 `engineering-suite-host` 的 `eplan` 配置放开）。旧 `composite` / `composite-blank` / `composite-ro` 预设与模块已在 2.0.0 移除；`src/shared/workflow/` 的统一 `spec.json` 工作流引擎仍保留。

## 安装

适用于 Windows 上的 DSH Desktop / `dsh` CLI（DSH `0.3.0-rc.2` 起的 0.3.0 系列与 `0.4.0-alpha.1`；Node.js `>=22.19.0`；SOLIDWORKS 自动化需本机安装 SOLIDWORKS 2026）。

**方式一：从 GitHub 安装**

```sh
dsh plugin --profile <profile> add github:monta-6969/dsh-engineering-suite
```

**方式二：从 Release tarball 安装**

```sh
dsh plugin --profile <profile> add https://github.com/monta-6969/dsh-engineering-suite/releases/latest/download/dsh-engineering-suite.tgz
```

**方式三：本地目录联调（`link:`）**

```jsonc
// <profile>/package.json
{
  "dependencies": {
    "dsh-engineering-suite": "link:D:/path/to/dsh-engineering-suite"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-engineering-suite"]
    }
  }
}
```

安装后重启宿主，或在「插件」页启用本 bundle。

## 配置

`cordis.patch.yml` 的 `engineering-suite-host` 行支持：

```yaml
config:
  freecad:
    enabled: true       # 内置 preset-freecad-draft 已启用；设为 false 可停用 FreeCAD 宿主面
    autoOpen: false
  swPreview:
    extToken: ''
    extTokenScopes: ['read']
```

- `freecad.enabled`：是否挂载 `/api/freecad-draft/*` 的 Host 半边；默认 `true`（内置 `preset-freecad-draft` 已随包启用）；设为 `false` 可停用，同时需停用/移除 `preset-freecad-draft` 行。
- `swPreview.extToken` / `extTokenScopes`：`/sw3d/*` 3D 成果预览的外部访问令牌配置；默认只读。`read` 只覆盖不落盘的路由（`/sw3d/ping`、`/sw3d/three.js`、`/sw3d/sketches`、标注 GET）；`/sw3d/mesh`（生成 S3DM 缓存）与 `/sw3d/resolve`（更新 recent 索引）虽然也是 GET，但会写盘，和 `/sw3d/handoff`、`/sw3d/snapshot`、标注 POST 一样需要显式授予 `write`。含空白或逗号的 token 视为未配置（外部访问关闭，fail-closed），因为这种值无法作为 Bearer 凭据发送。
- `/sw3d/*` 与 `/api/freecad-draft/*` 的浏览器准入沿用 DSH 的请求来源策略：环回、`webServer.host` 绑定的本机地址与 `trustedHosts` 都按宿主 `connection.admit()` 的裁决；异源 Origin、跨站请求、未信任 Host 与缺失凭据仍由宿主/插件拒绝。离线单测没有宿主栅栏时才退回「环回 + 同源」兜底。
- 三个预设内的 `t3code-compaction` 行来自 `dsh-coding-next-preset`，可按需覆盖 `mode` / `forceCompactTokens` / `turnCompactTokens` / `turnDeltaTokens`。

## 兼容性

- `engines.dsh`：`>=0.3.0-rc.2 <0.4.0-0 || ^0.4.0-alpha.1`；0.3.0-rc.4 已复核，本版在 0.4.0-alpha.1 桌面加载运行、离线测试全部通过（`npm test`、`npm run check`、`npm run test:sw:offline`、`npm run test:eplan:offline`）。
- `engines.node`：`>=22.19.0`。
- `peerDependencies`：`@deepseek-ai/dsh-mcp-client` `^0.3.0-rc.2 || ^0.4.0-alpha.1`；lock 固定为 `0.3.0-rc.2`（Cordis `4.2.1`）。`0.2.0-rc.2` 在 Cordis 4.2.1 上会以 `cannot get property "root" without inject` 挂载失败，属已知不兼容版本。
- `dependencies`：`dsh-coding-next-preset` `^0.7.6`（T3 压缩策略）、`@modelcontextprotocol/server`、`pdfjs-dist`、`zod`。
- 0.4.0-alpha.1 升级指南中本套件涉及的变更：事件监听已全部为 `{ prepend: true }` 对象写法；`connection.authentication` 等关联服务键为兼容 0.3.0-rc.x 仍沿用 `.` 写法（0.4.0-alpha.1 的 Cordis 仍无告警兼容该写法）；未使用 `agentCarrier` / `parentAgentOptionsForDelegation` 等被移除的导出。`tools.restrict()` 的未知工具报错文案从 `global` 改为 `inherited` 已在 EPLAN 预设的 `restrict-tools.js` 中同时兼容两种文案。
- 安装依赖请使用 `npm ci` 严格对齐 `package-lock.json`（不要沿用旧的 `node_modules`）；可用 `npm ls @deepseek-ai/dsh-mcp-client --depth=0` 核对实际版本。`shared/mcp-launcher.js` 会等待 `ctx.plugin()` 的 Cordis 真正完成激活（含首次 MCP 连接/工具同步）后才返回成功并打印成功日志；失败时在 stderr 输出真实原因并返回 `false`，不会把未挂载的客户端误报为成功。

## 工作流规格（2.0.0）与 1.x 迁移

`src/shared/workflow/` 的 `spec.json` 在 2.0.0 使用文件戳证据：`cad.fileStamp` / 装配 `fileStamp` 为 `{ size, mtimeMs }`，`cad.geomKey` 为几何签名，`cad.evidenceVersion` 记录证据版本，`verify` 保存 `designRevision`、`batchId`、`capturedAt`、`checkedAt` 与本次重开实测读数；不再使用 1.x 的 `sha256`、`artifactHash`、`geomSig`。完整字段见 [spec.schema.json](src/shared/workflow/spec.schema.json)，流程与命令见 [验收与状态.md](src/shared/workflow/验收与状态.md)。

1.x 旧规格（`verify` 里只有 `artifactHash`/`sha256` 等旧字段）**不会自动迁移**，直接 `check` 会报验收证据无效：

1. 备份旧 `spec.json`；把 `project.sourceRev` 统一为有限数字（如 `"5"` → `5`）。
2. 把所有 `verified` 的零件/装配改回 `pending` 或 `stale`，并重置 `verify`；删除不再使用的 `sha256` / `geomSig`。
3. 把无法机检的 `mandatory` 指标（`N` 等单位、缺失 target、纯文字 constraints）改为 `mandatory: false` 或补齐可验收的 `mm`/`deg`/`°` 目标与公差。
4. 运行 `node src/shared/workflow/runner.mjs check <spec>`，然后逐项重新执行 `evidence` → 重开回读 → `mark verified`。旧哈希不能改名字继续充当 2.0.0 证据。

## 快速命令

```powershell
# 安装依赖（严格按 package-lock；仅根目录一份 node_modules）
npm ci

# 重新生成 FreeCAD 渲染内核 + 统一浏览器包 src/client.js
npm run build

# 一致性防漂移检查（meshcodec / freecad client+worker / unified client.js）
npm run check

# 运行默认回归：shared + integration + workflow + SW 快测（门禁/状态/2.0 回归）+ EPLAN 原有用例
npm test

# 扩展离线套件（可选，耗时较长）
npm run test:sw:offline     # 全部 77 个安全离线 SW 测试；不做真实 COM/不碰 SOLIDWORKS
npm run test:eplan:offline  # 全部 33 个 EPLAN 离线测试；临时沙箱隔离 LOCALAPPDATA/TEMP
```

当前 `npm test`、`npm run test:sw:offline`、`npm run test:eplan:offline` 均通过。`test:sw:offline` 需要本机没有正在运行的 SOLIDWORKS（脚本会检测并拒绝）；45 个 `LIVE_ONLY` SW 测试（真实 COM/交付/UI）不包含在离线套件里，需在真实 SOLIDWORKS + 临时文档下人工执行。

## 技术文档导航

| 文档 | 用途 |
|---|---|
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 总体分层架构、Host/Client/Preset 装配机制、共享库与存储兼容 |
| [docs/MODULE-MAP.md](./docs/MODULE-MAP.md) | 全仓目录与文件级定位索引（“改什么去哪找”） |
| [docs/CALL-FLOWS.md](./docs/CALL-FLOWS.md) | 端到端工程调用链路、互斥锁与 MCP/Bridge 协议 |
| [docs/OPTIMIZATION-GUIDE.md](./docs/OPTIMIZATION-GUIDE.md) | 构建/测试矩阵与排障手册 |
| [docs/ENGINEERING-DISPATCH.md](./docs/ENGINEERING-DISPATCH.md) | 多级工程派发的接入、配置、提示词/工具装配、角色工具根与守卫、状态恢复、验证结果与边界 |
| [docs/FINAL-CONSTRUCTION-2026-12-21.md](./docs/FINAL-CONSTRUCTION-2026-12-21.md) | 2026-12-21 收尾施工总报告：真实桌面 trace、修复根因、测试数字、Codex 安装状态与尚未验证项 |
| [docs/EXTERNAL-AGENT-ADAPTATION.md](./docs/EXTERNAL-AGENT-ADAPTATION.md) | 外部 Agent（ACP/CLI/app-server）接入：保留对方系统提示词，同时不丢 `agent.md`/MCP，按官方通道与限制自适应 |
| [docs/REAL-RUN-2026-12-20-session-e9da.md](./docs/REAL-RUN-2026-12-20-session-e9da.md) | 首次真实桌面会话复核：A 未生效的根因、证据与 `agent-preset/selected` 修复 |
| [src/shared/workflow/验收与状态.md](./src/shared/workflow/验收与状态.md) | 2.0.0 工作流状态、强制指标、同步/回退与 1.x 迁移步骤 |

> 2.0.0 说明：上述文档保留 1.x 时期的完整模块描述，其中 `composite*` 与默认启用预设列表已过时；2.0 的实际启用项以本 README 与 `cordis.patch.yml` 为准，源码以 `src/` 为准。

## 许可

[MIT](LICENSE) © monta-6969
