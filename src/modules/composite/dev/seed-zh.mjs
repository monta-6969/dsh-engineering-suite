/**
 * One-off build step: fill `assets/prompt.default.json` with a seed Chinese
 * translation so the settings page has something to show before the user's first
 * save.
 *
 * This is NOT the runtime translator: the live queue uses the Host's
 * `ctx.translator` service (`index.js`), which honours the provider the user picks.
 * This script exists only to ship a starting reference, and it borrows the exact
 * fragment planner the runtime uses so seeded and runtime translations are shaped
 * identically.
 *
 *   node dev/seed-zh.mjs           # translate the segments that have no zh yet
 *   node dev/seed-zh.mjs --force   # retranslate every segment
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_MAX_FRAGMENT_CHARS, assembleTranslation, planFragments } from '../translate-split.js'
import { maskCode, unmaskCode } from '../code-mask.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ASSET = path.join(HERE, '..', 'assets', 'prompt.default.json')
const ENDPOINT = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t'
const FORCE = process.argv.includes('--force')
const DELAY_MS = 400
const ATTEMPTS = 3

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Translate one fragment through the anonymous Google endpoint.
 * @param {string} value
 * @returns {Promise<string>}
 */
async function translateFragment(value) {
  const url = `${ENDPOINT}&q=${encodeURIComponent(value)}`
  let lastError
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const payload = await response.json()
      const chunks = Array.isArray(payload?.[0]) ? payload[0] : []
      const translated = chunks
        .filter((chunk) => Array.isArray(chunk) && typeof chunk[0] === 'string')
        .map((chunk) => chunk[0])
        .join('')
      if (translated.trim().length === 0) throw new Error('empty translation')
      return translated
    } catch (error) {
      lastError = error
      if (attempt < ATTEMPTS) await sleep(DELAY_MS * attempt * 2)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/**
 * @param {string} value
 * @returns {Promise<string>}
 */
async function translateText(value) {
  const { text: masked, slots } = maskCode(value)
  const plans = planFragments(masked, DEFAULT_MAX_FRAGMENT_CHARS)
  const parts = []
  for (const plan of plans) {
    parts.push(await translateFragment(plan.text))
    await sleep(DELAY_MS)
  }
  return unmaskCode(assembleTranslation(plans, parts), slots)
}

const asset = JSON.parse(fs.readFileSync(ASSET, 'utf8'))
let changed = 0
let failed = 0

for (const id of asset.order ?? Object.keys(asset.segments)) {
  const segment = asset.segments[id]
  if (segment === undefined) continue
  const body = String(segment.en ?? '')
  if (body.trim().length === 0) continue
  if (!FORCE && String(segment.zh ?? '').trim().length > 0) continue

  const plans = planFragments(body, DEFAULT_MAX_FRAGMENT_CHARS)
  process.stdout.write(`${id.padEnd(14)} ${String(body.length).padStart(6)} chars → ${plans.length} 片 … `)
  try {
    const zh = await translateText(body)
    segment.zh = zh
    segment.zhAt = new Date().toISOString()
    segment.zhSource = 'seed'
    changed += 1
    process.stdout.write(`ok ${zh.length} chars\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`FAILED: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

if (changed > 0) {
  fs.writeFileSync(ASSET, `${JSON.stringify(asset, null, 2)}\n`, 'utf8')
}
process.stdout.write(`\n${changed} 段已写入种子译文，${failed} 段失败。\n`)
if (failed > 0) process.exitCode = 1
