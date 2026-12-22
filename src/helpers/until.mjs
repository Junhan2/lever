// until(question): waits for an answer instead of for time. The question is code. lever notes which files it looks at
// and asks again when one of them changes, so the answer comes when it is there, and nothing runs in between. When what
// writes those files has ended and the answer is still no, it can never be yes, and until says so at once.
import { spawn } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, promises as fs, readSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isShellResult, render, seconds, short } from '../format.mjs'

/** The folder with the sleep and perl that lever's commands use in place of the system's (see waits/sleep). */
export const WAITS_DIR = fileURLToPath(new URL('../waits', import.meta.url))
const STILL = path.join(WAITS_DIR, 'still.pl')
export const canWatch = process.platform !== 'win32' && existsSync('/usr/bin/perl')

const TICK = 50 // how often the files' size and time are looked at
const REST = 10 // a look that takes a second is followed by ten seconds of rest, so waiting never loads the machine
const LATE = 0.05 // what cannot be watched is asked again before the wait is this much longer
const SLOWEST = 15_000
const END = 64 * 1024

class UntilError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UntilError'
  }
}

const HELPERS = new Set('read grep exists ls glob JSON String Number Boolean Array Object Math parseInt parseFloat undefined NaN async await return const let if else typeof new true false null function in of'.split(' '))
const BESIDE = 20_000 // how long a question is asked on when its job has ended and only something beside it still runs
const DOUBT = 10_000 // how much longer a question is asked that may depend on more than files

/** Whether a question can only depend on the files it looks at: it names nothing but lever's helpers, plain JavaScript
 * and what it declares itself. */
function isAboutFilesOnly(question) {
  const text = String(question).replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\/(?:\\.|\[(?:\\.|[^\]])*\]|[^/\\\n])+\/[a-z]*/g, ' 0 ')
  if (text.includes('`') || /\bMath\s*\.\s*random\b/.test(text)) return false
  const own = new Set([...text.matchAll(/\b(?:const|let)\s+([\w$]+)|([\w$]+)\s*=>|\(([\w$,\s]*)\)\s*=>/g)].flatMap(match => (match[1] ?? match[2] ?? match[3]).split(/[,\s]+/)))
  return [...text.matchAll(/(?<![.\w$])[A-Za-z_$][\w$]*(?!\s*:)/g)].every(([name]) => HELPERS.has(name) || own.has(name))
}

/** Whether an answer means yes. grep finding nothing gives [], and a command that failed gives a result object. */
function isYes(value) {
  if (isShellResult(value)) return value.ok
  if (Array.isArray(value)) return value.length > 0
  if (value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]') return Object.keys(value).length > 0
  return Boolean(value)
}

/** Whether an error means "not yet" (a file that is not there, a command that fails, a refused connection) and not a
 * mistake in the code. */
const isNotYet = error => Boolean(error?.code ?? error?.cause?.code) || error?.name === 'ShellError' || error?.name === 'McpError'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** env: { als, run(), files, onChild(pid, added), onWait(run, waiting), timeoutMs } */
export function createUntil(env) {
  /** Watches the processes that write the files. `result` becomes ['ended', seconds since the last change] or
   * ['quiet']; `left` names what still runs beside a job that ended; `onWriting` is called when a writer is seen. */
  function watchWriters(files, onWriting) {
    const watch = { files: files.join('\0'), result: null, stop() {} }
    if (!canWatch) return watch
    const child = spawn('/usr/bin/perl', [STILL, '--still', '864000', ...files], { stdio: ['ignore', 'pipe', 'ignore'] })
    env.onChild?.(child.pid, true)
    child.on('error', () => {})
    child.stdout.on('data', chunk => {
      for (const line of String(chunk).trim().split('\n')) {
        if (line === 'writing') onWriting()
        else if (line.startsWith('left ')) [watch.left, watch.leftAt] = [line.slice(5), Date.now()]
        else watch.result = line.split(' ')
      }
    })
    child.on('exit', () => env.onChild?.(child.pid, false))
    watch.stop = () => child.kill()
    return watch
  }

  const stateOf = async file => {
    const info = await fs.stat(file).catch(() => null)
    return info ? `${info.ino}:${info.size}:${info.mtimeMs}` : ''
  }
  const stateOfAll = async files => (await Promise.all(files.map(stateOf))).join(' ')

  function endOf(file) {
    const fd = openSync(file)
    try {
      const { size } = fstatSync(fd)
      const end = Buffer.alloc(Math.min(size, END))
      return end.toString('utf8', 0, readSync(fd, end, 0, end.length, size - end.length))
    } finally {
      closeSync(fd)
    }
  }

  /** The end of a file, for the message that says why a wait is over. */
  function lastLines(file) {
    try {
      return endOf(file).trimEnd().split('\n').slice(-4).map(line => `  ${short(line, 200)}`).join('\n')
    } catch {
      return ''
    }
  }

  async function ask(question, run, limit, label) {
    const patience = isAboutFilesOnly(question) ? 0 : DOUBT
    let watch = null
    let over = null // when nothing could write the files any more
    let last = null
    try {
      for (;;) {
        const ended = watch?.result?.[0] === 'ended'
        const look = Object.assign(Object.create(run), { steps: [], notes: [], bytesIn: 0, looked: new Map() })
        const from = Date.now()
        try {
          const value = await env.als.run(look, question)
          last = { value }
        } catch (error) {
          if (!isNotYet(error)) throw error
          last = { error }
        }
        run.bytesIn += look.bytesIn
        if ('value' in last && isYes(last.value)) {
          run.note(look.notes)
          return last.value
        }
        const cost = Date.now() - from
        const files = [...look.looked].filter(([, kind]) => kind === 'file').map(([file]) => file)
        const onlyFiles = files.length > 0 && files.length === look.looked.size && files.every(existsSync)
        const watched = onlyFiles ? files.join('\0') : ''
        const isOver = ended && watch.files === watched && [...run.busy].every(work => work.waits)
        over = isOver ? over ?? Date.now() : null
        if (isOver && Date.now() - over >= patience) {
          const ago = Number(watch.result[1])
          throw new UntilError(`this will never be true: nothing writes ${files.map(file => path.basename(file)).join(', ')} any more${ago > 1 ? ` (last change ${seconds(ago * 1000)} ago)` : ''}, and ${label} is still not true.\n${files.slice(0, 2).map(lastLines).join('\n')}`)
        }
        if (watch?.left && watch.files === watched && Date.now() - watch.leftAt >= BESIDE) {
          throw new UntilError(`not true, and the job that wrote ${files.map(file => path.basename(file)).join(', ')} has ended. Only ${path.basename(watch.left)} still runs beside it: ${label}. If that is what will write it, ask again.\n${files.slice(0, 2).map(lastLines).join('\n')}`)
        }
        if (watch && watch.files !== watched) {
          watch.stop()
          watch = null
        }
        if (onlyFiles) watch ??= watchWriters(files, limit.lift)
        const before = await stateOfAll(files)
        const rested = Date.now() + Math.max(TICK, cost * REST)
        const again = ended ? Date.now() + 500 : onlyFiles && patience === 0 ? (watch?.left ? Date.now() + 1000 : Infinity) : Date.now() + Math.min(SLOWEST, Math.max(250, cost * REST, (Date.now() - limit.start) * LATE))
        for (;;) {
          env.check(run)
          const now = Date.now()
          if (now >= limit.end) throw new UntilError(`not true after ${seconds(now - limit.start)}: ${label}. The last look gave ${last.error ? short(last.error.message, 300) : short(render(last.value) || String(last.value), 300)}`)
          if (now >= again) break
          if (now >= rested && ((await stateOfAll(files)) !== before || (watch?.result?.[0] === 'ended' && !ended) || (watch?.left && again === Infinity))) break
          await wait(Math.min(TICK, limit.end - now))
        }
      }
    } finally {
      watch?.stop()
    }
  }

  /** until('job.log'): the text of the file once nothing writes it any more. */
  async function finished(file, run, limit) {
    let watch = null
    let same = null
    let since = 0
    try {
      for (;;) {
        env.check(run)
        const now = Date.now()
        if (existsSync(file)) {
          watch ??= watchWriters([file], limit.lift)
          if (!canWatch) {
            const state = await stateOf(file)
            if (state !== same) [same, since] = [state, now]
            if (now - since > 5000) watch.result = ['quiet']
          }
          if (watch.left && !watch.result) run.note([`until: ${path.basename(watch.left)} still runs beside the job that wrote ${path.basename(file)}; the job itself has ended`])
          if (watch.result || watch.left) {
            if (watch.result && watch.result[0] !== 'ended') run.note([`until: nothing was seen writing ${path.basename(file)}, so it was taken as finished`])
            return await env.files.read(file)
          }
        }
        if (now >= limit.end) throw new UntilError(`${path.basename(file)} ${existsSync(file) ? 'is still being written' : 'does not exist'} after ${seconds(now - limit.start)}`)
        await wait(TICK)
      }
    } finally {
      watch?.stop()
    }
  }

  /** until(() => question, { timeout }) or until(file, { timeout }); timeout in ms. */
  return async function until(what, { timeout } = {}) {
    const run = env.run()
    if (timeout !== undefined && !(typeof timeout === 'number' && timeout > 0)) throw new TypeError(`until(…, { timeout }): the timeout is a number of milliseconds, got ${JSON.stringify(timeout)}`)
    const start = Date.now()
    let lifted = false
    // Without a time limit of its own, a wait lasts as long as another run may; but while a job is seen writing the file
    // there is something to wait for, and a run that only waits costs nothing.
    const limit = {
      start,
      end: start + (timeout ?? env.timeoutMs),
      lift() {
        if (timeout === undefined) limit.end = Infinity
        if (!lifted) env.onWait?.(run, true)
        lifted = true
      },
    }
    if (timeout !== undefined) limit.lift()
    const isQuestion = typeof what === 'function'
    const file = isQuestion ? null : env.files.absolute(what, 'until')
    if (file) await env.files.check(run, file)
    const label = isQuestion ? short(String(what).replace(/^(?:async\s*)?\(\)\s*=>\s*/, ''), 80) : path.basename(file)
    const step = (ok, detail) => run.step({ kind: 'until', label, ok, detail, ms: Date.now() - start })
    try {
      const value = isQuestion ? await ask(what, run, limit, label) : await finished(file, run, limit)
      step(true, 'true')
      return value
    } catch (error) {
      step(false, error.name === 'UntilError' ? 'not true' : 'error')
      throw error
    } finally {
      if (lifted) env.onWait?.(run, false)
    }
  }
}
