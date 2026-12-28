import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { clean, createReports, issueFor, listReports, saveReport, TELLS } from '../src/reports.mjs'
import { project } from './support.mjs'

const BIN = fileURLToPath(new URL('../bin/lever.mjs', import.meta.url))
const KILL = 'process.kill is not a function inside run; expected it to signal the process as in Node.'
const GLOB = "grep with a path outside the project and glob 'app/**/*.ts' returned []; expected the files below path to match."
const session = (reports, projectDir = '/data/acme') => createReports({ reports, projectDir }, 'lever report')

test('what may be sent holds no paths of the user, addresses or keys', () => {
  for (const [said, sent] of [
    [GLOB, GLOB],
    ["read('/Users/ana/Big Client/a.txt') failed in /home/ana/work/acme, and ~/acme/b.txt too", "read('<path>') failed in <path>, and <path> too"],
    ['commands ran in /data/acme/src and file:///Users/ana/@acme/x.html', 'commands ran in <path> and file://<path>'],
    ['the /usr/bin/perl stand-in and /tmp/a.log and src/home/x.ts stay', 'the /usr/bin/perl stand-in and /tmp/a.log and src/home/x.ts stay'],
    ['password=hunter2 "token": "abc" sk-ant-api03-AbCd_1234567890 ana@example.co.kr', 'password=<removed> "token": "<removed>" <removed> <address>'],
    ['postgres://admin:hunter2@localhost:5432/db and redis://:pw@10.0.0.7 and AWS_ACCESS_KEY=x', 'postgres://<removed>@localhost:5432/db and redis://<address> and AWS_ACCESS_KEY=<removed>'],
    ['two\n  lines \x1b]0;x\x07', 'two lines ]0;x'],
  ]) assert.equal(clean(said, '/data/acme'), sent)
  assert.equal(clean('and/or /x/y', '/'), 'and/or /x/y') // a client may start lever in the root folder
})

test('the issue holds the sentence and versions; the code, the replies and the folder stay here', () => {
  const dir = path.join(project(), 'kept')
  const one = session(dir)
  one.ran("await read('salaries.csv')", 'ana,90000')
  assert.match(one.hear(GLOB, "await grep('ana', { glob: '**' })", 'claude-code 9'), /number 1, and nothing was sent\. This shows it, .*: lever report$/)
  const [report] = listReports(dir)
  assert.deepEqual(report.runs, [{ code: "await read('salaries.csv')", reply: 'ana,90000' }, { code: "await grep('ana', { glob: '**' })" }])
  const { title, body, link } = issueFor(report)
  assert.match(body, /^ {4}grep with a path outside the project and glob 'app\/\*\*\/\*\.ts' returned \[\]; expected the files\n {4}below path to match\.\n\nSeen once with lever \d.* in claude-code 9, Node v/)
  assert.doesNotMatch(body, /salaries|ana|acme/)
  const form = new URL(link)
  assert.deepEqual([form.origin + form.pathname, form.searchParams.get('title'), form.searchParams.get('body')], ['https://github.com/Junhan2/lever/issues/new', title, body])
  assert.ok(issueFor({ ...report, problem: clean('가'.repeat(900), '/x') }).link.length < 6600) // signed out, GitHub fails at about 7,000
})

test('the same problem in other words adds to its number, and the user is asked about it once a session', () => {
  const dir = path.join(project(), 'kept')
  const one = session(dir)
  assert.match(one.hear(KILL, '1'), /number 1,/)
  assert.match(one.hear("Calling process.kill(pid) in a run threw 'process.kill is not a function'; Node has process.kill.", '1'), /problem 1 is already noted/)
  assert.match(one.hear(GLOB, ''), /number 2,/)
  assert.match(session(dir).hear(KILL, '1'), /number 1,/)
  assert.deepEqual(listReports(dir).map(({ id, again }) => [id, again.length]), [[1, 2], [2, 0]])
  saveReport(dir, { ...listReports(dir)[0], done: 'dropped' })
  assert.match(session(dir).hear(KILL, '1'), /problem 1 is already noted/)
  for (const nothing of [undefined, null, 7, '', 'none', 'N/A', 'No problem.']) assert.equal(one.hear(nothing, '1'), null)
  assert.match(session(path.join(BIN, 'kept')).hear(KILL, '1'), /could not be kept \(ENOTDIR/)
})

test('later sessions bring a problem up until the user has looked, and only so often', () => {
  const dir = path.join(project(), 'kept')
  assert.equal(session(dir).waiting(), null)
  const one = session(dir)
  one.hear(KILL, '1')
  assert.equal(one.waiting(), null) // this session already has its note
  for (let told = 1; told < TELLS; told++) {
    const later = session(dir)
    assert.match(later.waiting(), /^note for your user, from lever; .* agents noted 1 problem with lever in earlier sessions/)
    assert.equal(later.waiting(), null)
  }
  assert.equal(session(dir).waiting(), null)
})

test('lever report shows the problems, opens the form for one and drops another', () => {
  const dir = project({ 'bin/open': '#!/bin/sh\nprintf %s "$1" > "$OPENED"\n' })
  const kept = path.join(dir, 'kept')
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(path.join(dir, 'bin', name), readFileSync(path.join(dir, 'bin', 'open')))
    chmodSync(path.join(dir, 'bin', name), 0o755)
  }
  const env = { ...process.env, LEVER_REPORTS: kept, OPENED: path.join(dir, 'opened'), PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}` }
  const lever = (...args) => spawnSync(process.execPath, [BIN, 'report', ...args], { encoding: 'utf8', env })
  assert.match(lever().stdout, /^No problem with lever is waiting/)
  const one = session(kept)
  one.ran('process.kill(1)', 'TypeError \x1b[31m')
  one.hear(KILL, '1')
  one.hear(GLOB, '1')
  assert.match(lever().stdout, /noted 2 problems[^]*\n1\. process\.kill[^]*\n2\. grep[^]* report 1 send\n/)
  assert.equal(session(kept).waiting(), null) // the user has looked
  assert.match(lever('1').stdout, /^What would be sent[^]*process\.kill is not a function[^]*What stays on this computer[^]*process\.kill\(1\)\n--- its reply\nTypeError \\x1b\[31m\n/)
  const link = /https:\S+/.exec(lever('1', 'send').stdout)[0]
  for (let i = 0; i < 100 && !existsSync(env.OPENED); i++) spawnSync('sleep', ['0.05'])
  assert.equal(readFileSync(env.OPENED, 'utf8'), link)
  assert.equal(lever('2', 'drop').status, 0)
  assert.deepEqual(listReports(kept).map(({ runs }) => runs.length), [2, 0])
  assert.match(lever().stdout, /^No problem with lever is waiting[^]*Done: 1 \(form opened on .+\), 2 \(dropped on .+\)/)
  assert.deepEqual([lever('9').status, lever('1', 'sned').status], [2, 2])
  env.LEVER_REPORTS = 'off'
  assert.match(lever().stdout, /not noted on this computer/)
})
