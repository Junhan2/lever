// Settings come from environment variables first, then ~/.config/lever/config.json (or LEVER_CONFIG), then defaults.
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const NAME = 'lever'
export const VERSION = '0.3.3'
export const REPOSITORY = 'https://github.com/Junhan2/lever'

const DEFAULTS = {
  maxOutput: 8000, // characters of text one run may return before the rest goes to a file
  timeoutMs: 600_000, // a foreground run stops after ten minutes
  backgroundTimeoutMs: 7_200_000, // a background job stops after two hours
  autoBackgroundMs: null, // null: decided per client (Codex has a 60 s tool limit, Claude Code backgrounds by itself)
  hooks: 'auto', // run Claude Code's PreToolUse/PostToolUse hooks for every step inside the code
  shell: null, // null: bash when present, else sh
  spillDir: null, // where cut output is saved; null: <tmp>/lever-<uid>
  waits: 'on', // commands use a sleep that ends when nothing is left to wait for
  reports: null, // where problems with lever are kept, or 'off'; null: ~/.local/state/lever/reports
  mcpImport: ['claude', 'project'], // which MCP server lists to offer as mcp.<server>.<tool>()
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function envNumber(name) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

function envList(name) {
  const raw = process.env[name]
  if (!raw) return undefined
  return raw.split(path.delimiter).map(s => s.trim()).filter(Boolean)
}

/** lever's own config. A file that is there but cannot be read stops lever: going on without it would drop the guards
 * it lists. */
function ownConfig() {
  let text
  try {
    text = readFileSync(configPath(), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return {}
    throw new Error(`lever: cannot read ${configPath()}: ${error.message}`)
  }
  try {
    return JSON.parse(text) ?? {}
  } catch (error) {
    throw new Error(`lever: ${configPath()} is not valid JSON (${error.message}). Fix it, or remove it to run with the defaults`)
  }
}

export function configPath() {
  return process.env.LEVER_CONFIG || path.join(os.homedir(), '.config', NAME, 'config.json')
}

/** `projectDir` defaults to CLAUDE_PROJECT_DIR (an empty one counts as unset), else the current folder. */
export function loadConfig(projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd()) {
  const file = ownConfig()
  const pick = (key, envValue) => envValue ?? file[key] ?? DEFAULTS[key]
  const config = {
    projectDir: path.resolve(projectDir),
    maxOutput: pick('maxOutput', envNumber('LEVER_MAX_OUTPUT')),
    timeoutMs: pick('timeoutMs', envNumber('LEVER_TIMEOUT_MS')),
    backgroundTimeoutMs: pick('backgroundTimeoutMs', envNumber('LEVER_BACKGROUND_TIMEOUT_MS')),
    autoBackgroundMs: pick('autoBackgroundMs', envNumber('LEVER_AUTO_BACKGROUND_MS')),
    hooks: pick('hooks', process.env.LEVER_HOOKS),
    // guard modules (export default (step) => reason | { deny } | { note } | null): the config file's, then LEVER_GUARDS
    guards: [...(file.guards ?? []), ...(envList('LEVER_GUARDS') ?? [])],
    shell: pick('shell', process.env.LEVER_SHELL),
    spillDir: pick('spillDir', process.env.LEVER_SPILL_DIR) ?? path.join(os.tmpdir(), `${NAME}-${os.userInfo().uid}`),
    waits: pick('waits', process.env.LEVER_WAITS),
    reports: pick('reports', process.env.LEVER_REPORTS || undefined) ?? path.join(os.homedir(), '.local', 'state', NAME, 'reports'),
    mcpImport: pick('mcpImport', envList('LEVER_MCP_IMPORT')),
    mcpServers: file.mcpServers ?? {}, // more servers for mcp.<server>, in the .mcp.json shape
  }
  if (config.reports === 'off') config.reports = null
  if (config.hooks === 'auto') {
    // Claude Code passes CLAUDE_PROJECT_DIR to the servers it starts; other clients have no Claude Code hooks to honour.
    config.hooks = process.env.CLAUDE_PROJECT_DIR || process.env.CLAUDECODE ? 'on' : 'off'
  }
  return config
}
