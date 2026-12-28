# Contributing to lever

## Report a problem

Your agent may have noted it already. `lever report` shows what agents noted on this computer, and `lever report 3 send` opens a GitHub form with number 3 filled in. You can also [open an issue](https://github.com/Junhan2/lever/issues/new) by hand. A missing feature is as welcome as a bug.

The best report has the smallest code that shows the problem, with made-up files, and says what came back and what you expected:

```sh
lever run -e "await grep('needle', { path: '/tmp/other', glob: 'app/**/*.ts' })"
```

`lever report 3` prints the runs around a note, so you or your agent can build that example from them. Leave out names, paths and file contents that are not for the public.

## Fix one

lever is plain JavaScript with no dependencies and no build step. It needs Node 20.11 or newer.

1. Fork and clone the repository. `node bin/lever.mjs run -e "code"` runs your copy.
2. Write a test that fails: `test/<part>.test.mjs` for one part, `bench/edge.mjs` for an odd case against the real server.
3. Fix the problem, then run `npm test` and `npm run edge`.
4. When the behavior changes, change `README.md` and `README.ko.md` too.
5. Open a pull request that says what went wrong and what is different now.

An agent can do all five: give it this file and the output of `lever report 3`.

Every model reads the texts of the tool in every session. If you change one (`src/docs.mjs`, the inputs in `src/server.mjs`), measure before and after with `npm run stress` and put the numbers in the pull request.
