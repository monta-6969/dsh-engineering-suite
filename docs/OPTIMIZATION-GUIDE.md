# 优化与二次开发指南（OPTIMIZATION-GUIDE）

> **2.0.0 说明**：`composite` 模块与 `composite*` 预设已移除，FreeCAD / EPLAN 默认停用；下文涉及 composite 的修改流程已不再适用，2.0 实际入口见 README 与 `cordis.patch.yml`。

## 1. 常见改动与重建流程

### 修改 FreeCAD 几何/画板前端
```powershell
# 1. 修改 src/modules/freecad/{core.js,meshio.js,glb.js,client.js,...}
# 2. 先重建 FreeCAD 的 meshcodec/worker/client，再重建统一浏览器包 src/client.js
npm run build
# 3. 校验无漂移并跑全量单测
npm run check
npm test
```

### 修改复合子个体设置页或 SW 3D 预览前端
```powershell
# 修改 src/modules/composite/client.js 或 src/modules/sw/preview/client.js 后：
npm run build:client
npm run check
npm run test:shared
```

### 修改可拼接提示词片段库默认值
1. 编辑 `src/modules/composite/assets/prompt.default.json`（保持零废话、无自我介绍、英文单段不超过上限）。
2. 运行 `npm run test:composite`（包含 `self-check-prompt.mjs` 静态体检）。

### 修改 SW / EPLAN 预设裁剪或 MCP 启动参数
- 提示词段遮蔽 / `tools.restrict` 通用逻辑改 `src/shared/preset-surface.js`；
- MCP 解释器探测与超时改 `src/shared/mcp-launcher.js`；
- SW 专属环境变量（如 `SW_MCP_LANES`）改 `src/modules/sw/preset/sw-mcp-link.js`；
- SW C# 桥接源码在 `src/modules/sw/bridge/src/*.cs`，用 `powershell -ExecutionPolicy Bypass -File src/modules/sw/bridge/build.ps1` 重新编译 `SwBridge.exe`。

### 新增第 8 个工程预设
1. 在 `src/modules/<new-domain>/` 下新建独立子模块（Host 路由如需暴露则挂入 `src/index.js`，Client UI 则追加到 `scripts/build-client.mjs` 的 `SOURCES` 数组）。
2. 在 `cordis.patch.yml` 追加新的 `@deepseek-ai/dsh-agent-preset` 块，分配新的 `order`（如 `10`），并更新 `composite` 与 `composite-blank` 的 `allowedAgentPresets`。
3. 如属单实例桌面应用，在 `src/modules/composite/shared-state.js` 的 `MUTEX_GROUPS` 与 `src/shared/workflow/runner.mjs` 的 `EXCLUSIVE_PRESET_GROUPS` 登记互斥组。
4. 在 `test/suite-integration.test.mjs` 补充预设断言与子路径存在性检查。

## 2. 已知瓶颈与下一步高收益优化清单

| 优先级 | 领域 | 现状 / 瓶颈 | 建议优化方向 |
|---|---|---|---|
| **P0** | SW 装配稳定性 | 单进程连续插入大量零件/子装配时 SOLIDWORKS 偶发 `ntdll.dll 0xc0000374` 堆损坏 | 在 `src/modules/sw/server/server.mjs` 的 `assemble` 增加分批插入（如每批 <= 5 件自动存盘）+ `RPC_S_CALL_FAILED` 自动重连恢复 |
| **P1** | SW 预览客户端体积 | `src/modules/sw/preview/client.js` 内联了 90k 行 `three.cjs`，导致统一 `src/client.js` 约 3.5 MB | 改为浏览器侧按需懒加载 `/sw3d/three.js`（Host 侧已有该路由），可将 `src/client.js` 首屏体积缩减 80%+ |
| **P1** | FreeCAD 多板合板 | 当前已支持多子代理按 `board:<name>` + `create:true` 并行画模块草稿，但总装合板仍需人工或脚本拼装 | 新增 `draft_combine` 工具：按基准偏移把多个子板无损合入总装板并统一导出总装 `spec.json` |
| **P2** | `sw/preview/index.js` 接入共享栅栏（已完成） | `sw/preview` 与 `freecad` 的浏览器准入都调用 `src/shared/http-guard.js` 的 `checkLoopbackAccess()`（宿主 `connection.admit()` 优先；无宿主栅栏时才退回环回 + 同源兜底）；`extToken` 旁路仍只在 sw preview | 保持单一栅栏实现；新增 `/sw3d/*` 路由继续复用该 helper 并补 `ROUTE_SCOPES`（会写盘的路由必须是 `write`） |
| **P2** | 会话目录漂移防护 | 复用旧 DSH 会话切换为 `composite` 时会沿用旧 `cwd`（如旧项目路径与标题） | 在 `composite` `turn/start` 对比 `boundSpec` 与当前 `cwd`，若明显不匹配则在 `composite:anchor` 给出醒目路径提醒 |

## 3. 排障速查表

- **改完插件源码但桌面端 DSH 没生效**：Node ESM 模块缓存留在 Host 进程内，`plugin_manager` 会报 `restart-required`；彻底重启桌面端 DSH 即可加载新代码。
- **PTC 报 `tool "<name>" returned invalid output: must be a string`**：某工具把 `output.schema` 里的 `string` 字段返回成了 `null`；改为 `value ?? ''` 并在 `dispatch-liveness-gate.test.mjs` 的严格 schema 测试补一条用例。
- **`npm run check` 报 `src/client.js` 漂移**：修改子模块 `client.js` 后忘记跑 `npm run build:client`；重新生成即可。
- **SW/EPLAN MCP 工具突然消失但预设还在**：查看 DSH stderr 中的 `[sw]` / `[eplan]` 日志，常见原因是 `@deepseek-ai/dsh-mcp-client` 版本漂移或 `node.exe` 未找到（可用 `SW_MCP_NODE` / `EPLAN_MCP_NODE` 环境变量显式指定）。
