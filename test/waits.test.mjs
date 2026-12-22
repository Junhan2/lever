import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { canWatch, WAITS_DIR } from '../src/helpers/until.mjs'
import { createRunner } from '../src/runner.mjs'
import { project } from './support.mjs'

const skip = !canWatch
const env = { ...process.env, PATH: `${WAITS_DIR}:${process.env.PATH}`, TMPDIR: mkdtempSync(path.join(os.tmpdir(), 'lever-waits-')) }
const start = (dir, script) => spawn('bash', ['-c', `(${script}) & disown`], { cwd: dir, stdio: 'ignore', detached: true })
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const begun = async (...files) => { while (!files.every(f => existsSync(f) && readFileSync(f, 'utf8'))) await pause(50) }
/** Runs a command as an agent's shell tool does, for 90 seconds at most; resolves to its output, stderr and how long it took. */
const shell = (dir, command) =>
  new Promise(resolve => {
    const from = Date.now()
    const child = spawn('bash', ['-c', command], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 })
    const out = { stdout: '', stderr: '' }
    for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => (out[name] += chunk))
    child.on('close', () => resolve({ ...out, ms: Date.now() - from }))
  })
/** Puts node into the folder under the name of an agent, with agent.cjs for it to run. */
function agent(dir, script, name = 'claude') {
  const program = path.join(dir, name)
  // macOS names a process after the real file, so it needs a clone; a full copy on Linux would hold up the tests beside this one
  if (process.platform === 'darwin') copyFileSync(process.execPath, program, constants.COPYFILE_FICLONE)
  else symlinkSync(process.execPath, program)
  // node calls itself MainThread on Linux
  writeFileSync(path.join(dir, 'agent.cjs'), `if (process.platform === 'linux') require('node:fs').writeFileSync('/proc/self/comm', '${name}')\nconst { spawn } = require('node:child_process')\n${script}`)
}
const configFor = projectDir => ({ projectDir, hooks: 'off', guards: [], shell: null, maxOutput: 8000, timeoutMs: 20_000, backgroundTimeoutMs: 60_000, spillDir: path.join(os.tmpdir(), `lever-waits-spill-${process.pid}`), waits: 'on' })
async function inRun(dir, work) {
  const runner = createRunner(configFor(dir))
  try {
    return await work(code => runner.run(code))
  } finally {
    await runner.close()
  }
}

describe('waits', { concurrency: true }, () => {
  test('a sleep ends when the job that writes the file it looks at next has ended', { skip }, async () => {
    const dir = project()
    start(dir, 'echo a; sleep 3; echo last) > job.log 2>&1; (true')
    await pause(400)
    const once = await shell(dir, 'sleep 15; tail -1 job.log; ps -p 1 > /dev/null')
    assert.equal(once.stdout, 'last\n')
    assert.match(once.stderr, /what wrote job\.log has ended/)
    assert.ok(once.ms < 14_000, String(once.ms))
  })

  test('a sleep under claude -p does not wait for the MCP servers of that same claude', { skip }, async () => {
    const dir = project()
    agent(dir, `const server = spawn(process.argv[3], ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', detached: true })
      spawn('bash', ['-c', '(echo a; sleep 3; echo last) > job.log 2>&1 &'], { stdio: 'ignore', detached: true })
      setTimeout(() => spawn('bash', ['-c', 'sleep 15; tail -1 job.log; ps -p 1 > /dev/null'], { stdio: 'inherit', detached: true }).on('close', () => { server.kill(); process.exit() }), 400)`)
    const { stdout, stderr, ms } = await shell(dir, `./claude agent.cjs -p '${process.execPath}'; true`)
    assert.equal(stdout, 'last\n')
    assert.match(stderr, /what wrote job\.log has ended/)
    assert.ok(ms < 14_000, String(ms))
  })

  test('a sleep does not wait for what another agent runs in /', { skip }, async () => {
    const [dir, other] = [project(), project()]
    agent(other, `setTimeout(() => {}, 20000); spawn('bash', ['-c', 'cd /; "$0" -e "setTimeout(() => {}, 20000)"; true', process.argv[2]], { stdio: 'ignore' })`)
    start(dir, 'echo a; sleep 3; echo last) > job.log 2>&1; (true')
    await pause(200)
    start(other, `./claude agent.cjs '${process.execPath}'`)
    await pause(400)
    const { stdout, ms } = await shell(dir, 'sleep 15; tail -1 job.log')
    assert.equal(stdout, 'last\n')
    assert.ok(ms < 14_000, String(ms))
  })

  test('a loop on the log of another agent goes on: that agent can build again', { skip }, async () => {
    const dir = project()
    agent(dir, `const build = text => spawn('bash', ['-c', text], { stdio: 'ignore', detached: true })
      build('(echo a; sleep 2; echo failed) > build.log')
      setTimeout(() => build('echo ALLDONE >> build.log'), 42000)
      setTimeout(() => {}, 60000)`)
    start(dir, 'exec ./claude agent.cjs')
    await begun(path.join(dir, 'build.log'))
    const { stdout, stderr } = await shell(dir, 'until grep -q ALLDONE build.log; do sleep 5; done; echo found')
    assert.equal(stdout, 'found\n', stderr)
  })

  test('a sleep waits through the steps of codex e, and for a process that names the file by a path with a space', { skip }, async () => {
    const [dir, spaced, elsewhere] = [project(), project({ 'my logs/up.log': '' }), project({ 'late.cjs': "setTimeout(() => require('node:fs').appendFileSync(process.argv[2], 'END\\n'), 6000)" })]
    agent(dir, `const step = text => spawn('bash', ['-c', text + ' >> steps.log'], { stdio: 'ignore', detached: true })
      step('(echo a; sleep 2)')
      setTimeout(() => step('echo END'), 6000)`, 'codex')
    start(dir, 'exec ./codex agent.cjs e')
    start(elsewhere, `'${process.execPath}' late.cjs '${spaced}/my logs/up.log'`)
    await begun(path.join(dir, 'steps.log'))
    start(spaced, '(echo a; sleep 2) >> "my logs/up.log"')
    await begun(path.join(spaced, 'my logs/up.log'))
    const both = await Promise.all([shell(dir, 'sleep 12; tail -1 steps.log'), shell(spaced, 'sleep 12; tail -1 "my logs/up.log"')])
    assert.deepEqual(both.map(b => b.stdout), ['END\n', 'END\n'])
  })

  test('a loop ends with its job: a counted one runs out, an endless one is stopped and says why', { skip }, async () => {
    const dir = project()
    start(dir, 'echo a; sleep 1; echo last) > job.log 2>&1; (true')
    await pause(300)
    const [counted, endless] = await Promise.all([
      shell(dir, `L=job.log; for i in 1 2 3; do grep -q nothing "$L" && break; perl -e 'select(undef,undef,undef,10)'; done; cat $L | tail -1`),
      shell(dir, 'until grep -q nothing job.log; do sleep 5; done; echo found'),
    ])
    assert.equal(counted.stdout, 'last\n')
    assert.equal(endless.stdout, '')
    assert.match(endless.stderr, /stopped this loop: what wrote job\.log has ended/)
    assert.ok(counted.ms < 9000 && endless.ms > 30_000 && endless.ms < 45_000, `${counted.ms} ${endless.ms}`)
  })

  test('a sleep takes its time while the job can still write: between its steps, or through what it left behind', { skip }, async () => {
    const dir = project({ 'steps.sh': 'for i in 1 2 3; do (echo s$i; sleep 0.4) >> steps.log; sleep 0.5; done\necho END >> steps.log\n', 'queued.sh': '(sleep 2.5; echo END >> old.log)\n', 'child.sh': '(sleep 2; echo END >> child.log) > /dev/null 2>&1 &\necho parent\nsleep 0.6\n' })
    start(dir, 'bash steps.sh')
    start(dir, 'bash child.sh > child.log')
    start(dir, '(echo a; sleep 0.8) > old.log; bash queued.sh')
    await pause(300)
    const [steps, child, queued, other] = await Promise.all([shell(dir, 'sleep 12; tail -1 steps.log'), shell(dir, 'sleep 12; tail -1 child.log'), shell(dir, 'sleep 12; tail -1 old.log'), shell(dir, 'sleep 2; tail -1 child.log; git --version > /dev/null')])
    assert.equal(steps.stdout, 'END\n')
    assert.equal(child.stdout, 'END\n')
    assert.equal(queued.stdout, 'END\n')
    assert.ok(other.ms >= 1950) // more than a look at files: time itself may matter
  })

  test('until does not wait for a server that runs beside the job', { skip }, async () => {
    const dir = project()
    await inRun(dir, async run => {
      const server = spawn('bash', ['-c', 'exec node -e "setTimeout(() => {}, 40000)" > dev.out'], { cwd: dir, detached: true, stdio: 'ignore' })
      const from = Date.now()
      const reply = await run("await $`(echo t; sleep 1; echo 2 failed) > test.log 2>&1 &`; return await until('test.log')")
      process.kill(server.pid)
      assert.match(reply.text, /2 failed[\s\S]*node still runs beside the job/)
      assert.ok(Date.now() - from < 20_000)
    })
  })

  test('until answers when it is true, and says when it never can be', { skip }, async () => {
    await inRun(project(), async run => {
      const yes = await run("await $`(echo a; sleep 0.8; echo exit 0; sleep 5) > job.log 2>&1 &`; const [hit] = await until(() => grep(/^exit/, 'job.log')); return hit.text")
      assert.match(yes.text, /^exit 0\n/)
      const never = await run("await $`(echo a; sleep 0.5; echo boom) > dead.log 2>&1 &`; await until(() => grep(/^exit/, 'dead.log'))")
      assert.equal(never.isError, true)
      assert.match(never.text, /never be true: nothing writes dead\.log any more[\s\S]*boom/)
      assert.match((await run("await $`(echo one; sleep 0.5; echo two) > all.log &`; return (await until('all.log')).split('\\n')")).text, /^\["one","two",""\]/)
    })
  })

  test('until: not yet, no at the limit, and mistakes in the question', { skip }, async () => {
    await inRun(project(), async run => {
      assert.match((await run("setTimeout(() => write('late.json', { port: 1 }), 300); return (await until(async () => JSON.parse(await read('late.json')))).port")).text, /^1\n/)
      assert.match((await run('let n = 0; return await until(() => $`test ${++n} -ge 3`.then(() => n))')).text, /^3\n/)
      assert.match((await run("await until(() => exists('no'), { timeout: 300 })")).text, /not true after \d+ ms: exists\('no'\)\. The last look gave false/)
      assert.match((await run("await until(() => true, { timeout: '2s' })")).text, /timeout is a number of milliseconds, got "2s"/)
      assert.match((await run("await $`(echo a) > t.log`; const from = Date.now(); return await until(async () => (await read('t.log')) && Date.now() - from > 900)")).text, /^true\n/)
      assert.match((await run("await until(() => grep(oops, 'x'))")).text, /^ReferenceError: oops is not defined/)
    })
  })
})

test('lever waits adds and removes only its own hook', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lever-claude-'))
  const file = path.join(dir, 'settings.json')
  const before = { model: 'x', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }
  writeFileSync(file, JSON.stringify(before))
  const lever = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/lever.mjs', import.meta.url)), 'waits', ...args], { encoding: 'utf8', env: { ...env, CLAUDE_CONFIG_DIR: dir } })
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  if (!canWatch) return assert.equal(lever('on').status, 1)
  lever('on')
  lever('on')
  assert.equal(read().hooks.SessionStart.length, 2)
  const envFile = path.join(dir, 'env')
  spawnSync('sh', ['-c', read().hooks.SessionStart[1].hooks[0].command], { env: { ...process.env, CLAUDE_ENV_FILE: envFile } })
  assert.equal(spawnSync('sh', ['-c', `. "${envFile}"; command -v sleep`], { encoding: 'utf8' }).stdout.trim(), path.join(WAITS_DIR, 'sleep'))
  assert.match(lever().stdout, /: on/)
  lever('off')
  assert.deepEqual(read(), before)
  writeFileSync(file, '{ broken')
  assert.equal(lever('on').status, 1)
  assert.equal(readFileSync(file, 'utf8'), '{ broken')
  assert.ok(existsSync(`${file}.lever-backup`))
})
