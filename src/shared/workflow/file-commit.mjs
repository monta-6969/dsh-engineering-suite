import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function canonicalJson(data) {
  return JSON.stringify(data, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value)
}

export function snapshot(file) {
  let info
  try {
    info = fs.lstatSync(file)
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
  if (!info.isFile()) throw new Error('目标不是普通文件，未写入 ' + file)
  return fs.readFileSync(file)
}

export function assertCurrent(file, previous) {
  const now = snapshot(file)
  if (previous === null ? now !== null : !now?.equals(previous)) {
    throw new Error('读取后文件已变化，请重新核对 ' + file)
  }
}

// 共用同一个写锁。锁冲突时不抢占，进程异常退出后的锁保留进程号供核实。
export function commitFile(file, previous, data, beforeCommit) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lock = file + '.lock'
  const tmp = file + '.' + randomUUID() + '.tmp'
  let lockFd, created = false
  try {
    try {
      lockFd = fs.openSync(lock, 'wx')
    } catch (e) {
      if (e.code === 'EEXIST') throw new Error('文件正被占用，请核对写入进程 ' + lock)
      throw e
    }
    fs.writeFileSync(lockFd, String(process.pid))
    const fd = fs.openSync(tmp, 'wx')
    created = true
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    beforeCommit?.()
    assertCurrent(file, previous)
    if (previous === null) {
      fs.linkSync(tmp, file)
    } else {
      fs.renameSync(tmp, file)
      created = false
    }
  } finally {
    try {
      if (created) fs.unlinkSync(tmp)
    } finally {
      if (lockFd !== undefined) {
        fs.closeSync(lockFd)
        fs.unlinkSync(lock)
      }
    }
  }
}
