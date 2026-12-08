// 离线回归：验证装配体位姿变换（componentRotate / componentTranslate）后的实例名自动恢复。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { restoreInstanceNameAfterTransform } from '../server/transform-rename.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const serverSrc = readFileSync(join(here, '..', 'server', 'server.mjs'), 'utf8')

// 1. 源码接入检查：componentRotate 与 componentTranslate 两处都必须走自动保名
assert.ok(serverSrc.includes("import { restoreInstanceNameAfterTransform } from './transform-rename.mjs'"))
const calls = [...serverSrc.matchAll(/restoreInstanceNameAfterTransform\(/g)]
assert.equal(calls.length, 2, `server.mjs 应在 componentRotate 与 componentTranslate 两处调用保名，实际 ${calls.length} 处`)

// 2. instanceNameDropped=true 且补改成功 -> 恢复自定义名、清掉 dropped 标志
{
  const seen = []
  const res = await restoreInstanceNameAfterTransform({
    designId: 'asm-1',
    requestedComponent: 'probe-b',
    bridgeResult: {
      applied: true,
      componentRequested: 'probe-b',
      component: 'CADPROBE-A-2',
      instanceNameDropped: true,
    },
    callBridge: async (op, params) => {
      seen.push({ op, params })
      return { requested: 'probe-b', previous: 'CADPROBE-A-2', name: 'probe-b', renamed: true, via: 'IFeature.Name', saved: true }
    },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].op, 'componentRename')
  assert.deepEqual(seen[0].params, { designId: 'asm-1', component: 'CADPROBE-A-2', instanceName: 'probe-b' })
  assert.equal(res.restored, true)
  assert.equal(res.out.component, 'probe-b')
  assert.equal(res.out.instanceNameDropped, false)
  assert.equal(res.out.instanceNameRestored, true)
  assert.equal(res.out.instanceNameRestore.saved, true)
}

// 3. 补改失败或抛错 -> 如实保留退回名与 instanceNameDropped=true，绝不伪造成功
{
  const res = await restoreInstanceNameAfterTransform({
    designId: 'asm-1',
    requestedComponent: 'probe-b',
    bridgeResult: {
      applied: true,
      componentRequested: 'probe-b',
      component: 'CADPROBE-A-2',
      instanceNameDropped: true,
    },
    callBridge: async () => {
      throw new Error('COM busy')
    },
  })
  assert.equal(res.restored, false)
  assert.equal(res.out.component, 'CADPROBE-A-2')
  assert.equal(res.out.instanceNameDropped, true)
  assert.equal(res.out.instanceNameRestored, false)
  assert.match(res.out.instanceNameRestore.error, /COM busy/)
}

// 4. 未丢名或未生效 -> 不发额外 COM 调用
{
  let called = 0
  const unchanged = await restoreInstanceNameAfterTransform({
    designId: 'asm-1',
    requestedComponent: 'probe-a',
    bridgeResult: { applied: true, component: 'probe-a', instanceNameDropped: false },
    callBridge: async () => { called += 1; return {} },
  })
  assert.equal(called, 0)
  assert.equal(unchanged.restored, false)
  assert.equal(unchanged.out.component, 'probe-a')
}

console.log('PASS  transform-rename (all assertions passed)')
