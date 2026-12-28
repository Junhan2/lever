// The real thing over stdio: start bin/lever.mjs and talk MCP to it.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { listReports } from '../src/reports.mjs'
import { project } from './support.mjs'

const BIN = fileURLToPath(new URL('../bin/lever.mjs', import.meta.url))

function connect(dir, env = {}) {
  const child = spawn(process.execPath, [BIN], { cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDECODE: '', LEVER_HOOKS: 'off', LEVER_REPORTS: 'off', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const waiting = new Map()
  const notes = []
  let stderr = ''
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  readline.createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id !== undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message)
      waiting.delete(message.id)
    } else notes.push(message)
  })
  let seq = 0
  const request = (method, params, id = ++seq) =>
    new Promise(resolve => {
      waiting.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  const close = () =>
    new Promise(resolve => {
      if (child.exitCode !== null) return resolve()
      const force = setTimeout(() => child.kill('SIGKILL'), 5000)
      child.on('exit', () => {
        clearTimeout(force)
        resolve()
      })
      child.stdin.end()
    })
  return { request, notify, close, notes, stderr: () => stderr }
}

/** Runs body with a connected client and always closes it, so a failed check cannot leave the server running. */
async function withClient(dir, env, body) {
  const client = connect(dir, env)
  try {
    await body(client)
  } finally {
    await client.close()
  }
  return client
}

test('initialize, tools/list and tools/call over stdio', async () => {
  const done = await withClient(project({ 'a.txt': 'alpha\n' }), {}, async client => {
  const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '9' } })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.equal(init.result.serverInfo.name, 'lever')
  assert.ok(init.result.instructions.length > 50)
  client.notify('notifications/initialized')
  const list = await client.request('tools/list', {})
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['run'])
  assert.ok(list.result.tools[0].description.length < 2200)
  assert.equal(list.result.tools[0]._meta['anthropic/alwaysLoad'], true)
  const call = await client.request('tools/call', { name: 'run', arguments: { code: "(await read('a.txt')).trim() + ' ' + (await $`echo beta`.text())" } })
  assert.equal(call.result.isError, false)
  assert.equal(call.result.content[0].text.split('\n---\n')[0], 'alpha beta')
  const bad = await client.request('tools/call', { name: 'run', arguments: { code: 'throw new Error("boom")' } })
  assert.equal(bad.result.isError, true)
  assert.match(bad.result.content[0].text, /^Error: boom/)
  assert.equal((await client.request('nope/nothing', {})).error.code, -32601)
  })
  assert.doesNotMatch(done.stderr(), /ExperimentalWarning/)
})

test('2026-07-28 clients: discover, _meta versions, cancellation, background for non-Claude clients', async () => {
  await withClient(project(), { LEVER_AUTO_BACKGROUND_MS: '1500' }, async client => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client', version: '1' } }
  const discover = await client.request('server/discover', { _meta: meta })
  assert.ok(discover.result.supportedVersions.includes('2026-07-28'))
  assert.equal(typeof discover.result.ttlMs, 'number')
  assert.equal(discover.result.resultType, 'complete')
  const wrong = await client.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1999-01-01' } })
  assert.equal(wrong.error.code, -32022)
  assert.ok(wrong.error.data.supported.includes('2025-11-25'))

  const early = await client.request('tools/call', { name: 'run', arguments: { code: "await sleep(1700); 'finished later'" }, _meta: meta })
  assert.match(early.result.content[0].text, /goes on in the background as job (\d+)/)
  const job = /job (\d+)/.exec(early.result.content[0].text)[1]
  const waited = await client.request('tools/call', { name: 'run', arguments: { code: `await jobs.wait(${job})` }, _meta: meta })
  assert.deepEqual([waited.result.content[0].text.split('\n---\n')[0], waited.result.resultType], ['finished later', 'complete'])

  const started = client.request('tools/call', { name: 'run', arguments: { code: 'await $`sleep 5`' }, _meta: meta }, 77)
  setTimeout(() => client.notify('notifications/cancelled', { requestId: 77, reason: 'user' }), 100)
  const outcome = await Promise.race([started.then(() => 'answered'), new Promise(resolve => setTimeout(resolve, 1500, 'no answer'))])
  assert.equal(outcome, 'no answer') // a cancelled request gets no response
  })
})

test('code that throws later, or drops a rejected promise, keeps the session; the reply says what was thrown', async () => {
  await withClient(project(), {}, async client => {
    await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '9' } })
    const run = async code => (await client.request('tools/call', { name: 'run', arguments: { code } })).result.content[0].text
    await run('state.kept = 7')
    assert.equal(await run("setTimeout(() => { throw new Error('late boom') }, 20); 'first'"), 'first')
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.match(await run('state.kept'), /^7\n---\nnote: thrown outside the awaited code \(by a timer, an event, or a promise without await\): Error: late boom$/)
    assert.match(await run("Promise.reject(new Error('nobody waits')); 'second'"), /^second\n---\nnote: thrown outside the awaited code .*: Error: nobody waits$/)
    assert.equal(await run('state.kept'), '7')
  })
})

test('a run works in the git worktree that the session moved to, or that the calling subagent has', { skip: process.platform === 'win32' }, async () => {
  const dir = realpathSync(project({ 'a.txt': 'text' }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'ignore' })
  const claude = path.join(dir, 'claude')
  const session = path.join(claude, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'), 'one')
  const roots = folder => ({ inputResponses: { folder: { roots: [{ uri: pathToFileURL(folder).href }] } }, requestState: 'folder' })
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { roots: {} } }
  const made = (file, id) => writeFileSync(file, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id }] } })}\n`)
  git('init')
  git('add', '-A')
  git('commit', '-m', 'start')
  await withClient(dir, { CLAUDE_CONFIG_DIR: claude, CLAUDE_CODE_SESSION_ID: 'one' }, async client => {
    const call = async (more, id) => (await client.request('tools/call', { name: 'run', arguments: { code: 'path = await $`pwd`.text()' }, _meta: { ...meta, 'claudecode/toolUseId': id }, ...more })).result
    const where = async (...args) => (await call(...args)).content[0].text.split('\n---\n')[0]
    assert.equal(await where(), dir) // without worktrees there is nothing to ask
    git('worktree', 'add', 'one')
    git('worktree', 'add', 'two')
    const asked = await call()
    assert.deepEqual([asked.resultType, asked.inputRequests], ['input_required', { folder: { method: 'roots/list' } }])
    assert.equal(await where(roots(path.join(dir, 'one')), 'toolu_0'), path.join(dir, 'one'))
    assert.equal(await where(roots(dir)), dir) // the session came back
    assert.equal(await where(roots(os.tmpdir())), dir) // another repository, or none: its settings are not known
    assert.equal(await where({ requestState: 'folder' }), dir) // no answer

    mkdirSync(path.join(session, 'subagents'), { recursive: true })
    const about = path.join(session, 'subagents', 'agent-1.meta.json')
    writeFileSync(about, JSON.stringify({ worktreePath: path.join(dir, 'two') }))
    made(path.join(session, 'subagents', 'agent-1.jsonl'), 'toolu_sub')
    setTimeout(made, 100, `${session}.jsonl`, 'toolu_main') // it can come after the call
    assert.deepEqual(await Promise.all([where(roots(dir), 'toolu_sub'), where(roots(dir), 'toolu_main')]), [path.join(dir, 'two'), dir])
    assert.match((await call(roots(dir), 'repl_1')).content[0].text, /\n---\nnote: a subagent works in a git worktree of its own, and lever could not tell/)
    writeFileSync(`${about}.new`, JSON.stringify({ worktreePath: path.join(dir, 'two'), finished: true }))
    renameSync(`${about}.new`, about)
    assert.doesNotMatch((await call(roots(dir), 'repl_2')).content[0].text, /note:/)
  })
})

test('a loop that never yields is ended and the next run still works', async () => {
  await withClient(project(), { LEVER_TIMEOUT_MS: '400' }, async client => {
  await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '9' } })
  await client.request('tools/call', { name: 'run', arguments: { code: 'state.kept = 1' } })
  const stuck = await client.request('tools/call', { name: 'run', arguments: { code: 'await sleep(10); while (true) {}' } })
  assert.equal(stuck.result.isError, true)
  assert.match(stuck.result.content[0].text, /stopped after 400 ms; the code did not give control back/)
  const after = await client.request('tools/call', { name: 'run', arguments: { code: 'typeof state.kept' } })
  assert.equal(after.result.content[0].text, 'undefined') // a fresh thread, as the reply said
  })
})

test('lever_problem is kept, and this session and a later one get a note for the user', async () => {
  const dir = project({ 'a.txt': 'alpha' })
  const kept = { LEVER_REPORTS: path.join(dir, 'kept') }
  const run = async (client, args) => (await client.request('tools/call', { name: 'run', arguments: args })).result
  const said = 'process.kill is not a function inside run; expected it to work as in Node.'
  await withClient(dir, kept, async client => {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '9' } })
    assert.equal((await client.request('tools/list', {})).result.tools[0].inputSchema.properties.lever_problem.type, 'string')
    // errors of the project or of the code are no report
    assert.doesNotMatch((await run(client, { code: 'await $`exit 3`' })).content[0].text, /for your user/)
    assert.deepEqual(listReports(kept.LEVER_REPORTS), [])
    assert.match((await run(client, { code: "await read('a.txt')", lever_problem: said })).content[0].text, /^alpha\n---\n1 read .*\n---\nnote for your user, from lever; .* number 1, and nothing was sent\..* report$/)
    const alone = await run(client, { code: '', lever_problem: said })
    assert.deepEqual([alone.isError, /already noted/.test(alone.content[0].text)], [false, true])
    assert.equal((await run(client, { code: '' })).isError, true)
  })
  assert.match(listReports(kept.LEVER_REPORTS)[0].where, / in claude-code 9, Node v/)
  await withClient(dir, kept, async client => {
    assert.match((await run(client, { code: '1' })).content[0].text, /^1\n---\nnote for your user, .* 1 problem with lever in earlier sessions/)
    assert.equal((await run(client, { code: '2' })).content[0].text, '2')
  })
  await withClient(dir, {}, async client => {
    assert.equal((await client.request('tools/list', {})).result.tools[0].inputSchema.properties.lever_problem, undefined)
  })
})
