'use strict';
/**
 * git-bin.cjs — resolve the git executable instead of trusting the caller's PATH.
 *
 * WHY THIS EXISTS. Repo scripts used to call a bare
 * `execFileSync('git', …)` / `execSync('git …')`, which inherits the CALLER's PATH.
 * In this repo's default shell that resolves nothing — CLAUDE.md documents the
 * gotcha and names this exact consequence: "the gap also breaks repo scripts that
 * shell out to git (the child inherits PowerShell's PATH)".
 *
 * It was not theoretical in either place it was found:
 *   - `ado.js dupe-check` reported `branches: { checked: false, reason: "… spawnSync
 *     git ENOENT" }` and verdict INCONCLUSIVE on EVERY run — and remote branches are
 *     the one source that sees work invisible to `git log origin/main`, which is the
 *     whole reason that mandatory check exists.
 *   - `whats-new.mjs check` CRASHED outright with "'git' is not recognized", on a
 *     mandatory daily workflow.
 *
 * .cjs deliberately: `require()`d by ado.js (CJS) and `import`ed by whats-new.mjs
 * (ESM). One implementation, because two copies of a fix is how the second one rots
 * — the lesson of a fix was reverted in one place and nobody noticed
 * for six weeks.
 *
 * WHAT IT DOES NOT DO: it never invents an answer. If no candidate runs, `gitOut`
 * throws with a message naming what was tried, so callers keep reporting "unknown"
 * rather than a fabricated clean or zero result. Widening where we LOOK must never
 * widen what we CLAIM when we find nothing.
 */

const path = require('path');
const { execFileSync } = require('child_process');

/** Explicit override, honoured first and reported if it does not run. */
const GIT_BIN_OVERRIDE = 'ADO_GIT_BINARY';

let _cached;

/**
 * Candidates in priority order.
 *
 * Windows locations are DERIVED FROM ENVIRONMENT VARIABLES, never hardcoded. An earlier
 * fix to the CI disk probe was for exactly this reason and its own file already carried
 * the argument: "a hardcoded path that stops existing would report nothing and look
 * exactly like a clean agent". CLAUDE.md says the same — these paths are
 * machine-specific and must not be pasted from memory. The repo carried the
 * counter-example until it was removed: `scripts/find-git.js` hardcoded one
 * developer's home directory, so on anyone else's machine that candidate silently
 * missed and it fell back to `where git` — i.e. to PATH, the very thing that is
 * broken here.
 */
function gitCandidates() {
  const out = [];
  const override = process.env[GIT_BIN_OVERRIDE];
  if (override) out.push(override);
  out.push('git'); // PATH — the normal case, and the only one that applies on CI/Linux
  if (process.platform === 'win32') {
    for (const base of [
      process.env.LOCALAPPDATA,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
    ]) {
      if (base) {
        out.push(path.join(base, 'Programs', 'Git', 'cmd', 'git.exe'));
        out.push(path.join(base, 'Git', 'cmd', 'git.exe'));
      }
    }
  }
  return out;
}

/**
 * The first candidate that actually RUNS, cached for the process; null if none do.
 *
 * Probes with `--version` rather than `fs.existsSync`, because existence is not
 * executability — a path can exist and still fail to spawn. The two helpers this
 * replaced both made that mistake with `accessSync`.
 */
function resolveGit() {
  if (_cached !== undefined) return _cached;
  for (const cand of gitCandidates()) {
    try {
      execFileSync(cand, ['--version'], { stdio: ['ignore', 'ignore', 'ignore'] });
      _cached = cand;
      return _cached;
    } catch {
      // An explicit override that does not run is REPORTED, never silently skipped:
      // asking for a specific git and quietly getting a different one is how a wrong
      // answer looks right.
      if (cand === process.env[GIT_BIN_OVERRIDE]) {
        console.error(
          `[git-bin] ${GIT_BIN_OVERRIDE}="${cand}" did not run — falling back to PATH and the standard install locations.`,
        );
      }
    }
  }
  _cached = null;
  return _cached;
}

/**
 * Run git with an ARGV ARRAY (never a shell string) and return stdout.
 *
 * argv, not a shell line, on purpose: it removes quoting entirely, and on Windows it
 * also stops cmd.exe expanding `%…%` inside a format string — `--format=%H%x1f%s`
 * went through a shell in whats-new.mjs, where `%H%` is an environment-variable
 * reference waiting to happen.
 */
function gitOut(args, opts = {}) {
  const bin = resolveGit();
  if (!bin) {
    throw new Error(
      `git not found (tried PATH and the standard install locations; set ${GIT_BIN_OVERRIDE} to override)`,
    );
  }
  return execFileSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    ...opts,
  });
}

/** Test seam: forget the cached resolution so a self-test can vary the environment. */
function _resetForTests() {
  _cached = undefined;
}

module.exports = { GIT_BIN_OVERRIDE, gitCandidates, resolveGit, gitOut, _resetForTests };
