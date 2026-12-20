#!/usr/bin/env node
// macOS, local only. Collect aggregate counters, never command lines or messages.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const [file, until, seconds = '15'] = process.argv.slice(2)
const interval = Number(seconds) * 1000
const deadline = Date.parse(until)
const duration = deadline - Date.now()
if (!file || !path.isAbsolute(file) || !/(Z|[+-]\d\d:\d\d)$/.test(until ?? '') ||
    !(duration > 0 && duration <= 48 * 3600_000) || ![10000, 15000].includes(interval)) {
  throw new Error('Usage: node load-sampler.mjs /absolute/private-dir/new.jsonl <ISO-end-with-zone, within 48h> [10|15]')
}
const limit = performance.now() + duration
process.umask(0o077)
const dir = path.dirname(file)
fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
const info = fs.lstatSync(dir)
if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
  throw new Error('Output directory must be private and owned by the current user')
}
const fd = fs.openSync(file, 'wx', 0o600)
const write = row => fs.writeSync(fd, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n')
let count = 0
let timer
let previous

function finish(reason) {
  clearTimeout(timer)
  write({ event: 'stop', reason, count })
  fs.closeSync(fd)
  process.exit(0)
}

function processCpu() {
  const groups = { WindowServer: 0, Orca: 0, cloud: 0 }
  const rows = execFileSync('/bin/ps', ['-A', '-o', '%cpu=,comm='], {
    encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 ** 2,
    stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C' }
  })
  for (const row of rows.split('\n')) {
    const name = path.basename(row.trimEnd())
    const group = name === 'WindowServer' ? 'WindowServer'
      : row.includes('/Orca.app/') ? 'Orca'
      : /^(fileproviderd|cloudd|bird|iCloudDrive|CloudDocs)$/.test(name) ? 'cloud' : null
    if (group) groups[group] += parseFloat(row) || 0
  }
  for (const key of Object.keys(groups)) groups[key] = +groups[key].toFixed(1)
  return groups
}

function remaining() {
  return Math.min(deadline - Date.now(), limit - performance.now())
}

function sample() {
  if (remaining() <= 0) return finish('deadline')
  const now = Date.now()
  let idle = 0
  let total = 0
  for (const { times } of os.cpus()) {
    idle += times.idle
    total += Object.values(times).reduce((a, b) => a + b, 0)
  }
  const delta = previous ? total - previous.total : 0
  const row = {
    event: 'sample', intervalMs: previous ? now - previous.now : null,
    load: os.loadavg().map(x => +x.toFixed(3)), cpu: os.availableParallelism(),
    idlePct: delta > 0 ? +(100 * (idle - previous.idle) / delta).toFixed(1) : null,
    diskGiB: null, psPct: null
  }
  previous = { idle, total, now }
  try {
    const disk = fs.statfsSync(dir)
    row.diskGiB = +(disk.bavail * disk.bsize / 2 ** 30).toFixed(2)
  } catch { /* unavailable counters stay null */ }
  try { row.psPct = processCpu() } catch { /* never log raw ps output */ }
  write(row)
  count++
  timer = setTimeout(sample, Math.max(1, Math.min(remaining(), interval - (Date.now() - now))))
}

process.once('SIGTERM', () => finish('SIGTERM'))
process.once('SIGINT', () => finish('SIGINT'))
write({ event: 'start', pid: process.pid, deadline: new Date(deadline).toISOString(), intervalMs: interval })
sample()
