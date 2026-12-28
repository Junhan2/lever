#!/usr/bin/env node
// lever: Code Mode for any MCP client.
//   lever                      start the MCP server on stdin and stdout (what clients run)
//   lever run -e CODE | FILE   run code once in this folder and print the reply
//   lever install [--claude] [--codex] [--scope user|project|local] [--force] [--dry-run]
//   lever uninstall [--claude] [--codex] [--scope ...] [--dry-run]
//   lever waits [on|off]       let the sleeps in Claude Code's Bash commands end when nothing is left to wait for
//   lever report [N [send|drop]]  show the problems with lever that agents noted here; send one as a GitHub issue
//   lever doctor               check the setup
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configPath, loadConfig, NAME, VERSION } from '../src/config.mjs'
import { claudeDir, loadGuardModules, loadHooks, readSettings } from '../src/guard.mjs'
import { serverList } from '../src/helpers/mcp.mjs'
import { findRipgrep } from '../src/helpers/search.mjs'
import { canWatch, WAITS_DIR } from '../src/helpers/until.mjs'
import { issueFor, listReports, problems, saveReport, TELLS } from '../src/reports.mjs'
import { createRunner } from '../src/runner.mjs'
import { startServer } from '../src/server.mjs'

const [command = 'serve', ...rest] = process.argv.slice(2)
const flags = new Set(rest.filter(arg => arg.startsWith('--')))
const option = name => {
  const at = rest.indexOf(name)
  return at === -1 ? undefined : rest[at + 1]
}

function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    for (const candidate of process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name]) {
      const full = path.join(dir, candidate)
      try {
        if (statSync(full).isFile()) {
          accessSync(full, constants.X_OK)
          return full
        }
      } catch {
        // keep looking
      }
    }
  }
  return null
}

/** The command clients should start: node from PATH (survives Node upgrades better than the resolved binary) and
 * this file's real path. */
function serverCommand() {
  const node = onPath('node') ?? process.execPath
  return [node, realpathSync(fileURLToPath(import.meta.url))]
}

const quoted = part => (/[\s'"]/.test(part) ? JSON.stringify(part) : part)

/** What to type in a shell, in any folder, to start this copy of lever. */
function ownCommand() {
  const [node, file] = serverCommand()
  const named = onPath(NAME)
  return named && realpathSync(named) === file ? NAME : `${onPath('node') ? 'node' : quoted(node)} ${quoted(file)}`
}

function runCommand(file, args, dryRun) {
  const shown = [file, ...args].map(quoted).join(' ')
  if (dryRun) {
    console.log(`would run: ${shown}`)
    return { status: 0, stdout: '', stderr: '' }
  }
  const result = spawnSync(file, args, { encoding: 'utf8' })
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? result.error?.message ?? '' }
}

/** Whether lever is already registered with this client. */
const isRegistered = client =>
  client === 'claude' ? runCommand('claude', ['mcp', 'get', NAME], false).status === 0 : new RegExp(`^${NAME}\\b`, 'm').test(runCommand('codex', ['mcp', 'list'], false).stdout)

/** Claude Code takes a scope; Codex has one config. */
const scopeArgs = (client, scope) => (client === 'claude' ? ['--scope', scope] : [])

function targets() {
  const wanted = []
  if (flags.has('--claude')) wanted.push('claude')
  if (flags.has('--codex')) wanted.push('codex')
  return wanted.length ? wanted : ['claude', 'codex'].filter(onPath)
}

function install() {
  const dryRun = flags.has('--dry-run')
  const scope = option('--scope') ?? 'user'
  const [node, bin] = serverCommand()
  const list = targets()
  if (list.length === 0) {
    console.log('Neither claude nor codex is on PATH. Add lever to your MCP client by hand:')
    console.log(`  command: ${node}\n  args: ["${bin}"]`)
    return 1
  }
  let failures = 0
  for (const client of list) {
    const exists = isRegistered(client)
    if (exists && !flags.has('--force')) {
      console.log(`${client}: ${NAME} is already registered (use --force to replace it)`)
      continue
    }
    if (exists) runCommand(client, ['mcp', 'remove', NAME, ...scopeArgs(client, scope)], dryRun)
    const result = runCommand(client, ['mcp', 'add', ...scopeArgs(client, scope), NAME, '--', node, bin], dryRun)
    console.log(result.status === 0 ? `${client}: registered ${NAME}${client === 'claude' ? ` (${scope} scope)` : ''}` : `${client}: failed: ${result.stderr.trim()}`)
    if (result.status !== 0) failures++
  }
  return failures ? 1 : 0
}

function uninstall() {
  const dryRun = flags.has('--dry-run')
  for (const client of targets()) {
    const result = runCommand(client, ['mcp', 'remove', NAME, ...scopeArgs(client, option('--scope') ?? 'user')], dryRun)
    console.log(`${client}: ${result.status === 0 ? 'removed' : `not removed: ${(result.stderr || result.stdout).trim()}`}`)
  }
  return 0
}

/** Turns the waits for Claude Code's own Bash tool on or off: one SessionStart hook in the user's settings. */
function waits() {
  const file = path.join(claudeDir(), 'settings.json')
  const mine = hook => /[\\/]waits[\\/]enable'?$/.test(hook?.command ?? '')
  let settings = {}
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      console.error(`${file} is not valid JSON (${error.message}); nothing was changed`)
      return 1
    }
  }
  const groups = settings.hooks?.SessionStart ?? []
  const isOn = groups.some(group => group.hooks?.some(mine))
  if (rest[0] === undefined) {
    const saved = path.join(process.env.TMPDIR || '/tmp', `lever-waits-${os.userInfo().uid}`, 'saved')
    const lines = existsSync(saved) ? readFileSync(saved, 'utf8').trim().split('\n').map(line => line.split(' ').map(Number)) : []
    console.log(`waits in Claude Code's Bash commands: ${isOn ? 'on' : 'off'} (${file})`)
    if (lines.length) console.log(`${lines.length} sleeps ended early since ${new Date(lines[0][0] * 1000).toLocaleString()}; ${(lines.reduce((sum, line) => sum + line[1], 0) / 60).toFixed(0)} minutes that were asked for were not slept`)
    return 0
  }
  if (rest[0] !== 'on' && rest[0] !== 'off') {
    console.error('Usage: lever waits [on|off]')
    return 2
  }
  if (rest[0] === 'on' && !canWatch) {
    console.error('waits need /usr/bin/perl and macOS or Linux')
    return 1
  }
  const others = groups.map(group => (group.hooks?.some(mine) ? { ...group, hooks: group.hooks.filter(hook => !mine(hook)) } : group)).filter(group => group.hooks?.length !== 0)
  const next = rest[0] === 'on' ? [...others, { hooks: [{ type: 'command', command: `'${path.join(realpathSync(WAITS_DIR), 'enable')}'` }] }] : others
  settings.hooks = { ...settings.hooks, SessionStart: next }
  if (next.length === 0) delete settings.hooks.SessionStart
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks
  mkdirSync(path.dirname(file), { recursive: true })
  if (existsSync(file)) copyFileSync(file, `${file}.lever-backup`)
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`)
  console.log(`waits are ${rest[0]} for sessions that start from now on (${file}${existsSync(`${file}.lever-backup`) ? `, the file before is ${path.basename(file)}.lever-backup` : ''})`)
  return 0
}

/** Prints what agents and commands wrote. Control characters show as \x1b, so they cannot act on the terminal. */
const print = text => console.log(text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, char => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`))

/** Shows the problems with lever that agents noted on this computer. For one of them: what would be sent and what was
 * run around it, GitHub's form for a new issue (`send`), or the end of its notes (`drop`). */
function report() {
  const { reports: dir } = loadConfig()
  if (!dir) {
    print('Problems with lever are not noted on this computer (reports is off).')
    return 0
  }
  const command = `${ownCommand()} report`
  const list = listReports(dir)
  const [number, action] = rest
  if (number === undefined) {
    const open = list.filter(one => !one.done)
    const done = list.filter(one => one.done).map(one => `${one.id} (${one.done})`)
    if (open.length) {
      print(`Agents noted ${problems(open.length)} with lever. The notes are only on this computer.\n`)
      for (const one of open) {
        const last = one.again.at(-1) ?? one
        print(`${one.id}. ${one.problem}\n   seen ${one.again.length ? `${one.again.length + 1} times, last` : 'once,'} on ${new Date(last.at).toLocaleDateString()} with ${last.where}\n`)
      }
      print(`To see one with what was run around it:  ${command} ${open[0].id}`)
      print(`To send it to the makers of lever:       ${command} ${open[0].id} send`)
      print(`To hear no more of it:                   ${command} ${open[0].id} drop`)
      for (const one of open) saveReport(dir, { ...one, tells: TELLS }) // the user has seen it
    } else print('No problem with lever is waiting on this computer.')
    if (done.length) print(`\nDone: ${done.join(', ')}`)
    return 0
  }
  const one = list.find(({ id }) => String(id) === number)
  if (!one || ![undefined, 'send', 'drop'].includes(action)) {
    console.error(one ? `Usage: ${command} ${number} [send|drop]` : `There is no problem ${number}. To see them all: ${command}`)
    return 2
  }
  const { title, body, link } = issueFor(one)
  if (action === undefined) {
    print(`What would be sent (you can change it in the form):\n\nTitle: ${title}\n\n${body}\n`)
    print(`What stays on this computer: the runs up to the report, in ${one.folder}`)
    for (const [i, { code, reply }] of one.runs.entries()) print(`\n--- run ${i + 1} of ${one.runs.length}\n${code}${reply === undefined ? '' : `\n--- its reply\n${reply}`}`)
    print(`\nTo send it: ${command} ${number} send`)
    return 0
  }
  const today = new Date().toLocaleDateString()
  if (action === 'drop') {
    saveReport(dir, { ...one, runs: [], done: `dropped on ${today}` })
    print(`Problem ${number} is dropped, with the runs around it. Agents do not bring it up again.`)
    return 0
  }
  const opener = onPath(process.platform === 'darwin' ? 'open' : 'xdg-open')
  if (opener) spawn(opener, [link], { detached: true, stdio: 'ignore' }).unref()
  saveReport(dir, { ...one, done: `form opened on ${today}` })
  print(`GitHub's form for a new issue opens in your browser, filled in. It is posted only when you press the button there.\nIf no browser opens, use this link:\n\n${link}`)
  return 0
}

async function runOnce() {
  const config = loadConfig(process.cwd())
  let code
  if (rest[0] === '-e') code = rest[1]
  else if (rest[0] === '-' || rest[0] === undefined) code = readFileSync(0, 'utf8')
  else code = readFileSync(rest[0], 'utf8')
  if (!code?.trim()) {
    console.error('Usage: lever run -e "code" | lever run file.js | echo code | lever run -')
    return 2
  }
  const runner = createRunner(config)
  const reply = await runner.run(code, { autoBackgroundMs: 0 })
  process.stdout.write(`${reply.text}\n`)
  await runner.close()
  return reply.isError ? 1 : 0
}

async function doctor() {
  const config = loadConfig()
  const lines = []
  const ok = (good, text) => lines.push(`${good === true ? 'ok  ' : good === false ? 'FAIL' : 'note'}  ${text}`)
  const [major, minor] = process.versions.node.split('.').map(Number)
  ok(major > 20 || (major === 20 && minor >= 11), `node ${process.version} (needs 20.11 or newer)`)
  const rg = findRipgrep()
  ok(rg ? true : null, rg ? `ripgrep: ${rg}` : 'ripgrep not found: glob and grep use plain Node (slower, no multiline)')
  ok(null, `project folder: ${config.projectDir}`)
  ok(null, `config: ${configPath()}`)
  ok(null, `limits: reply ${config.maxOutput} chars, run ${config.timeoutMs / 1000} s, background ${config.backgroundTimeoutMs / 1000} s`)
  if (config.hooks === 'on') {
    const sources = readSettings(config.projectDir)
    const hooks = loadHooks(config.projectDir, sources)
    ok(true, `Claude Code hooks: on (${hooks.PreToolUse.length} PreToolUse, ${hooks.PostToolUse.length} PostToolUse from ${sources.length} settings files)`)
  } else ok(null, 'Claude Code hooks: off (set LEVER_HOOKS=on to run them outside Claude Code)')
  // loaded the way the server loads them, so a guard that passes here is one the server runs
  const guardNotes = []
  for (const guard of await loadGuardModules(config.guards, guardNotes)) ok(true, `guard ${guard.name}`)
  for (const note of guardNotes) ok(false, note)
  const servers = Object.entries(serverList(config))
  const usable = servers.filter(([, def]) => !def.skipped)
  ok(null, `MCP servers callable from code: ${usable.length ? usable.map(([name]) => name).join(', ') : 'none'}`)
  for (const [name, def] of servers.filter(([, d]) => d.skipped)) ok(null, `  ${name} skipped: ${def.skipped}`)
  try {
    mkdirSync(config.spillDir, { recursive: true, mode: 0o700 })
    accessSync(config.spillDir, constants.W_OK)
    ok(true, `long replies saved under ${config.spillDir}`)
  } catch (error) {
    ok(false, `cannot write ${config.spillDir}: ${error.message}`)
  }
  const noted = config.reports ? listReports(config.reports).filter(one => !one.done).length : 0
  if (noted) ok(null, `${problems(noted)} with lever noted on this computer: ${ownCommand()} report`)
  const runner = createRunner(config)
  const started = Date.now()
  const reply = await runner.run("await $`echo ok`.text()", { autoBackgroundMs: 0 })
  await runner.close()
  ok(reply.text.startsWith('ok') && !reply.isError, `self-test run: ${reply.text.split('\n')[0]} in ${Date.now() - started} ms`)
  for (const client of ['claude', 'codex']) {
    if (!onPath(client)) continue
    const registered = isRegistered(client)
    ok(registered ? true : null, `${client}: ${registered ? 'lever is registered' : 'lever is not registered (lever install)'}`)
  }
  console.log(`${NAME} ${VERSION}\n${lines.join('\n')}`)
  return lines.some(line => line.startsWith('FAIL')) ? 1 : 0
}

const commands = {
  serve: () => {
    startServer(loadConfig(), { onClose: () => process.exit(0), reportCommand: `${ownCommand()} report` })
    return null
  },
  run: runOnce,
  install,
  uninstall,
  waits,
  report,
  doctor,
  version: () => {
    console.log(VERSION)
    return 0
  },
  help: () => {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 9).map(line => line.replace(/^\/\/ ?/, '')).join('\n'))
    return 0
  },
}

const handler = commands[command] ?? commands[command.replace(/^--?/, '')]
if (!handler) {
  console.error(`Unknown command: ${command}`)
  process.exit(2)
}
const code = await handler()
if (code !== null) process.exit(code)
