# dsh-engineering-suite（工程自动化执行底座）

面向 DeepSeek Harness（DSH）的精简工程自动化执行底座（2.0.0）：由 T3 Code（ACP）唯一主控，套件只保留 SOLIDWORKS 2026 执行手与共享工作流引擎；旧 `composite` 编排层已移除，FreeCAD 与 EPLAN 模块源码保留但在默认配置中停用。

## 默认启用的预设

| Order | Preset ID | 名称 | 职责 |
|---:|---|---|---|
| 7 | `sw-native` | sw建模自动化 | SOLIDWORKS 2026 零件建模、图纸与交付：单通道稳态 + 170k T3 压缩策略 |
| 8 | `sw-assembly` | sw装配体自动化 | SOLIDWORKS 2026 装配、配合、干涉检查与交付：单通道稳态 + 170k T3 压缩策略 |

两个预设都通过 `dsh-coding-next-preset/t3code-compaction.js` 挂载 170k / 20k / 220k 的 T3 Code（ACP）长会话压缩策略；`dsh-coding-next-preset`（`^0.7.5`）已写入 `dependencies`，安装本套件时会一并安装。

**已停用但保留源码**（默认不挂载）：

- `freecad-draft`：`src/modules/freecad/`
- `eplan`：`src/modules/eplan/`

如需恢复：在 `cordis.patch.yml` 中把 `engineering-suite-host.config.freecad.enabled` 改为 `true`（FreeCAD），或参照 git 历史 / 模块各自的 `cordis.patch.yml` 恢复 `preset-freecad-draft` / `preset-eplan` 预设行。旧 `composite` / `composite-blank` / `composite-ro` 预设与模块已在 2.0.0 移除；`src/shared/workflow/` 的统一 `spec.json` 工作流引擎仍保留。

## 安装

适用于 Windows 上的 DSH Desktop / `dsh` CLI（DSH `0.3.0-rc.1` / `0.3.0-rc.2`，Node.js `>=22.19.0`；SOLIDWORKS 自动化需本机安装 SOLIDWORKS 2026）。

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
    enabled: false      # 改为 true 才挂载 FreeCAD 宿主面
    autoOpen: false
  swPreview:
    extToken: ''
    extTokenScopes: ['read']
```

- `freecad.enabled`：是否挂载 `/api/freecad-draft/*` 的 Host 半边；默认 `false`。即使开启，也需按 `src/modules/freecad/cordis.patch.yml` 恢复 `preset-freecad-draft` 才能从界面使用。
- `swPreview.extToken` / `extTokenScopes`：`/sw3d/*` 3D 成果预览的外部访问令牌配置；默认只读。
- 两个预设内的 `t3code-compaction` 行来自 `dsh-coding-next-preset`，可按需覆盖 `mode` / `forceCompactTokens` / `turnCompactTokens` / `turnDeltaTokens`。

## 兼容性

- `engines.dsh`：`>=0.3.0-rc.1 <0.4.0-0`；已在 DSH 0.3.0-rc.2 上复核。
- `engines.node`：`>=22.19.0`。
- `peerDependencies`：`@deepseek-ai/dsh-mcp-client` `^0.3.0-rc.1`。
- `dependencies`：`dsh-coding-next-preset` `^0.7.5`（T3 压缩策略）、`@modelcontextprotocol/server`、`pdfjs-dist`、`zod`。

## 快速命令

```powershell
# 安装依赖（仅根目录一份 node_modules）
npm install

# 重新生成 FreeCAD 渲染内核 + 统一浏览器包 src/client.js
npm run build

# 一致性防漂移检查（meshcodec / freecad client+worker / unified client.js）
npm run check

# 运行全套离线回归测试（shared + integration + workflow + SW + 保留的 FreeCAD/EPLAN 离线用例）
npm test
```

当前 `npm test` 全部通过。

## 技术文档导航

| 文档 | 用途 |
|---|---|
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 总体分层架构、Host/Client/Preset 装配机制、共享库与存储兼容 |
| [docs/MODULE-MAP.md](./docs/MODULE-MAP.md) | 全仓目录与文件级定位索引（“改什么去哪找”） |
| [docs/CALL-FLOWS.md](./docs/CALL-FLOWS.md) | 端到端工程调用链路、互斥锁与 MCP/Bridge 协议 |
| [docs/OPTIMIZATION-GUIDE.md](./docs/OPTIMIZATION-GUIDE.md) | 构建/测试矩阵与排障手册 |

> 2.0.0 说明：上述文档保留 1.x 时期的完整模块描述，其中 `composite*` 与默认启用预设列表已过时；2.0 的实际启用项以本 README 与 `cordis.patch.yml` 为准，源码以 `src/` 为准。

## 许可

[MIT](LICENSE) © monta-6969
