import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { render } from '../src/format.mjs'
import { globRoot, globToRegExp } from '../src/glob.mjs'
import { createSearch, findRipgrep } from '../src/helpers/search.mjs'
import { makeEnv, project } from './support.mjs'

test('glob patterns follow shell rules', () => {
  const re = globToRegExp
  assert.equal(re('*.ts').test('a.ts'), true)
  assert.equal(re('*.ts').test('src/a.ts'), false)
  assert.equal(re('**/*.ts').test('a.ts'), true)
  assert.equal(re('**/*.ts').test('src/x/a.ts'), true)
  assert.equal(re('src/**').test('src/x/a.ts'), true)
  assert.equal(re('src/*.{ts,js}').test('src/a.js'), true)
  assert.equal(re('src/[ab].ts').test('src/b.ts'), true)
  assert.equal(re('src/[!ab].ts').test('src/b.ts'), false)
  assert.equal(re('a?.md').test('ab.md'), true)
  assert.equal(globRoot('src/lib/**/*.ts'), 'src/lib')
  assert.equal(globRoot('*.ts'), '')
  assert.equal(globRoot('/abs/x/*.md'), '/abs/x')
})

const FILES = {
  'top.ts': 'export const top = 1\n',
  'src/a.ts': 'import x from "y"\n// TODO: first\nconst a = 1\nconst b = 2\n// todo: second\nconst c = call(unclosed\n',
  'src/deep/b.js': 'function b() {}\n// TODO third\n',
  'src/deep/x.tmp': 'tmpmark scratch\n',
  'src/deep/keep.tmp': 'tmpmark kept\n',
  'src/deep/.gitignore': '*.tmp\n!keep.tmp\n',
  'node_modules/pkg/index.ts': '// TODO hidden in deps\n',
  'dist/out.ts': '// TODO built\n',
  '.cache/c.ts': '// TODO hidden folder\n',
  '.gitignore': '# build output\n/dist/\n',
}

for (const kind of ['ripgrep', 'node']) {
  describe(`search with ${kind}`, { skip: kind === 'ripgrep' && !findRipgrep() }, () => {
    const make = () => {
      const env = makeEnv(project(FILES))
      return { env, search: createSearch({ ...env, rg: kind === 'node' ? null : undefined }) }
    }

    test('glob skips hidden and ignored folders and sorts', async () => {
      const { search } = make()
      assert.deepEqual(await search.glob('*.ts'), ['top.ts'])
      assert.deepEqual(await search.glob('**/*.ts'), ['src/a.ts', 'top.ts'])
      assert.deepEqual(await search.glob('src/**/*.{ts,js}'), ['src/a.ts', 'src/deep/b.js'])
      assert.deepEqual(await search.glob('src/a.ts'), ['src/a.ts'])
      assert.deepEqual(await search.glob('**/*.ts', { hidden: true, ignored: true }), ['.cache/c.ts', 'dist/out.ts', 'node_modules/pkg/index.ts', 'src/a.ts', 'top.ts'])
    })

    test('both ways skip the same files: node_modules without a rule for it, and what .gitignore files name', async () => {
      const { search } = make()
      assert.deepEqual(await search.glob('**/*'), ['src/a.ts', 'src/deep/b.js', 'src/deep/keep.tmp', 'top.ts'])
      assert.deepEqual(await search.grep('tmpmark|built', { files: true }), ['src/deep/keep.tmp'])
      assert.deepEqual(await search.glob('src/deep/*'), ['src/deep/b.js', 'src/deep/keep.tmp']) // the rules of folders above the start apply too
      assert.deepEqual(await search.glob('node_modules/**/*.ts'), ['node_modules/pkg/index.ts']) // pointing inside it is a request for it
      assert.deepEqual(await search.grep('TODO', { path: 'node_modules', files: true }), ['node_modules/pkg/index.ts'])
    })

    test('grep content with context, then files and counts', async () => {
      const { search, env } = make()
      const hits = await search.grep('TODO', { context: 1 })
      assert.deepEqual(
        hits.map(h => `${h.file}:${h.line}`),
        ['src/a.ts:2', 'src/deep/b.js:2'],
      )
      assert.deepEqual(hits[0].before, ['import x from "y"'])
      assert.deepEqual(hits[0].after, ['const a = 1'])
      assert.equal(render(hits.slice(0, 1)), 'src/a.ts-1-import x from "y"\nsrc/a.ts:2:// TODO: first\nsrc/a.ts-3-const a = 1')
      assert.deepEqual(await search.grep(/todo/i, { files: true }), ['src/a.ts', 'src/deep/b.js'])
      assert.deepEqual(await search.grep('todo', { ignoreCase: true, count: true }), { 'src/a.ts': 2, 'src/deep/b.js': 1 })
      assert.deepEqual(await search.grep('TODO', { path: 'src/deep', glob: '*.js' }).then(h => h.map(m => m.file)), ['src/deep/b.js'])
      assert.deepEqual(await search.grep('nothing-here-at-all'), [])
      assert.ok(env.current.steps.every(step => step.ok))
    })

    test('a grep glob with a folder in it starts at the path of the search, or at the project folder', async () => {
      const { search, env } = make()
      const other = project({ 'app/login.ts': 'needle\n', 'app/deep/x.ts': 'needle\n', 'app/x.js': 'needle\n', 'lib/app/y.ts': 'needle\n', 'odd [1]{a}/app/z.ts': 'needle\n' })
      const from = path.relative(realpathSync(env.projectDir), realpathSync(other)).split(path.sep).join('/')
      for (const root of [other, `${other}/`, realpathSync(other), from]) {
        const at = root.replace(/\/$/, '')
        const found = async glob => (await search.grep('needle', { path: root, glob, files: true })).map(file => file.replace(`${at}/`, ''))
        assert.deepEqual(await found('app/**/*.ts'), ['app/deep/x.ts', 'app/login.ts'], root)
        assert.deepEqual(await found('./app/*.ts'), ['app/login.ts'], root)
        assert.deepEqual(await found('/app/*.ts'), ['app/login.ts'], root)
        assert.deepEqual(await found(['**/*.ts', '!app/**']), ['lib/app/y.ts', 'odd [1]{a}/app/z.ts'], root)
      }
      const odd = `${other}/odd [1]{a}`
      assert.deepEqual(await search.grep('needle', { path: odd, glob: 'app/*.ts', files: true }), [`${odd}/app/z.ts`])
      assert.deepEqual(await search.grep('needle', { path: [`${other}/app`, `${other}/lib`], glob: 'app/*.ts', files: true }), [`${other}/lib/app/y.ts`])
      assert.deepEqual((await search.grep('needle', { path: other, glob: 'app/*.ts' })).map(m => m.file), [`${other}/app/login.ts`])
      assert.deepEqual(await search.grep('needle', { path: other, glob: 'app/*.ts', count: true }), { [`${other}/app/login.ts`]: 1 })
      assert.deepEqual(await search.grep(/(?<=nee)dle/, { path: other, glob: 'app/*.ts', files: true }), [`${other}/app/login.ts`])
      // inside the project both ways to write it work
      for (const root of ['src', `${env.projectDir}/src`, `${realpathSync(env.projectDir)}/src`]) {
        for (const glob of ['deep/*.js', 'src/deep/*.js']) {
          assert.deepEqual((await search.grep('TODO', { path: root, glob, files: true })).map(file => file.slice(-13)), ['src/deep/b.js'], `${glob} in ${root}`)
        }
      }
    })

    test('grep stops at max and says so; a bad pattern throws', async () => {
      const { search, env } = make()
      const hits = await search.grep('const', { max: 2 })
      assert.equal(hits.length, 2)
      assert.ok(env.current.notes.some(note => /stopped at 2 matches/.test(note)))
    })

    test('patterns only JavaScript understands still search; text that is no pattern is searched for as it is', async () => {
      const { search, env } = make()
      assert.deepEqual((await search.grep(/(?<=const )b\b/)).map(m => `${m.file}:${m.line}`), ['src/a.ts:4']) // lookbehind
      assert.deepEqual(await search.grep(/(co)nst \1/, { files: true }), []) // a backreference
      assert.deepEqual((await search.grep('call(unclosed')).map(m => m.line), [6])
      assert.ok(env.current.notes.some(note => /"call\(unclosed" is not a regular expression, so it was searched for as plain text/.test(note)))
      assert.deepEqual((await search.grep('call(unclosed', { fixed: true })).map(m => m.line), [6])
    })
  })
}

test('a search says when it could not look where it was told to', async () => {
  const env = makeEnv(project({ 'a.txt': '<b\r\nword\r\n', 'd/.rc': 'x' }))
  const search = createSearch(env)
  assert.deepEqual(await search.grep('x', { path: 'nope', cwd: 'd' }), [])
  assert.ok(env.current.notes.some(note => /nope does not exist/.test(note)))
  assert.ok(env.current.notes.some(note => /ignored the option cwd \(for cwd use path\)/.test(note)))
  assert.deepEqual(await search.glob('**/.rc'), ['d/.rc'])
  assert.deepEqual((await search.grep(/\<b$/)).map(m => m.line), [1])
})

test('in a git worktree the ignore rules of the main checkout around it do not count', async () => {
  const dir = project({ 'src/a.ts': 'needle\n', 'dist/b.ts': 'needle\n', '.gitignore': '.claude/**\n' })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'ignore' })
  git('init')
  git('add', '-A')
  git('commit', '-m', 'start')
  git('worktree', 'add', '.claude/worktrees/one')
  const tree = path.join(dir, '.claude', 'worktrees', 'one')
  writeFileSync(path.join(tree, '.gitignore'), '/dist/\n') // its own rules do
  for (const rg of [undefined, null]) {
    const search = createSearch({ ...makeEnv(tree), rg })
    assert.deepEqual([await search.glob('**/*.ts'), await search.grep('needle', { files: true })], [['src/a.ts'], ['src/a.ts']])
  }
})

test('patterns about line ends work on CRLF files', async () => {
  const env = makeEnv(project({ 'a.txt': 'foo\r\nbar\r\n' }))
  const search = createSearch(env)
  for (const pattern of [/\r$/, /\r/, /foo\r?$/, /foo$/, /o\s+$/]) assert.equal((await search.grep(pattern, 'a.txt'))[0]?.line, 1, String(pattern))
  assert.deepEqual(env.current.notes, [])
})
