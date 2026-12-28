import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createRunner } from '../src/runner.mjs'
import { createSession } from '../src/session.mjs'
import { project } from './support.mjs'

const configFor = (projectDir, over = {}) => ({
  projectDir,
  hooks: 'off',
  guards: [],
  shell: null,
  maxOutput: 8000,
  timeoutMs: 600_000,
  spillDir: path.join(os.tmpdir(), `lever-session-test-${process.pid}`),
  ...over,
})

test('values, logs, state and the summary line', async () => {
  const dir = project({ 'a.txt': 'hello\n' })
  const session = createSession(configFor(dir))
  assert.deepEqual(await session.run('1', '1 + 1'), { text: '2', isError: false, file: null })
  assert.equal((await session.run('2', "console.log('first'); console.warn('careful'); ({ n: 5 })")).text, 'first\n[warn] careful\nn: 5')
  await session.run('3', 'state.count = 41')
  assert.equal((await session.run('4', 'state.count + 1')).text, '42')
  const multi = await session.run('5', "const text = await read('a.txt')\nawait write('b.txt', text.toUpperCase())\nconst out = await $`cat b.txt`.text()\nreturn out")
  const [body, footer] = multi.text.split('\n---\n')
  assert.equal(body, 'HELLO')
  assert.match(footer, /^1 read, 1 write, 1 sh · read \d+ B, returned 5 B · \d+ ms\nchanged: b\.txt · undo\(\) puts them back$/)
  assert.equal((await session.run('6', 'undefined')).text, '(done, nothing returned)')
})

test('errors name the line; refusals and failures show in the summary', async () => {
  const dir = project({ 'guard.mjs': "export default step => step.tool === 'Read' && step.input.file_path.endsWith('.env') ? 'no secrets' : null" })
  const session = createSession(configFor(dir, { guards: [path.join(dir, 'guard.mjs')] }))
  const failed = await session.run('1', "const x = 1\nawait $`echo oops >&2; exit 3`")
  assert.equal(failed.isError, true)
  assert.match(failed.text, /^ShellError: Command failed \(exit 3\): echo oops >&2; exit 3\noops\n  at line 2: await \$`echo oops >&2; exit 3`/)
  assert.match(failed.text, /failed: sh echo oops >&2; exit 3 \(3\)/)
  const syntax = await session.run('2', 'const a = 1\nconst = 2')
  assert.equal(syntax.isError, true)
  assert.match(syntax.text, /^SyntaxError: .*\n  at line 2: const = 2/)
  const refused = await session.run('3', "await read('.env')")
  assert.match(refused.text, /^StepRefused: Refused Read \.env: no secrets/)
  assert.match(refused.text, /refused: read \.env/)
  const quiet = await session.run('4', '(await $`exit 1`.nothrow()).exitCode')
  assert.equal(quiet.text.split('\n---\n')[0], '1')
  assert.doesNotMatch(quiet.text, /failed:/)
})

test('stop ends a run and what it started; jobs carry detached runs', async () => {
  const session = createSession(configFor(project()))
  const started = Date.now()
  const pending = session.run('1', "await $`sleep 5`; 'never'")
  setTimeout(() => session.stop('1', 'timeout after 0.1 s'), 100)
  const stopped = await pending
  assert.equal(stopped.isError, true)
  assert.match(stopped.text, /^Stopped: timeout after 0\.1 s/)
  assert.ok(Date.now() - started < 3000)

  const job = session.run('2', "await sleep(150); 'late result'")
  session.detach('2')
  assert.deepEqual(session.jobs.list().map(j => [j.id, j.status]), [['2', 'running']])
  assert.equal((await session.run('3', 'await jobs.wait(2)')).text, 'late result')
  await job
  assert.match((await session.run('4', 'await jobs.wait(99)')).text, /No job 99/)
})

test('undo across runs, long replies saved to a file, imports and promises in values', async () => {
  const dir = project({ 'keep.txt': 'v1\n' })
  const session = createSession(configFor(dir, { maxOutput: 500 }))
  await session.run('1', "await edit('keep.txt', 'v1', 'v2')")
  assert.equal(readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'v2\n')
  const undone = await session.run('2', 'await undo()')
  assert.match(undone.text, /restored: \["keep\.txt"\]/)
  assert.equal(readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'v1\n')
  const long = await session.run('3', "'x'.repeat(3000)")
  assert.ok(long.text.length < 700)
  assert.ok(long.file && existsSync(long.file))
  assert.match(long.text, /full text: /)
  assert.equal((await session.run('4', "import { basename } from 'node:path'\nbasename('/a/b.txt')")).text, 'b.txt')
  assert.equal((await session.run('5', '({ a: Promise.resolve(1), b: sleep(5).then(() => 2) })')).text, 'a: 1\nb: 2')
  // file text comes back exactly, so it can go into edit() as it is
  assert.equal((await session.run('6', "({ n: 1, text: await read('keep.txt') + '  indented\\n' })")).text.split('\n---\n')[0], 'n: 1\n==> text <==\nv1\n  indented')
})

test('mistakes that code written for other tools makes get a hint or a note', async () => {
  const session = createSession(configFor(project({ 'a.txt': 'x\n' })))
  const text = async (id, code) => (await session.run(id, code)).text
  assert.match(await text('1', "const ls = await ls('.')\nls"), /Cannot access 'ls' before initialization\n {2}at line 1.*\n {2}hint: "ls" is a helper, and a const or let with the same name hides it/)
  await session.run('2', 'const found = [1, 2, 3]\nconst { a: renamed, b = 2 } = { a: 1 }\nfound.length')
  assert.match(await text('3', 'found.length'), /found is not defined\n.*\n {2}hint: "found" was declared in an earlier run\. Each run has its own scope: keep values for later runs on state \(state\.found = …\)/)
  assert.match(await text('4', 'renamed'), /hint: "renamed" was declared in an earlier run/)
  assert.doesNotMatch(await text('5', 'neverDeclared'), /hint:/)
  assert.match(await text('6', 'await $`true`.pipe(x => x)'), /is not a function\n.*\n {2}hint: \$ chains \.nothrow\(\) \.cwd\(dir\)/)
  assert.equal(await text('7', 'const kept = 1'), '(done, nothing returned: the code ends with a declaration. End with the value, or return it, to see a result.)')
  assert.equal(await text('8', 'state.n = 1; void 0'), '(done, nothing returned)')
  assert.equal(await text('8b', "['a', 'b'].filter(line => /^#/.test(line)).join('\\n')"), '(done: the code returned an empty string)')
  const unread = await text('9', "exists('a.txt') ? 'yes' : 'no'")
  assert.match(unread, /^yes\n---\nnote: exists\('a\.txt'\) was called without await, so the result was never read \(a promise is always truthy\)\. Write: await exists\(path\)$/)
  assert.equal(await text('10', "(await exists('a.txt')) ? 'yes' : 'no'"), 'yes')
})

test('an error from two lines read as one expression says how to fix it', async () => {
  const session = createSession(configFor(project()))
  const reply = await session.run('1', "const items = [1, 2].map(n => n * 2)\n({ items })")
  assert.equal(reply.isError, true)
  assert.match(reply.text, /hint: line 2 starts with "\(" and the line before has no ";"/)
})

test('a long string inside a returned object is cut only when the reply would be too long; the file keeps all of it', async () => {
  const session = createSession(configFor(project(), { maxOutput: 1000 }))
  const fits = await session.run('1', "({ log: 'a'.repeat(700) + 'END' })")
  assert.match(fits.text, /a{700}END/)
  assert.equal(fits.file, null)
  const long = await session.run('2', "({ log: 'b'.repeat(5000) + 'END' })")
  assert.ok(long.text.length < 1200)
  assert.ok(long.text.includes('END'))
  assert.match(long.text, /full text: /)
  assert.ok(readFileSync(long.file, 'utf8').includes(`${'b'.repeat(5000)}END`))
})

test('the reply waits for changes the code did not await, and undo covers them', async () => {
  const dir = project({ 'a.txt': '1', 'b.txt': '1' })
  const session = createSession(configFor(dir))
  const loop = await session.run('1', "['a.txt', 'b.txt'].forEach(async f => { await write(f, (await read(f)) + '2') })")
  assert.match(loop.text, /changed: (a\.txt, b\.txt|b\.txt, a\.txt)/)
  assert.match(loop.text, /forEach does not wait/)
  const failed = await session.run('2', "await Promise.all([edit('a.txt', 'nope', 'x'), edit('b.txt', '12', '3')])")
  assert.equal(failed.isError, true)
  assert.match(failed.text, /changed: b\.txt/)
  await session.run('3', 'await undo()')
  await session.run('4', 'await undo()')
  assert.equal(readFileSync(path.join(dir, 'b.txt'), 'utf8'), '1')
})

test('undo keeps a file it skipped, so force can still put it back', async () => {
  const dir = project({ 'a.txt': '1' })
  const session = createSession(configFor(dir))
  await session.run('1', "await write('a.txt', '2')")
  writeFileSync(path.join(dir, 'a.txt'), '3')
  assert.match((await session.run('2', 'await undo()')).text, /skipped: \["a\.txt"\]/)
  await session.run('3', 'await undo(1, { force: true })')
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), '1')
})

test('a failed write is not listed as a change, and empty and non-finite values are shown', async () => {
  const session = createSession(configFor(project({ 'src/a.txt': 'x' })))
  const reply = await session.run('1', "await write('src', 'x')")
  assert.match(reply.text, /that is a folder/)
  assert.doesNotMatch(reply.text, /changed:/)
  assert.equal((await session.run('2', 'return {}')).text, '{}')
  assert.equal((await session.run('3', 'return { rate: 0 / 0 }')).text, 'rate: NaN')
})

test('a failed call nobody awaited is reported, and an awaited one names its line', async () => {
  const runner = createRunner(configFor(project({ 'a.txt': 'x' }))) // the worker is what hears of unhandled errors
  try {
    const lost = await runner.run("['a.txt'].forEach(f => edit(f, 'zz', 'y')); 'updated'")
    assert.match(lost.text, /thrown outside the awaited code.*text not found/)
    assert.match((await runner.run("const x = 1\nconst y = await read('gone.json')")).text, /at line 2: const y/)
  } finally {
    await runner.close()
  }
})

test('a run can work in another folder of the project: a git worktree', async () => {
  const dir = project({ 'a.txt': 'main', 'b.cjs': "module.exports = 'main'", 'c.mjs': "export default 'main'" })
  const tree = project({ 'a.txt': 'tree', 'b.cjs': "module.exports = 'tree'", 'c.mjs': "export default 'tree'" })
  const session = createSession(configFor(dir))
  const code = "state.read ??= () => read('a.txt'); [await state.read(), await $`cat a.txt`.text(), (await grep('.', 'a.txt'))[0].text, require('./b.cjs'), (await import('./c.mjs')).default, process.cwd()].join()"
  assert.equal((await session.run('1', code)).text.split('\n---\n')[0], `main,main,main,main,main,${dir}`)
  assert.equal((await session.run('2', code, { dir: tree })).text.split('\n---\n')[0], `tree,tree,tree,tree,tree,${tree}`)
  assert.match((await session.run('3', "await write('new/d.txt', 'x')", { dir: tree })).text, /changed: new\/d\.txt · /)
  assert.deepEqual([existsSync(path.join(tree, 'new/d.txt')), existsSync(path.join(dir, 'new/d.txt'))], [true, false])
  await session.run('4', 'await undo()') // from the project's folder
  assert.equal(existsSync(path.join(tree, 'new/d.txt')), false)
})

test('process.kill tells whether a process runs, and says in the reply that it sends no signal', async () => {
  const session = createSession(configFor(project()))
  assert.equal((await session.run('1', 'let alive = true; try { process.kill(process.pid, 0) } catch { alive = false }; alive')).text, 'true')
  assert.match((await session.run('2', 'process.kill(2 ** 30, 0)')).text, /^Error: kill ESRCH/)
  assert.match((await session.run('3', "process.kill(2 ** 30, 'SIGKILL')")).text, /this signal was not sent\. Send it with a command: await \$`kill -KILL 1073741824`/)
  assert.match((await session.run('4', "let out = 'sent'; try { process.kill(2 ** 30) } catch { out = 'already gone' }; out")).text, /^already gone\n---\n.*\nrefused: process\.kill 1073741824 SIGTERM$/)
})

test('undo in the run that made the change takes back that change', async () => {
  const dir = project({ 'a.txt': 'old', 'b.txt': 'old' })
  const session = createSession(configFor(dir))
  await session.run('1', "await write('a.txt', 'good')")
  const reply = await session.run('2', "await write('b.txt', 'bad'); return await undo()")
  assert.doesNotMatch(reply.text, /changed:/)
  assert.deepEqual(['a.txt', 'b.txt'].map(f => readFileSync(path.join(dir, f), 'utf8')), ['good', 'old'])
})

test('a change after the reply is named in the next one, and undo covers it; undo names files and keeps the mode', { skip: process.platform === 'win32' }, async () => {
  const dir = project({ 'a.sh': '1' })
  chmodSync(path.join(dir, 'a.sh'), 0o755)
  const session = createSession(configFor(dir))
  await session.run('1', "['a.sh'].forEach(async f => { await sleep(20); await write(f, '2') })")
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.match((await session.run('2', "await $`rm a.sh`; 'x'")).text, /run 1 changed a\.sh after its reply/)
  assert.match((await session.run('3', 'await undo(1, { force: true })')).text, /undo of run 1 put back a\.sh/)
  assert.equal(readFileSync(path.join(dir, 'a.sh'), 'utf8'), '1')
  assert.equal(statSync(path.join(dir, 'a.sh')).mode & 0o777, 0o755)
})

test('undo covers late changes of different sizes', async () => {
  const dir = project({ 'a.txt': '1', 'b.txt': '1' })
  const session = createSession(configFor(dir))
  await session.run('1', "sleep(20).then(() => { write('a.txt', '2'); write('b.txt', 'x'.repeat(2e7)) }); 'ok'")
  // the replies name each late change once it is done
  let named = ''
  for (let i = 2; !(named.includes('a.txt') && named.includes('b.txt')) && i < 100; i++) named += (await session.run(String(i), "await sleep(100); 'ok'")).text
  assert.match((await session.run('100', 'await undo()')).text, /skipped: \[\]/)
  assert.deepEqual(['a.txt', 'b.txt'].map(f => readFileSync(path.join(dir, f), 'utf8')), ['1', '1'])
})
