// The folder a run works in. Claude Code starts lever in the folder where the session begins and leaves
// CLAUDE_PROJECT_DIR there, but the session can move into a git worktree (EnterWorktree), and a subagent can get one of
// its own. Their other tools work in that worktree, so their runs have to as well.
//  - The session: Claude Code names its folder when it is asked for the MCP roots. server.mjs asks.
//  - A subagent: a call does not say which agent makes it. But Claude Code writes the call to the transcript of its agent,
//    and next to the transcript of a subagent is a small file that names its worktree.
// Where this cannot be read, a run works in the session's folder.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson } from './config.mjs'
import { claudeDir } from './guard.mjs'
import { isFolder } from './helpers/shell.mjs'

const LIMIT = 1000 // a call is in the transcript 0.1 to 0.2 s after it was made
const TAIL = 256 * 1024 // the part at the end of a transcript that is searched for a call

/** The repository that a path is in, by the nearest .git: { own, shared }. `shared` is the .git folder that all worktrees
 * of the repository share, `own` the part of this checkout; in the main checkout they are the same. null outside git. */
export function gitOf(file) {
  try {
    for (let dir = file; ; dir = path.dirname(dir)) {
      const git = path.join(dir, '.git')
      const info = statSync(git, { throwIfNoEntry: false })
      if (info) {
        // a worktree holds a file instead of the folder: "gitdir: /main/.git/worktrees/name"
        const own = realpathSync(info.isDirectory() ? git : path.resolve(dir, readFileSync(git, 'utf8').replace(/^gitdir:/, '').trim()))
        return { own, shared: path.basename(path.dirname(own)) === 'worktrees' ? path.join(own, '..', '..') : own }
      }
      if (dir === path.dirname(dir)) return null
    }
  } catch {
    return null
  }
}

/** Where Claude Code keeps the transcript of its session in `dir`, without the .jsonl; the subagents' are in a folder of
 * that name. The variable keeps its first value after /clear, the list of running sessions has the current one. */
function sessionIn(dir) {
  const id = readJson(path.join(claudeDir(), 'sessions', `${process.ppid}.json`))?.sessionId ?? process.env.CLAUDE_CODE_SESSION_ID
  return id ? path.join(claudeDir(), 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'), id) : null
}

function namesIn(folder) {
  try {
    return readdirSync(folder)
  } catch {
    return [] // not there
  }
}

/** Whether the agent of this transcript made the call. The call is new, so the end of the file is enough. */
function made(transcript, call) {
  let file
  try {
    file = openSync(transcript, 'r')
    const { size } = fstatSync(file)
    const end = Buffer.alloc(Math.min(size, TAIL))
    readSync(file, end, 0, end.length, size - end.length)
    return end.includes(call) && end.toString().split('\n').some(line => line.includes(call) && JSON.parse(line).type === 'assistant')
  } catch {
    return false // not there yet, or still being written
  } finally {
    if (file !== undefined) closeSync(file)
  }
}

export function createFolders(projectDir) {
  const known = new Map() // folder → { changed, at, working }: a session can have hundreds of subagents

  /** The subagents in a folder that have not finished: { transcript, worktree }. Claude Code replaces the small file of a
   * subagent when something in it changes, so a folder with the same time as before needs no second look. */
  function workingIn(folder) {
    const changed = statSync(folder, { throwIfNoEntry: false })?.mtimeMs
    const last = known.get(folder)
    if (last && last.changed === changed && changed < last.at - 100) return last.working // file times can be some ms coarse
    const at = Date.now()
    const working = []
    for (const name of namesIn(folder)) {
      if (!name.endsWith('.meta.json')) continue
      const about = readJson(path.join(folder, name))
      if (!about || about.finished) continue
      working.push({ transcript: path.join(folder, name.replace('.meta.json', '.jsonl')), worktree: about.worktreePath ?? about.inheritedWorktreePath })
    }
    known.set(folder, { changed, at, working })
    return working
  }

  function subagentsOf(session) {
    const workflows = path.join(session, 'subagents', 'workflows')
    return [path.join(session, 'subagents'), ...namesIn(workflows).map(name => path.join(workflows, name))].flatMap(workingIn)
  }

  /** True when the repository has worktrees, so that a call can come from another folder than the project's. */
  function canDiffer() {
    const git = gitOf(projectDir)
    return git !== null && existsSync(path.join(git.shared, 'worktrees'))
  }

  /** The session's folder: the first root. One outside this repository does not count, because lever has not read the
   * settings there. */
  function sessionFolder(roots) {
    try {
      const dir = fileURLToPath(roots[0].uri)
      return isFolder(dir) && gitOf(dir)?.shared === gitOf(projectDir).shared ? dir : projectDir
    } catch {
      return projectDir // no answer, or not a file URL
    }
  }

  /** The worktree of the subagent that made the call; null when there is none, and undefined when it is not certain. */
  async function worktreeOf(call, dir) {
    const session = sessionIn(dir)
    const subagents = session ? subagentsOf(session) : []
    const isOther = worktree => Boolean(worktree) && worktree !== dir && isFolder(worktree)
    if (!subagents.some(({ worktree }) => isOther(worktree))) return null
    if (!call.startsWith('toolu_')) return undefined // from a script of Claude Code's Code Mode: written down when it ends
    const read = new Map() // transcript → its size when it was last read
    for (const until = Date.now() + LIMIT; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 10))) {
      for (const { transcript, worktree } of [{ transcript: `${session}.jsonl` }, ...subagents]) {
        const size = statSync(transcript, { throwIfNoEntry: false })?.size
        if (size === read.get(transcript)) continue
        read.set(transcript, size)
        if (made(transcript, call)) return isOther(worktree) ? worktree : null
      }
    }
    return undefined
  }

  /** The folder for a call, and a note when it is not certain. `roots` is the answer to roots/list, `call` the id that
   * Claude Code gave the call. */
  async function folderFor(roots, call) {
    if (!canDiffer()) return { dir: projectDir }
    const dir = sessionFolder(roots)
    if (!call) return { dir }
    let why = 'a subagent works in a git worktree of its own, and lever could not tell whether it made this call'
    try {
      const worktree = await worktreeOf(call, dir)
      if (worktree !== undefined) return { dir: worktree ?? dir }
    } catch (error) {
      why = `lever could not look up which agent made this call (${error.message})`
    }
    return { dir, note: `note: ${why}. The run worked in ${dir}. For another folder, use absolute paths and $({ cwd }).` }
  }

  return { canDiffer, folderFor }
}
