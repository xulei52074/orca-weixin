#!/usr/bin/env node
// Explicit one-shot only. No import from the bridge and no user-supplied tool,
// command, endpoint, argument list or env file on the command line.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const start = Date.now()
const target = process.argv[2]
const tool = target === 'netbird' ? 'list_accessible_peers' : target === 'ikuai' ? 'get_wan_status' : ''
const file = path.join(os.homedir(), '.config', 'orca-weixin', 'network-read.json')
const version = '2025-06-18'
let child, timer, done = false

function finish(status, records) {
  if (done) return
  done = true
  clearTimeout(timer)
  if (child?.pid) {
    child.stdin.destroy()
    // Own process group only. A wedged MCP or its wrapper must not survive.
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
  }
  console.log(JSON.stringify({ provider: tool ? target : 'unknown', status, elapsedMs: Date.now() - start, records }))
  process.exitCode = status === 'ok' ? 0 : 1
}

function call() {
  if (!tool || process.argv.length !== 3 || !process.getuid) return finish('invalid_request')
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 ||
      stat.size > 4096) return finish('config_rejected')
  const argv = JSON.parse(fs.readFileSync(file, 'utf8'))[target]
  if (!Array.isArray(argv) || ![1, 2].includes(argv.length) ||
      !argv.every(v => typeof v === 'string' && path.isAbsolute(v) && fs.statSync(v).isFile())) {
    return finish('config_rejected')
  }
  child = spawn(argv[0], argv.slice(1), {
    cwd: path.dirname(argv.at(-1)), detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: os.homedir(), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', IKUAI_READ_ONLY: '1' }
  })
  timer = setTimeout(() => finish('timeout'), Math.max(1, 8000 - (Date.now() - start)))
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => finish('cancelled'))
  child.once('error', () => finish('launch_failed'))
  child.once('exit', () => finish('unavailable'))
  child.stdin.on('error', () => finish('unavailable'))
  child.stdout.on('error', () => finish('unavailable'))
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  let buffer = '', phase = 1, bytes = 0
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if (done) return
    bytes += Buffer.byteLength(chunk)
    if (bytes > 1024 * 1024) return finish('overflow')
    buffer += chunk
    while (!done && buffer.includes('\n')) {
      const pos = buffer.indexOf('\n')
      let message
      try { message = JSON.parse(buffer.slice(0, pos)) } catch { return finish('invalid_response') }
      buffer = buffer.slice(pos + 1)
      if (message?.jsonrpc !== '2.0') return finish('invalid_response')
      if (message.method === 'ping' && message.id != null) { send({ id: message.id, result: {} }); continue }
      if (message.id == null && message.method) continue
      if (message.id !== phase || message.method) return finish('invalid_response')
      const result = message.result
      if (message.error || !result || result.isError) return finish('unavailable')
      if (phase === 1) {
        if (result.protocolVersion !== version || !result.capabilities?.tools) return finish('unsupported')
        phase++
        send({ method: 'notifications/initialized' })
        send({ id: phase, method: 'tools/call', params: { name: tool, arguments: {} } })
      } else {
        if (!Array.isArray(result.content)) return finish('invalid_response')
        // Never emit server text, names, addresses, credentials or raw errors.
        const data = result.structuredContent
        const rows = data?.peers ?? data?.lines ?? data?.result
        return finish('ok', Array.isArray(rows) ? rows.length : undefined)
      }
    }
  })
  send({ id: 1, method: 'initialize', params: { protocolVersion: version,
    capabilities: {}, clientInfo: { name: 'wechat-network-read', version: '1' } } })
}

try { call() } catch { finish('config_rejected') }
