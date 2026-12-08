/**
 * dsh-engineering-suite —— 统一工程自动化宿主入口（裸包名行）。
 *
 * 一次挂载三套宿主 HTTP/SSE 面（各自路由前缀隔离，互不冲突，单面异常不拖垮其余面）：
 *   1. /api/composite-prompt/*  复合子个体可拼接提示词片段库设置与翻译队列
 *   2. /api/freecad-draft/*     FreeCAD 概念草稿板实时画布、SSE 与视线同步
 *   3. /sw3d/*                  SOLIDWORKS / STEP / STL 3D 成果预览与标注缓存
 *
 * 为什么合并到单一裸名入口：DSH 的 `dsh-client-modules` 仅将行名等于裸包名的行视为
 * `dsh.client` 浏览器包来源；三套宿主面合入同一裸名入口后，统一浏览器包 `src/client.js`
 * 在启动期即可一次装载全部 3 套 UI（设置页 + 右栏实时草稿板 + 3D 成果预览）。
 */
import * as compositeHost from './modules/composite/index.js'
import * as freecadHost from './modules/freecad/index.js'
import * as swPreviewHost from './modules/sw/preview/index.js'

export const name = 'engineering-suite'
export const inject = ['webServer', 'connection']

function mountSubPlugin(ctx, label, mod, subConfig) {
  try {
    if (typeof ctx?.plugin === 'function') {
      ctx.plugin(mod, subConfig)
    } else if (typeof mod?.apply === 'function') {
      mod.apply(ctx, subConfig)
    }
  } catch (error) {
    ctx?.logger?.error?.(
      `engineering-suite: 挂载宿主子模块 ${label} 失败: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}

  mountSubPlugin(ctx, 'composite-prompt', compositeHost, config.composite ?? {})
  mountSubPlugin(ctx, 'freecad-draft', freecadHost, {
    autoOpen: true,
    ...(config.freecad ?? {}),
  })
  mountSubPlugin(ctx, 'sw-3d-preview', swPreviewHost, {
    extToken: '',
    extTokenScopes: ['read'],
    ...(config.swPreview ?? {}),
  })
}

export default { name, inject, apply }
