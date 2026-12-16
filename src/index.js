/**
 * dsh-engineering-suite —— 精简工程自动化宿主入口（裸包名行）。
 *
 * 活跃宿主面：
 *   - /sw3d/*            SOLIDWORKS / STEP / STL 3D 成果预览与标注缓存
 * 保留源码但默认停用（需显式 config.freecad.enabled === true 才挂载）：
 *   - /api/freecad-draft/* FreeCAD 概念草稿板
 */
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

  if (config.freecad?.enabled === true) {
    mountSubPlugin(ctx, 'freecad-draft', freecadHost, {
      autoOpen: false,
      ...(config.freecad ?? {}),
    })
  }
  mountSubPlugin(ctx, 'sw-3d-preview', swPreviewHost, {
    extToken: '',
    extTokenScopes: ['read'],
    ...(config.swPreview ?? {}),
  })
}

export default { name, inject, apply }
