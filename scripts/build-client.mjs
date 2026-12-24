#!/usr/bin/env node
/**
 * 确定性构建统一浏览器客户端包 `src/client.js`。
 *
 * 合并保留的浏览器半边：
 *   1. modules/freecad/client.js     右栏草稿板预览（源码保留，按配置启用）
 *   2. modules/sw/preview/client.js  右栏 3D 成果预览（STEP/SLDPRT/SLDASM/STL/OBJ）
 *   3. modules/dispatch/client.js    子代理对话中的实际能力标签
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const OUT_FILE = path.join(ROOT, 'src', 'client.js')

const SOURCES = [
  { key: 'freecad', rel: 'src/modules/freecad/client.js' },
  { key: 'sw3d', rel: 'src/modules/sw/preview/client.js' },
  { key: 'dispatch', rel: 'src/modules/dispatch/client.js' },
]

export function assembleClientBundle(rootDir = ROOT) {
  const sections = SOURCES.map(({ key, rel }) => {
    const abs = path.join(rootDir, rel)
    const raw = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')
    return [
      `    // ==================== SUB-CLIENT: ${key} (${rel}) ====================`,
      `    const ${key}Entry = captureSubModule('${key}', () => {`,
      raw,
      `    })`,
    ].join('\n')
  })

  return [
    '/*!',
    ' * dsh-engineering-suite —— 统一浏览器客户端包（由 scripts/build-client.mjs 自动生成，勿手改）。',
    ' * FreeCAD 实时草稿板、SOLIDWORKS 3D 预览和工程子代理能力标签。',
    ' */',
    'window.__ModuleLoader__.load({',
    "  id: 'dsh-engineering-suite',",
    '  factory(require) {',
    "    'use strict'",
    '',
    '    function captureSubModule(label, run) {',
    '      let captured = null',
    "      const root = typeof window !== 'undefined' ? window : globalThis",
    '      const previous = root.__ModuleLoader__',
    '      root.__ModuleLoader__ = {',
    '        load(entry) {',
    '          captured = entry',
    '        },',
    '      }',
    '      try {',
    '        run()',
    '      } catch (error) {',
    '        console.error(`[dsh-engineering-suite] sub-client ${label} load failed`, error)',
    '      } finally {',
    '        root.__ModuleLoader__ = previous',
    '      }',
    '      return captured',
    '    }',
    '',
    ...sections,
    '',
    '    const materialized = [',
    "      ['freecad', freecadEntry],",
    "      ['sw3d', sw3dEntry],",
    "      ['dispatch', dispatchEntry],",
    '    ]',
    '      .map(([label, entry]) => {',
    "        if (!entry || typeof entry.factory !== 'function') return null",
    '        try {',
    '          return { label, plugin: entry.factory(require) }',
    '        } catch (error) {',
    '          console.error(`[dsh-engineering-suite] sub-client ${label} factory failed`, error)',
    '          return null',
    '        }',
    '      })',
    "      .filter((item) => item && item.plugin && typeof item.plugin.apply === 'function')",
    '',
    '    return {',
    "      inject: ['slots'],",
    '      __subModules: materialized.map((item) => item.label),',
    '      apply(ctx) {',
    '        for (const { label, plugin } of materialized) {',
    "          const extra = Array.isArray(plugin.inject) ? plugin.inject.filter((dep) => dep !== 'slots') : []",
    '          const runApply = (targetCtx) => {',
    '            try {',
    '              plugin.apply(targetCtx)',
    '            } catch (error) {',
    '              console.error(`[dsh-engineering-suite] sub-client ${label} apply failed`, error)',
    '            }',
    '          }',
    "          if (extra.length > 0 && typeof ctx?.inject === 'function') {",
    '            ctx.inject(extra, runApply)',
    '          } else {',
    '            runApply(ctx)',
    '          }',
    '        }',
    '      },',
    '    }',
    '  },',
    '})',
    '',
  ].join('\n')
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const checkOnly = process.argv.includes('--check')
  const built = assembleClientBundle(ROOT)
  if (checkOnly) {
    const existing = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8').replace(/\r\n/g, '\n') : ''
    if (existing !== built) {
      console.error('src/client.js 与子模块客户端源码不一致；请运行 `node scripts/build-client.mjs` 重新生成。')
      process.exit(1)
    }
    console.log(`src/client.js 与子模块客户端一致 (${Buffer.byteLength(built)} bytes)`)
  } else {
    fs.writeFileSync(OUT_FILE, built, 'utf8')
    console.log(`已生成 ${OUT_FILE} (${Buffer.byteLength(built)} bytes, ${SOURCES.length} sub-clients)`)
  }
}
