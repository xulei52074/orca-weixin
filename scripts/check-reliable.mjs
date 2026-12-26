// Run from the plugin checkout. Never pass the caller's account or Orca
// session environment through to a test or a panel scenario.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'

const cli = process.env.ORCA_CLI_COMMAND || 'orca'
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wx-isolated-')))
const dir = path.join(home, '.orca-weixin')
const env = { HOME: home, PATH: process.env.PATH, TMPDIR: home, ORCA_WEIXIN_STATE_DIR: dir }
const run = action => execFileSync(cli, ['plugin', action, '.'], {
  env, stdio: ['ignore', 'inherit', 'inherit'], timeout: 120000
})
try {
  run('validate')
  run('test')
  // An autostart-enabled dummy binding catches worker activation inside
  // plugin check. Even on regression there is no external iLink endpoint.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fixture = {
    'config.json': JSON.stringify({ autoStart: true, entryBot: 'isolated' }),
    'account.json': JSON.stringify({ ownerUserId: 'fixture', accountId: 'fixture',
      botToken: 'mock', baseUrl: 'http://127.0.0.1:1', cdnBaseUrl: 'http://127.0.0.1:1' })
  }
  for (const [name, json] of Object.entries(fixture)) fs.writeFileSync(path.join(dir, name), json, { mode: 0o600 })
  env.ORCA_USER_DATA_PATH = path.join(home, 'orca-profile')
  run('check')
  assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(fixture).sort())
  for (const [name, json] of Object.entries(fixture)) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), json)
  console.log('PASS isolated panel check: no binding/config changes or listener files')
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
