// Puts hostile values into random shell syntax and runs it: node bench/shell-fuzz.mjs [seed] [seconds]
// Only the values hold "touch", so a file named PWN means that a value ran as a command. Exits 1 when one did.
import { existsSync, mkdtempSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createShell } from '../src/helpers/shell.mjs'

let seed = Number(process.argv[2] ?? Date.now() % 1e6)
console.log(`seed ${seed}`)
const rnd = n => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) % n }
const T = ['echo ', 'cat ', ' ', '\n', '\\\n', '\\\\\n', '\\n', '"', '"', "'", "'", '\\"', "\\'", '\\\\', '$', '$(', '(', ')', '\\`', '#', ' # ', '<', '<<EOF\n', "<<'EOF'\n", '<<-EOF\n', '\nEOF\n', 'EOF', '\\${', '}', "$'", 'case a in ', 'a) ', ';; esac', ';', '|', 'x', '$((', '))', '<<<', '\t', '&&', '@', '@', '@', '@']
const V = ['; touch PWN;', '$(touch PWN)', '`touch PWN`', '\ntouch PWN\n', '"; touch PWN; "', "'; touch PWN; '", ') ; touch PWN; (', '\nEOF\ntouch PWN\n', 'a\\', '', 'EOF', '\'\ntouch PWN\n\'']
const dir = mkdtempSync(path.join(os.tmpdir(), 'lever-fuzz-'))
const run = { signal: new AbortController().signal, busy: new Set(), steps: [], note() {}, step() {}, bytesIn: 0 }
const $ = createShell({ projectDir: dir, run: () => run, guard: { before: async () => ({ notes: [] }), after: async () => [] } })
let ran = 0, refused = 0, n = 0
const end = Date.now() + Number(process.argv[3] ?? 50) * 1000
while (Date.now() < end) {
  const text = 'echo ' + Array.from({ length: 2 + rnd(12) }, () => T[rnd(T.length)]).join('') + '@'
  const raw = text.split('@'); raw.raw = raw
  const values = raw.slice(1).map(() => V[rnd(V.length)])
  n++
  try { await $(raw, ...values).nothrow().timeout(3000) } catch { refused++; continue }
  if (existsSync(dir + '/PWN')) { unlinkSync(dir + '/PWN'); if (ran++ < 5) console.log(JSON.stringify({ text, values })) }
}
console.log({ commands: n, refused, ran })
process.exit(ran ? 1 : 0)
