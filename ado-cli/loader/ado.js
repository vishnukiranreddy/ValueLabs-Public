#!/usr/bin/env node
/**
 * scripts/ado.js — loader for the shared Azure DevOps CLI.
 *
 * The real CLI lives in ONE place: https://github.com/vishnukiranreddy/ValueLabs-Public (ado-cli/).
 * This file is the same in every repo. It keeps a per-machine copy of that repo up to date and
 * runs it against THIS repo, so a fix merged there reaches every project without copying files.
 *
 * USAGE (unchanged):   node scripts/ado.js <command> [args...]     (help: node scripts/ado.js help)
 *
 * Per-repo settings go in ado.config.json at the repo root (org, project, pipeline, ...), the PAT
 * in the root .env as AZURE_DEVOPS_PAT. Both are described in ado-cli/README.md.
 *
 * Loader commands:
 *   --cli-update        fetch the latest shared CLI now
 *   --cli-version       which commit of the shared CLI is in use, and where
 *   --cli-sync-loader   copy the latest version of THIS file into the repo
 *
 * Environment:
 *   ADO_CLI_REF      branch or tag to run (else ado.config.json "cliRef", else main)
 *   ADO_CLI_TTL      seconds between update checks (default 300; 0 = check on every run)
 *   ADO_CLI_PATH     run a local checkout's ado-cli/ado.js instead (for working on the CLI)
 *   ADO_CLI_HOME     cache folder (default ~/.ado-cli)
 *   ADO_CLI_OFFLINE  1 = never fetch, use the cached copy
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_URL = 'https://github.com/vishnukiranreddy/ValueLabs-Public.git';
const REPO_ROOT = path.resolve(__dirname, '..');

function readRef() {
  if (process.env.ADO_CLI_REF) return process.env.ADO_CLI_REF;
  try {
    const c = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ado.config.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (c && typeof c.cliRef === 'string' && c.cliRef) return c.cliRef;
  } catch { /* no config, or not JSON: the CLI itself reports that */ }
  return 'main';
}

const REF = readRef();
const HOME = process.env.ADO_CLI_HOME || path.join(os.homedir(), '.ado-cli');
const CACHE = path.join(HOME, REF.replace(/[^A-Za-z0-9._-]/g, '_'));
const STAMP = path.join(CACHE, '.last-check');
const LOCK = path.join(HOME, `.${path.basename(CACHE)}.lock`);
const TTL = Number.isFinite(Number(process.env.ADO_CLI_TTL)) && process.env.ADO_CLI_TTL !== ''
  ? Number(process.env.ADO_CLI_TTL) : 300;

const note = (msg) => process.stderr.write(`[ado-cli] ${msg}\n`);

function gitBin() {
  for (const g of ['git', 'C:\\Program Files\\Git\\cmd\\git.exe', '/usr/bin/git', '/opt/homebrew/bin/git']) {
    const r = spawnSync(g, ['--version'], { stdio: 'ignore', windowsHide: true });
    if (r.status === 0) return g;
  }
  return null;
}

// Inside a git hook (pre-commit, post-checkout, ...) git exports GIT_DIR, GIT_INDEX_FILE and
// friends, and they OVERRIDE `git -C <cache>`: a fetch/reset meant for the cache would run
// against the project repo instead (shallowing its history and resetting its index). So every
// git call on the cache runs without them.
const GIT_REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'];
function cacheGitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const k of Object.keys(env)) if (GIT_REPO_VARS.includes(k.toUpperCase())) delete env[k];
  return env;
}

function git(args, opts = {}) {
  const g = gitBin();
  if (!g) return { ok: false, err: 'git was not found' };
  const r = spawnSync(g, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000,
    env: cacheGitEnv(), ...opts });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() };
}

const hasCache = () => fs.existsSync(path.join(CACHE, 'ado-cli', 'ado.js'));

function due(force) {
  if (force) return true;
  if (process.env.ADO_CLI_OFFLINE === '1') return false;
  if (!hasCache()) return true;
  try { return (Date.now() - fs.statSync(STAMP).mtimeMs) / 1000 >= TTL; } catch { return true; }
}

/** Clone or fast-forward the cache. Never throws; returns true when the cache is usable. */
function update(force = false) {
  if (!due(force)) return hasCache();
  fs.mkdirSync(HOME, { recursive: true });
  // One updater at a time: agents run this in parallel. A stale lock (>2 min) is broken.
  try { fs.mkdirSync(LOCK); } catch {
    try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 120_000) { fs.rmSync(LOCK, { recursive: true, force: true }); fs.mkdirSync(LOCK); } else return hasCache(); }
    catch { return hasCache(); }
  }
  try {
    if (!hasCache()) {
      fs.rmSync(CACHE, { recursive: true, force: true });
      const r = git(['clone', '--quiet', '--depth', '1', '--branch', REF, REPO_URL, CACHE]);
      if (!r.ok) { note(`could not download the shared CLI (${REF}) from ${REPO_URL}: ${r.err.split('\n')[0]}`); return false; }
    } else {
      const f = git(['-C', CACHE, 'fetch', '--quiet', '--depth', '1', 'origin', REF]);
      if (!f.ok) { note(`update check failed, using the cached copy: ${f.err.split('\n')[0]}`); return true; }
      const before = git(['-C', CACHE, 'rev-parse', '--short', 'HEAD']).out;
      const r = git(['-C', CACHE, 'reset', '--quiet', '--hard', 'FETCH_HEAD']);
      if (!r.ok) { note(`could not apply the update, using the cached copy: ${r.err.split('\n')[0]}`); return true; }
      // The cache holds nothing but the shared repo: drop anything else that ended up in it.
      git(['-C', CACHE, 'clean', '-fdxq', '-e', '.last-check']);
      const after = git(['-C', CACHE, 'rev-parse', '--short', 'HEAD']).out;
      if (before !== after) note(`shared CLI updated ${before} -> ${after}`);
    }
    fs.writeFileSync(STAMP, new Date().toISOString());
    return true;
  } finally {
    fs.rmSync(LOCK, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  const first = args[0] || '';

  if (process.env.ADO_CLI_PATH) {
    const entry = path.resolve(process.env.ADO_CLI_PATH, fs.existsSync(path.join(process.env.ADO_CLI_PATH, 'ado-cli')) ? 'ado-cli/ado.js' : 'ado.js');
    return run(entry, args);
  }

  if (first === '--cli-update') {
    const ok = update(true);
    console.log(JSON.stringify({ ok, ref: REF, commit: git(['-C', CACHE, 'rev-parse', '--short', 'HEAD']).out || null, cache: CACHE }));
    return ok ? 0 : 1;
  }
  if (first === '--cli-version') {
    update(false);
    const c = git(['-C', CACHE, 'log', '-1', '--format=%h %cs %s']);
    console.log(JSON.stringify({ ref: REF, commit: c.ok ? c.out : null, cache: CACHE, repo: REPO_URL }));
    return c.ok ? 0 : 1;
  }
  if (first === '--cli-sync-loader') {
    if (!update(true)) return 1;
    const src = path.join(CACHE, 'ado-cli', 'loader', 'ado.js');
    fs.copyFileSync(src, __filename);
    console.log(JSON.stringify({ ok: true, updated: path.relative(REPO_ROOT, __filename) }));
    return 0;
  }

  if (!update(false)) {
    console.error(JSON.stringify({
      error: 'The shared Azure DevOps CLI is not available on this machine.',
      hint: `It is downloaded from ${REPO_URL} (${REF}) into ${CACHE}. Check the network and that git is installed, then run: node scripts/ado.js --cli-update`,
    }));
    return 1;
  }
  // Say once per update when this loader is older than the shared one.
  try {
    const latest = fs.readFileSync(path.join(CACHE, 'ado-cli', 'loader', 'ado.js'), 'utf8').replace(/\r/g, '');
    const mine = fs.readFileSync(__filename, 'utf8').replace(/\r/g, '');
    if (latest !== mine && fs.statSync(STAMP).mtimeMs > Date.now() - 5000) note('scripts/ado.js (the loader) has a newer version: node scripts/ado.js --cli-sync-loader');
  } catch { /* informational only */ }
  return run(path.join(CACHE, 'ado-cli', 'ado.js'), args);
}

function run(entry, args) {
  const r = spawnSync(process.execPath, [entry, ...args], {
    stdio: 'inherit',
    env: { ...process.env, ADO_PROJECT_ROOT: REPO_ROOT },
  });
  if (r.error) { console.error(JSON.stringify({ error: `could not start ${entry}: ${r.error.message}` })); return 1; }
  return r.status === null ? 1 : r.status;
}

process.exitCode = main();
