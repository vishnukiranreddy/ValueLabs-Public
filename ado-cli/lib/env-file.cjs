'use strict';
/**
 * env-file.cjs — decide WHICH `.env` a repo TOOLING script should read.
 *
 * WHY THIS EXISTS. `.env` is gitignored, and `git worktree add` copies only tracked
 * files, so a worktree never has one. The Claude harness puts agent worktrees INSIDE
 * the repo at `.claude/worktrees/<agent>/`, and every script here resolves its env
 * file as `path.resolve(__dirname, '..') + '/.env'` — which inside a worktree is the
 * WORKTREE's root. `scripts/ado.js` therefore found no file, had no
 * AZURE_DEVOPS_PAT, and failed EVERY Azure DevOps call with "AZURE_DEVOPS_PAT is not
 * set in .env". CLAUDE.md makes `ado.js` the ONLY permitted AzDO interface with no
 * fallback path, so that is not a degraded agent — it is a blocked one. Confirmed
 * live: of the five worktrees on the reporting machine, one had no `.env` and its
 * agent could not reach AzDO at all.
 *
 * The stopgap was a hand-made hard link, per worktree, per machine. That is exactly
 * what must NOT be the answer: it is invisible, it is not reproducible on a
 * teammate's clone, and the next worktree the harness creates does not have it.
 *
 * WHAT IT DOES. Prefer the local root's `.env`. Only when there is none, ask git
 * where the MAIN repository lives:
 *
 *     git rev-parse --path-format=absolute --git-common-dir
 *
 * From a worktree that returns the MAIN repository's `.git` directory (verified:
 * `C:/Projects/<repo>/.git` from inside `.claude/worktrees/agent-…`);
 * the main worktree root is its PARENT. From an ordinary checkout it returns that
 * checkout's own `.git`, whose parent is the root we already had — so the fallback is
 * a NO-OP there, by construction rather than by a platform check. No configuration,
 * no env var, no per-machine setup: git already knows the answer on every machine.
 *
 * ⚠ IT MUST NEVER THROW, AND THAT OUTRANKS BEING CORRECT. `ado.js` is the mandated
 * single interface for every agent in this project, and CLAUDE.md states plainly that
 * a bad change there "breaks every agent's every call". So every failure mode — git
 * missing, not a repository, unexpected output, an unreadable path — returns EXACTLY
 * today's answer, `<projectRoot>/.env`, and lets the caller's existing "not set" error
 * path fire with its existing hint. A MISSING `.env` also stays non-fatal exactly as
 * it is today, because CI has no `.env` and must not start failing.
 *
 * ⚠ SCOPE BOUNDARY: DEVELOPER AND AGENT TOOLING ONLY. This must NOT be wired into
 * `src/api/src/config/env.ts` or anything else the deployed application loads. That is
 * the running server's config loader; making it shell out to git at startup would add
 * a dependency the API host has no reason to have, on the startup path, for a problem
 * (worktrees) that only exists on a developer's machine.
 *
 * .cjs deliberately, like its neighbour `git-bin.cjs`: `require()`d from `ado.js`
 * (CJS) and `import`able from the `.mjs` guards. One implementation — two copies of a
 * fix is how the second one rots.
 *
 * Usage:  node scripts/lib/env-file.cjs --self-test
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { gitOut } = require('./git-bin.cjs');

/**
 * Ask git for the COMMON git directory, as an absolute path.
 *
 * Routed through `scripts/lib/git-bin.cjs` rather than a bare `git`, which is both the
 * repo rule (`check-git-resolution.mjs` refuses the commit otherwise) and the actual
 * requirement here: a bare call inherits the caller's PATH, which in this repo's
 * default shell resolves nothing — so the fallback would silently never fire on the
 * very machines it exists for.
 */
function gitCommonDir(cwd) {
  return gitOut(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd });
}

/**
 * The main worktree's `.env`, or null if it cannot be established.
 *
 * Every step is allowed to say "no". Returning null means "keep today's answer", and
 * null is the right answer far more often than an invented path would be.
 */
function mainWorktreeEnvFile(projectRoot, runGit) {
  const raw = runGit(projectRoot);
  if (typeof raw !== 'string') return null;

  // First line only. `--git-common-dir` prints one, but reading [0] of whatever we got
  // costs nothing and means a chatty git cannot produce a path with a newline in it.
  const commonDir = raw.split('\n')[0].trim();
  if (!commonDir) return null;

  // `--path-format=absolute` is what makes the PARENT meaningful. If git is old enough
  // not to know that flag it errors and we never reach here; if it somehow answered
  // with a relative path, resolving it against cwd would be a guess, so refuse.
  if (!path.isAbsolute(commonDir)) return null;

  const mainRoot = path.dirname(commonDir);
  if (!mainRoot || mainRoot === commonDir) return null; // a filesystem root has no parent

  const candidate = path.join(mainRoot, '.env');
  // EXISTENCE IS THE POINT. Without this check the fallback would hand back a path
  // that does not exist, turning a clean "not set" error into a confusing one that
  // names a directory the developer never looked at.
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Which `.env` this script should read. Never throws.
 *
 * @param {string} projectRoot  the root the caller computed for itself (unchanged behaviour)
 * @param {{ runGit?: (cwd: string) => string }} [opts]  test seam only
 * @returns {string} an absolute path — the local `.env` unless the main worktree's is the only one
 */
function resolveEnvFile(projectRoot, opts = {}) {
  const local = path.join(projectRoot, '.env');
  try {
    if (fs.existsSync(local)) return local; // the ordinary case, and it wins
    const runGit = opts.runGit || gitCommonDir;
    const fallback = mainWorktreeEnvFile(projectRoot, runGit);
    if (fallback) return fallback;
  } catch {
    // Deliberately swallowed. See the "MUST NEVER THROW" note above: the caller's
    // existing missing-PAT error is a better outcome than a stack trace from the one
    // interface every agent is required to use.
  }
  return local;
}

// ─── self-test ────────────────────────────────────────────────────────────────
// A guard nobody has watched fire is a hypothesis. Both DIRECTIONS are fixtured —
// a local file must be PREFERRED and a missing one must FALL BACK — because only the
// pair distinguishes "resolves correctly" from "always returns the same thing".
function selfTest() {
  const cases = [];
  const check = (name, actual, expected) =>
    cases.push({ name, ok: actual === expected, actual, expected });

  // A THROW must report as a named failing CASE, not as an unhandled crash that takes
  // the remaining cases with it — "never throws" is this module's headline promise, so
  // breaking it has to read as a specific broken assertion.
  const resolved = (root, opts) => {
    try {
      return resolveEnvFile(root, opts);
    } catch (e) {
      return `THREW: ${e && e.message}`;
    }
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'env-file-selftest-'));
  const mkdir = (...parts) => {
    const d = path.join(tmp, ...parts);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };

  // A main checkout that HAS a .env, and a worktree under it that does not.
  const mainRoot = mkdir('main');
  const mainEnv = path.join(mainRoot, '.env');
  fs.writeFileSync(mainEnv, 'AZURE_DEVOPS_PAT=fixture\n');
  const mainGitDir = mkdir('main', '.git');
  const worktree = mkdir('main', '.claude', 'worktrees', 'agent-x');

  // A git that answers like the real one does from inside a worktree.
  const gitSaysMain = () => `${mainGitDir}\n`;

  // 1. LOCAL WINS. The worktree has its own .env and git points elsewhere — the local
  //    one must still be chosen, or a developer's per-worktree override is ignored.
  const wtEnv = path.join(worktree, '.env');
  fs.writeFileSync(wtEnv, 'AZURE_DEVOPS_PAT=local\n');
  check('prefers a local .env over the main worktree', resolved(worktree, { runGit: gitSaysMain }), wtEnv);
  fs.unlinkSync(wtEnv);

  // 2. FALLS BACK. This is the defect: no local .env, git names the main repo.
  check('falls back to the main worktree .env', resolved(worktree, { runGit: gitSaysMain }), mainEnv);

  // 3. NO-OP IN AN ORDINARY CHECKOUT. git returns THIS root's .git, whose parent is
  //    the root we already had — the same answer, reached by the same code path.
  check('is a no-op in a normal checkout', resolved(mainRoot, { runGit: () => `${mainGitDir}\n` }), mainEnv);

  // 4-8. FAILURE PATHS. Each must return today's answer and must NOT throw.
  const localOfWorktree = path.join(worktree, '.env');
  const throwing = () => {
    throw new Error('git not found (tried PATH and the standard install locations)');
  };
  check('git unavailable returns the original path', resolved(worktree, { runGit: throwing }), localOfWorktree);
  check('empty git output returns the original path', resolved(worktree, { runGit: () => '' }), localOfWorktree);
  check('non-string git output returns the original path', resolved(worktree, { runGit: () => null }), localOfWorktree);
  check('relative git output returns the original path', resolved(worktree, { runGit: () => '.git\n' }), localOfWorktree);
  check(
    'main root without a .env returns the original path',
    resolved(worktree, { runGit: () => path.join(mkdir('bare'), '.git') }),
    localOfWorktree,
  );

  // 9. A path the caller invented that does not exist at all — still no throw.
  const ghost = path.join(tmp, 'does-not-exist');
  check('a nonexistent root returns its own .env', resolved(ghost, { runGit: throwing }), path.join(ghost, '.env'));

  // 10. THE REAL RESOLVER, against this repo. Deliberately asserts only the SHAPE:
  //     whether it lands on a local or a main-worktree .env depends on where this is
  //     run (CI has neither), and an assertion that varies by machine is not a test.
  let live = null;
  let threw = null;
  try {
    live = resolveEnvFile(path.resolve(__dirname, '..', '..'));
  } catch (e) {
    threw = e;
  }
  check('the real resolver does not throw', threw, null);
  check('the real resolver returns an absolute path', typeof live === 'string' && path.isAbsolute(live), true);
  check('the real resolver returns a .env path', path.basename(String(live)), '.env');

  fs.rmSync(tmp, { recursive: true, force: true });

  const failed = cases.filter((c) => !c.ok);
  for (const f of failed) console.error(`  FAIL ${f.name}: got ${JSON.stringify(f.actual)}, expected ${JSON.stringify(f.expected)}`);
  if (failed.length) {
    console.error(`env-file self-test: ${cases.length - failed.length}/${cases.length} passed — RESOLUTION IS UNRELIABLE.`);
    process.exit(1);
  }
  console.log(`env-file self-test: ${cases.length}/${cases.length} passed (prefers local, falls back, and never throws).`);
}

if (require.main === module && process.argv.slice(2).includes('--self-test')) {
  selfTest();
}

module.exports = { resolveEnvFile, mainWorktreeEnvFile, gitCommonDir };
