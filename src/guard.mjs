// Gives every step inside the code the same checks a normal tool call gets:
//  1. guard modules (in-process, fast): export default (step) => reason | { deny } | { note } | null
//  2. Claude Code's deny and ask permission rules from the settings files (rules.mjs)
//  3. Claude Code's PreToolUse / PostToolUse command hooks from the settings files, run with the documented JSON input
//     and read with the documented exit codes and fields (https://code.claude.com/docs/en/hooks)
// 2 and 3 are on when lever runs under Claude Code (config hooks: 'auto') or when hooks is 'on'.
// A step is named after the Claude Code tool it stands for: Bash, Read, Write, Edit, Glob, Grep, mcp__server__tool.
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { configPath, readJson } from './config.mjs'
import { isFolder, pickShell, quote } from './helpers/shell.mjs'
import { createRules } from './rules.mjs'

const SESSION_ID = `lever-${process.pid}`

/** Claude Code's settings folder. */
export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')

/** User, project, local and managed settings, in that order. */
export function settingsFiles(projectDir) {
  const managed =
    process.platform === 'darwin'
      ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : process.platform === 'win32'
        ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
        : '/etc/claude-code/managed-settings.json'
  return [
    path.join(claudeDir(), 'settings.json'),
    path.join(projectDir, '.claude', 'settings.json'),
    path.join(projectDir, '.claude', 'settings.local.json'),
    managed,
  ]
}

/** Matcher rules from the hooks reference: empty or "*" match all; only letters, digits, _, -, spaces, "," and "|"
 * mean exact names; anything else is an unanchored JavaScript regular expression. */
export function matcherMatches(matcher, toolName) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true
  if (/^[\p{L}\p{N}_\-\s,|]+$/u.test(matcher)) {
    return matcher
      .split(/[|,]/)
      .map(part => part.trim())
      .filter(Boolean)
      .includes(toolName)
  }
  try {
    return new RegExp(matcher).test(toolName)
  } catch {
    return false
  }
}

/** The project's settings files that exist, each with the folders its "/path" rules and its relative rules start from. For
 * a run in a git worktree (`dir`) they start there too, as they do for Claude Code's own tools. */
export function readSettings(projectDir, dir = projectDir) {
  const folders = [...new Set([projectDir, dir])]
  const out = []
  for (const [index, file] of settingsFiles(projectDir).entries()) {
    const data = readJson(file)
    // the user's settings start "/path" rules at their own folder, the others at the project
    if (data !== null) out.push({ file, data, root: index === 0 ? claudeDir() : folders, cwd: folders })
  }
  return out
}

export function loadHooks(projectDir, sources = readSettings(projectDir)) {
  const hooks = { PreToolUse: [], PostToolUse: [] }
  let disabled = false
  for (const { file, data: settings } of sources) {
    if (settings?.disableAllHooks === true) disabled = true
    for (const event of Object.keys(hooks)) {
      for (const group of settings?.hooks?.[event] ?? []) {
        for (const hook of group?.hooks ?? []) {
          if ((hook.type ?? 'command') !== 'command' || typeof hook.command !== 'string') continue
          hooks[event].push({ matcher: group.matcher, command: hook.command, timeout: hook.timeout, file })
        }
      }
    }
  }
  return disabled ? { PreToolUse: [], PostToolUse: [] } : hooks
}

/** Like Claude Code, a hook runs in the folder of the agent, and CLAUDE_PROJECT_DIR stays the project's. */
function runHook(hook, payload, projectDir, dir) {
  return new Promise(resolve => {
    const shell = pickShell('/bin/sh')
    let child
    try {
      child = spawn(shell.file, shell.args(hook.command), { cwd: isFolder(dir) ? dir : projectDir, env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir }, stdio: 'pipe' })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: String(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), (Number(hook.timeout) || 600) * 1000)
    child.stdout.on('data', chunk => {
      if (stdout.length < 1_000_000) stdout += chunk
    })
    child.stderr.on('data', chunk => {
      if (stderr.length < 1_000_000) stderr += chunk
    })
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: stderr || String(error) })
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
  })
}

function parseJson(text) {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

/** Reads one PreToolUse hook run: exit 2 or permissionDecision "deny" refuses; "ask" also refuses here, because a
 * step inside code cannot stop to ask a person; additionalContext becomes a note for the model. */
export function readPreHook({ code, stdout, stderr }) {
  const json = parseJson(stdout)
  const specific = json?.hookSpecificOutput ?? {}
  const legacy = json?.decision === 'block' ? 'deny' : json?.decision === 'approve' ? 'allow' : undefined
  const decision = code === 2 ? 'deny' : (specific.permissionDecision ?? legacy)
  const reason = specific.permissionDecisionReason ?? json?.reason ?? (code === 2 ? stderr.trim() : '')
  const out = {}
  if (decision === 'deny' || json?.continue === false) out.deny = reason || json?.stopReason || 'a hook refused this step'
  else if (decision === 'ask') out.deny = `a hook wants a person to approve this step${reason ? ` (${reason})` : ''}; run it as a normal tool call instead`
  if (specific.additionalContext) out.note = String(specific.additionalContext)
  if (decision !== 'deny' && specific.updatedInput && typeof specific.updatedInput === 'object') out.input = specific.updatedInput
  return out
}

/** Reads one PostToolUse hook run: exit 2's stderr and decision "block" are feedback for the model, as in Claude Code. */
function readPostHook({ code, stdout, stderr }) {
  const json = parseJson(stdout)
  const notes = []
  if (code === 2 && stderr.trim()) notes.push(stderr.trim())
  if (json?.decision === 'block' && json.reason) notes.push(String(json.reason))
  if (json?.hookSpecificOutput?.additionalContext) notes.push(String(json.hookSpecificOutput.additionalContext))
  return notes
}

export async function loadGuardModules(list, notes) {
  const guards = []
  for (const entry of list) {
    try {
      const url = /^[a-z]+:/i.test(entry) && !/^[a-z]:\\/i.test(entry) ? entry : pathToFileURL(path.resolve(entry)).href
      const mod = await import(url)
      const check = typeof mod.default === 'function' ? mod.default : mod.check
      if (typeof check === 'function') guards.push({ name: path.basename(entry), check })
      else notes.push(`guard ${entry} exports no function`)
    } catch (error) {
      notes.push(`guard ${entry} could not load: ${error.message}`)
    }
  }
  return guards
}

/** `here` gives the folder that the current run works in, when that can be another one than the project's. */
export function createGuard({ projectDir, here = () => projectDir, hooks = 'off', guards = [] }) {
  let modules = null
  const broken = [] // why guards could not load
  const cached = new Map() // folder → what the settings say for a run there
  let toolUseCount = 0

  const empty = { hooks: { PreToolUse: [], PostToolUse: [] }, rules: createRules([]) }
  const current = () => {
    if (hooks !== 'on') return empty
    const dir = here()
    const now = Date.now()
    const last = cached.get(dir)
    if (last && now - last.checkedAt < 2000) return last
    const stamp = settingsFiles(projectDir)
      .map(file => {
        try {
          return statSync(file).mtimeMs
        } catch {
          return 0
        }
      })
      .join(',')
    if (last?.stamp === stamp) return Object.assign(last, { checkedAt: now })
    const sources = readSettings(projectDir, dir)
    const fresh = { stamp, checkedAt: now, hooks: loadHooks(projectDir, sources), rules: createRules(sources) }
    cached.set(dir, fresh)
    return fresh
  }

  /** Runs the hooks of one event that match the tool, with the documented JSON input; [] when none match. */
  async function runHooks(hooks, event, tool, fields, cwd = here()) {
    const matching = hooks[event].filter(hook => matcherMatches(hook.matcher, tool))
    if (matching.length === 0) return []
    const payload = { session_id: SESSION_ID, cwd, hook_event_name: event, tool_name: tool, ...fields, tool_use_id: `lever_${++toolUseCount}` }
    return Promise.all(matching.map(hook => runHook(hook, payload, projectDir, here())))
  }

  /** Before a step: { deny } refuses it; `notes` go to the model; `input` replaces the step's input when a hook says so.
   * `cwd` is the folder a command runs in. Guards and rules see a command for another folder as `cd folder && command`, the way
   * the Bash tool would get it, so a guard that reads only the command text still sees the folder. */
  async function before(tool, input, cwd = here()) {
    modules ??= loadGuardModules(guards, broken)
    const notes = []
    const loaded = await modules
    // a guard the user listed and that is not there must not mean "no guard"
    if (broken.length) return { deny: `${broken.join('; ')}. Steps are refused until the guard loads or is taken off the list (${configPath()}, LEVER_GUARDS); then restart lever`, notes }
    const checks = loaded.map(guard => [guard, input])
    const inFolder = tool === 'Bash' && cwd !== here() ? { ...input, command: `cd ${quote(cwd)} && ${input.command}` } : input
    if (inFolder !== input) checks.push(...loaded.map(guard => [guard, inFolder]))
    for (const [guard, seen] of checks) {
      let verdict
      try {
        verdict = await guard.check({ tool, input: seen, cwd })
      } catch (error) {
        return { deny: `guard ${guard.name} failed: ${error.message}`, notes }
      }
      if (!verdict) continue
      if (typeof verdict === 'string') return { deny: verdict, notes }
      if (verdict.deny) return { deny: String(verdict.deny), notes }
      if (verdict.note) notes.push(String(verdict.note))
    }
    const settings = current()
    const refusal = settings.rules.check(tool, input) ?? (inFolder === input ? null : settings.rules.check(tool, inFolder))
    if (refusal) return { deny: refusal.deny, notes }
    let replaced = input
    for (const result of (await runHooks(settings.hooks, 'PreToolUse', tool, { tool_input: input }, cwd)).map(readPreHook)) {
      if (result.note) notes.push(result.note)
      if (result.deny) return { deny: result.deny, notes }
      if (result.input) replaced = result.input
    }
    return { notes, input: replaced }
  }

  /** After a step that ran: notes from PostToolUse hooks. */
  async function after(tool, input, response, cwd = here()) {
    return (await runHooks(current().hooks, 'PostToolUse', tool, { tool_input: input, tool_response: response }, cwd)).flatMap(readPostHook)
  }

  /** True when a permission rule keeps this file from being read, so listings and search results leave it out. */
  const hidden = (file, folders) => current().rules.hidden(file, folders)

  return { before, after, hidden }
}
