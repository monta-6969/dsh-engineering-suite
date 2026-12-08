# dsh-engineering-suite（工程自动化统一套件）

将原有 4 个独立工程插件（`dsh-composite-preset`、`dsh-freecad-draft`、`dsh-sw-preset`、`dsh-eplan`）与 `工作流本体` 引擎合并为单一 DeepSeek Harness（DSH）插件包：

- **保留全部 7 个预设分类**，按工程流水线统一排序（`order 3..9`），零破坏兼容原有预设 ID 与会话。
- **共享核心库与单一依赖树**：抽取 `src/shared/` 消除跨插件重复代码；合并 `@modelcontextprotocol/server`、`zod`、`pdfjs-dist` 至单一 `package.json`。
- **单宿主裸名入口 + 确定性合并浏览器包**：一次挂载三套 Web UI（复合片段设置页 + FreeCAD 实时草稿板 + SOLIDWORKS 3D 成果预览）。

## 7 个预设分类与工程流水线

| Order | Preset ID | 名称 | 职责与边界 | 对应模块 |
|---:|---|---|---|---|
| 3 | `composite` | 复合子个体 | 只读调度层与个人工程副手；管控 `spec.json` 账本、上下文段拼装、白板 Ticket 动态注入与 Flash/Neon 路由 | `src/modules/composite` |
| 4 | `composite-blank` | 复合子个体·白板 | 可写供拼接白板；极简外壳，角色规范/片段/能力/`writeScope` 全由父级 Ticket 动态注入 | `src/modules/composite` |
| 5 | `composite-ro` | 复合子个体·只读白板 | 物理只读供拼接白板；剔除写文件与终端工具签名 + `run_code` 只读护栏 | `src/modules/composite` |
| 6 | `freecad-draft` | freecad 草稿 | 机械概念与装配实时草稿板（支持右栏 3D 预览、视线同步、跨会话 `board` 与 `create:true` 独立并行子板） | `src/modules/freecad` |
| 7 | `sw-native` | sw建模自动化 | SOLIDWORKS 2026 原生参数化零件与工程图（直连 MCP + C# SwBridge） | `src/modules/sw` |
| 8 | `sw-assembly` | sw装配体自动化 | SOLIDWORKS 2026 装配体、配合与位姿变换自动保名 | `src/modules/sw` |
| 9 | `eplan` | eplan绘图自动化 | EPLAN Electric P8 2.9 电气原理图、录屏摘要、经验手册与技能按需加载 | `src/modules/eplan` |

## 快速命令

```powershell
# 安装共享依赖（仅根目录一份 node_modules）
npm install

# 重新生成 FreeCAD 渲染内核 + 统一浏览器包 src/client.js
npm run build

# 一致性防漂移检查（meshcodec / freecad client+worker / unified client.js）
npm run check

# 运行全套离线回归测试（shared + integration + workflow + composite + freecad + sw + eplan）
npm test
```

## 技术文档导航

| 文档 | 用途 | 适合什么时候看 |
|---|---|---|
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 总体分层架构、Host/Client/Preset 装配机制、共享库与存储兼容 | 理解全局设计、排查加载/隔离/路由冲突 |
| [docs/MODULE-MAP.md](./docs/MODULE-MAP.md) | 全仓目录与文件级定位索引（“改什么去哪找”） | 快速定位具体功能或 Bug 所在源码 |
| [docs/CALL-FLOWS.md](./docs/CALL-FLOWS.md) | 端到端工程调用链路、Ticket 注入、互斥锁与 MCP/Bridge 协议 | 调试跨预设调度、草稿同步、SW/EPLAN 交接 |
| [docs/OPTIMIZATION-GUIDE.md](./docs/OPTIMIZATION-GUIDE.md) | 已知瓶颈、扩展配方、构建/测试矩阵与排障手册 | 二次开发、新增预设/片段、性能与稳定性优化 |
