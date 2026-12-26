#!/usr/bin/env node
// Isolated CLI contract fixture. Copied into a disposable directory by the test.
// Never delegates to Orca, a provider, a shell or a network client.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const args = process.argv.slice(2)
const flag = key => args[args.indexOf(key) + 1]
const sender = 'term_isolated'
const handle = 'structworker_fixture'
const id = 'ctx_fixture'
const taskId = 'task_fixture'
const runId = 'run_fixture'
const root = __dirname
const result = data => console.log(JSON.stringify({ ok: true, result: data }))
const refuse = code => {
  console.log(JSON.stringify({ ok: false, error: { code } }))
  process.exitCode = 1
}
assert.equal(flag('--environment'), 'local')
assert.ok(args.includes('--json'))
assert.ok(!args.includes('--on'))
for (const key of ['ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN',
  'ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING', 'ORCA_ENVIRONMENT', 'ORCA_RUN_ID']) assert.ok(!process.env[key])
switch (args.slice(0, 2).join(' ')) {
  case 'terminal list':
    result({ terminals: [{ handle: sender, title: 'WeChat Bridge', verdict: 'live',
      connected: true, worktreeId: 'shell', incarnationId: 'pinned' }] })
    break
  case 'agent list':
    assert.equal(flag('--worktree'), 'id:shell')
    result({ agents: [] })
    break
  case 'orchestration send':
  case 'orchestration worker-start': {
    const home = args[1] === 'send'
    const provider = home ? 'home' : flag('--agent')
    assert.equal(flag('--from'), sender)
    assert.ok(!args.includes('--terminal') && !args.includes('--run') && !args.includes('--chat'))
    if (!home) assert.equal(flag('--worktree'), 'path:' + root)
    assert.match(flag('--retry-request'), /^[a-f0-9-]{36}$/)
    const spec = fs.readFileSync(flag(home ? '--body-file' : '--spec-file'), 'utf8')
    assert.ok(spec.includes(' claim ') && spec.includes(' submit ') && !spec.includes('fixture-private'))
    fs.appendFileSync(path.join(root, 'attempts'), provider + '\n')
    if (home) refuse('provider-open-failed')
    else if (provider === 'codex') refuse('insufficient_quota')
    else result({ state: 'ready', dispatchId: id, taskId, runId })
    break
  }
  case 'orchestration worker-show':
    assert.equal(flag('--dispatch'), id)
    result({ dispatch: { id, assigneeHandle: handle, hostScope: { kind: 'local' }, taskId, runId },
      worker: { dispatchId: id, state: 'ready', worktreeId: 'repo::' + root, agentTerminalHandle: handle,
        startOptions: { agent: 'antigravity', terminal: null } },
      terminalResource: { ownerDispatchId: id, originDispatchId: id, terminalHandle: handle },
      observation: { exactWorker: true }, projection: { provider: { id: 'antigravity' } } })
    break
  case 'orchestration inbox': {
    assert.equal(flag('--terminal'), 'run:' + runId)
    assert.ok(args.includes('--full'))
    const complete = fs.existsSync(path.join(root, 'done'))
    result({ messages: [{ type: 'worker_done', from_handle: 'dispatch:' + id, to_handle: 'run:' + runId,
      payload: JSON.stringify({ dispatchId: complete ? id : 'ctx_foreign', taskId, outcome: 'succeeded' }) }] })
    break
  }
  default: throw new Error('Unexpected CLI operation')
}
