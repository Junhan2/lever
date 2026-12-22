// $`cmd ${value}`: runs a shell command as a step. Interpolated values are quoted; arrays become several arguments.
// The promise starts on the next microtask, so `.nothrow()`, `.cwd(dir)` or `.timeout(ms)` chained right away still apply.
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { bytes, short } from '../format.mjs'

const OUTPUT_CAP = 16 * 1024 * 1024
const SAFE = /^[\w@%+=:,./-]+$/
const OPTIONS = ['cwd', 'env', 'timeout', 'nothrow', 'input', 'quiet']
/** What a command chains, for the hint when code calls a method that other shells have and this one does not. */
export const CHAIN = '.nothrow() .cwd(dir) .env({…}) .timeout(ms) .input(text) .quiet(), then .text() .lines() .json()'

// After the shell has exited, its output is complete after this many checks without any (or this many in all). Checks,
// not time: when the code blocks the thread, output waits to be read, and each check lets some through.
const LEFTOVER_CHECK = 25
const LEFTOVER_QUIET = 4
const LEFTOVER_MAX = 40

const ESCAPE = /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r?\n)|([\s\S]))/y
const HEREDOC = /<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/y
const TEMPLATE_ESCAPES = { n: '\n', r: '\r', t: '\t', '\\': '\\', '`': '`', $: '$' }

/** The command for a template: its raw parts, with `insert(index, place)` between them.
 *
 * JavaScript drops the backslash of an escape it does not know (`\.` becomes `.`) and has no value at all for `\1`,
 * which silently changes a grep or sed pattern. Only the escapes that mean something in a template are read here; every
 * other backslash was written for the shell and stays. An escaped quote stays where the shell reads it as one; in single
 * quotes and here-documents, where it would not, it is the quote.
 *
 * place: { quoted: null | '"' | "'" | "$'", heredoc: null | { end, literal }, comment } says where a value lands. */
function fillTemplate(parts, insert) {
  let quoted = null // the shell quote that is open
  let heredoc = null // the here-document that is open
  let comment = false
  const outer = [] // what was open around each open $( ) or ` `
  const next = [] // here-documents that start after this line
  let line = '' // of the here-document
  let out = ''
  const endLine = () => {
    if (line.trim() === heredoc.end) heredoc = next.shift() ?? null
    line = ''
  }
  /** Moves the state over one character that is not escaped. */
  const pass = (c, following) => {
    if (heredoc) return c === '\n' ? endLine() : void (line += c)
    if (comment) {
      if (c !== '\n') return
      comment = false
    }
    if (quoted === "'" || quoted === "$'") {
      if (c === "'") quoted = null
      return
    }
    const top = outer.at(-1)
    if (c === '`') {
      if (top?.by === '`') quoted = outer.pop().quoted
      else {
        outer.push({ by: '`', quoted })
        quoted = null
      }
    } else if (c === '$' && following === '(') {
      outer.push({ by: '(', quoted, depth: -1 })
      quoted = null
    } else if (quoted === '"') {
      if (c === '"') quoted = null
    } else if (c === '"' || c === "'") quoted = c === "'" && out.at(-1) === '$' ? "$'" : c
    else if (c === '(' && top?.by === '(') top.depth++
    else if (c === ')' && top?.by === '(' && top.depth-- === 0) quoted = outer.pop().quoted
    else if (c === '#' && /^$|[\s;(]$/.test(out)) comment = true
    else if (c === '\n' && next.length) heredoc = next.shift()
  }
  parts.forEach((raw, index) => {
    let i = 0
    while (i < raw.length) {
      const c = raw[i]
      ESCAPE.lastIndex = i
      const escape = c === '\\' ? ESCAPE.exec(raw) : null
      if (escape) {
        const [whole, long, four, two, lineEnd, char] = escape
        i += whole.length
        const code = Number.parseInt(long ?? four ?? two, 16)
        if (lineEnd) continue
        const reads = !heredoc && !comment && quoted !== "'" // whether the shell reads backslashes here
        if (code <= 0x10ffff) out += String.fromCodePoint(code)
        else if (char === '"') out += reads ? whole : char
        else if (char === "'") out += reads && quoted !== '"' ? whole : char
        else {
          const text = TEMPLATE_ESCAPES[char] ?? whole
          if (text === '`' || text === '\n' || text === '$') pass(text, raw[i])
          out += text
        }
        // `\\` is a backslash for the shell, which then escapes the character that follows it
        if (char === '\\' && reads && i < raw.length && raw[i] !== '\\') out += raw[i++]
        continue
      }
      HEREDOC.lastIndex = i
      const start = c === '<' && !heredoc && !comment && quoted === null && raw[i - 1] !== '<' ? HEREDOC.exec(raw) : null
      // only when its last line is there: 1<<n is arithmetic
      if (start && [raw.slice(i), ...parts.slice(index + 1)].join('').split('\n').slice(1).some(each => each.trim() === start[2])) {
        next.push({ end: start[2], literal: start[1] !== '' })
        out += start[0]
        i += start[0].length
        continue
      }
      pass(c, raw[i + 1])
      out += c
      i++
    }
    if (index < parts.length - 1) {
      const text = insert(index, { quoted, heredoc, comment })
      if (heredoc) line += text.slice(text.lastIndexOf('\n') + 1)
      out += text
    }
  })
  return out
}

/** A value as text that means exactly that value where it lands in the command. */
function placed(value, { quoted, heredoc, comment }) {
  const list = Array.isArray(value)
  const plain = list ? value.map(quote).join(' ') : quote(value)
  if (process.platform === 'win32' || !(quoted || heredoc || comment)) return plain
  const text = list ? value.join(' ') : String(value ?? '')
  if (comment) return text.replace(/\s+/g, ' ')
  if (heredoc) {
    if (text.split('\n').some(line => line.trim() === heredoc.end)) throw new Error(`$: a value has the line ${heredoc.end}, which would end the here-document early. Use another end word, or .input(text)`)
    return heredoc.literal ? text : text.replace(/[\\$`]/g, '\\$&')
  }
  if (text === '' || SAFE.test(text)) return text
  // the open quote is closed, the value stands in its own, and the quote opens again
  return `${quoted.at(-1)}${quote(text)}${quoted}`
}

const isFolder = dir => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export function quote(value) {
  if (value === null || value === undefined) return "''"
  const text = String(value)
  if (text !== '' && SAFE.test(text)) return text
  if (process.platform === 'win32') return `"${text.replace(/"/g, '""')}"`
  return `'${text.replace(/'/g, "'\\''")}'`
}

class ShellError extends Error {
  constructor(result) {
    const status = result.signal ? `killed by ${result.signal}` : `exit ${result.exitCode}`
    // Both ends can matter: npm writes its own note to stderr while the test report is on stdout.
    const err = (result.stderr ?? '').trim()
    const out = (result.stdout ?? '').trim()
    const parts = [`Command failed (${status}): ${result.command}`]
    if (err && out) parts.push(`stderr (end):\n${err.slice(-1500)}`, `stdout (end):\n${out.slice(-2500)}`)
    else if (err || out) parts.push((err || out).slice(-2500))
    super(parts.join('\n'))
    this.name = 'ShellError'
    this.result = result
  }
}

class StepRefused extends Error {
  constructor(step, reason) {
    super(`Refused ${step}: ${reason}`)
    this.name = 'StepRefused'
  }
}

/** Runs the checks for one step (guards, permission rules, PreToolUse hooks). A refusal is recorded as a step and
 * thrown as StepRefused; otherwise it returns the verdict, whose `input` a hook may have replaced. */
export async function checkStep(env, run, tool, input, label, { kind = tool.toLowerCase(), name = `${tool} ${label}` } = {}) {
  const verdict = await env.guard.before(tool, input)
  run.note(verdict.notes)
  // The file and search helpers cannot run with another input than the code gave, so a hook that asks for one stops them.
  if (!verdict.deny && kind !== 'mcp' && verdict.input !== input && !isDeepStrictEqual(verdict.input, input)) {
    verdict.deny = 'a hook wants to run it with another input, which lever supports only for commands and MCP calls; make it as a normal tool call instead'
  }
  if (verdict.deny) {
    run.step({ kind, label, ok: false, detail: 'refused' })
    throw new StepRefused(name, verdict.deny)
  }
  return verdict
}

/** Notes the options a helper does not have: code written for another library would otherwise get a wider or other
 * answer than it asked for, without a sign. `instead` says what does the same here. */
export function noteUnknown(run, helper, options, known, instead = {}) {
  const unknown = Object.keys(options ?? {}).filter(key => !known.includes(key))
  if (unknown.length === 0) return
  const hints = unknown.filter(key => instead[key]).map(key => `for ${key} use ${instead[key]}`)
  run.note([`${helper} ignored the option${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}${hints.length ? ` (${hints.join('; ')})` : ` (it takes ${known.join(', ')})`}`])
}

/** Hands the complete lines in a text chunk to onLine and returns the unfinished end, to pass back in as `rest` with the
 * next chunk. Only the new chunk is scanned, so a long line that arrives in many chunks stays linear. onLine may
 * return false to stop; eachLine then returns null. */
export function eachLine(rest, chunk, onLine) {
  let start = 0
  for (let at = chunk.indexOf('\n'); at !== -1; at = chunk.indexOf('\n', start)) {
    const line = rest + chunk.slice(start, at)
    rest = ''
    start = at + 1
    if (onLine(line) === false) return null
  }
  return rest + chunk.slice(start)
}

/** Home-relative paths (~ and ~/...) as absolute ones. */
export const expandHome = input => (input === '~' || input.startsWith('~/') ? path.join(os.homedir(), input.slice(1)) : input)

export function pickShell(preferred) {
  if (process.platform === 'win32') return { file: process.env.ComSpec || 'cmd.exe', args: command => ['/d', '/s', '/c', command] }
  const file = preferred || ['/bin/bash', '/usr/bin/bash', '/bin/sh'].find(candidate => existsSync(candidate)) || '/bin/sh'
  return { file, args: command => ['-c', command] }
}

/** Ends a process and everything it started (it leads its own process group). `leftovers`: also when the process itself
 * has exited, for what it left running; only right while its output is still open, which shows the group is alive. */
export function killTree(child, signal = 'SIGTERM', { leftovers = false } = {}) {
  if (!child?.pid || (!leftovers && (child.exitCode !== null || child.signalCode !== null))) return
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // already gone
    }
  }
}

function makeResult(command, fields) {
  const result = {
    __lever: 'shell',
    command,
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    ms: 0,
    ...fields,
  }
  result.ok = result.exitCode === 0
  Object.defineProperty(result, 'toString', { value: () => result.stdout, enumerable: false })
  return result
}

/** env: { projectDir, guard, run(), shell, onChild(pid, added) } */
export function createShell(env) {
  const shell = pickShell(env.shell)

  async function execute(command, options, run) {
    const started = Date.now()
    const cwd = options.cwd ? path.resolve(env.projectDir, expandHome(String(options.cwd))) : env.projectDir
    const verdict = await env.guard.before('Bash', { command, description: 'step in a lever run' }, cwd)
    run.note(verdict.notes)
    if (verdict.deny) {
      run.step({ kind: 'sh', label: command, ok: false, detail: 'refused', ms: Date.now() - started })
      run.note([`refused $ ${command.slice(0, 80)}: ${verdict.deny}`])
      return { refused: verdict.deny }
    }
    const finalCommand = typeof verdict.input?.command === 'string' ? verdict.input.command : command
    if (!isFolder(cwd)) {
      // spawn reports a missing folder as "spawn /bin/bash ENOENT", which reads as if the shell were missing
      run.step({ kind: 'sh', label: finalCommand, ok: false, detail: 'no such folder', ms: Date.now() - started })
      return { error: new Error(`$: the folder to run in does not exist: ${options.cwd} (cwd is relative to the project folder)`) }
    }
    const input = options.input ?? null
    const result = await new Promise(resolve => {
      let child
      try {
        child = spawn(shell.file, shell.args(finalCommand), {
          cwd,
          env: { ...process.env, ...options.env },
          stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        })
      } catch (error) {
        resolve(makeResult(finalCommand, { stderr: String(error.message), ms: Date.now() - started }))
        return
      }
      env.onChild?.(child.pid, true)
      if (input !== null) {
        child.stdin.on('error', () => {}) // the command may stop reading before the text ends
        child.stdin.end(typeof input === 'string' || ArrayBuffer.isView(input) ? input : String(input))
      }
      const out = []
      const err = []
      let outBytes = 0
      let errBytes = 0
      child.stdout.on('data', chunk => {
        if (outBytes < OUTPUT_CAP) out.push(chunk.subarray(0, OUTPUT_CAP - outBytes))
        outBytes += chunk.length
      })
      child.stderr.on('data', chunk => {
        if (errBytes < OUTPUT_CAP) err.push(chunk.subarray(0, OUTPUT_CAP - errBytes))
        errBytes += chunk.length
      })
      let closed = false // the shell and everything that holds its output have ended
      const stop = () => {
        killTree(child, 'SIGTERM', { leftovers: !closed })
        setTimeout(() => killTree(child, 'SIGKILL', { leftovers: !closed }), 2000).unref()
      }
      let timedOut = false
      const timer = options.timeout
        ? setTimeout(() => {
            timedOut = true
            stop()
          }, options.timeout)
        : null
      run.signal.addEventListener('abort', stop, { once: true })
      let settled = false
      const finish = (exitCode, signal, error) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        run.signal.removeEventListener('abort', stop)
        let stderr = Buffer.concat(err).toString('utf8')
        if (error) stderr += `${stderr ? '\n' : ''}${error.message}`
        if (timedOut) stderr += `${stderr ? '\n' : ''}stopped after ${options.timeout} ms`
        for (const [name, size] of [['stdout', outBytes], ['stderr', errBytes]]) {
          if (size <= OUTPUT_CAP) continue
          if (name === 'stdout') stderr += `\n(stdout over ${OUTPUT_CAP} bytes was dropped)`
          run.note([`$ kept only the first ${bytes(OUTPUT_CAP)} of ${bytes(size)} of ${name}, so the result is incomplete. Filter it in the command, or send it to a file: ${short(finalCommand)}`])
        }
        resolve(
          makeResult(finalCommand, {
            exitCode,
            signal,
            stdout: Buffer.concat(out).toString('utf8'),
            stderr,
            ms: Date.now() - started,
          }),
        )
        run.bytesIn += outBytes + errBytes
      }
      child.on('error', error => {
        if (child.pid === undefined) closed = true
        finish(null, null, error)
      })
      // A process the command left behind (`server &`) keeps the output open, so 'close' may never come. The command
      // itself is done when the shell exits: what it wrote is read, and the process goes on until the session ends.
      child.on('exit', (code, signal) => {
        let checks = 0
        let quiet = 0
        let seen = -1
        const poll = setInterval(() => {
          const size = outBytes + errBytes
          quiet = size === seen ? quiet + 1 : 0
          seen = size
          if (!settled && quiet < LEFTOVER_QUIET && ++checks < LEFTOVER_MAX) return
          clearInterval(poll)
          if (settled) return
          if (!timedOut && !run.signal.aborted) run.note([`$ left a process running that holds its output: ${short(finalCommand)}. It goes on until the session ends; its later output is not kept`])
          finish(code, signal)
        }, LEFTOVER_CHECK)
      })
      child.on('close', (code, signal) => {
        closed = true
        env.onChild?.(child.pid, false)
        finish(code, signal)
      })
    })
    run.step({ kind: 'sh', label: finalCommand, ok: result.ok, quiet: Boolean(options.nothrow), detail: result.signal ?? String(result.exitCode), ms: result.ms })
    const response = { stdout: result.stdout.slice(0, 100_000), stderr: result.stderr.slice(0, 100_000), interrupted: Boolean(result.signal), isImage: false }
    run.note(await env.guard.after('Bash', { command: finalCommand }, response, cwd))
    return { result }
  }

  class ShellPromise {
    constructor(command, options) {
      this.command = command
      this.options = { ...options }
      this.run = env.run()
      this.started = null
      noteUnknown(this.run, '$', this.options, OPTIONS)
      queueMicrotask(() => this.start())
    }

    start() {
      if (!this.started) {
        this.started = execute(this.command, this.options, this.run)
        const work = { label: () => `$ ${short(this.command, 40)}`, shell: true, done: this.started }
        this.run.busy.add(work)
        const end = () => this.run.busy.delete(work)
        this.started.then(end, end)
      }
      return this.started
    }

    settled() {
      return this.start().then(outcome => {
        if (outcome.refused) throw new StepRefused(`$ ${this.command}`, outcome.refused)
        if (outcome.error) throw outcome.error
        if (!outcome.result.ok && !this.options.nothrow) throw new ShellError(outcome.result)
        return outcome.result
      })
    }

    then(onFulfilled, onRejected) {
      return this.settled().then(onFulfilled, onRejected)
    }

    catch(onRejected) {
      return this.settled().catch(onRejected)
    }

    finally(onFinally) {
      return this.settled().finally(onFinally)
    }

    nothrow() {
      this.options.nothrow = true
      return this
    }

    timeout(ms) {
      this.options.timeout = ms
      return this
    }

    /** The folder to run in, relative to the project folder. */
    cwd(dir) {
      this.options.cwd = dir
      return this
    }

    /** More environment variables, on top of the server's own. */
    env(vars) {
      this.options.env = { ...this.options.env, ...vars }
      return this
    }

    /** Text or bytes for the command's standard input. */
    input(data) {
      this.options.input = data
      return this
    }

    /** Output never goes anywhere but the result, so this changes nothing; it is here because code written for other
     * shells calls it. */
    quiet() {
      return this
    }

    text() {
      return this.then(result => result.stdout.replace(/\r?\n$/, ''))
    }

    lines() {
      return this.then(result => result.stdout.split(/\r?\n/).filter((line, index, all) => line !== '' || index < all.length - 1))
    }

    json() {
      return this.then(result => JSON.parse(result.stdout))
    }
  }

  const build = (raw, values) => fillTemplate(raw, (index, place) => (values[index]?.__leverRaw ? values[index].text : placed(values[index], place)))

  const make = options => {
    const tag = (first, ...values) => {
      if (Array.isArray(first) && Array.isArray(first.raw)) return new ShellPromise(build(first.raw, values), options)
      if (typeof first === 'string') return new ShellPromise(first, options) // $('ls -la'): a whole command, not quoted
      if (first && typeof first === 'object') return make({ ...options, ...first }) // $({ cwd, timeout, env, nothrow })
      throw new TypeError('Use $`command`, $("command") or $({ cwd, timeout })`command`')
    }
    return tag
  }

  const $ = make({})
  $.raw = text => ({ __leverRaw: true, text: String(text) })
  $.quote = quote
  return $
}
