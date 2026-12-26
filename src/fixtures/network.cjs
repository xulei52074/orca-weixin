// Fake stdio server for a disposable HOME. Does not open any network socket.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const readline = require('node:readline')
const root = process.env.HOME
const mode = fs.readFileSync(path.join(root, 'mode'), 'utf8')
const tool = mode === 'wan' || mode === 'hang' ? 'get_wan_status' : 'list_accessible_peers'
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
assert.equal(process.env.IKUAI_READ_ONLY, '1')
assert.ok(!process.env.ORCA_AGENT_SESSION_ID && !process.env.TEST_SHOULD_NOT_PASS)
fs.writeFileSync(path.join(root, 'pid'), String(process.pid))
console.error('fixture-private')
let ready = false
readline.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line)
  if (q.method === 'initialize') {
    if (mode === 'hang') return
    return send(1, { protocolVersion: q.params.protocolVersion, capabilities: { tools: {} } })
  }
  if (q.method === 'notifications/initialized') { ready = true; return }
  assert.ok(ready)
  assert.equal(q.method, 'tools/call')
  assert.deepEqual(q.params, { name: tool, arguments: {} })
  fs.writeFileSync(path.join(root, 'called'), tool)
  const isError = mode === 'ddns' || mode === 'offline'
  const text = mode === 'ddns' ? 'getaddrinfo ENOTFOUND' : mode === 'offline' ? 'NetBird disconnected' : 'fixture-private'
  send(2, { content: [{ type: 'text', text }], isError, structuredContent: { result: ['fixture-private'] } })
})
