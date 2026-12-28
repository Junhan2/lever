// Problems with lever itself. The agent that works around one says so in the same call (lever_problem). What it says is
// kept on this computer, one file for each problem, and the reply asks the agent to tell its user. Nothing is sent from
// here: `lever report` shows the problems and opens GitHub's form for a new issue, filled in, for the user to send.
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { readJson, REPOSITORY, VERSION } from './config.mjs'
import { short } from './format.mjs'

const SHORTEST = 20 // characters; "none" or "n/a" in the field is no report
const LONGEST = 500 // characters, so the form's address stays short enough: GitHub fails at about 7,000 when signed out
const RUNS = 5 // how many of the runs before a report are kept with it
export const TELLS = 3 // how many sessions are asked to tell the user about one problem
const ALIKE = 0.3 // the share of their words that two sentences about one problem have in common
const COMMON = new Set('the and with for from but not was were are although though which only have has had did does because rather than instead lever run runs ran code expected expect returned'.split(' '))

// Where a user's own files are. The path is taken away as a whole; one in quotes may hold spaces.
const PLACE = '(?:~/(?!\\.config/lever/)|/(?:Users|home|root|Volumes|media|mnt|private|srv|var|workspaces?)/|[A-Za-z]:\\\\)'
const QUOTED_PATH = new RegExp(`(?<=(['"\`]))${PLACE}[^'"\`]*(?=\\1)`, 'g')
const BARE_PATH = new RegExp(`(?<![\\w.~-])${PLACE}[^\\s'"\`(),;]*`, 'g')

/** What an agent said, as it may be sent: one line, without the user's paths, addresses and anything like a key.
 * `folders`: the project, and the git worktree of it that the agent works in. */
export function clean(text, ...folders) {
  // cut first: on a very long text the patterns below take seconds
  let line = String(text).slice(0, 4 * LONGEST).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  // the project can be in any place; below /home it goes the way of the other paths
  for (const dir of folders.flatMap(folder => [realPath(folder), folder])) if (dir.length > 1) line = line.replaceAll(dir, '/home/project')
  line = line
    .replace(QUOTED_PATH, '<path>')
    .replace(BARE_PATH, '<path>')
    .replace(/([a-z][\w+.-]*:\/\/)[^\s'"`]*@/gi, '$1<removed>@') // the name and password in postgres://name:password@localhost
    .replace(/[^\s/@:'"`]+(?::[^\s/@]+)?@[\w-]+(?:\.[\w-]+)+/g, '<address>')
    .replace(/\b([\w-]*(?:password|passwd|pwd|secret|token|api_?key|[_-]key)\w*["']?\s*[=:]\s*["']?)[^\s"',;]+/gi, '$1<removed>')
    .replace(/(?<![\w+-])(?=[\w+-]*\d)(?=[\w+-]*[a-z])[\w+-]{20,}/gi, '<removed>')
  return short(line, LONGEST)
}

function realPath(dir) {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

const words = text => new Set((text.toLowerCase().match(/[\p{L}\p{N}_$]{3,}/gu) ?? []).filter(word => !COMMON.has(word)))

function likeness(one, other) {
  const [a, b] = [words(one), words(other)]
  const both = [...a].filter(word => b.has(word)).length
  return both / (a.size + b.size - both || 1)
}

/** The kept problem that `problem` is about, or undefined. */
function known(list, problem) {
  const scored = list.map(report => ({ report, score: Math.max(...[report, ...report.again].map(seen => likeness(seen.problem, problem))) }))
  return scored.filter(({ score }) => score >= ALIKE).sort((a, b) => b.score - a.score)[0]?.report
}

export const problems = count => (count === 1 ? '1 problem' : `${count} problems`)

const fileOf = (dir, id) => path.join(dir, `${id}.json`)

/** The kept problems, oldest first. A file that cannot be read is left out. */
export function listReports(dir) {
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    // nothing kept yet
  }
  const ids = names.map(name => Number(/^(\d+)\.json$/.exec(name)?.[1])).filter(Boolean).sort((a, b) => a - b)
  return ids.map(id => ({ ...readJson(fileOf(dir, id)), id })).filter(report => report.problem)
}

/** Writes a problem to its file; a new one gets the next number. Returns its number. */
export function saveReport(dir, { id, ...report }) {
  const text = `${JSON.stringify(report, null, 2)}\n`
  if (id) {
    writeFileSync(fileOf(dir, id), text, { mode: 0o600 })
    return id
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (let next = (listReports(dir).at(-1)?.id ?? 0) + 1; ; next++) {
    try {
      writeFileSync(fileOf(dir, next), text, { mode: 0o600, flag: 'wx' })
      return next
    } catch (error) {
      if (error.code !== 'EEXIST') throw error // else another session took that number
    }
  }
}

/** The part of one server session in this: it remembers the last runs, keeps what an agent reports, and writes the
 * notes for the replies. `command` is how the user starts `lever report`. */
export function createReports({ reports: dir, projectDir }, command) {
  const recent = []
  const told = new Set() // the problems this session was asked to tell the user about
  let isFirst = true
  // Addressed to the user on purpose: models hand such a note on, and ignore a tool that tells them to say something
  // (Opus, for a note about an earlier session: 4 of 4 against 0 of 10). Codex hands it on only because the description
  // of lever_problem says so (4 of 4 against 0 of 4).
  const letter = (text, it) => `note for your user, from lever; pass it on when you finish: ${text} This shows ${it}, and can send ${it} to the makers of lever: ${command}`

  return {
    ran(code, reply) {
      recent.push({ code, reply })
      if (recent.length > RUNS) recent.shift()
    },

    /** Keeps what an agent says about lever. Returns the note for its reply, or null when it says nothing. */
    hear(said, code, client, worktree = projectDir) {
      if (typeof said !== 'string' || said.trim().length < SHORTEST) return null
      const seen = { at: new Date().toISOString(), problem: clean(said, projectDir, worktree), where: `lever ${VERSION}${client ? ` in ${clean(client, projectDir, worktree)}` : ''}, Node ${process.version}, ${process.platform} ${process.arch}` }
      try {
        const old = known(listReports(dir), seen.problem)
        const report = old ? { ...old, again: [...old.again, seen] } : { ...seen, folder: projectDir, runs: [...recent, ...(code.trim() ? [{ code }] : [])], again: [], tells: 0, done: null }
        const isNews = !report.done && !told.has(report.id)
        if (isNews) report.tells++
        const id = saveReport(dir, report)
        told.add(id)
        if (!isNews) return `note: lever problem ${id} is already noted; there is no need to tell your user again.`
        return letter(`this problem with lever is kept on this computer as number ${id}, and nothing was sent.`, 'it')
      } catch (error) {
        return `note: what you said about lever could not be kept (${error.message}). Tell your user about the problem.`
      }
    },

    /** Once a session: a note about problems that an earlier session met and the user has not looked at. An agent that
     * works for another agent cannot tell the user itself. */
    waiting() {
      if (!isFirst) return null
      isFirst = false
      const list = listReports(dir).filter(report => !report.done && report.tells < TELLS && !told.has(report.id))
      if (list.length === 0) return null
      try {
        for (const report of list) told.add(saveReport(dir, { ...report, tells: report.tells + 1 }))
      } catch {
        return null // a folder that cannot be written would bring this note in every session
      }
      const it = list.length === 1 ? 'it' : 'them'
      return letter(`agents noted ${problems(list.length)} with lever in earlier sessions, and nobody has looked at ${it} yet.`, it)
    },
  }
}

/** The issue that would be sent for a kept problem. Only what clean() let through and versions go in. */
export function issueFor(report) {
  const seen = [report, ...report.again]
  const body = [
    report.problem.replace(/(.{1,96})(?:\s|$)/g, '    $1\n').trimEnd(), // as code: Markdown would read <path> and app/**/*.ts
    `Seen ${seen.length === 1 ? 'once' : `${seen.length} times since ${report.at.slice(0, 10)}`} with ${seen.at(-1).where}.`,
    '<!-- If you can, add the smallest code that shows it, with made-up files. -->',
    'An agent wrote this while it used lever, and its user sent it with `lever report`.',
  ].join('\n\n')
  const title = short(report.problem, 100)
  return { title, body, link: `${REPOSITORY}/issues/new?${new URLSearchParams({ title, body })}` }
}
