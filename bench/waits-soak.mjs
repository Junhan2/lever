// Random jobs write logs in every way jobs do, and agents' commands wait for them: node bench/waits-soak.mjs [seed] [seconds]
// When a sleep comes back early, the file must already hold what it holds at the end. Exits 1 when one did not.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WAITS_DIR } from '../src/helpers/until.mjs'

let seed = Number(process.argv[2] ?? Date.now() % 1e6)
const end = Date.now() + Number(process.argv[3] ?? 50) * 1000
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = list => list[Math.floor(random() * list.length)]
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const nap = (most = 1.2) => `/bin/sleep ${(0.05 + random() * most).toFixed(2)}`
const steps = () => Array.from({ length: 1 + Math.floor(random() * 4) }, (_, i) => `echo s${i}; ${nap()}`).join('; ')
const quiet = '>/dev/null 2>&1 &'
const late = () => `${nap()}; ${nap()}; echo late >> job.log; echo END >> job.log`

/** Each shape gives the command that starts the job, and may write files into its folder first. Each job ends by
 * writing END to job.log. */
const SHAPES = {
  holds: () => `(${steps()}; echo END) > job.log 2>&1`,
  script: put => put('job.sh', `${steps()}\necho END\n`) && 'bash job.sh > job.log 2>&1',
  appends: put => put('job.sh', `for i in 1 2 3; do (echo s$i; ${nap()}) >> job.log 2>&1; ${nap()}; done\necho END >> job.log\n`) && 'bash job.sh',
  tee: () => `(${steps()}; echo END) 2>&1 | tee job.log > /dev/null`,
  'one more line': () => `(${steps()}) > job.log; ${nap()}; echo END >> job.log`,
  xargs: () => `printf '1\\n2\\n' | xargs -I@ sh -c "echo x@ >> job.log; ${nap()}"; echo END >> job.log`,
  redirected: put => put('job.sh', `exec > job.log 2>&1\n${steps()}\n(exec node -e 'console.log("js");setTimeout(()=>console.log("END"),400)')\n`) && 'bash job.sh',
  replaced: put => put('job.sh', `echo first > job.log; ${nap()}\n(echo r; ${nap()}) > job.tmp; mv job.tmp job.log; ${nap()}\necho END >> job.log\n`) && 'bash job.sh',
  'child left behind': put => put('job.sh', `echo a\n(${late()}) ${quiet}\n${nap()}\n`) && 'bash job.sh > job.log 2>&1',
  'child in its own group': put => put('job.sh', `set -m\necho a\n(${late()}) ${quiet}\n${nap()}\n`) && 'bash job.sh > job.log 2>&1',
  'detached by node': put => put('job.js', `console.log('a');require('child_process').spawn('sh',['-c',${JSON.stringify(late())}],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{},${Math.floor(random() * 900)})\n`) && 'node job.js > job.log 2>&1',
  'a second job': () => `(echo a; ${nap()}) >> job.log & (${nap()}; ${late()})`,
  'a job that starts over': () => `(echo OLD; ${nap()}) > job.log; (${nap()}; ${nap()}; echo NEW > job.log; echo END >> job.log)`,
  queued: put => put('job.sh', `(echo a; ${nap()}) >> job.log & p=$!\n(while kill -0 $p 2>/dev/null; do /bin/sleep .2; done; ${late()}) ${quiet}\nwait $p\n`) && 'bash job.sh',
  // from here on nothing on a command line or in a script says which file it is
  'named in a config file': put => put('conf.json', '{"log":"job"}') && put('late.js', `const f=JSON.parse(require('fs').readFileSync('conf.json')).log+'.log';setTimeout(()=>require('fs').appendFileSync(f,'late\\nEND\\n'),${1500 + Math.floor(random() * 2000)})\n`) && `(echo a; ${nap()}) >> job.log & node late.js`,
  'a second run': put => put('conf.json', '{"log":"job"}') && put('late.js', `const f=JSON.parse(require('fs').readFileSync('conf.json')).log+'.log';setTimeout(()=>require('fs').writeFileSync(f,'run 2\\nEND\\n'),${1000 + Math.floor(random() * 1500)})\n`) && `(echo run 1; ${nap()}) > job.log; ${nap(0.5)}; node late.js`,
  'a worker and a server': put => put('job.sh', `export LOG_FILE=job.log\n(${nap()}; ${nap()}; echo worker >> $LOG_FILE; echo END >> $LOG_FILE) >/dev/null 2>&1 &\n${nap(0.3)}\n(echo api; ${nap()}) >> $LOG_FILE\n`) && 'bash job.sh',
  'a detached server in a subfolder': put => put('job.js', `require('fs').mkdirSync('api',{recursive:true});console.log('start');require('child_process').spawn('node',['-e',"const f=['..','job'].join('/')+'.log';setTimeout(()=>require('fs').appendFileSync(f,'up\\\\nEND\\\\n'),2500)"],{cwd:'api',detached:true,stdio:'ignore'}).unref()\n`) && 'node job.js > job.log 2>&1',
  'left by a one-liner': () => `sh -c "echo a; ${nap()}; (${late()}) >/dev/null 2>&1 &" > job.log 2>&1; ${nap()}`,
}
const WAITS = [
  n => `sleep ${n}; tail -3 job.log`,
  n => `sleep ${n} && cat job.log | tail -5; ps -p 1 > /dev/null`,
  n => `for i in $(seq 1 ${n}); do grep -q '^END' job.log && break; sleep 1; done; tail -2 job.log`,
  n => `until grep -q '^END' job.log; do sleep ${n}; done; sleep 2; tail -1 job.log; echo AFTER`,
  n => `end=$(( $(date +%s) + ${n} )); while [ $(date +%s) -lt $end ]; do grep -q '^END' job.log && break; echo look; sleep 2; done; tail -1 job.log`,
  n => `L=job.log; for i in 1 2; do if grep -qi never "$L"; then break; fi; perl -e 'select(undef,undef,undef,${n})'; done; wc -l < "$L"`,
]

const totals = { waits: 0, early: 0, wrong: 0, 'seconds asked': 0, 'seconds taken': 0 }
const env = { ...process.env, PATH: `${WAITS_DIR}:${process.env.PATH}`, TMPDIR: mkdtempSync(path.join(os.tmpdir(), 'lever-soak-')) }

async function one() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lever-soak-job-'))
  const log = path.join(dir, 'job.log')
  const text = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
  writeFileSync(log, '')
  const shape = pick(Object.keys(SHAPES))
  const job = SHAPES[shape]((name, content) => (writeFileSync(path.join(dir, name), content), true))
  spawn('bash', ['-c', `(${job}) & disown`], { cwd: dir, detached: true, stdio: 'ignore' })
  await pause(random() * 2500)
  const seconds = 2 + Math.floor(random() * 8)
  const wait = pick(WAITS)(seconds)
  const from = Date.now()
  let output = ''
  const error = await new Promise(resolve => {
    const child = spawn('bash', ['-c', wait], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let said = ''
    child.stdout.on('data', chunk => (output += chunk))
    // a loop that waits for END is over at the latest when the job is
    const limit = setTimeout(() => child.kill(), 30_000)
    child.stderr.on('data', chunk => (said += chunk))
    child.on('close', () => {
      clearTimeout(limit)
      resolve(said)
    })
  })
  const took = (Date.now() - from) / 1000
  const then = text()
  totals.waits++
  // every job ends with END, so a loop that waits for it must go on to what follows it
  if (wait.startsWith('until') && !output.includes('AFTER')) {
    totals.wrong++
    console.log(JSON.stringify({ shape, job, wait, output, error }))
  }
  if (!error.includes('sleep: back')) return
  for (let i = 0; i < 150 && !text().includes('END'); i++) await pause(100)
  await pause(300)
  totals.early++
  totals['seconds asked'] += seconds
  totals['seconds taken'] += took
  if (text() !== then) {
    totals.wrong++
    console.log(JSON.stringify({ shape, job, wait, then, later: text() }))
  }
}

console.log(`seed ${seed}`)
await Promise.all(Array.from({ length: 8 }, async () => {
  while (Date.now() < end) await one()
}))
console.log(Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, Math.round(value)])))
process.exit(totals.wrong ? 1 : 0)
