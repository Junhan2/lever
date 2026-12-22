import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { createShell, quote } from '../src/helpers/shell.mjs'
import { fakeRun, makeEnv, project } from './support.mjs'

test('quotes values so they stay one argument', () => {
  assert.equal(quote('plain-name.ts'), 'plain-name.ts')
  assert.equal(quote('a b'), "'a b'")
  assert.equal(quote("it's"), "'it'\\''s'")
  assert.equal(quote(''), "''")
})

test('runs a command, quotes interpolated values and records the step', async () => {
  const env = makeEnv(project())
  const $ = createShell(env)
  const result = await $`printf '%s|' ${'a b'} ${['c', "d'e"]}`
  assert.equal(result.stdout, "a b|c|d'e|")
  assert.equal(result.ok, true)
  assert.equal(String(result), "a b|c|d'e|")
  assert.equal(env.current.steps[0].kind, 'sh')
  assert.equal(env.current.steps[0].ok, true)
  assert.equal(await $`echo ${$.raw('$((1+2))')}`.text(), '3')
})

test('a failing command throws, unless nothrow', async () => {
  const $ = createShell(makeEnv(project()))
  await assert.rejects($`echo out; echo bad >&2; exit 3`, error => {
    assert.equal(error.name, 'ShellError')
    assert.match(error.message, /exit 3/)
    // both streams had text, so both ends are in the message (npm test: npm's note on stderr, the report on stdout)
    assert.match(error.message, /stderr \(end\):\nbad\nstdout \(end\):\nout$/)
    return true
  })
  const result = await $`exit 3`.nothrow()
  assert.equal(result.exitCode, 3)
  assert.equal(result.ok, false)
  const lenient = await $({ nothrow: true })`exit 4`
  assert.equal(lenient.exitCode, 4)
})

test('text, lines, json and cwd', async () => {
  const dir = project()
  mkdirSync(path.join(dir, 'sub'))
  const $ = createShell(makeEnv(dir))
  assert.deepEqual(await $`printf 'a\nb\n'`.lines(), ['a', 'b'])
  assert.deepEqual(await $`echo '{"x":1}'`.json(), { x: 1 })
  assert.ok((await $({ cwd: 'sub' })`pwd`.text()).endsWith(`${path.sep}sub`))
  assert.equal(await $('echo whole command').text(), 'whole command')
})

test('the chain other shells have works here: cwd, env, quiet, input', async () => {
  const dir = project()
  mkdirSync(path.join(dir, 'sub'))
  const env = makeEnv(dir)
  const $ = createShell(env)
  assert.ok((await $`pwd`.cwd('sub').nothrow().text()).endsWith(`${path.sep}sub`))
  assert.equal(await $`printf %s "$LEVER_X-$LEVER_Y"`.env({ LEVER_X: '1' }).env({ LEVER_Y: '2' }).quiet().text(), '1-2')
  assert.equal(await $`sort`.input('b\na\n').text(), 'a\nb')
  assert.equal(await $({ input: 'from options' })`cat`.text(), 'from options')
  // a folder that is not there is named, instead of the shell looking missing
  await assert.rejects($`pwd`.cwd('no-such-folder'), /the folder to run in does not exist: no-such-folder/)
  // an option $ does not have is named in a note, not silently dropped
  await $({ stdio: 'inherit', cwd: 'sub' })`true`
  assert.ok(env.current.notes.some(note => /\$ ignored the option stdio \(it takes cwd, env, timeout, nothrow, input, quiet\)/.test(note)))
})

test('timeout and abort stop the command and what it started', async () => {
  const env = makeEnv(project())
  const $ = createShell(env)
  const started = Date.now()
  await assert.rejects($`sleep 5`.timeout(150), /killed by SIGTERM/)
  assert.ok(Date.now() - started < 3000)
  const run = fakeRun('2')
  env.current = run
  const pending = $`sh -c 'sleep 5; echo late'`.nothrow()
  setTimeout(() => run.abort(), 150)
  const result = await pending
  assert.equal(result.signal, 'SIGTERM')
})

test('a guard refusal stops the step even with nothrow', async () => {
  const dir = project({ 'guard.mjs': "export default step => step.input.command?.includes('rm ') ? 'no deleting' : null" })
  const env = makeEnv(dir, { guards: [path.join(dir, 'guard.mjs')] })
  const $ = createShell(env)
  await assert.rejects($`rm -f x`.nothrow(), error => error.name === 'StepRefused' && /no deleting/.test(error.message))
  assert.equal(env.current.steps.at(-1).detail, 'refused')
  assert.equal((await $`echo fine`.text()), 'fine')
})

test('backslashes written for the shell reach it; the escapes a template needs still work', async () => {
  const $ = createShell(makeEnv(project({ 'a.txt': 'a.b\naxb\nfoo\n' })))
  assert.equal(await $`grep -c 'a\.b' a.txt`.text(), '1')
  assert.equal(await $`grep -c 'a\\.b' a.txt`.text(), '1') // escaped twice, as JavaScript asks for
  assert.equal(await $`grep "axb\|foo" a.txt`.text(), 'axb\nfoo')
  assert.equal(await $`sed -nE 's/(f)oo/\1X/p' a.txt`.text(), 'fX')
  assert.equal(await $`printf '%s' "say \"hi\" \u0041\x42" '\`x\`'`.text(), 'say "hi" AB`x`')
  assert.equal(await $`printf '%s' 'one\ntwo'`.text(), 'one\ntwo')
})

test('a process left behind does not hold the command, and a timeout ends what ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const pids = new Set()
  const env = makeEnv(project())
  env.onChild = (pid, added) => (added ? pids.add(pid) : pids.delete(pid))
  const $ = createShell(env)
  const started = Date.now()
  assert.equal(await $`sleep 30 & echo up`.text(), 'up')
  await $`(trap '' TERM; sleep 30) & wait`.timeout(100).nothrow()
  assert.ok(Date.now() - started < 10_000)
  assert.ok(env.current.notes.some(note => /left a process running/.test(note)))
  const [left] = pids // the session ends what is still there by these numbers
  process.kill(-left, 'SIGKILL')
})

test('a guard sees the folder a command runs in, and one that cannot load refuses', async () => {
  const dir = project({ 'secret/a.txt': 'x', 'guard.mjs': "export default step => step.input.command?.includes('secret') ? 'kept away' : null" })
  const $ = createShell(makeEnv(dir, { guards: [path.join(dir, 'guard.mjs')] }))
  await assert.rejects($`cat a.txt`.cwd('secret'), /kept away/)
  assert.equal(await $`echo fine`.text(), 'fine')
  const broken = createShell(makeEnv(dir, { guards: [path.join(dir, 'gone.mjs')] }))
  await assert.rejects(broken`echo x`, /could not load/)
})

test('an escaped quote is for the shell only where the shell reads it as one', async () => {
  const $ = createShell(makeEnv(project()))
  assert.equal(await $`printf '%s' 'log(\"x\")'`.text(), 'log("x")')
  assert.equal(await $`printf '%s' 'it'\''s'`.text(), "it's")
  assert.equal(await $`cat <<'EOF' # it's a comment
don't say \"hi\" \d
EOF
printf "%s" "\"q\""`.text(), 'don\'t say "hi" \\d\n"q"')
})

test('a value means itself wherever it lands: in quotes, a here-document, a comment', { skip: process.platform === 'win32' }, async () => {
  const $ = createShell(makeEnv(project({ 'a b.txt': 'inside' })))
  const x = `it's "$(echo RAN)" \`echo RAN\` $HOME \\ #`
  assert.equal(await $`printf '%s' "v ${x}"`.text(), `v ${x}`)
  assert.equal(await $`printf '%s' 'v ${x}'`.text(), `v ${x}`)
  assert.equal(await $`printf '%s' $'it\'s ${x}'`.text(), `it's ${x}`)
  assert.equal(await $`cat <<EOF
v ${x}
EOF`.text(), `v ${x}`)
  assert.equal(await $`cat <<'EOF'
v ${x}
EOF`.text(), `v ${x}`)
  assert.throws(() => $`cat <<EOF
${'a\nEOF\necho RAN'}
EOF`, /end the here-document early/)
  assert.equal(await $`echo ok # don't ${'x\necho RAN'}
echo ${'$(echo RAN)'}`.text(), 'ok\n$(echo RAN)')
  assert.equal(await $`echo "$(cat ${'a b.txt'}) $((1<<3)) ${'c d'}"`.text(), 'inside 8 c d')
  assert.equal(await $`printf '%s,' ${['a b', "c'd"]} ${'#1'}`.text(), "a b,c'd,#1,")
})

test('nested forms get the text bash would', { skip: process.platform === 'win32' }, async () => {
  const $ = createShell(makeEnv(project()))
  assert.equal(await $`echo "{\\\"name\\\": \\\"x\\\"}"`.text(), '{"name": "x"}') // escaped for JavaScript and the shell
  assert.equal(await $`echo "$(cat <<'EOF'
fix: the \"new\" flag
EOF
)"`.text(), 'fix: the "new" flag')
  assert.equal(await $`true # it's off\necho ok`.text(), 'ok')
  assert.equal(await $`cat <<END-X\n{\"a\": 1}\nEND-X`.text(), '{"a": 1}')
  assert.equal(await $`cat <<EOF
${'x'}EOF
\"q\"
EOF`.text(), 'xEOF\n"q"')
  assert.equal(await $`echo ${'x'}#t "$(printf %s '{\"a\":1}')" "a\\\\" '{\"k\":1}'`.text(), 'x#t {"a":1} a\\ {"k":1}')
  assert.equal((await $`(echo a; echo b) | tee >(sleep 0.2; wc -l) >/dev/null`.text()).trim(), '2')
})

test('a value is never read as a command, and where its quoting is not certain the command is refused', { skip: process.platform === 'win32' }, async () => {
  const $ = createShell(makeEnv(project()))
  const x = "'; echo RAN; ' $(echo RAN)"
  assert.equal(await $`printf %s "\\\$(a" "${x}"`.text(), `$(a${x}`)
  assert.equal(await $`printf %s \x27a ${x}\x27`.text(), `a ${x}`)
  assert.equal(await $`printf '%s,' a\ #b ${x}`.text(), `a #b,${x},`)
  assert.equal(await $`printf %s "\`echo k\` ${x}"`.text(), `k ${x}`)
  for (const make of [() => $`printf %s "\`echo k # c\` ${x}"`, () => $`cat <<EOF # ${x}`]) assert.throws(make, /not certain/)
  assert.equal(await $`echo ok \\
 # ${'\necho RAN'}`.text(), 'ok')
  assert.throws(() => $`cat \\<<<EOF
${'\nEOF\necho RAN'}`, /here-document/)
  assert.equal(await $`printf %s \\$'a\\'${'$(echo RAN)'}`.text(), '$a\\$(echo RAN)')
  assert.throws(() => $`echo $$'a\\'${x}`, /not certain/)
  assert.throws(() => $`echo \`echo \\$'a\\' ${x}\``, /not certain/)
  assert.throws(() => $`echo \`echo \\$'a\\'\` ${x}`, /not certain/)
  assert.equal(await $`echo a |# ${'\ntouch x'}
cat`.text(), 'a')
  assert.equal(await $`# a \\
# ${'\necho RAN'}
echo ok`.text(), 'ok')
  assert.throws(() => $`cat <<EOF
$(printf %s ${x})
EOF`, /not certain/)
  for (const make of [() => $`echo "\\${x}"`, () => $`echo \\${x}`, () => $`echo "\\${''}" ${x}`, () => $`cat <<EOF
\\${x}
EOF`, () => $`cat <<EOF
${x}
  EOF`, () => $`cat <<EOF
$(echo ")" ${x})
EOF`, () => $`echo \`echo ${x}\``, () => $`echo \`cat <<'EOF'
${x}
EOF
\``]) assert.throws(make, /not certain/)
  assert.throws(() => $`cat <<${'EOF'}
${x}
EOF`, /not certain/)
  assert.throws(() => $`cat <${$.raw('<EOF')}
${x}
EOF`, /not certain/)
  for (const make of [() => $`cat <<"${'EOF'}"
${x}
EOF`, () => $`cat <<\EOF
${x}
EOF`, () => $`cat <<"END OF"
${x}
END OF`, () => $`cat ${$.raw('<')}<EOF
${x}
EOF`, () => $`cat <<EO${'F'}
EO
${x}
EOF`]) assert.throws(make, /not certain/)
  assert.equal(await $`cat <<EOF\n${x}\nEOF`.text(), x)
  assert.throws(() => $`cat <<EOF\n${'EOF'}\n${'id'}\nEOF`, /end the here-document/)
  assert.throws(() => $`cat <<EOF\r\n${x}\nEOF`, /not certain/)
  assert.equal(await $`cat <<< ${x}`.text(), x)
  assert.throws(() => $`echo "$(case a in a) echo b;; esac) ${x}"`, /not certain/)
  assert.equal(await $`printf '%s,' a\\\\ # ${x}`.text(), 'a\\,')
  assert.equal(await $`echo $((1<<n)) ${x} \`echo ${'a b'}\``.env({ n: '2' }).text(), `4 ${x} a b`)
  assert.throws(() => $`cat <<EOF
E${'OF\necho RAN'}
EOF`, /end the here-document/)
  assert.equal(await $`cat <<EOF
  EOF
${x}
EOF`.text(), `  EOF\n${x}`)
})

test('commit messages, expansions, dollars and quotes escaped once too often', { skip: process.platform === 'win32' }, async () => {
  const $ = createShell(makeEnv(project()))
  const commit = message => $`echo "$(cat <<'EOF'
${message}
EOF
)"`
  assert.equal(await commit('fix: two bugs #12\n\n- first, done').text(), 'fix: two bugs #12\n\n- first, done')
  assert.throws(() => $`echo "$(cat <<'EOF'
1) ${'a b'}
EOF
)"`, /not certain/)
  assert.throws(() => $`cat <(cat <<'EOF'
${'a) b'}
EOF
)`, /not certain/)
  assert.equal(await commit('fix(ui): crash (again)\n\n- see #12').text(), 'fix(ui): crash (again)\n\n- see #12')
  assert.throws(() => commit('fix (see #1)'), /not certain/)
  assert.equal(await $`cat <<'EOF'
RUN a \
  b
EOF
echo x \
  y`.text(), 'RUN a \\\n  b\nx y')
  assert.throws(() => commit("fix: don't crash\n1) run `echo RAN`"), /git commit -m/)
  assert.throws(() => $`F="/a b/c"; echo "\${F#${'/a b'}/}"`, /not certain/)
  assert.throws(() => $`echo $((1 + ${'$(echo 1)'}))`, /not certain/)
  assert.equal(await $`echo $((1 + ${2}))`.text(), '3')
  assert.equal(await $`F="/a b/c"; echo \${F#${'/a b'}/} "\${F%/c}" ${'x y'}`.text(), 'c /a b x y')
  assert.throws(() => $`echo "costs $${50}"`, /stands right before/)
  assert.equal(await $`printf '%s,' \"key: a  b\" "say \"hi\"" x`.text(), 'key: a  b,say "hi",x,')
})

test('quotes inside $.raw count for the values after it', { skip: process.platform === 'win32' }, async () => {
  const $ = createShell(makeEnv(project()))
  const x = '$(echo RAN) y'
  assert.equal(await $`echo ${$.raw('"a')} ${x}" ${$.raw("'b c' \\' | cat")}`.text(), `a ${x} b c '`)
})

test('joined lines do not hide a comment or the end of a here-document', { skip: process.platform === 'win32' }, async () => {
  const $ = createShell(makeEnv(project()))
  assert.equal(await $`echo a \
# note ${'x\necho RAN'}`.text(), 'a')
  assert.throws(() => $`cat <<EOF
${'E'}\
${'OF\necho RAN'}
EOF`, /end the here-document/)
  for (const make of [() => $`echo "$\
(printf %s ${'a b'})"`, () => $`cat <\
<EOF
${'a b'}
EOF`, () => $`echo "$\
{X:-${'a b'}}"`]) assert.throws(make, /not certain/)
  for (const make of [() => $`echo "$\\
(printf %s ${'a b'})"`, () => $`echo "$\\\n(printf %s ${'a b'})"`, () => $`cat <\\
<EOF
${'a b'}
EOF`, () => $`echo ${$.raw('"$\\\n(printf %s')} ${'a b'})"`, () => $`cat <<EOF
a\\
EOF
${'a b'}
EOF`]) assert.throws(make, /not certain/)
  assert.equal(await $`printf '%s,' \\
  ${'a b'} \\\n "c \\
d" \\
# ${'x\necho RAN'}`.text(), 'a b,c d,')
  assert.equal(await $`echo a \\\
# ${'x\necho RAN'}`.text(), 'a \\')
  assert.equal(await $`printf %s 'a \
b'`.text(), 'a \\\nb')
})
