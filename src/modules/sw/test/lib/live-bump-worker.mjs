// 子进程：反复 bumpRevision，用于 review-live-concurrency.mjs 的跨进程 lost-update 回归。
// 用法：node live-bump-worker.mjs <review-live.mjs 路径> <dataDir> <designId> <rounds>
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modulePath, dataDir, designId, roundsRaw] = process.argv.slice(2)
const rounds = Number(roundsRaw)
const { bumpRevision } = await import(pathToFileURL(resolve(modulePath)).href)
for (let i = 0; i < rounds; i += 1) {
  bumpRevision({ dataDir, designId })
  bumpRevision({ dataDir, designId: 'shared' })
}
