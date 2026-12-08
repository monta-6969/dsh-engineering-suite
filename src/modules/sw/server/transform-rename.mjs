/**
 * 装配体位姿变换（componentRotate / componentTranslate）后的实例名自动恢复。
 *
 * 背景（见 CHANGELOG-gap.md）：SOLIDWORKS 在 SetTransformAndSolve3 完成后会把自定义实例名
 * 弹回默认名（桥接器返回 instanceNameDropped: true 及退回后的 component 实际名）。
 * 当检测到此现象且变换已生效时，自动补调一次独立的 componentRename 把自定义名恢复并存盘；
 * 若补改失败则如实保留 instanceNameDropped: true 与当前实际名，绝不伪造成功。
 */
export async function restoreInstanceNameAfterTransform({
  callBridge,
  designId,
  requestedComponent,
  bridgeResult,
}) {
  if (!bridgeResult || bridgeResult.applied !== true || bridgeResult.instanceNameDropped !== true) {
    return { out: bridgeResult, restored: false, renameResult: null }
  }
  const requested = typeof requestedComponent === 'string' ? requestedComponent.trim() : ''
  const current = typeof bridgeResult.component === 'string' ? bridgeResult.component.trim() : ''
  if (!requested || !current || requested === current) {
    return { out: bridgeResult, restored: false, renameResult: null }
  }
  try {
    const renamed = await callBridge('componentRename', {
      ...(designId ? { designId } : {}),
      component: current,
      instanceName: requested,
    })
    const ok = renamed?.renamed === true
    const resolvedName = (typeof renamed?.name === 'string' && renamed.name.trim()) ? renamed.name.trim() : (ok ? requested : current)
    const renameResult = {
      previous: current,
      requested,
      resolvedName,
      renamed: ok,
      via: renamed?.via ?? null,
      saved: renamed?.saved === true,
    }
    return {
      out: {
        ...bridgeResult,
        component: resolvedName,
        instanceNameDropped: !ok,
        instanceNameRestored: ok,
        instanceNameRestore: renameResult,
      },
      restored: ok,
      renameResult,
    }
  } catch (error) {
    const renameResult = {
      previous: current,
      requested,
      resolvedName: current,
      renamed: false,
      via: null,
      saved: false,
      error: error instanceof Error ? error.message : String(error),
    }
    return {
      out: {
        ...bridgeResult,
        component: current,
        instanceNameDropped: true,
        instanceNameRestored: false,
        instanceNameRestore: renameResult,
      },
      restored: false,
      renameResult,
    }
  }
}
