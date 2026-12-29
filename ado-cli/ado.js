#!/usr/bin/env node
/**
 * scripts/ado.js — PAT-based Azure DevOps CLI
 *
 * PURPOSE: The single, canonical interface to Azure DevOps for this repo. It
 * uses a Personal Access Token (PAT) stored in the root .env as
 * AZURE_DEVOPS_PAT and calls the Azure DevOps REST API directly, so it works
 * headlessly — unlike the @azure-devops/mcp server, which needs interactive
 * Microsoft account auth (browser sign-in).
 *
 * ⚠️  THIS SCRIPT IS THE ONLY PERMITTED AzDO INTERFACE — for Claude Code and
 *     every other AI IDE or agent. Using any mcp_ado_* tool is STRICTLY
 *     FORBIDDEN (see AGENTS.md and CLAUDE.md). There is NO FALLBACK: if this
 *     script fails, stop and tell the user what is missing (e.g. an absent or
 *     expired AZURE_DEVOPS_PAT) — do not reach for another channel.
 *
 * USAGE (run from project root):
 *   node scripts/ado.js <command> [args...]
 *
 * COMMANDS:
 *   query  <wiql>                       — Execute a WIQL query, return IDs + titles
 *   get    <id>                         — Get a single work item (full fields)
 *   list   [state]                      — List sprint work items (optional state filter)
 *   create <type> <title> [desc]        — Create a new work item
 *   update <id> <field> <value>         — Update a single field on a work item
 *   untag  <id> <tag>                   — Remove one tag (update tags only ever ADDS one)
 *   state  <id> <newState>             — Transition work item state
 *   assign <id> <assignee|me|none>     — Assign work item (email, display name, `me`,
 *                                        or `none` to CLEAR it)
 *   comment <id> <text>               — Add a comment to a work item
 *   comments <id> [limit]             — Read a work item's comment thread
 *   link-commit <id> <commitId> <repoId> <projectId>  — Link a commit to a WI
 *   attach <id> <file> [comment]                      — Attach a file (e.g. a screenshot) to a WI
 *   parent <childId> <parentId>                       — Put a WI under its parent (confirmed)
 *   link-pr <id> <prId> <repoId> <projectId>          — Link a PR to a WI
 *   pr-create <src> <tgt> <wiId> <title> [desc]       — Create a PR
 *   pr-set-auto-complete <prId> [mergeStrategy]       — Auto-merge on policy pass
 *   pr-status <prId>                                  — PR status
 *   pr-threads <prId>                                 — PR review comment threads
 *   pr-list [status]                                  — List PRs
 *   teams                              — List project teams
 *   sprint  [team]                     — Get current sprint for a team
 *   me                                 — Get current authenticated identity
 *
 * ENVIRONMENT (loaded from root .env):
 *   AZURE_DEVOPS_PAT   — Personal Access Token (required)
 *   ADO_ORG            — Organization name (else "org" in ado.config.json; required)
 *   ADO_PROJECT        — Project name (else "project" in ado.config.json; required)
 *   ADO_PIPELINE       — Pipeline name (else "pipeline" in ado.config.json; default: the project)
 *
 * PER-REPO SETTINGS: <repo root>/ado.config.json — org, project, pipeline, pipelineFile,
 *   queueParams, deploy, dashboard. See README.md in ValueLabs-Public/ado-cli.
 *
 * PAT SCOPES REQUIRED:
 *   Work Items: Read & Write
 *   Code: Read & Write (Read alone is enough for commit linking, but the
 *         pr-create / pr-set-auto-complete / pr-list commands 403 without
 *         Write — regenerate the PAT with the write scope added if so)
 *   Identity: Read
 *   Project and Team: Read
 *
 * OUTPUT: JSON printed to stdout (one line per result for easy parsing).
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const https = require('https');
const http  = require('http');
const url   = require('url');
const os    = require('os');

// ---------------------------------------------------------------------------
// 1. Load .env from project root
// ---------------------------------------------------------------------------
//
// This file lives in the shared ValueLabs-Public repo and runs from a per-machine cache
// (~/.ado-cli/...), so the repo it works ON is not its own folder. The per-repo loader
// (scripts/ado.js in each project) sets ADO_PROJECT_ROOT to that repo's root — the worktree's
// root when run from a worktree, which env-file.cjs relies on. Run directly, it falls back to
// the git top level of the current directory, then the current directory.
function resolveProjectRoot() {
  if (process.env['ADO_PROJECT_ROOT']) return path.resolve(process.env['ADO_PROJECT_ROOT']);
  try {
    const top = require('child_process').execFileSync('git', ['rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (top) return path.resolve(top);
  } catch { /* not a git checkout, or git not on PATH: use the current directory */ }
  return process.cwd();
}
const PROJECT_ROOT = resolveProjectRoot();

// ---------------------------------------------------------------------------
// 1a. Per-repo settings: <repo root>/ado.config.json (all keys optional; see README)
// ---------------------------------------------------------------------------
const CONFIG_FILE = path.join(PROJECT_ROOT, 'ado.config.json');
/**
 * A `--self-test-*` run is pure: its fixtures are written against the CLI's built-in defaults
 * (stage and job ids, pipeline names), so it must not read the project's settings. A project whose
 * deploy jobs differ from the defaults (PODGovernance names no DeployAppToProd) otherwise failed the
 * fixtures that name the default jobs, and its CI went red on a test about the CLI, not the project.
 */
const SELF_TEST_RUN = /^--self-test-/i.test(process.argv[2] || '');
const CONFIG = (() => {
  if (SELF_TEST_RUN) return {};
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) {
    console.error(JSON.stringify({ error: `ado.config.json is not valid JSON: ${e.message}`, file: CONFIG_FILE }));
    process.exit(1);
  }
})();
/** A config value by dotted path, or the fallback. */
function cfg(key, fallback) {
  let v = CONFIG;
  for (const k of key.split('.')) { if (v == null || typeof v !== 'object') return fallback; v = v[k]; }
  return v === undefined || v === null ? fallback : v;
}
/** The repo's pipeline YAML (config "pipelineFile", default azure-pipelines.yml). */
const PIPELINE_FILE = cfg('pipelineFile', 'azure-pipelines.yml');

/**
 * the CI trigger's `paths.include`, read out of `azure-pipelines.yml`.
 *
 * `ci-health` counts how many commits could have triggered a build. It used to hold its
 * own copy of that list, which drifted the moment a later change added a fifth entry to the real
 * trigger. Reading the file the answer lives in is the same remedy `coverage:gate` uses
 * for its floors: the two cannot disagree, because there is only one of them.
 *
 * ⚠ IT MUST BE THE `paths:` INCLUDE, NOT THE `branches:` ONE. `trigger:` contains both,
 * and `branches.include` comes FIRST and reads `- main`. Keying on the first `include:`
 * after `trigger:` therefore yields a pathspec of `main`, which matches nothing and
 * silently counts every commit as non-triggering — the under-report this exists to fix,
 * wearing a different hat.
 *
 * ⚠ RETURNS `[]` RATHER THAN A DEFAULT when it cannot parse. The caller falls back to the
 * raw (over-reporting) count and says so. A hardcoded fallback would rebuild the drift.
 *
 * `foo/**` becomes `foo` because these are used as GIT PATHSPECS, where a directory name
 * already means everything under it.
 */
/**
 * a top-level pipeline variable's value, read out of azure-pipelines.yml (never a copied
 * host). Matches `- name: X` followed by `value: v` on the next line; null when absent.
 */
function readPipelineVariable(name) {
  let yml;
  try { yml = fs.readFileSync(path.join(PROJECT_ROOT, PIPELINE_FILE), 'utf8'); } catch { return null; }
  const lines = yml.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    if (new RegExp(`^\\s*-\\s*name:\\s*${name}\\s*$`).test(lines[i])) {
      const m = /^\s*value:\s*['"]?([^'"#\s]+)['"]?\s*$/.exec(lines[i + 1]);
      return m ? m[1] : null;
    }
  }
  return null;
}

/** GET a JSON endpoint and return its `version`, or `{ error }`. Never throws. */
async function fetchServedVersion(url) {
  try {
    // No Accept header: IIS answers a missing version.json with the SPA's index.html, and an
    // Accept: application/json request for that gets a confusing 406 instead of the page.
    const res = await fetch(url, { signal: globalThis.AbortSignal.timeout(20000) });
    if (!res.ok) return { url, error: `HTTP ${res.status}` };
    let body;
    try { body = await res.json(); } catch { return { url, error: 'not JSON (a build older than this endpoint?)' }; }
    return typeof body?.version === 'string' && body.version ? { url, version: body.version } : { url, error: 'no version field' };
  } catch (e) {
    return { url, error: e.name === 'TimeoutError' ? 'no answer in 20 s' : e.message };
  }
}

function readTriggerIncludePaths() {
  let yml;
  try {
    yml = fs.readFileSync(path.join(PROJECT_ROOT, PIPELINE_FILE), 'utf8');
  } catch (e) {
    return { paths: [], why: `cannot read azure-pipelines.yml: ${e.message}` };
  }
  const lines = yml.split(/\r?\n/);
  // `trigger: none` means no run on push; every commit waits for the next scheduled release
  // run, so there is no path list and the raw count is the right one, not a fallback.
  if (lines.some((l) => /^trigger:\s*none\s*(#.*)?$/.test(l))) {
    const { releaseTimes } = require('./lib/build-state.cjs');
    return { paths: [], none: true, releases: releaseTimes(yml), why: '`trigger: none`' };
  }
  const start = lines.findIndex((l) => /^trigger:\s*$/.test(l));
  if (start === -1) return { paths: [], why: 'no top-level `trigger:` block' };

  // The block ends at the next line starting in column 0 that is not blank or a comment.
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[^\s#]/.test(lines[i])) { end = i; break; }
  }
  const block = lines.slice(start + 1, end);

  const pathsAt = block.findIndex((l) => /^\s{2}paths:\s*$/.test(l));
  if (pathsAt === -1) return { paths: [], why: 'no `paths:` inside `trigger:`' };
  const incAt = block.findIndex((l, i) => i > pathsAt && /^\s{4}include:\s*$/.test(l));
  if (incAt === -1) return { paths: [], why: 'no `include:` inside `trigger.paths`' };

  const out = [];
  for (let i = incAt + 1; i < block.length; i++) {
    const line = block[i];
    if (/^\s*#/.test(line) || line.trim() === '') continue;   // comments sit among the entries
    const m = /^\s{4}-\s+(.+?)\s*$/.exec(line);
    if (!m) break;                                            // `exclude:`, or anything else
    out.push(m[1].replace(/^['"]|['"]$/g, '').replace(/\/\*\*$/, ''));
  }
  return out.length
    ? { paths: out, why: '' }
    : { paths: [], why: '`trigger.paths.include` parsed as empty' };
}

// from a git WORKTREE, PROJECT_ROOT is the worktree's root — and `.env` is
// gitignored, so `git worktree add` never brings it. The Claude harness creates agent
// worktrees inside the repo at `.claude/worktrees/<agent>/`, so an agent there had no
// PAT and EVERY AzDO call failed, on the one interface CLAUDE.md permits. The resolver
// prefers a local `.env` and only otherwise asks git where the MAIN worktree is; it
// NEVER throws, so any failure leaves exactly the behaviour below unchanged.
const { resolveEnvFile } = require('./lib/env-file.cjs');
const ENV_FILE     = resolveEnvFile(PROJECT_ROOT);

// ---------------------------------------------------------------------------
// git binary resolution (shared with whats-new.mjs)
// ---------------------------------------------------------------------------
// The resolver landed here first and moved to scripts/lib/git-bin.cjs
// once whats-new.mjs turned out to need the identical thing. Two copies
// of a fix is how the second one rots — there is a worked example of exactly that,
// where a fix was reverted in one place and nobody noticed for six weeks. See
// that module for the full reasoning and the measurements.
const { gitOut } = require('./lib/git-bin.cjs');

// the parked-vs-running classification, extracted so it can be fixtured. This
// file talks to the AzDO API and has no tests, which is exactly how a version that
// decided "parked" from the approval record ALONE — and then asserted "NOT still
// building" — survived long enough to describe a live Production deploy that way.
const { classifyTimeline, cancelDecision, isQueuedNotStarted, QUEUED_LABEL, prodLagVerdict, rewrittenTwin } = require('./lib/build-state.cjs');

/** Run git from the repo root. Throws (never fabricates) when git cannot be found. */
function git(args, opts = {}) {
  return gitOut(args, { cwd: PROJECT_ROOT, ...opts });
}

function loadEnv() {
  if (!fs.existsSync(ENV_FILE)) return;
  const lines = fs.readFileSync(ENV_FILE, 'utf8').replace(/\r/g, '').split('\n');
  for (const line of lines) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].trim();
    }
  }
}
loadEnv();

// ---------------------------------------------------------------------------
// 2. Configuration
// ---------------------------------------------------------------------------
const PAT     = process.env['AZURE_DEVOPS_PAT'] || '';
const ORG     = process.env['ADO_ORG']     || cfg('org', '');
const PROJECT = process.env['ADO_PROJECT'] || cfg('project', '');
if (!ORG || !PROJECT) {
  const cmd0 = (process.argv[2] || '').toLowerCase();
  if (!SELF_TEST_RUN && !['', 'help', '--help', '-h', 'version', '--version'].includes(cmd0)) {
    console.error(JSON.stringify({
      error: 'No Azure DevOps organization/project configured.',
      hint:  `Create ${CONFIG_FILE} with {"org": "<organization>", "project": "<project>"}, ` +
             'or set ADO_ORG and ADO_PROJECT in the root .env.',
    }));
    process.exit(1);
  }
}

function assertPAT() {
  if (!PAT || PAT === 'your-azure-devops-pat-here') {
    console.error(JSON.stringify({
      error: 'AZURE_DEVOPS_PAT is not set in .env',
      hint:  'Add AZURE_DEVOPS_PAT=<your-pat> to the root .env file. ' +
             `Generate a PAT at https://dev.azure.com/${ORG || '<organization>'}/_usersSettings/tokens ` +
             'with scopes: Work Items (Read & Write), Code (Read), Identity (Read), Project and Team (Read), Build (Read).'
    }));
    process.exit(1);
  }
}

const AUTH_HEADER = 'Basic ' + Buffer.from(':' + PAT).toString('base64');
const BASE_URL    = `https://dev.azure.com/${ORG}`;

// ---------------------------------------------------------------------------
// 3. HTTP helper
// ---------------------------------------------------------------------------
// transport errors worth retrying. A GET is read-only, so repeating it is safe; a write is
// never retried, because a POST or PATCH that reached the server before the connection dropped
// would post the comment or change the work item a second time.
const RETRYABLE_NET_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH']);
function netErrorCodes(e) {
  const inner = e && Array.isArray(e.errors) ? e.errors : [];
  return [e && e.code, ...inner.map((x) => x && x.code)].filter(Boolean);
}
function isRetryableNetError(e) {
  if (!e || e.status) return false; // an HTTP answer is not a network error
  return netErrorCodes(e).some((c) => RETRYABLE_NET_CODES.has(c));
}
/** The error's name plus every network code in it, so an AggregateError says what failed. */
function describeError(e) {
  const codes = [...new Set(netErrorCodes(e))];
  const base = String((e && e.message) || (e && e.name) || e);
  return codes.length ? `${base} (${codes.join(', ')})` : base;
}

async function request(method, rawUrl, body) {
  const tries = method === 'GET' ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      return await requestOnce(method, rawUrl, body);
    } catch (e) {
      if (attempt >= tries || !isRetryableNetError(e)) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}

function requestOnce(method, rawUrl, body) {
  return new Promise((resolve, reject) => {
    const parsed = new url.URL(rawUrl);
    const isHttps = parsed.protocol === 'https:';
    const options = {
      hostname: parsed.hostname,
      port:     parsed.port || (isHttps ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method,
      headers: {
        'Authorization': AUTH_HEADER,
        'Content-Type':  'application/json',
        'Accept':        'application/json',
      },
    };
    if (body) {
      const bodyStr = JSON.stringify(body);
      options.headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }
    const transport = isHttps ? https : http;
    const req = transport.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = { raw: data }; }
        if (res.statusCode >= 400) {
          reject({ status: res.statusCode, body: parsed });
        } else {
          resolve(parsed);
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function get(endpoint, base)  { return request('GET',   (base || BASE_URL) + endpoint); }
function post(endpoint, body, base) { return request('POST',  (base || BASE_URL) + endpoint, body); }
function patch(endpoint, body, base){ return request('PATCH', (base || BASE_URL) + endpoint, body); }

/**
 * Byte-safe GET straight to a file, following redirects.
 *
 * WHY `request()` ABOVE COULD NOT BE REUSED. It accumulates the response into a
 * STRING and JSON-parses it. That is right for the REST API and silently WRONG
 * for a binary payload: a zip round-tripped through utf8 decoding is not the zip
 * that was sent, and it fails at unzip time rather than here. This writes the
 * chunks as Buffers instead.
 *
 * WHY AUTHORIZATION IS DROPPED ON A CROSS-HOST REDIRECT. An artifact
 * `downloadUrl` on dev.azure.com answers 302 to Azure Blob storage, and that
 * URL carries its OWN SAS token. Forwarding our PAT to a different host would
 * hand a credential to somewhere that neither needs it (the SAS already
 * authorises the read) nor should ever see it. So the header goes out only while
 * the hop is still on the host we started from.
 *
 * The cap is checked TWICE on purpose: against `Content-Length` before opening
 * the file, and again against bytes actually received. A response that omits or
 * understates that header would otherwise walk straight past the first check.
 */
function downloadToFile(rawUrl, destPath, opts) {
  const o          = opts || {};
  const maxBytes   = o.maxBytes || 0;
  const depth      = o.depth || 0;
  const originHost = o.originHost || new url.URL(rawUrl).hostname;

  return new Promise((resolve, reject) => {
    if (depth > 5) { reject(new Error('too many redirects (>5) fetching the artifact')); return; }

    const parsed  = new url.URL(rawUrl);
    const isHttps = parsed.protocol === 'https:';
    const headers = { 'Accept': '*/*' };
    if (parsed.hostname === originHost) headers['Authorization'] = AUTH_HEADER;

    const transport = isHttps ? https : http;
    const req = transport.request({
      hostname: parsed.hostname,
      port:     parsed.port || (isHttps ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method:   'GET',
      headers,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();   // drain, or the socket stays open
        const next = new url.URL(res.headers.location, rawUrl).toString();
        downloadToFile(next, destPath, { maxBytes, originHost, depth: depth + 1 }).then(resolve, reject);
        return;
      }
      if (res.statusCode >= 400) {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => reject({ status: res.statusCode, body: { raw: body.slice(0, 500) } }));
        return;
      }
      const declared = Number(res.headers['content-length'] || 0);
      if (maxBytes && declared > maxBytes) {
        res.resume();
        reject(new Error(`artifact is ${declared} bytes, over the ${maxBytes}-byte cap — raise --max-mb to allow it`));
        return;
      }

      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const file = fs.createWriteStream(destPath);
      let written = 0;
      let aborted = false;

      res.on('data', (chunk) => {
        if (aborted) return;
        written += chunk.length;
        if (maxBytes && written > maxBytes) {
          aborted = true;
          res.destroy();
          file.end(() => {
            fs.rmSync(destPath, { force: true });   // never leave a truncated zip behind
            reject(new Error(`download passed the ${maxBytes}-byte cap mid-stream — raise --max-mb to allow it`));
          });
          return;
        }
        file.write(chunk);
      });
      res.on('end',   () => { if (!aborted) file.end(() => resolve({ path: destPath, bytes: written })); });
      res.on('error', reject);
      file.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 4. PATCH content-type override for WI update (needs application/json-patch+json)
// ---------------------------------------------------------------------------
function patchWI(endpoint, patchDoc) {
  return new Promise((resolve, reject) => {
    const rawUrl  = BASE_URL + endpoint;
    const parsed  = new url.URL(rawUrl);
    const bodyStr = JSON.stringify(patchDoc);
    const options = {
      hostname: parsed.hostname,
      port:     parsed.port || 443,
      path:     parsed.pathname + parsed.search,
      method:   'PATCH',
      headers: {
        'Authorization':  AUTH_HEADER,
        'Content-Type':   'application/json-patch+json',
        'Accept':         'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = { raw: data }; }
        if (res.statusCode >= 400) {
          reject({ status: res.statusCode, body: parsed });
        } else {
          resolve(parsed);
        }
      });
    });
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

// POST for WI create (needs application/json-patch+json)
function postWI(endpoint, patchDoc) {
  return new Promise((resolve, reject) => {
    const rawUrl  = BASE_URL + endpoint;
    const parsed  = new url.URL(rawUrl);
    const bodyStr = JSON.stringify(patchDoc);
    const options = {
      hostname: parsed.hostname,
      port:     parsed.port || 443,
      path:     parsed.pathname + parsed.search,
      method:   'POST',
      headers: {
        'Authorization':  AUTH_HEADER,
        'Content-Type':   'application/json-patch+json',
        'Accept':         'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = { raw: data }; }
        if (res.statusCode >= 400) {
          reject({ status: res.statusCode, body: parsed });
        } else {
          resolve(parsed);
        }
      });
    });
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 5. Field helpers
// ---------------------------------------------------------------------------
function pickWI(wi) {
  const f = wi.fields || {};
  return {
    id:          wi.id,
    type:        f['System.WorkItemType'],
    title:       f['System.Title'],
    state:       f['System.State'],
    assignedTo:  f['System.AssignedTo']?.displayName || null,
    areaPath:    f['System.AreaPath'],
    iterPath:    f['System.IterationPath'],
    priority:    f['Microsoft.VSTS.Common.Priority'],
    tags:        f['System.Tags'],
    description: f['System.Description'],
    createdBy:   f['System.CreatedBy']?.displayName,
    createdDate: f['System.CreatedDate'],
    changedDate: f['System.ChangedDate'],
    url:         wi._links?.html?.href || wi.url,
  };
}

// ---------------------------------------------------------------------------
// 6. Commands
// ---------------------------------------------------------------------------

async function cmdMe() {
  // connectionData is preview-only: it rejects a bare `7.1` with a 400 ("under
  // preview ... the -preview flag must be supplied"). Every other endpoint this
  // script calls is GA at 7.1, so the suffix belongs here and nowhere else.
  const data = await get(`/_apis/connectionData?api-version=7.1-preview`);
  const auth = data.authenticatedUser;
  // the account (its sign-in address) too, so a commit can carry the token's own identity.
  const account = auth.properties && auth.properties.Account ? auth.properties.Account.$value : null;
  out({ id: auth.id, displayName: auth.providerDisplayName, account, subjectDescriptor: auth.subjectDescriptor });
}

async function cmdQuery(wiql) {
  if (!wiql) { wiql = `SELECT [System.Id], [System.Title], [System.State] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' AND [System.State] NOT IN ('Done','Closed','Removed') ORDER BY [System.ChangedDate] DESC`; }
  const res = await post(`/${PROJECT}/_apis/wit/wiql?api-version=7.1`, { query: wiql });
  const ids = (res.workItems || []).map(w => w.id);
  if (ids.length === 0) { out([]); return; }
  // Batch fetch fields
  const batch = await post(`/_apis/wit/workitemsbatch?api-version=7.1`, {
    ids: ids.slice(0, 200),
    fields: ['System.Id','System.WorkItemType','System.Title','System.State','System.AssignedTo','System.IterationPath','System.Tags'],
  });
  out((batch.value || []).map(pickWI));
}

async function cmdList(stateFilter) {
  let condition = `[System.TeamProject] = '${PROJECT}' AND [System.State] NOT IN ('Done','Closed','Removed')`;
  if (stateFilter) condition += ` AND [System.State] = '${stateFilter}'`;
  const wiql = `SELECT [System.Id],[System.Title],[System.State],[System.WorkItemType],[System.AssignedTo],[System.IterationPath] FROM WorkItems WHERE ${condition} ORDER BY [System.ChangedDate] DESC`;
  await cmdQuery(wiql);
}

/**
 * A work item's relations as { kind, target }. get asks for them ($expand=all) and
 * pickWI drops them, so a link made by link-pr, link-commit or parent could not be read
 * back. Kinds: pullRequest and commit (target: PR id, commit sha), parent, child, related
 * (target: work item id), attachment (target: file name), other (target: the raw url).
 * Only get adds this; list and query output stay as they were.
 */
function linksOf(wi) {
  const last = (u) => decodeURIComponent(String(u || '').split('/').pop() || '').split('/').pop();
  return (wi.relations || []).map((r) => {
    const url = r.url || '';
    if (/^vstfs:\/\/\/Git\/PullRequestId\//i.test(url)) return { kind: 'pullRequest', target: Number(last(url)) };
    if (/^vstfs:\/\/\/Git\/Commit\//i.test(url)) return { kind: 'commit', target: last(url) };
    if (r.rel === 'System.LinkTypes.Hierarchy-Reverse') return { kind: 'parent', target: Number(last(url)) };
    if (r.rel === 'System.LinkTypes.Hierarchy-Forward') return { kind: 'child', target: Number(last(url)) };
    if (r.rel === 'System.LinkTypes.Related') return { kind: 'related', target: Number(last(url)) };
    if (r.rel === 'AttachedFile') return { kind: 'attachment', target: (r.attributes && r.attributes.name) || url };
    return { kind: 'other', rel: r.rel, target: url };
  });
}

async function cmdGet(id) {
  if (!id) { err('Usage: ado.js get <id>'); return; }
  const wi = await get(`/${PROJECT}/_apis/wit/workitems/${id}?$expand=all&api-version=7.1`);
  out({ ...pickWI(wi), links: linksOf(wi) });
}

async function cmdCreate(type, title, description) {
  if (!type || !title) { err('Usage: ado.js create <type> <title> [description]'); return; }
  // a type this project's process lacks (Bug, User Story, PBI in Basic) is created as the
  // process's own equivalent, so it is not a 400; a Bug becomes an Issue tagged `bug`.
  const resolved = (await processProfile()).resolveType(type);
  if (resolved.error) { err(resolved.error); return; }
  const doc = [
    { op: 'add', path: '/fields/System.Title', value: title },
  ];
  if (description) doc.push({ op: 'add', path: '/fields/System.Description', value: description });
  if (resolved.tag) doc.push({ op: 'add', path: '/fields/System.Tags', value: resolved.tag });
  const wi = await postWI(`/${PROJECT}/_apis/wit/workitems/$${encodeURIComponent(resolved.type)}?api-version=7.1`, doc);
  const created = pickWI(wi);
  if (resolved.mapped) created.typeNote = `Asked for '${type}'; this project's process has none, so it was created as ${resolved.type}${resolved.tag ? ` tagged ${resolved.tag}` : ''}.`;
  // a LONG description can arrive here empty and the create still reports success --
  // observed on a real item, where ~3,440 characters produced a payload with no `description` key at
  // all and `ado.js get` agreed. This is the ONLY permitted AzDO interface (CLAUDE.md, no
  // fallback), so nothing else would ever notice; an agent that trusts the create response files
  // a work item whose whole evidence section is gone. The POST response already carries the
  // stored fields, so this costs no extra request.
  //
  // WARN, never fail: the item EXISTS server-side by this point, and `err()` exits 1 -- reporting
  // a successful create as an error would strand a real work item behind a failure. Same reasoning
  // CLAUDE.md gives for the backtick gate: a bad validation in the mandated single interface
  // breaks every agent's every call.
  //
  // Carried IN the payload as well as on stderr, deliberately: CLAUDE.md records that stderr is
  // printed BEFORE the success JSON and so "nothing draws the eye". An absent key is even easier
  // to miss than a wrong one, which is exactly how that case got past a read of this output.
  if (description && !created.description) {
    created.descriptionWarning =
      `SENT a ${description.length}-character description and the created item has NONE. `
      + `Re-send it with: ado.js update ${created.id} description "<text>" -- then read it back `
      + `and match a phrase from the END of the body, since a truncation would pass a mere `
      + `existence check.`;
    console.error(created.descriptionWarning);
  }
  out(created);
}

async function cmdUpdate(id, field, value) {
  if (!id || !field || value === undefined) { err('Usage: ado.js update <id> <field> <value>'); return; }
  // Support short aliases
  const FIELD_MAP = {
    title:       'System.Title',
    state:       'System.State',
    assignedto:  'System.AssignedTo',
    description: 'System.Description',
    priority:    'Microsoft.VSTS.Common.Priority',
    tags:        'System.Tags',
    iterpath:    'System.IterationPath',
    areapath:    'System.AreaPath',
  };
  const fieldPath = FIELD_MAP[field.toLowerCase()] || field;
  const doc = [{ op: 'add', path: `/fields/${fieldPath}`, value }];
  const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, doc);
  out(pickWI(wi));
}

/**
 * Removes one tag from a work item. `update <id> tags ...` sends an add, and Azure DevOps merges
 * tags on an add, so a tag could be put on but never taken off (keep-open stayed on items after
 * their last slice). Reads the tags, drops the one named (any case) and replaces the field with
 * the rest, with a rev check so a concurrent edit is not lost. A tag the item does not carry is
 * reported, not an error.
 */
async function cmdUntag(id, tag) {
  if (!id || !tag) { err('Usage: ado.js untag <id> <tag>'); return; }
  const { tagsWithout } = require('./lib/tags.cjs');
  const wi = await get(`/${PROJECT}/_apis/wit/workitems/${id}?fields=System.Tags&api-version=7.1`);
  const { removed, remaining } = tagsWithout(wi.fields?.['System.Tags'], tag);
  if (!removed) { out({ id: wi.id, removed: false, reason: `not tagged ${tag}`, tags: wi.fields?.['System.Tags'] || '' }); return; }
  const doc = [
    { op: 'test', path: '/rev', value: wi.rev },
    remaining ? { op: 'replace', path: '/fields/System.Tags', value: remaining } : { op: 'remove', path: '/fields/System.Tags' },
  ];
  const after = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, doc);
  out({ id: after.id, removed: true, tags: after.fields?.['System.Tags'] || '' });
}

/**
 * Moves a work item to a state. PODGovernance #8590: a move to Done, Closed or Removed also takes
 * off keep-open and impl-pending, which only mean something while the item is open (13 Done items
 * still carried keep-open on 2026-12-21). One patch with a rev check, so a concurrent tag edit is
 * not lost.
 */
async function cmdState(id, newState) {
  if (!id || !newState) { err('Usage: ado.js state <id> <newState>'); return; }
  const doc = [{ op: 'add', path: '/fields/System.State', value: newState }];
  let dropped = [];
  if (['done', 'closed', 'removed'].includes(String(newState).trim().toLowerCase())) {
    const { openOnlyTags } = require('./lib/deploy-report.cjs');
    const cur = await get(`/${PROJECT}/_apis/wit/workitems/${id}?fields=System.Tags&api-version=7.1`);
    dropped = openOnlyTags(cur.fields?.['System.Tags']);
    if (dropped.length) {
      const remaining = tagsLeft(cur.fields?.['System.Tags'], dropped);
      doc.unshift({ op: 'test', path: '/rev', value: cur.rev });
      doc.push(remaining ? { op: 'replace', path: '/fields/System.Tags', value: remaining } : { op: 'remove', path: '/fields/System.Tags' });
    }
  }
  const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, doc);
  out({ id: wi.id, state: wi.fields['System.State'], title: wi.fields['System.Title'], ...(dropped.length ? { tagsRemoved: dropped } : {}) });
}

/** The tag string with every tag in `drop` taken off (any case); '' when none is left. */
function tagsLeft(value, drop) {
  const { tagsWithout } = require('./lib/tags.cjs');
  return drop.reduce((rest, t) => tagsWithout(rest, t).remaining, String(value || ''));
}

async function cmdAssign(id, assignee) {
  if (!id || !assignee) { err('Usage: ado.js assign <id> <email-or-display-name|me|none>'); return; }
  // `me` / `@me` resolve to the PAT's own identity. The workflow rule requires
  // self-assignment before starting an item, and guessing that string wrong is a
  // 400 ("unknown identity") — this removes the guess.
  if (assignee === 'me' || assignee === '@me') {
    const data = await get(`/_apis/connectionData?api-version=7.1-preview`);
    assignee = data.authenticatedUser.providerDisplayName;
  }
  // `none` CLEARS the assignee. Until this existed the tool could take ownership
  // and never release it, and that is not cosmetic: CLAUDE.md's concurrency rule says an
  // assignee is a signal EVEN WHEN THE STATE SAYS NEW — a named owner there "routinely
  // means work already in flight" — and `dupe-check` reports such items as HELD and tells
  // you not to pick them up. So an item claimed and then abandoned was indistinguishable
  // from one somebody is actively working, with no way out through the only permitted
  // interface (an `mcp_ado_*` tool is forbidden, no fallback). Found on an item which was
  // claimed, implemented, reverted, and then stuck reading New with an owner.
  //
  // `remove` is how AzDO clears a field; `add` with an empty value is a 400, which is why
  // the empty-string guard above cannot simply be relaxed.
  const doc = assignee === 'none'
    ? [{ op: 'remove', path: '/fields/System.AssignedTo' }]
    // AzDO accepts display name string or email for AssignedTo
    : [{ op: 'add', path: '/fields/System.AssignedTo', value: assignee }];
  const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, doc);
  out({ id: wi.id, assignedTo: wi.fields['System.AssignedTo']?.displayName, state: wi.fields['System.State'] });
}

async function cmdComment(id, text) {
  if (!id || !text) { err('Usage: ado.js comment <id> <text>'); return; }
  const res = await post(`/${PROJECT}/_apis/wit/workItems/${id}/comments?api-version=7.1-preview.3`, { text });
  out({ id: res.id, workItemId: res.workItemId, text: res.text, createdDate: res.createdDate });
}

/**
 * READ a work-item comment thread. This file could add a comment and not read one,
 * while CLAUDE.md and `.aiderules` both cite a work item's comment thread as the evidence a
 * reader should consult — and this file is the ONLY permitted AzDO interface, so the gap
 * left a session either guessing or reaching for a forbidden `mcp_ado_*` tool.
 *
 * It matters most for the OWNER DECISION items: a decision is recorded as a reply far more
 * often than as a description edit, so without this a session cannot tell a decided item
 * from an undecided one — which is how a resolved item stays parked, or a held one gets
 * picked up. That is not hypothetical: it blocked an item, which is why this exists.
 *
 * Oldest-first, because a thread is an argument and reading it backwards inverts it.
 */
async function cmdComments(id, limitArg) {
  if (!id) { err('Usage: ado.js comments <id> [limit]'); return; }
  const limit = Number(limitArg) > 0 ? Number(limitArg) : 50;
  // `$top` returns the NEWEST n, so ask for them and re-sort ascending below — taking the
  // oldest n would hide the very replies (the recent decision) this command exists to find.
  const res = await get(
    `/${PROJECT}/_apis/wit/workItems/${id}/comments?$top=${limit}&api-version=7.1-preview.3`,
  );
  const comments = (res.comments ?? [])
    .map((c) => ({
      id:          c.id,
      createdBy:   c.createdBy?.displayName ?? null,
      createdDate: c.createdDate ?? null,
      // `text` is HTML from the AzDO web UI — unescape the entities a plain reader trips on
      // and drop the tags, or every quoted `<` in a thread arrives as `&lt;`.
      text: String(c.text ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        // NUMERIC entities too, and they are not academic: this file's own `claim` writes a
        // 🔒 into its lease comment, which comes back as `&#128274;`. Reading a thread and
        // being handed entity codes is barely better than not reading it. `codePointAt`
        // handling (not `fromCharCode`) because an emoji is above the BMP.
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')   // LAST: or `&amp;lt;` would decode twice into a bare `<`
        .trim(),
    }))
    .sort((a, b) => String(a.createdDate).localeCompare(String(b.createdDate)));
  // `totalCount` is the thread's real length; `count` is how many this page returned. An
  // item with no comments returns an empty list, not an error — absence is a valid answer.
  out({ workItemId: Number(id), totalCount: res.totalCount ?? comments.length, returned: comments.length, comments });
}

// ---------------------------------------------------------------------------
// 5a2. Nightly watcher
// ---------------------------------------------------------------------------
// WHY THIS LIVES HERE AND NOT IN THE PIPELINE YAML: the whole value of this
// watcher is IDEMPOTENCE, and that is real logic — query, branch, create-then-tag
// — not something to hand-roll in an inline PowerShell step where it cannot be
// read or tested. A watcher that files a FRESH bug every night for the same break
// is worse than no watcher at all, because people learn to ignore it; that is the
// constraint the nightly-watcher design note calls the non-obvious part.
//
// The invariant: AT MOST ONE open Bug tagged `nightly-red` at any time.
//   nightly-alert — failure: comment on the open bug, or create+tag one if none.
//   nightly-ok    — recovery: comment and CLOSE it, so the next failure opens a
//                   fresh thread instead of reviving a stale one.
//
// AUTH NOTE: in the pipeline this runs with AZURE_DEVOPS_PAT set to
// $(System.AccessToken) — the built-in job token — so no new secret has to be
// minted, stored or rotated. It does require the Build Service identity to hold
// Work Items (write). If that permission is missing this exits non-zero, and the
// pipeline step is deliberately continueOnError so a watcher problem can never
// mask (or manufacture) a build failure.

const NIGHTLY_TAG = 'nightly-red';
// the one open Bug for a failed non-scheduled pipeline run on main.
const PIPELINE_TAG = 'pipeline-red';

/**
 * the tags for an alert item. Where the process has no Bug (Basic), the item is the
 * requirement type, so `bug` is added to say what it is (work-items.md).
 */
async function defectTags(tag) {
  const d = (await processProfile()).defect;
  return d.tag ? `${tag}; ${d.tag}` : tag;
}

/** The single open `nightly-red` Bug, or null. Newest wins if several ever exist. */
async function findOpenNightlyBug() {
  return findOpenTaggedBug(NIGHTLY_TAG);
}

/** the newest open Bug carrying `tag`, or null — shared by nightly-alert and pipeline-alert. */
async function findOpenTaggedBug(tag) {
  // the defect type and closed states are the project's own (an Issue in Basic).
  const p = await processProfile();
  const closed = [...new Set(['Done', 'Closed', 'Removed', ...p.closedStates])].map((s) => `'${s}'`).join(',');
  const wiql =
    `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' ` +
    `AND [System.WorkItemType] = '${p.defect.type}' AND [System.Tags] CONTAINS '${tag}' ` +
    `AND [System.State] NOT IN (${closed}) ORDER BY [System.Id] DESC`;
  const res = await post(`/${PROJECT}/_apis/wit/wiql?api-version=7.1`, { query: wiql });
  const ids = (res.workItems || []).map(w => w.id);
  return ids.length ? ids[0] : null;
}

/**
 * how many TESTS failed in a build — the precise nightly signal.
 *
 * The watcher used to read only the stage RESULT, treating Failed/Canceled as red.
 * An earlier failure showed why that is not enough: Playwright's exit code was masked by a
 * trailing Write-Host, so a run with 23 genuinely failed tests landed on
 * succeededWithIssues and reached nobody.
 *
 * Promoting succeededWithIssues to red is the obvious fix and the WRONG one —
 * measured across recent builds, the E2E stage lands there routinely (3 of 5
 * sampled), so it would file a bug most nights and the watcher would be tuned out.
 * That is precisely the fatigue the nightly watcher was designed to avoid. The failed-test COUNT
 * is immune to that: it does not move for a deprecation warning.
 *
 * FAIL-SAFE BY DESIGN. The watcher runs as $(System.AccessToken), whose Test
 * Management read access is not guaranteed. On any non-200 this reports
 * `readable: false` and exits 0, so the caller falls back to the stage-result rule
 * it already had. A watcher that crashes because it cannot read one API is worse
 * than one that reports slightly less.
 */
/**
 * outcome buckets that mean "this test never actually ran".
 *
 * Playwright reports tests it abandoned at `globalTimeout` as skipped, which the
 * JUnit publisher records as NotExecuted; Aborted/Blocked cover a run killed by the
 * agent or blocked by a failed dependency. All three are "no evidence", not "fine".
 *
 * Deliberately NOT collapsed with Passed: a test that did not run is not a test that
 * succeeded, and conflating them is exactly how 27% of the E2E suite went unmeasured
 * for weeks.
 */
const ABANDONED_OUTCOMES = ['NotExecuted', 'Aborted', 'Blocked'];

/** Most failing test names to list. A wall of 200 names helps nobody triage. */
const FAILED_NAME_CAP = 40;

/**
 * the NAMES of the failing tests, not just how many.
 *
 * `ResultSummaryByBuild` returns counts only, so triaging a red nightly meant
 * opening the AzDO UI — which an agent cannot do. Every nightly investigation
 * therefore stopped at "7 failed" and handed a human the link.
 *
 * STRICTLY ADDITIVE, and that constraint shapes the whole function. The caller in
 * azure-pipelines.yml gates on `failed -eq 0`, and the watcher relies on this
 * command exiting 0 whatever happens (see FAIL-SAFE above). So this resolves names
 * on a BEST-EFFORT basis: any failure here returns null and the summary is still
 * reported in full. Making the counts depend on a second, more privileged API would
 * trade a working guard for a nicer message.
 *
 * Two calls: list the test runs attached to the build, then pull the Failed results
 * from each. `buildUri` is the vstfs form the Test API keys on — the plain buildId
 * is not accepted here.
 */
async function failedTestNames(buildId) {
  try {
    const uri  = encodeURIComponent(`vstfs:///Build/Build/${buildId}`);
    const runs = await get(`/${PROJECT}/_apis/test/runs?buildUri=${uri}&api-version=7.1`);
    const list = (runs && runs.value) || [];
    if (list.length === 0) return null;

    const names = [];
    let truncated = false;
    for (const run of list) {
      if (names.length >= FAILED_NAME_CAP) { truncated = true; break; }
      const res = await get(
        `/${PROJECT}/_apis/test/Runs/${run.id}/results?outcomes=Failed&$top=${FAILED_NAME_CAP}&api-version=7.1`,
      );
      for (const t of (res && res.value) || []) {
        if (names.length >= FAILED_NAME_CAP) { truncated = true; break; }
        // automatedTestName is the fully-qualified spec path Playwright publishes;
        // testCaseTitle is the readable one. Keep both — the first is what you grep
        // for in the repo, the second is what you recognise.
        names.push({
          title: t.testCaseTitle || t.automatedTestName || '(unnamed)',
          test:  t.automatedTestName || null,
          run:   run.name || String(run.id),
        });
      }
    }
    return { names, truncated };
  } catch {
    // Best-effort by design: the summary above is the contract, this is a courtesy.
    return null;
  }
}

/**
 * the test-outcome computation, extracted so `nightly-ok` asks the SAME
 * question `build-testfailures` answers rather than re-deriving it.
 *
 * Re-implementing the counts in the second caller is the "a checker that shares the
 * doer's blind spot" shape — two copies would agree right up until one is fixed.
 * Returns the object; printing stays with the command.
 */
async function testSummaryOf(buildId) {
  try {
    const r = await get(
      `/${PROJECT}/_apis/test/ResultSummaryByBuild?buildId=${buildId}&api-version=7.1-preview.1`,
    );
    const byOutcome = (r && r.aggregatedResultsAnalysis && r.aggregatedResultsAnalysis.resultsByOutcome) || {};
    const total = (r && r.aggregatedResultsAnalysis && r.aggregatedResultsAnalysis.totalTests) || 0;
    const failed = (byOutcome.Failed && byOutcome.Failed.count) || 0;
    const outcomes = {};
    for (const [name, v] of Object.entries(byOutcome)) {
      const n = (v && v.count) || 0;
      if (n > 0) outcomes[name] = n;
    }
    const abandoned = ABANDONED_OUTCOMES.reduce((sum, k) => sum + (outcomes[k] || 0), 0);
    const unclassified = Object.entries(outcomes)
      .filter(([k]) => k !== 'Passed' && k !== 'Failed' && !ABANDONED_OUTCOMES.includes(k))
      .reduce((sum, [, n]) => sum + n, 0);
    return { readable: true, totalTests: total, failed, abandoned, unclassified, outcomes };
  } catch (e) {
    const status = e && e.status ? e.status : null;
    const reason = status === 403 || status === 401
      ? `HTTP ${status} — this identity cannot read test results (grant Test Management read, or leave the stage-result fallback in place)`
      : `HTTP ${status ?? '?'} — ${e && e.message ? e.message : JSON.stringify(e && e.body ? e.body : e).slice(0, 200)}`;
    return { readable: false, status, reason };
  }
}

async function cmdBuildTestFailures(buildId) {
  if (!buildId) { err('Usage: ado.js build-testfailures <buildId>'); return; }
  try {
    // the counts come from testSummaryOf, which `nightly-ok` also calls, so
    // the two cannot answer the same question differently. Previously this block
    // computed them inline and the second caller would have had its own copy —
    // which agree right up until one is fixed.
    //
    // report the FULL outcome breakdown, not just Failed. `failed` alone
    // cannot distinguish a suite that ran to completion from one that abandoned a
    // quarter of itself at its globalTimeout — and the pipeline treats a failed
    // count of zero as part of its proof of green, so a truncated run whose executed
    // subset happened to pass would CLOSE the nightly-red bug. That is the same
    // false-green class two earlier fixes each closed one hole in.
    //
    // `outcomes` is the raw non-zero map, deliberately unfiltered: the bucket names
    // are the API's, not ours, and a future outcome we have not enumerated must show
    // up here rather than be silently dropped — see the "a guard that ENUMERATES a
    // set rots when the set GROWS" rule.
    const s = await testSummaryOf(buildId);
    if (!s.readable) { out({ buildId: Number(buildId), readable: false, status: s.status, reason: s.reason }); return; }
    // `unclassified` is anything neither passed, failed nor abandoned — computed in
    // testSummaryOf and surfaced here so an outcome we have not classified is VISIBLE
    // rather than quietly counting as fine.
    const { totalTests: total, failed, abandoned, unclassified, outcomes } = s;

    // only ask for names when there is something to name. Skipping the two
    // extra API calls on a green build keeps the watcher's hot path exactly as fast
    // as it was, and a green build has no names to report anyway.
    const failedNames = failed > 0 ? await failedTestNames(buildId) : null;

    out({
      buildId:  Number(buildId),
      readable: true,
      totalTests: total,
      failed,
      abandoned,
      unclassified,
      executed: Math.max(0, total - abandoned),
      outcomes,
      // null when there was nothing to look up OR the lookup failed — the two are
      // distinguished by `failed` above, which is the field callers gate on. Never
      // let this absence read as "no failures".
      failedTests: failedNames ? failedNames.names : null,
      failedTestsTruncated: failedNames ? failedNames.truncated : false,
      // WHAT THESE COUNTS ACTUALLY COVER, in the payload rather than in a rule
      // file, because the rule files said "which tests failed" for months and that is
      // exactly the sentence that rots. The pipeline has exactly ONE PublishTestResults
      // task (templates/steps/playwright-publish.yml), so the Tests tab — and therefore
      // every number above — sees PLAYWRIGHT ONLY. The jest and vitest suites run in the
      // CI stage and publish nothing: measured on build 2265, 92 here against ~18,300
      // actually executed.
      //
      // ⚠ THE WORST CASE IS THE COMMON ONE. When an api or web unit test fails, CI fails
      // and the smoke/E2E stages — which are DOWNSTREAM of it — never run, so nothing is
      // published at all and this reports `totalTests: 0, failed: 0` for a RED build.
      // A clean test report here is not evidence of passing tests. One investigation
      // already reasoned from a 0 here as though it meant no tests executed.
      // Use `build-step-log <id> "Run API tests"` / `"Run Web tests"` for the unit suites.
      scope: 'PUBLISHED results only — Playwright smoke/E2E. jest + vitest unit suites are NOT published; a red unit suite reports 0 here. Use build-step-log.',
    });
  } catch (e) {
    // Deliberately exit 0 — see FAIL-SAFE above. `request` rejects with
    // { status, body }, NOT an Error, so read the status rather than e.message —
    // otherwise the one line that explains a permissions failure says
    // "[object Object]" and the next person has to re-derive it.
    const status = e && e.status ? e.status : null;
    const reason = status === 403 || status === 401
      ? `HTTP ${status} — this identity cannot read test results (grant Test Management read, or leave the stage-result fallback in place)`
      : `HTTP ${status ?? '?'} — ${e && e.message ? e.message : JSON.stringify(e && e.body ? e.body : e).slice(0, 200)}`;
    out({ buildId: Number(buildId), readable: false, status, reason });
  }
}

async function cmdNightlyAlert(buildId, stage) {
  if (!buildId) { err('Usage: ado.js nightly-alert <buildId> [failedStage]'); return; }
  // Name the FAILING STAGE, not just "the nightly is red". Telling a DB-refresh
  // re-seed failure apart from a genuine E2E failure otherwise costs a
  // build-errors call plus a log fetch per build — which is exactly why three
  // nights of breakage went unread.
  const what = stage ? `\n\nFailed stage/task: **${stage}**` : '';
  const link = `https://dev.azure.com/${ORG}/${PROJECT}/_build/results?buildId=${buildId}`;
  const existing = await findOpenNightlyBug();

  if (existing) {
    await post(`/${PROJECT}/_apis/wit/workItems/${existing}/comments?api-version=7.1-preview.3`, {
      text: `Nightly run **${buildId}** also failed.${what}\n\n${link}\n\n` +
            `(Appended rather than filed anew — one open bug per outage by design.)`,
    });
    out({ action: 'commented', workItemId: existing, buildId, stage: stage ?? null });
    return;
  }

  const doc = [
    { op: 'add', path: '/fields/System.Title',
      value: `Nightly pipeline is RED (first seen build ${buildId})` },
    { op: 'add', path: '/fields/System.Tags', value: await defectTags(NIGHTLY_TAG) },
    // PRIORITY 1, so the next agent picks it up before anything else.
    { op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: 1 },
    { op: 'add', path: '/fields/System.Description',
      value: `The scheduled nightly run failed and nothing else reports it.${what}\n\n${link}\n\n` +
             `This bug is maintained by \`ado.js nightly-alert\`: subsequent failures are appended ` +
             `as comments rather than filed as new bugs, and it is closed automatically on the ` +
             `first green nightly. Do not close it by hand while the nightly is still failing.` },
  ];
  const wi = await postWI(`/${PROJECT}/_apis/wit/workitems/$${encodeURIComponent((await processProfile()).defect.type)}?api-version=7.1`, doc);
  out({ action: 'created', workItemId: wi.id, buildId, stage: stage ?? null });
}

/**
 * OWNER DIRECTIVE 2026-09-30: every failed pipeline run on `main` files a PRIORITY 1 Bug.
 *
 * Full suites no longer run on an agent's machine, so the pipeline is the only full run, and a red
 * run must reach an agent by itself rather than wait to be noticed. The `PipelineWatch` stage calls
 * this at the end of every non-PR, non-scheduled `main` run (scheduled runs have `nightly-alert`).
 *
 * The same shape as `nightly-alert`, for the same reason: AT MOST ONE open Bug tagged
 * `pipeline-red`. A further failed run is a COMMENT on it, never a new bug, because a watcher that
 * files one per build gets ignored. It is NOT closed automatically: the agent that fixes it closes
 * it once a later build is green, which is the evidence a fix worked.
 *
 * Priority 1 (the highest) is what makes the next agent take it first; the rule files say so.
 * `check-pipeline-watch.mjs` fails the commit if this stops setting it.
 */
async function cmdPipelineAlert(buildId, dryRun = false) {
  if (!buildId) { err('Usage: ado.js pipeline-alert <buildId> [--dry-run]'); return; }
  const b = await get(`/${PROJECT}/_apis/build/builds/${buildId}?api-version=7.1`);
  const eff = await buildEffectiveState(buildId);
  const { pipelineRedDecision } = require('./lib/pipeline-red.cjs');
  const decision = pipelineRedDecision({
    rawStatus: b.status, rawResult: b.result, stages: eff.unknown ? null : eff.stages,
    cancelRequested: eff.cancelRequested, // the status still reads inProgress while the watcher runs
    tags: Array.isArray(b.tags) ? b.tags : [], // a release that skipped itself says so
  });
  if (!decision.red) { out({ action: 'none', buildId, reason: decision.reason }); return; }
  // --dry-run: the decision only, and nothing written — for checking the watcher against a real build.
  if (dryRun) { out({ action: 'would-alert', buildId, reason: decision.reason, stages: decision.stages }); return; }

  const link = `https://dev.azure.com/${ORG}/${PROJECT}/_build/results?buildId=${buildId}`;
  const commit = String(b.sourceVersion || '').slice(0, 9);
  const what = `Failed stage(s): **${decision.reason}**`;
  const existing = await findOpenTaggedBug(PIPELINE_TAG);

  if (existing) {
    await post(`/${PROJECT}/_apis/wit/workItems/${existing}/comments?api-version=7.1-preview.3`, {
      text: `Pipeline run **${buildId}** on \`main\` (commit ${commit}) also failed.\n\n${what}\n\n${link}\n\n` +
            `(Appended rather than filed anew: one open pipeline-red bug at a time, by design.)`,
    });
    out({ action: 'commented', workItemId: existing, buildId, stages: decision.stages });
    return;
  }

  const doc = [
    { op: 'add', path: '/fields/System.Title',
      value: `Pipeline is RED on main (first seen build ${buildId}): ${decision.stages.map((s) => s.identifier).join(', ')}` },
    { op: 'add', path: '/fields/System.Tags', value: await defectTags(PIPELINE_TAG) },
    { op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: 1 },
    { op: 'add', path: '/fields/System.Description',
      value: `A pipeline run on main failed. Full suites run ONLY in the pipeline (owner directive ` +
             `2026-09-30), so this is the signal that main is broken.\n\n${what}\n\n` +
             `Commit: ${commit}\n\n${link}\n\n` +
             `PRIORITY 1: the next agent picks this up before any other work. Read the failing step with ` +
             `node scripts/ado.js build-errors ${buildId} and node scripts/ado.js build-step-log ${buildId} "<step>". ` +
             `Close it only when a later main build is green. Further failures are added as comments ` +
             `by ado.js pipeline-alert rather than filed as new bugs.` },
  ];
  const wi = await postWI(`/${PROJECT}/_apis/wit/workitems/$${encodeURIComponent((await processProfile()).defect.type)}?api-version=7.1`, doc);
  out({ action: 'created', workItemId: wi.id, buildId, priority: 1, stages: decision.stages });
}

/**
 * say on each work item when its change reaches Dev and
 * Production, and close it at the Dev deploy (passed the Dev deploy = done). The work item
 * Deployment panel cannot do it: it is for Classic release pipelines, and this one is YAML.
 *
 * For each environment THIS run really deployed to (the deploy JOBS, #3664; Dev also needs the
 * Smoke gate to pass), it finds the last earlier main build that deployed there, takes the commits
 * between the two, and reads the work items their SUBJECTS name in brackets (lib/deploy-report.cjs).
 * Each gets one comment, "Deployed to Dev in build N (commit sha)." (not repeated on a retry); at
 * Dev, a Committed or In Progress item moves to Done. Nothing is reopened, and the pipeline's own
 * bugs are left alone.
 *
 * NEVER FAILS: every error becomes a warning line and the exit code stays 0, so Boards trouble can
 * never change a build's result (the PipelineWatch rule, #4582). With no earlier deploy found, or
 * commits git cannot list, that environment is skipped rather than guessed. --dry-run writes nothing.
 */
/**
 * PODGovernance #8591: every item tagged keep-open, sorted into finished (Done but still tagged),
 * noSlice (no commit subject on main names it), idle (no commit or comment for N days) and active.
 * --fix takes the tag off the finished ones only; the rest are for a person to decide.
 */
async function cmdKeepOpenReview(args) {
  const lib = require('./lib/keep-open-review.cjs');
  const { subjectRefs } = require('./lib/deploy-report.cjs');
  const { tagsWithout } = require('./lib/tags.cjs');
  const fix = args.includes('--fix');
  const di = args.indexOf('--days');
  const days = di >= 0 ? Number(args[di + 1]) : 7;
  if (!Number.isFinite(days) || days <= 0) { err('Usage: ado.js keep-open-review [--days N] [--fix]'); return; }
  const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' AND [System.Tags] CONTAINS 'keep-open' ORDER BY [System.Id]`;
  const ids = ((await post(`/${PROJECT}/_apis/wit/wiql?api-version=7.1`, { query: wiql })).workItems || []).map((w) => w.id);
  const items = [];
  for (let i = 0; i < ids.length; i += 200) {
    const batch = await post(`/_apis/wit/workitemsbatch?api-version=7.1`, {
      ids: ids.slice(i, i + 200), fields: ['System.Id', 'System.Title', 'System.State', 'System.Tags', 'System.AssignedTo'],
    });
    items.push(...(batch.value || []));
  }
  let ref = 'origin/main';
  try { git(['rev-parse', '--verify', '-q', ref]); } catch { ref = 'HEAD'; }
  const commits = lib.commitDatesFromLog(git(['log', ref, '--since=365.days', '--format=%H%x1f%cI%x1f%s'], { maxBuffer: 256 * 1024 * 1024 }), subjectRefs);
  const now = new Date().toISOString();
  const report = { days, ref, total: items.length, finished: [], noSlice: [], idle: [], active: [] };
  for (const wi of items) {
    const f = wi.fields || {};
    // The keep-open tag itself, not one that only starts with it (WIQL CONTAINS matches both).
    if (!String(f['System.Tags'] || '').split(';').some((t) => t.trim().toLowerCase() === 'keep-open')) continue;
    let lastComment = null;
    try {
      const thread = await get(`/${PROJECT}/_apis/wit/workItems/${wi.id}/comments?$top=200&api-version=7.1-preview.3`);
      lastComment = lib.newest((thread.comments || []).filter((c) => !lib.isNoiseComment(c.text)).map((c) => c.createdDate));
    } catch { /* an unreadable thread counts as no comment */ }
    const row = { id: wi.id, state: f['System.State'], title: String(f['System.Title'] || '').slice(0, 120), lastCommit: commits.get(wi.id) || null, lastComment };
    const v = lib.classify(row, now, days);
    row.reason = v.reason;
    if (fix && v.kind === 'finished') {
      const cur = await get(`/${PROJECT}/_apis/wit/workitems/${wi.id}?fields=System.Tags&api-version=7.1`);
      const { removed, remaining } = tagsWithout(cur.fields?.['System.Tags'], 'keep-open');
      if (removed) {
        await patchWI(`/${PROJECT}/_apis/wit/workitems/${wi.id}?api-version=7.1`, [
          { op: 'test', path: '/rev', value: cur.rev },
          remaining ? { op: 'replace', path: '/fields/System.Tags', value: remaining } : { op: 'remove', path: '/fields/System.Tags' },
        ]);
        row.fixed = true;
      }
    }
    report[v.kind].push(row);
  }
  report.counts = { finished: report.finished.length, noSlice: report.noSlice.length, idle: report.idle.length, active: report.active.length };
  out(report);
}

async function cmdDeployReport(buildId, dryRun = false) {
  const warn = (msg) => console.log(`##vso[task.logissue type=warning]deploy-report: ${msg}`);
  if (!buildId) { err('Usage: ado.js deploy-report <buildId> [--dry-run]'); return; }
  const lib = require('./lib/deploy-report.cjs');
  const why = lib.whyFailed;
  const report = { buildId: Number(buildId), dryRun, environments: [] };
  try {
    const b = await get(`/${PROJECT}/_apis/build/builds/${buildId}?api-version=7.1`);
    const eff = await buildEffectiveState(buildId);
    for (const env of ['dev', 'prod']) {
      // a Dev deploy whose Smoke gate did not pass is reported too (worded so), never closed.
      const unverified = env === 'dev' && !lib.deployedTo(eff, env) ? lib.devDeployUnverified(eff) : null;
      if (!lib.deployedTo(eff, env) && !unverified) { report.environments.push({ env, deployed: false }); continue; }
      const entry = { env, deployed: true, items: [], ...(unverified ? { smokeGate: unverified } : {}) };
      report.environments.push(entry);
      try {
        // The last earlier main build that deployed to this environment: the start of the range.
        const q = `/${PROJECT}/_apis/build/builds?api-version=7.1&branchName=${encodeURIComponent('refs/heads/main')}` +
                  `&queryOrder=queueTimeDescending&$top=100`;
        // Scheduled runs are skipped: PipelineWatch, which runs this, does not run for them, so what
        // a scheduled run deployed has not been reported yet and must fall inside this range.
        // except the RELEASE run (tagged 'release'), which PipelineWatch does report.
        const earlier = ((await get(q)).value || []).filter((x) => x.id < Number(buildId) && x.sourceVersion
          && (x.reason !== 'schedule' || (Array.isArray(x.tags) && x.tags.includes('release'))));
        let prev = null;
        // an unverified deploy counts from the previous run that deployed Dev AT ALL, so an item
        // is told once per deploy; a verified one still counts from the previous VERIFIED deploy, so it
        // reports and closes everything an unverified run carried.
        for (const x of earlier) {
          const e = await buildEffectiveState(x.id);
          if (unverified ? e?.devDeploy?.ran === true : lib.deployedTo(e, env)) { prev = x; break; }
        }
        if (!prev) { entry.skipped = 'no earlier deploy found in the last 100 main builds'; warn(`${env}: ${entry.skipped}`); continue; }
        entry.since = { buildId: prev.id, commit: prev.sourceVersion.slice(0, 9) };
        let log;
        try {
          log = git(['log', '--format=%H%x1f%s', `${prev.sourceVersion}..${b.sourceVersion}`]);
        } catch (e) {
          entry.skipped = `git could not list ${prev.sourceVersion.slice(0, 9)}..${String(b.sourceVersion).slice(0, 9)} (${why(e)})`;
          warn(`${env}: ${entry.skipped}`);
          continue;
        }
        const items = lib.itemsFromLog(log);
        const lastSlices = lib.lastSlicesFromLog(log); // #8590: "[#id last]" takes keep-open off
        // The build ID (3324), the number everyone here uses, not its build number (2026.11.19.1247).
        const text = unverified ? lib.unverifiedDevComment(b.id, b.sourceVersion, unverified) : lib.deployComment(env, b.id, b.sourceVersion);
        for (const [id, sha] of items) {
          const row = { id, commit: sha.slice(0, 9) };
          entry.items.push(row);
          try {
            const wi = await get(`/${PROJECT}/_apis/wit/workitems/${id}?fields=System.WorkItemType,System.State,System.Tags&api-version=7.1`);
            const f = wi.fields || {};
            const act0 = lib.deployAction({ type: f['System.WorkItemType'], state: f['System.State'], tags: f['System.Tags'] }, env, { lastSlice: lastSlices.has(id) });
            // an unverified Dev deploy closes nothing, so it takes off only a finished item's stale tags.
            const act = unverified && act0.comment
              ? { ...act0, close: false, dropTags: act0.close ? [] : act0.dropTags, reason: `deployed to Dev, smoke gate ${unverified}: told, not closed` }
              : act0;
            Object.assign(row, { state: f['System.State'], ...act });
            if (dryRun || !act.comment) continue;
            // PODGovernance #10269: link the run in the item's Development section. Never stops the comment or the close.
            if (!unverified) {
              try {
                await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, lib.buildLinkPatch(b.id));
                row.linked = true;
              } catch (e) {
                if (lib.linkAlreadyThere(why(e))) row.linked = true;
                else warn(`${env}: #${id}: could not link build ${b.id}: ${why(e)}`);
              }
            }
            const thread = await get(`/${PROJECT}/_apis/wit/workItems/${id}/comments?$top=50&api-version=7.1-preview.3`);
            if (lib.alreadyReported((thread.comments || []).map((c) => c.text), env, b.id)) { row.alreadyReported = true; continue; }
            await post(`/${PROJECT}/_apis/wit/workItems/${id}/comments?api-version=7.1-preview.3`, { text });
            row.commented = true;
            // #8590: the open-only tags (keep-open, impl-pending) come off with the close, in one patch.
            const tagOps = act.dropTags.length
              ? [tagsLeft(f['System.Tags'], act.dropTags)].map((rest) => (rest ? { op: 'replace', path: '/fields/System.Tags', value: rest } : { op: 'remove', path: '/fields/System.Tags' }))
              : [];
            if (act.close) {
              const done = (await processProfile()).doneStateOf(f['System.WorkItemType']);
              await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, [{ op: 'add', path: '/fields/System.State', value: done }, ...tagOps]);
              row.closed = true;
            } else if (tagOps.length) {
              await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, tagOps);
            }
            if (tagOps.length) row.tagsRemoved = act.dropTags;
          } catch (e) {
            row.error = why(e);
            warn(`${env}: #${id}: ${row.error}`);
          }
        }
      } catch (e) {
        entry.error = why(e);
        warn(`${env}: ${entry.error}`);
      }
    }
  } catch (e) {
    report.error = why(e);
    warn(report.error);
  }
  out(report);
}

/**
 * does this build actually PROVE the nightly is green?
 *
 * The identical test the pipeline applies (`$e2eProvedGreen`), moved into
 * the tool. Until now the whole safety of the auto-close lived in ONE caller, and
 * `nightly-ok <any integer>` would close a live outage from the command line —
 * which is not hypothetical: `nightly-ok` is a documented subcommand an agent runs
 * while triaging, there are TWO scheduled runs a night, and the 0-test DB refresh
 * sorts ABOVE the real E2E nightly in every build listing. A guard that lives in
 * one caller rots the moment a second one appears; here the second caller is a
 * person at a prompt.
 *
 * The four conditions, each closing a specific hole the nightly watcher's history recorded:
 *   • the E2E stage RAN — a skipped-E2E run learned nothing about E2E, and treating
 *     it as evidence is how one bug lived 32 minutes and seventeen consecutive
 *     outages auto-closed.
 *   • test results are READABLE — an unreadable lookup is not a pass.
 *   • totalTests > 0 — a run that aborts in global setup publishes zero results, so
 *     "zero failures" is vacuously true.
 *   • failed === 0 — the stage result alone is not enough; Playwright's exit code
 *     has been masked before.
 *
 * FAIL-CLOSED, and the direction is deliberate: refusing wrongly leaves a bug open,
 * which a human closes in seconds. Closing wrongly marks a live outage resolved and
 * guarantees the next failure opens a fresh thread, losing the outage's history.
 */
async function nightlyGreenProof(buildId) {
  try {
    const tl = await get(`/${PROJECT}/_apis/build/builds/${buildId}/timeline?api-version=7.1`);
    // THE STAGE IS THE WRONG RECORD, and measurably so: 'E2E - Playwright Tests
    // (Dev)' reports `succeeded` on builds where the suite never ran at all —
    // verified on 2042 (the DB refresh, 0 tests) and 2034 (a midday cron), both of
    // which show a green STAGE. A stage whose jobs are all skipped completes
    // successfully, so reading it is the `skipped is not succeeded` trap wearing a
    // different hat. The pipeline reads the JOB (stageDependencies.E2E.RunE2ETests)
    // and so does this.
    //
    // Matched on 'playwright e2e' rather than 'playwright': the same stage also
    // carries 'HTTP + Playwright smoke against Dev' and a '@smoke required gate',
    // which run on builds that never touch the full suite.
    const run = (tl.records || []).find(
      (r) => /playwright e2e/i.test(String(r.name || '')) && (r.type === 'Phase' || r.type === 'Job'),
    );
    if (!run) return { green: false, reason: 'this build has no Playwright E2E job — it never ran the suite' };
    const result = String(run.result || '').toLowerCase();
    // An EMPTY result means pending/never-reached, which is not evidence either.
    if (!result || ['skipped', 'canceled', 'failed'].includes(result)) {
      return { green: false, reason: `the Playwright E2E job did not run (result '${run.result || 'none'}')` };
    }
  } catch (e) {
    return { green: false, reason: `could not read the build timeline (${e && e.status ? `HTTP ${e.status}` : 'unknown error'})` };
  }

  const t = await testSummaryOf(buildId);
  if (!t.readable) return { green: false, reason: `test results are not readable (${t.reason})` };
  if (t.totalTests === 0) return { green: false, reason: 'the E2E stage ran but published ZERO tests — "no failures" is vacuous' };
  if (t.failed > 0) return { green: false, reason: `${t.failed} test(s) failed of ${t.totalTests}` };
  return { green: true, totalTests: t.totalTests };
}

async function cmdNightlyOk(buildId) {
  if (!buildId) { err('Usage: ado.js nightly-ok <buildId>'); return; }

  // validated BEFORE the bug is even looked up, so a refusal can never be
  // confused with "there was nothing to close" and never writes anything.
  const proof = await nightlyGreenProof(buildId);
  if (!proof.green) {
    err(`REFUSED: build ${buildId} does not prove the nightly is green — ${proof.reason}.\n` +
        `Nothing was closed. Pass the build that actually ran the E2E suite; note there are TWO\n` +
        `scheduled runs a night and the DB refresh (0 tests) sorts above the real nightly.`);
    return;
  }

  const existing = await findOpenNightlyBug();
  if (!existing) { out({ action: 'noop', reason: 'no open nightly-red bug', buildId }); return; }
  await post(`/${PROJECT}/_apis/wit/workItems/${existing}/comments?api-version=7.1-preview.3`, {
    text: `Nightly run **${buildId}** succeeded — closing. The next failure will open a fresh bug ` +
          `rather than reviving this one, so each outage keeps its own history.`,
  });
  // the defect type's own closed state (Done in Basic and Scrum, Closed in Agile and CMMI).
  const p = await processProfile();
  const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${existing}?api-version=7.1`,
    [{ op: 'add', path: '/fields/System.State', value: p.doneStateOf(p.defect.type) || 'Done' }]);
  out({ action: 'closed', workItemId: existing, state: wi.fields['System.State'], buildId });
}

// ---------------------------------------------------------------------------
// 5b. Agent leases — stale / claim / heartbeat
// ---------------------------------------------------------------------------
// WHY THIS EXISTS: every agent authenticates with the SAME PAT, so "assigned to
// me + Committed" cannot distinguish MY session from a concurrent one. That made
// two failure modes routine: (a) an item left Committed by a crashed/finished
// session is skipped forever, because the never-take-an-in-progress-item rule
// says it is owned; (b) two sessions read "unassigned + New" at the same instant
// and both start, duplicating the work.
//
// The fix is a LEASE with an ATOMIC claim. AzDO's JSON-Patch supports a `test`
// op: `{ op:'test', path:'/rev', value:N }` makes the whole PATCH fail if the
// item changed since we read it. That is a genuine compare-and-swap, and it is
// the only race-free primitive available here — read-then-write, or a comment
// followed by a re-read, both leave a window where two agents can interleave.
//
// The lease clock is System.ChangedDate. `claim` writes System.History (NOT the
// /comments API — that does not reliably bump rev/ChangedDate), so a successful
// claim both proves the CAS won AND resets the staleness clock in one operation.

// The working states of the Basic, Scrum, Agile and CMMI processes. `claim` reads the
// real one from the project (processProfile); this list is the fallback set.
const WORKING_STATES = ['Doing', 'Committed', 'In Progress', 'Active'];
const TERMINAL_STATES = ['Done', 'Closed', 'Removed', 'Resolved'];
// 3 hours (owner rule 2026-12-24, PODGovernance #8991): a held item nobody has touched for 3 hours can be
// reclaimed. It was 24, and a session that ended mid-item kept its item for a day.
const DEFAULT_STALE_HOURS = 3;

/**
 * The state that marks an item as HELD, per work-item type.
 *
 * `claim` must perform this transition ITSELF, inside the same patch as
 * the /rev test. Originally it only wrote a History note and told the caller to
 * "assign + set state as usual" afterwards — which meant an item in New stayed
 * in New after a successful claim, so the next claimer's guard
 * (`WORKING_STATES.includes(state) && idleHours < hours`) was skipped and it
 * claimed the same item. The CAS never protected against that: it only stops two
 * writes from INTERLEAVING, not a second agent reading the already-bumped rev a
 * second later. The lease is only real once the claim leaves a mark the next
 * claimer can see.
 *
 * The state is read from the project (the type's first InProgress-category state), so
 * Basic gives Doing, Scrum gives Committed / In Progress and Agile or CMMI Active, with no ADO_PROCESS setting. Passing the wrong state is a 400 from AzDO, not a
 * silent no-op.
 */
async function workingStateFor(type) {
  return (await processProfile()).workingStateOf(type);
}

// ---------------------------------------------------------------------------
// 5a3. The project's process
// ---------------------------------------------------------------------------
// WHY: the alerts used to create a `Bug` and `claim` assumed Basic unless ADO_PROCESS=scrum
// was set. A Basic project has no Bug, so pipeline-alert failed there with VS402323 and no
// red-pipeline item was raised. The types and states are now READ from the
// project: its work item types, each with its states and their categories (Proposed,
// InProgress, Resolved, Completed, Removed), and the type categories that say which type is
// the requirement, the bug and the task. The names then follow whatever process it runs.

/**
 * PURE, so it is fixtured by `--self-test-process`. `types` is the workitemtypes answer
 * ([{ name, states: [{ name, category }] }]) and `categories` the workitemtypecategories one
 * ([{ referenceName, defaultWorkItemType: { name }, workItemTypes: [{ name }] }]).
 */
function buildProcessProfile({ templateName = null, types: allTypes = [], categories = [] } = {}) {
  // Types in the hidden category (Code Review, Feedback, Shared Steps ...) are not for backlog work.
  const hidden = new Set(((categories.find((c) => c.referenceName === 'Microsoft.HiddenCategory') || {})
    .workItemTypes || []).map((t) => String(t.name).toLowerCase()));
  const types = allTypes.filter((t) => !hidden.has(String(t.name).toLowerCase()));
  const byLower = new Map(types.map((t) => [String(t.name).toLowerCase(), t]));
  const has = (name) => byLower.has(String(name || '').toLowerCase());
  const catDefault = (ref) => {
    const c = categories.find((x) => x.referenceName === ref);
    const name = c && ((c.defaultWorkItemType && c.defaultWorkItemType.name)
      || (c.workItemTypes && c.workItemTypes[0] && c.workItemTypes[0].name));
    return name && has(name) ? byLower.get(name.toLowerCase()).name : null;
  };
  const requirementType = catDefault('Microsoft.RequirementCategory');
  const bugCategoryType = catDefault('Microsoft.BugCategory');
  // A defect is a Bug where the process has one. Basic has none: work-items.md says track a
  // defect as an Issue tagged `bug`, so the tag stands in for the missing type.
  const defectType = bugCategoryType || (has('Bug') ? byLower.get('bug').name : requirementType);
  const defect = { type: defectType, tag: defectType && defectType.toLowerCase() === 'bug' ? null : 'bug' };

  const firstIn = (type, category) => {
    const t = byLower.get(String(type || '').toLowerCase());
    const s = t && (t.states || []).find((x) => x.category === category);
    return s ? s.name : null;
  };
  const closedStates = [...new Set(types.flatMap((t) => (t.states || [])
    .filter((s) => s.category === 'Completed' || s.category === 'Removed').map((s) => s.name)))];

  // What someone asking for a type the process lacks most likely means.
  const aliases = {
    bug: defectType,
    'product backlog item': requirementType, 'user story': requirementType,
    requirement: requirementType, issue: requirementType, pbi: requirementType,
    task: catDefault('Microsoft.TaskCategory') || (has('Task') ? byLower.get('task').name : null),
    epic: catDefault('Microsoft.EpicCategory') || (has('Epic') ? byLower.get('epic').name : null),
    feature: catDefault('Microsoft.FeatureCategory'),
  };

  return {
    process: templateName,
    types: types.map((t) => t.name),
    categories: Object.fromEntries(categories.map((c) => [c.referenceName, (c.workItemTypes || []).map((t) => t.name)])),
    requirementType,
    defect,
    closedStates,
    workingStateOf: (type) => firstIn(type, 'InProgress'),
    doneStateOf: (type) => firstIn(type, 'Completed'),
    /** The type to create for `asked`, and the tag to add when it stands in for another. */
    resolveType(asked) {
      const a = String(asked || '').trim();
      if (has(a)) return { type: byLower.get(a.toLowerCase()).name, tag: null, mapped: false };
      const to = aliases[a.toLowerCase()];
      if (!to) return { error: `'${a}' is not a work item type in this project (${templateName || 'unknown'} process). Its types: ${types.map((t) => t.name).join(', ')}.` };
      return { type: to, tag: a.toLowerCase() === 'bug' ? defect.tag : null, mapped: true };
    },
  };
}

let processProfileCache = null;
/** The live project's process profile, read once per run. */
async function processProfile() {
  if (processProfileCache) return processProfileCache;
  const proj = await get(`/_apis/projects/${encodeURIComponent(PROJECT)}?includeCapabilities=true&api-version=7.1`);
  const types = (await get(`/${PROJECT}/_apis/wit/workitemtypes?api-version=7.1`)).value || [];
  const categories = (await get(`/${PROJECT}/_apis/wit/workitemtypecategories?api-version=7.1`)).value || [];
  const templateName = proj && proj.capabilities && proj.capabilities.processTemplate
    && proj.capabilities.processTemplate.templateName;
  // Disabled types (and hidden ones such as Test Case in some processes) cannot be created.
  const usable = types.filter((t) => !t.isDisabled);
  processProfileCache = buildProcessProfile({ templateName, types: usable, categories });
  return processProfileCache;
}

/**
 * `--self-test-process`: the profile for the four standard processes, from fixtures in
 * the shape Azure DevOps returns. No PAT needed. Each case pins a name the process really uses,
 * so a mapping that drifts back to hard-coded Scrum or Basic names fails here.
 */
function selfTestProcess() {
  const st = (name, category) => ({ name, category });
  const T = (name, states) => ({ name, states });
  const C = (referenceName, name, more = []) => ({ referenceName, defaultWorkItemType: name ? { name } : null, workItemTypes: [name, ...more].filter(Boolean).map((n) => ({ name: n })) });
  const hidden = C('Microsoft.HiddenCategory', 'Code Review Request', ['Feedback Request']);
  const extra = [T('Code Review Request', [st('Requested', 'Proposed'), st('Closed', 'Completed')]),
    T('Feedback Request', [st('Active', 'InProgress'), st('Closed', 'Completed')])];
  const fixtures = {
    Basic: {
      types: [T('Epic', [st('To Do', 'Proposed'), st('Doing', 'InProgress'), st('Done', 'Completed')]),
        T('Issue', [st('To Do', 'Proposed'), st('Doing', 'InProgress'), st('Done', 'Completed')]),
        T('Task', [st('To Do', 'Proposed'), st('Doing', 'InProgress'), st('Done', 'Completed')]), ...extra],
      // As a live Basic project answers: Basic's Bug category holds Issue.
      categories: [C('Microsoft.RequirementCategory', 'Issue'), C('Microsoft.BugCategory', 'Issue'), C('Microsoft.TaskCategory', 'Task'), C('Microsoft.EpicCategory', 'Epic'), hidden],
    },
    Scrum: {
      types: [T('Product Backlog Item', [st('New', 'Proposed'), st('Approved', 'Proposed'), st('Committed', 'InProgress'), st('Done', 'Completed'), st('Removed', 'Removed')]),
        T('Bug', [st('New', 'Proposed'), st('Approved', 'Proposed'), st('Committed', 'InProgress'), st('Done', 'Completed'), st('Removed', 'Removed')]),
        T('Task', [st('To Do', 'Proposed'), st('In Progress', 'InProgress'), st('Done', 'Completed'), st('Removed', 'Removed')]),
        T('Feature', [st('New', 'Proposed'), st('In Progress', 'InProgress'), st('Done', 'Completed')]), ...extra],
      categories: [C('Microsoft.RequirementCategory', 'Product Backlog Item'), C('Microsoft.BugCategory', 'Bug'), C('Microsoft.TaskCategory', 'Task'), C('Microsoft.FeatureCategory', 'Feature'), hidden],
    },
    Agile: {
      types: [T('User Story', [st('New', 'Proposed'), st('Active', 'InProgress'), st('Resolved', 'Resolved'), st('Closed', 'Completed'), st('Removed', 'Removed')]),
        T('Bug', [st('New', 'Proposed'), st('Active', 'InProgress'), st('Resolved', 'Resolved'), st('Closed', 'Completed')]),
        T('Task', [st('New', 'Proposed'), st('Active', 'InProgress'), st('Closed', 'Completed')]), ...extra],
      categories: [C('Microsoft.RequirementCategory', 'User Story'), C('Microsoft.BugCategory', 'Bug'), C('Microsoft.TaskCategory', 'Task'), hidden],
    },
    CMMI: {
      types: [T('Requirement', [st('Proposed', 'Proposed'), st('Active', 'InProgress'), st('Resolved', 'Resolved'), st('Closed', 'Completed')]),
        T('Bug', [st('Proposed', 'Proposed'), st('Active', 'InProgress'), st('Resolved', 'Resolved'), st('Closed', 'Completed')]),
        T('Task', [st('Proposed', 'Proposed'), st('Active', 'InProgress'), st('Resolved', 'Resolved'), st('Closed', 'Completed')]), ...extra],
      categories: [C('Microsoft.RequirementCategory', 'Requirement'), C('Microsoft.BugCategory', 'Bug'), C('Microsoft.TaskCategory', 'Task'), hidden],
    },
  };
  const P = Object.fromEntries(Object.entries(fixtures).map(([k, f]) => [k, buildProcessProfile({ templateName: k, ...f })]));
  const cases = [];
  const check = (name, ok) => cases.push({ name, ok: !!ok });
  // The defect: Basic has no Bug, so an Issue tagged bug; the others have a Bug.
  check('Basic: a defect is an Issue tagged bug', P.Basic.defect.type === 'Issue' && P.Basic.defect.tag === 'bug');
  for (const k of ['Scrum', 'Agile', 'CMMI']) check(`${k}: a defect is a Bug, no extra tag`, P[k].defect.type === 'Bug' && P[k].defect.tag === null);
  // The working state claim moves an item to.
  check('Basic: Issue works in Doing', P.Basic.workingStateOf('Issue') === 'Doing');
  check('Scrum: PBI works in Committed', P.Scrum.workingStateOf('Product Backlog Item') === 'Committed');
  check('Scrum: Bug works in Committed', P.Scrum.workingStateOf('Bug') === 'Committed');
  check('Scrum: Task works in In Progress', P.Scrum.workingStateOf('Task') === 'In Progress');
  check('Agile: User Story works in Active', P.Agile.workingStateOf('User Story') === 'Active');
  check('CMMI: Requirement works in Active', P.CMMI.workingStateOf('Requirement') === 'Active');
  check('type names are matched without regard to case', P.Basic.workingStateOf('issue') === 'Doing');
  check('an unknown type has no working state', P.Basic.workingStateOf('Bug') === null);
  // The closed state nightly-ok moves a defect to: Completed, never Resolved.
  check('Basic: defect closes to Done', P.Basic.doneStateOf(P.Basic.defect.type) === 'Done');
  check('Agile: Bug closes to Closed, not Resolved', P.Agile.doneStateOf('Bug') === 'Closed');
  check('CMMI: Bug closes to Closed', P.CMMI.doneStateOf('Bug') === 'Closed');
  check('Scrum closed states include Removed', P.Scrum.closedStates.includes('Removed') && P.Scrum.closedStates.includes('Done'));
  check('Agile closed states leave Resolved open', !P.Agile.closedStates.includes('Resolved'));
  // create: a type the process lacks is mapped; a real one is kept; nonsense is refused.
  const bb = P.Basic.resolveType('Bug');
  check('Basic: create Bug makes an Issue tagged bug', bb.type === 'Issue' && bb.tag === 'bug' && bb.mapped);
  check('Basic: create Product Backlog Item makes an Issue, no tag', P.Basic.resolveType('Product Backlog Item').type === 'Issue' && P.Basic.resolveType('Product Backlog Item').tag === null);
  check('Basic: create task keeps Task, not mapped', P.Basic.resolveType('task').type === 'Task' && !P.Basic.resolveType('task').mapped);
  check('Scrum: create Bug stays a Bug, no tag', P.Scrum.resolveType('Bug').type === 'Bug' && P.Scrum.resolveType('Bug').tag === null);
  check('Scrum: create Issue makes a Product Backlog Item', P.Scrum.resolveType('Issue').type === 'Product Backlog Item');
  check('Agile: create PBI makes a User Story', P.Agile.resolveType('PBI').type === 'User Story');
  check('an unknown type is refused, naming the real ones', /not a work item type.*Issue/.test(P.Basic.resolveType('Widget').error || ''));
  check('Basic: Feature is refused (Basic has none)', Boolean(P.Basic.resolveType('Feature').error));
  // Hidden system types are not offered. The category name is the one Azure DevOps really
  // returns (singular); a fixture with a made-up name once agreed with the same wrong code.
  check('hidden category is Microsoft.HiddenCategory', hidden.referenceName === 'Microsoft.HiddenCategory');
  check('hidden types are left out', !P.Basic.types.includes('Code Review Request') && !P.Basic.types.includes('Feedback Request'));
  check('Basic: the hidden Feedback Request is not a creatable type', Boolean(P.Basic.resolveType('Feedback Request').error));
  const failed = cases.filter((c) => !c.ok);
  for (const c of cases) console.log(`${c.ok ? 'ok  ' : 'FAIL'}  ${c.name}`);
  console.log(`${cases.length - failed.length}/${cases.length} passed`);
  if (failed.length) process.exit(1);
}

/** `process`: what ado.js will use for this project's types and states. Read-only. */
async function cmdProcess() {
  const p = await processProfile();
  out({
    project: PROJECT, process: p.process, types: p.types, categories: p.categories,
    requirementType: p.requirementType, defect: p.defect,
    states: Object.fromEntries(p.types.map((t) => [t, { working: p.workingStateOf(t), done: p.doneStateOf(t) }])),
    closedStates: p.closedStates,
  });
}

/** Stable-ish id for this agent process; override with AGENT_ID for a readable name. */
function agentId() {
  if (process.env.AGENT_ID) return process.env.AGENT_ID;
  return `${os.hostname()}/pid${process.pid}`;
}

function hoursSince(iso) {
  if (!iso) return Infinity;
  return (Date.now() - new Date(iso).getTime()) / 3_600_000;
}

/**
 * Parse an hours argument. NOT `Number(x) || DEFAULT` — that treats a legitimate
 * `0` as "missing" and silently substitutes the default, so `stale 0` (show me
 * everything) would quietly behave as the default. Only absent/blank/NaN falls
 * back.
 */
function parseHours(arg) {
  if (arg === undefined || arg === null || String(arg).trim() === '') return DEFAULT_STALE_HOURS;
  const n = Number(arg);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_STALE_HOURS;
}

/** Fetch the fields `claim` needs, including `rev` (which pickWI drops). */
async function getForLease(id) {
  const wi = await get(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`);
  const f = wi.fields || {};
  return {
    id: wi.id,
    rev: wi.rev,
    state: f['System.State'],
    title: f['System.Title'],
    type: f['System.WorkItemType'],
    assignedTo: f['System.AssignedTo']?.displayName || null,
    changedDate: f['System.ChangedDate'],
    idleHours: Number(hoursSince(f['System.ChangedDate']).toFixed(1)),
  };
}

/**
 * Items sitting in a working state with no activity for `hours` — i.e. leases
 * whose owner is gone. These are safe to reclaim; everything else is not.
 */
async function cmdStale(hoursArg) {
  const hours = parseHours(hoursArg);
  const states = WORKING_STATES.map((s) => `'${s}'`).join(',');
  const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' `
    + `AND [System.State] IN (${states}) ORDER BY [System.ChangedDate] ASC`;
  const res = await post(`/${PROJECT}/_apis/wit/wiql?api-version=7.1`, { query: wiql });
  const ids = (res.workItems || []).map((w) => w.id);
  if (ids.length === 0) { out({ staleHours: hours, candidates: [] }); return; }

  const batch = await post(`/_apis/wit/workitemsbatch?api-version=7.1`, {
    ids: ids.slice(0, 200),
    fields: ['System.Id', 'System.WorkItemType', 'System.Title', 'System.State',
      'System.AssignedTo', 'System.Tags', 'System.ChangedDate'],
  });
  const all = (batch.value || []).map((wi) => {
    const f = wi.fields || {};
    return {
      id: wi.id,
      type: f['System.WorkItemType'],
      title: f['System.Title'],
      state: f['System.State'],
      assignedTo: f['System.AssignedTo']?.displayName || null,
      idleHours: Number(hoursSince(f['System.ChangedDate']).toFixed(1)),
      changedDate: f['System.ChangedDate'],
    };
  });
  const candidates = all.filter((w) => w.idleHours >= hours);
  out({
    staleHours: hours,
    inWorkingState: all.length,
    candidates,
    note: candidates.length
      ? `Reclaim with: node scripts/ado.js claim <id> ${hours}`
      : 'No abandoned leases — every in-flight item has recent activity.',
  });
}

/**
 * Atomically take a lease: sets the working state AND the assignee in the same
 * patch as the /rev test, so the claim is immediately visible to the next
 * claimer. Refuses (exit 1, never a partial write) when:
 *   - the item is already finished (Done/Closed/Removed/Resolved),
 *   - the item is in a working state AND was touched within `staleHours`
 *     (someone is actively on it), or
 *   - another agent PATCHed it between our read and write (rev CAS fails).
 * A refusal is a SUCCESSFUL outcome of the protocol — pick a different item.
 *
 * The caller no longer needs a follow-up `assign` + `state`; doing those
 * separately is what left the claim invisible and allowed a double-claim.
 */
async function cmdClaim(id, hoursArg) {
  if (!id) { err('Usage: ado.js claim <id> [staleHours]'); return; }
  const hours = parseHours(hoursArg);
  const who = agentId();
  const before = await getForLease(id);

  if (TERMINAL_STATES.includes(before.state)) {
    out({
      claimed: false, reason: 'already-finished', id: before.id, state: before.state,
      message: `#${before.id} is ${before.state} — finished work is not claimable. `
        + 'Reopen it deliberately if it genuinely needs more work.',
    });
    process.exit(1);
  }

  if (WORKING_STATES.includes(before.state) && before.idleHours < hours) {
    out({
      claimed: false, reason: 'active-lease', id: before.id, state: before.state,
      idleHours: before.idleHours, staleHours: hours, assignedTo: before.assignedTo,
      message: `#${before.id} is ${before.state} and was touched ${before.idleHours}h ago `
        + `(< ${hours}h). Another session is probably on it — pick a different item.`,
    });
    process.exit(1);
  }

  // this note used to assert "Reclaimed under the Nh stale-lease rule …
  // this claim assumed the work was abandoned" UNCONDITIONALLY, which is false
  // for the COMMON case. The guard above only refuses a WORKING state touched
  // within `hours`, so claiming a New, unassigned item is an ordinary FIRST
  // claim that reclaims nothing from anybody. One item was created at 11:07 and
  // claimed six minutes later — New, unassigned, idle 0.1h — and its permanent
  // thread said the work had been abandoned and reclaimed under a 24h rule. A
  // concurrent session read that thread, reasonably flagged it as a defect in
  // the lease logic, and spent time investigating; the logic was fine.
  //
  // This matters beyond tidiness: the comment thread is the audit trail other
  // sessions read to decide ownership, and an owner decision lands as a REPLY
  // far more often than as a description edit — so a thread that falsely says
  // work was abandoned actively misleads the next reader.
  //
  // Something was genuinely taken from someone IFF there was a previous
  // assignee, or the item sat in a working state that had gone stale (the only
  // way to reach here in a working state). Both halves are load-bearing: a
  // named assignee on a New item routinely means work already in flight that
  // never got its state flipped, and that is precisely when a previous owner
  // needs to see the warning. The record itself — who, when, previous state,
  // previous assignee — is kept in BOTH branches; only the false assertion goes.
  const reclaimed = Boolean(before.assignedTo) || WORKING_STATES.includes(before.state);
  const note = `🔒 LEASE CLAIMED by <b>${who}</b> at ${new Date().toISOString()}.<br>`
    + `Previous state: ${before.state}, idle ${before.idleHours}h`
    + (before.assignedTo ? `, was assigned to ${before.assignedTo}` : ', unassigned')
    + (reclaimed
      ? `.<br>Reclaimed under the ${hours}h stale-lease rule. If you are the previous owner and `
        + `still working on this, say so on the item — this claim assumed the work was abandoned.`
      : `.<br>First claim — the item was not in a working state and had no assignee, so nothing `
        + `was reclaimed from anyone.`);

  // the transition and the assignment go in the SAME patch as the /rev
  // test, so they are covered by the compare-and-swap and — crucially — so the
  // claim leaves a mark the NEXT claimer's guard can see. Doing them as separate
  // follow-up calls left a New item still in New after a successful claim, which
  // meant a second agent sailed past the guard and claimed it too.
  const targetState = await workingStateFor(before.type);
  if (!targetState) { err(`Type '${before.type}' has no working (InProgress) state in this process, so #${id} cannot be claimed.`); return; }
  const meName = (await get(`/_apis/connectionData?api-version=7.1-preview`))
    .authenticatedUser.providerDisplayName;

  const doc = [
    { op: 'test', path: '/rev', value: before.rev },   // ← the compare-and-swap
    { op: 'add', path: '/fields/System.State', value: targetState },
    { op: 'add', path: '/fields/System.AssignedTo', value: meName },
    { op: 'add', path: '/fields/System.History', value: note },
  ];

  try {
    const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, doc);
    out({
      claimed: true, id: wi.id, by: who, rev: wi.rev,
      state: wi.fields['System.State'], title: wi.fields['System.Title'],
      assignedTo: wi.fields['System.AssignedTo']?.displayName || null,
      reclaimedFrom: before.assignedTo, previousState: before.state,
      idleHoursAtClaim: before.idleHours,
      next: 'The item is now held (state + assignee set atomically). `heartbeat` during long work.',
    });
  } catch (e) {
    // A failed `test` op surfaces as HTTP 412 Precondition Failed (verified
    // empirically against this org, not assumed). The whole patch is rejected —
    // the History note is NOT written — so a lost race leaves no trace and needs
    // no cleanup. Any other status is also treated as "did not claim", which is
    // the safe default: never proceed on an ambiguous claim.
    out({
      claimed: false, reason: 'lost-race', id: Number(id), expectedRev: before.rev,
      status: e.status || null,
      message: `#${id} changed between read and claim — another agent got there first. `
        + 'Nothing was written. Pick a different item.',
    });
    process.exit(1);
  }
}

/**
 * Refresh a lease you already hold. Long tasks (a full-suite run, a big
 * refactor) can easily exceed the stale window; without this, another agent
 * would correctly conclude the item was abandoned and reclaim it mid-flight.
 */
async function cmdHeartbeat(id) {
  if (!id) { err('Usage: ado.js heartbeat <id>'); return; }
  const who = agentId();
  const before = await getForLease(id);
  const doc = [
    { op: 'test', path: '/rev', value: before.rev },
    { op: 'add', path: '/fields/System.History', value: `⏱ lease heartbeat — ${who} still working (${new Date().toISOString()}).` },
  ];
  try {
    const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, doc);
    out({ heartbeat: true, id: wi.id, by: who, rev: wi.rev, state: wi.fields['System.State'] });
  } catch (e) {
    out({
      heartbeat: false, reason: 'lost-race', id: Number(id), status: e.status || null,
      message: `#${id} changed under you — someone else may have reclaimed it. Re-read before continuing.`,
    });
    process.exit(1);
  }
}

async function cmdLinkCommit(id, commitId, repoId, projectId) {
  if (!id || !commitId || !repoId || !projectId) {
    err('Usage: ado.js link-commit <wiId> <commitId> <repoId> <projectId>');
    return;
  }
  // vstfs:///Git/Commit/<projectId>%2F<repoId>%2F<commitId>
  const vstfs = `vstfs:///Git/Commit/${projectId}%2F${repoId}%2F${commitId}`;
  const doc = [{
    op:   'add',
    path: '/relations/-',
    value: {
      rel:        'ArtifactLink',
      url:        vstfs,
      attributes: { name: 'Fixed in Commit' },
    },
  }];
  const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`, doc);
  out({ id: wi.id, title: wi.fields['System.Title'], linkedCommit: commitId });
}

// ---------------------------------------------------------------------------
// attach <id> <file> [comment]
//
// Two calls, as the REST API requires: upload the bytes to the attachments
// store, then add an AttachedFile relation pointing at the returned URL. An
// upload with no relation is an orphan nobody can see, so a failed second call
// is reported with the orphan's URL rather than as success.
//
// WHY NOT `request()`: it JSON-encodes the body, which would corrupt a PNG. The
// bytes go out as application/octet-stream from a Buffer.
// ---------------------------------------------------------------------------
const ATTACH_MAX_BYTES = 60 * 1024 * 1024; // AzDO's own limit for a single upload

/** Pure: check the arguments; returns an error string, or null when fine. */
function attachArgsError(id, filePath, sizeBytes) {
  if (!id || !filePath) return 'Usage: ado.js attach <wiId> <file> [comment]';
  if (!/^\d+$/.test(String(id))) return `Work item id must be a number, got "${id}"`;
  if (sizeBytes === null) return `File not found: ${filePath}`;
  if (sizeBytes === 0) return `File is empty: ${filePath}`;
  if (sizeBytes > ATTACH_MAX_BYTES) return `File is ${sizeBytes} bytes, over the ${ATTACH_MAX_BYTES}-byte limit: ${filePath}`;
  return null;
}

/** Pure: the JSON Patch that links an uploaded attachment to a work item. */
function attachmentRelationPatch(attachmentUrl, comment) {
  const value = { rel: 'AttachedFile', url: attachmentUrl };
  if (comment) value.attributes = { comment };
  return [{ op: 'add', path: '/relations/-', value }];
}

/** Pure: the upload endpoint for a file name (path stripped, name encoded). */
function attachmentUploadPath(filePath) {
  const name = path.basename(String(filePath));
  return `/${PROJECT}/_apis/wit/attachments?fileName=${encodeURIComponent(name)}&api-version=7.1`;
}

function uploadBytes(endpoint, buffer) {
  return new Promise((resolve, reject) => {
    const parsed = new url.URL(BASE_URL + endpoint);
    const req = https.request({
      hostname: parsed.hostname,
      port:     parsed.port || 443,
      path:     parsed.pathname + parsed.search,
      method:   'POST',
      headers: {
        'Authorization':  AUTH_HEADER,
        'Content-Type':   'application/octet-stream',
        'Accept':         'application/json',
        'Content-Length': buffer.length,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let body;
        try { body = JSON.parse(data); } catch { body = { raw: data }; }
        if (res.statusCode >= 400) reject({ status: res.statusCode, body });
        else resolve(body);
      });
    });
    req.on('error', reject);
    req.write(buffer);
    req.end();
  });
}

async function cmdAttach(id, filePath, comment) {
  let size = null;
  try { if (filePath) size = fs.statSync(filePath).size; } catch { size = null; }
  const problem = attachArgsError(id, filePath, size);
  if (problem) { err(problem); return; }

  const uploaded = await uploadBytes(attachmentUploadPath(filePath), fs.readFileSync(filePath));
  if (!uploaded || !uploaded.url) {
    err('Upload returned no attachment URL: ' + JSON.stringify(uploaded));
    return;
  }
  let wi;
  try {
    wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${id}?api-version=7.1`,
      attachmentRelationPatch(uploaded.url, comment || ''));
  } catch (e) {
    err(`Uploaded, but could not link it to #${id} (orphan attachment ${uploaded.url}): ${JSON.stringify(e)}`);
    return;
  }
  const attached = (wi.relations || []).filter((r) => r.rel === 'AttachedFile').length;
  out({ id: wi.id, title: wi.fields['System.Title'], attached: path.basename(filePath), bytes: size, url: uploaded.url, attachmentsOnItem: attached });
}

function selfTestAttach() {
  const cases = [];
  const check = (name, ok) => cases.push({ name, ok: !!ok });
  check('no args is a usage error', /Usage/.test(attachArgsError('', '', null)));
  check('non-numeric id refused', /must be a number/.test(attachArgsError('abc', 'x.png', 10)));
  check('missing file refused', /not found/.test(attachArgsError('5', 'x.png', null)));
  check('empty file refused', /empty/.test(attachArgsError('5', 'x.png', 0)));
  check('oversized file refused', /limit/.test(attachArgsError('5', 'x.png', ATTACH_MAX_BYTES + 1)));
  check('good args accepted', attachArgsError('5', 'x.png', 1234) === null);
  check('limit itself accepted', attachArgsError('5', 'x.png', ATTACH_MAX_BYTES) === null);
  const p = attachmentRelationPatch('https://h/a/1', 'Mockup vs app');
  check('relation is AttachedFile added to relations', p.length === 1 && p[0].op === 'add' && p[0].path === '/relations/-' && p[0].value.rel === 'AttachedFile' && p[0].value.url === 'https://h/a/1');
  check('comment carried as attribute', p[0].value.attributes && p[0].value.attributes.comment === 'Mockup vs app');
  check('no comment means no attributes', attachmentRelationPatch('u', '')[0].value.attributes === undefined);
  const up = attachmentUploadPath('C:\\shots\\my work side.png');
  check('upload path uses the base name only', /fileName=my%20work%20side\.png&/.test(up) && !/shots/.test(up));
  check('upload path pins the api version', /api-version=7\.1$/.test(up));
  const failed = cases.filter((c) => !c.ok);
  for (const c of cases) console.log(`${c.ok ? 'ok  ' : 'FAIL'}  ${c.name}`);
  console.log(`${cases.length - failed.length}/${cases.length} passed`);
  if (failed.length) process.exit(1);
}

// ---------------------------------------------------------------------------
// parent <childId> <parentId>
//
// Puts a work item under its parent: a System.LinkTypes.Hierarchy-Reverse
// relation on the CHILD. `create` cannot set one, so without this a new child
// item never shows under its parent on the board.
//
// An item has one parent. The child is read first: the same parent already set
// is a no-op, a different one is refused (move it in the web UI on purpose).
// Success is read from the relations the update returns, never assumed from the
// request having been accepted.
// ---------------------------------------------------------------------------
const PARENT_REL = 'System.LinkTypes.Hierarchy-Reverse';

/** Pure: check the arguments; returns an error string, or null when fine. */
function parentArgsError(childId, parentId) {
  if (!childId || !parentId) return 'Usage: ado.js parent <childId> <parentId>';
  if (!/^\d+$/.test(String(childId))) return `Child id must be a number, got "${childId}"`;
  if (!/^\d+$/.test(String(parentId))) return `Parent id must be a number, got "${parentId}"`;
  if (String(childId) === String(parentId)) return 'A work item cannot be its own parent';
  return null;
}

/** Pure: the parent id a work item's relations name, or null when it has none. */
function parentIdOf(relations) {
  const link = (relations || []).find((r) => r && r.rel === PARENT_REL);
  if (!link || !link.url) return null;
  const m = /\/workItems\/(\d+)$/i.exec(link.url);
  return m ? Number(m[1]) : null;
}

/** Pure: the JSON Patch that adds the parent link to the child. */
function parentRelationPatch(parentId) {
  return [{
    op:    'add',
    path:  '/relations/-',
    value: { rel: PARENT_REL, url: `${BASE_URL}/_apis/wit/workItems/${parentId}` },
  }];
}

async function cmdParent(childId, parentId) {
  const problem = parentArgsError(childId, parentId);
  if (problem) { err(problem); return; }
  const want = Number(parentId);
  const child = await get(`/${PROJECT}/_apis/wit/workitems/${childId}?$expand=relations&api-version=7.1`);
  const had = parentIdOf(child.relations);
  if (had === want) {
    out({ id: child.id, parent: want, changed: false, confirmed: true, note: 'already under this parent' });
    return;
  }
  if (had !== null) {
    err(`#${childId} is already under #${had}. An item has one parent; move it in the web UI if that is intended.`);
    return;
  }
  const wi = await patchWI(`/${PROJECT}/_apis/wit/workitems/${childId}?api-version=7.1`, parentRelationPatch(want));
  const now = parentIdOf(wi.relations);
  if (now !== want) {
    err(`The update was accepted, but #${childId} does not show #${want} as its parent (it shows ${now === null ? 'none' : '#' + now}).`);
    return;
  }
  out({ id: wi.id, title: wi.fields['System.Title'], parent: now, changed: true, confirmed: true });
}

function selfTestParent() {
  const cases = [];
  const check = (name, ok) => cases.push({ name, ok: !!ok });
  check('no args is a usage error', /Usage/.test(parentArgsError('', '')));
  check('non-numeric child refused', /Child id must be a number/.test(parentArgsError('abc', '5')));
  check('non-numeric parent refused', /Parent id must be a number/.test(parentArgsError('5', '#6')));
  check('own parent refused', /own parent/.test(parentArgsError('7', '7')));
  check('good args accepted', parentArgsError('2246', '2206') === null);
  const url = (id) => `https://dev.azure.com/o/_apis/wit/workItems/${id}`;
  check('no relations means no parent', parentIdOf(undefined) === null && parentIdOf([]) === null);
  check('parent read from the reverse link', parentIdOf([{ rel: PARENT_REL, url: url(2206) }]) === 2206);
  check('a child link is not a parent', parentIdOf([{ rel: 'System.LinkTypes.Hierarchy-Forward', url: url(9) }]) === null);
  check('other links ignored', parentIdOf([{ rel: 'ArtifactLink', url: 'vstfs:///Git/Commit/x' }, { rel: PARENT_REL, url: url(12) }]) === 12);
  const p = parentRelationPatch(2206);
  check('patch adds one relation', p.length === 1 && p[0].op === 'add' && p[0].path === '/relations/-');
  check('patch uses the reverse hierarchy link', p[0].value.rel === PARENT_REL);
  check('patch points at the parent item', /\/_apis\/wit\/workItems\/2206$/.test(p[0].value.url));
  check('what the patch writes reads back as that parent', parentIdOf([p[0].value]) === 2206);
  const failed = cases.filter((c) => !c.ok);
  for (const c of cases) console.log(`${c.ok ? 'ok  ' : 'FAIL'}  ${c.name}`);
  console.log(`${cases.length - failed.length}/${cases.length} passed`);
  if (failed.length) process.exit(1);
}

/**
 * The actual mechanism that associates a work item with a PR — an ArtifactLink
 * added to the WORK ITEM's relations. An `AB#<id>` mention in a PR's
 * title/description does NOT do this (verified empirically: four PRs all
 * showed `workitems.count: 0` via the dedicated endpoint despite the AB# mention,
 * confirmed visually in the AzDO PR UI's "Work items: No work items" panel) —
 * unlike a commit message's `#NNN`, which DOES auto-link. This is the one
 * reliable path, and it is what `pr-set-auto-complete`'s `transitionWorkItems`
 * actually reads to know what to close on merge.
 */
async function linkWorkItemToPr(workItemId, prId, repoId, projectId) {
  const vstfs = `vstfs:///Git/PullRequestId/${projectId}%2F${repoId}%2F${prId}`;
  const doc = [{
    op:   'add',
    path: '/relations/-',
    value: {
      rel:        'ArtifactLink',
      url:        vstfs,
      attributes: { name: 'Pull Request' },
    },
  }];
  return patchWI(`/${PROJECT}/_apis/wit/workitems/${workItemId}?api-version=7.1`, doc);
}

async function cmdLinkPR(id, prId, repoId, projectId) {
  if (!id || !prId || !repoId || !projectId) {
    err('Usage: ado.js link-pr <wiId> <prId> <repoId> <projectId>');
    return;
  }
  const wi = await linkWorkItemToPr(id, prId, repoId, projectId);
  out({ id: wi.id, title: wi.fields['System.Title'], linkedPR: prId });
}

// ---------------------------------------------------------------------------
// 5b. Pull Request commands (branch-per-item + PR workflow).
//     Requires the PAT to carry "Code (Read & Write)" — the base "Code (Read)"
//     scope documented at the top of this file is NOT enough for pr-create /
//     pr-set-auto-complete / pr-abandon; they 403 without the write scope.
//     Regenerate the PAT and add it if these commands fail with 401/403.
// ---------------------------------------------------------------------------

/** Resolve a repository id by name, defaulting to ADO_REPO or the project name. */
async function resolveRepoId(repoName) {
  const repos = await get(`/${PROJECT}/_apis/git/repositories?api-version=7.1`);
  const list = repos.value || [];
  const target = repoName || process.env['ADO_REPO'] || PROJECT;
  const repo = list.find(r => r.name === target) || list[0];
  if (!repo) throw { status: 404, body: { message: `No repository found (looked for "${target}")` } };
  return repo.id;
}

/** Resolve the current project's id (needed for the ArtifactLink vstfs URL). */
async function resolveProjectId() {
  const project = await get(`/_apis/projects/${PROJECT}?api-version=7.1`);
  return project.id;
}

/**
 * Create a PR from sourceBranch into targetBranch, and link workItemId to it
 * (MANDATORY — mirrors the commit-msg hook's "no unlinked commits" rule at the
 * PR level). Also appends `AB#<id>` to the description for human-readable
 * cross-reference, but the actual link — what makes the PR's "Work items" panel
 * show it and what pr-set-auto-complete's transitionWorkItems reads — is the
 * explicit linkWorkItemToPr call below. Relying on AB#<id> alone silently
 * links NOTHING (verified on four PRs before this fix).
 */
async function cmdPrCreate(sourceBranch, targetBranch, workItemId, title, description) {
  if (!sourceBranch || !targetBranch || !workItemId || !title) {
    err('Usage: ado.js pr-create <sourceBranch> <targetBranch> <workItemId> <title> [description]');
    return;
  }
  const repoId = await resolveRepoId();
  const body = {
    sourceRefName: `refs/heads/${sourceBranch}`,
    targetRefName: `refs/heads/${targetBranch}`,
    title,
    description: `${description || ''}\n\nAB#${workItemId}`.trim(),
  };
  const pr = await post(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests?api-version=7.1`, body);
  const projectId = await resolveProjectId();
  await linkWorkItemToPr(workItemId, pr.pullRequestId, repoId, projectId);
  out({
    id: pr.pullRequestId, status: pr.status, title: pr.title,
    sourceBranch, targetBranch, workItemId, workItemLinked: true,
    url: pr._links && pr._links.web ? pr._links.web.href : undefined,
  });
}

/**
 * Set auto-complete on a PR: it merges itself automatically once all required
 * policies (build validation, etc.) pass, with NO further human action.
 * mergeStrategy defaults to 'rebase' (deliberately NOT 'squash') — this repo's
 * commit messages carry substantial reasoning per commit (the falsification
 * notes, the "why" behind each fix); squashing would collapse that into one
 * generic merge message and lose it. transitionWorkItems:true closes any
 * linked work item (the `AB#<id>` from pr-create) automatically on completion,
 * so no separate `ado.js state <id> Done` call is needed after merge.
 */
async function cmdPrSetAutoComplete(prId, mergeStrategy) {
  if (!prId) { err('Usage: ado.js pr-set-auto-complete <prId> [mergeStrategy=rebase|squash|noFastForward|rebaseMerge]'); return; }
  const repoId = await resolveRepoId();
  const meRes = await get(`/_apis/connectionData?api-version=7.1-preview`);
  const selfId = meRes.authenticatedUser.id;
  const body = {
    autoCompleteSetBy: { id: selfId },
    completionOptions: {
      deleteSourceBranch: true,
      transitionWorkItems: true,
      mergeStrategy: mergeStrategy || 'rebase',
    },
  };
  const pr = await patch(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests/${prId}?api-version=7.1`, body);
  out({
    id: pr.pullRequestId, status: pr.status,
    autoCompleteSetBy: pr.autoCompleteSetBy ? pr.autoCompleteSetBy.displayName : null,
    mergeStrategy: mergeStrategy || 'rebase',
  });
}

/**
 * abandon a PR that should never merge — e.g. a branch whose diff turned out
 * to duplicate coverage/work already on `main` via a differently-named test file.
 * Does NOT delete the remote branch (leaves it for inspection); the caller can
 * `git push origin --delete <branch>` separately once the PR is confirmed dead.
 */
async function cmdPrAbandon(prId) {
  if (!prId) { err('Usage: ado.js pr-abandon <prId>'); return; }
  const repoId = await resolveRepoId();
  const pr = await patch(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests/${prId}?api-version=7.1`, { status: 'abandoned' });
  out({ id: pr.pullRequestId, status: pr.status, abandoned: true });
}

async function cmdPrStatus(prId) {
  if (!prId) { err('Usage: ado.js pr-status <prId>'); return; }
  const repoId = await resolveRepoId();
  const pr = await get(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests/${prId}?api-version=7.1`);
  out({
    id: pr.pullRequestId,
    status: pr.status,
    mergeStatus: pr.mergeStatus,
    isDraft: pr.isDraft,
    autoCompleteSetBy: pr.autoCompleteSetBy ? pr.autoCompleteSetBy.displayName : null,
    sourceRefName: pr.sourceRefName,
    targetRefName: pr.targetRefName,
    lastMergeSourceCommit: pr.lastMergeSourceCommit ? pr.lastMergeSourceCommit.commitId : null,
    url: pr._links && pr._links.web ? pr._links.web.href : undefined,
  });
}

/** READ a PR's review threads (human comments only; system threads are dropped). */
async function cmdPrThreads(prId) {
  if (!prId) { err('Usage: ado.js pr-threads <prId>'); return; }
  const repoId = await resolveRepoId();
  const res = await get(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests/${prId}/threads?api-version=7.1`);
  const threads = (res.value || [])
    .map(t => ({
      id: t.id,
      status: t.status,
      file: t.threadContext ? t.threadContext.filePath : null,
      line: t.threadContext && t.threadContext.rightFileStart ? t.threadContext.rightFileStart.line : null,
      comments: (t.comments || [])
        .filter(c => c.commentType !== 'system' && !c.isDeleted)
        .map(c => ({ id: c.id, author: c.author ? c.author.displayName : null, date: c.publishedDate, text: c.content })),
    }))
    .filter(t => t.comments.length > 0);
  out({ prId: Number(prId), threadCount: threads.length, threads });
}

/**
 * Post a note on a PR as a new thread, for example where an abandoned PR's work
 * went. The comment-resolution policy blocks completion while a thread is active, so a
 * note is posted resolved ('closed') by default; --active opens one that needs an answer.
 * The same shell rules as comment apply: no backticks (the Claude Code hook denies them).
 */
async function cmdPrComment(args) {
  const active = (args || []).includes('--active');
  const rest = (args || []).filter(a => a !== '--active');
  const [prId, ...words] = rest;
  const text = words.join(' ');
  if (!prId || !/^\d+$/.test(prId) || !text.trim()) { err('Usage: ado.js pr-comment <prId> <text> [--active]'); return; }
  const repoId = await resolveRepoId();
  const thread = await post(`/${PROJECT}/_apis/git/repositories/${repoId}/pullRequests/${prId}/threads?api-version=7.1`, {
    comments: [{ parentCommentId: 0, content: text, commentType: 1 }],
    status: active ? 'active' : 'closed',
  });
  const c = (thread.comments || [])[0] || {};
  out({ prId: Number(prId), threadId: thread.id, status: thread.status, commentId: c.id || null, text: c.content });
}

/**
 * Run a PR's build-policy checks again.
 *
 * The build policy is valid for a fixed time and re-queues only on a source push, so
 * a PR whose build is older than that cannot complete until the check runs again.
 * `build-queue refs/pull/N/merge` does not help: it starts a manual run, which the
 * policy does not count. This re-queues the policy's own evaluation, so the new run
 * is the policy's build and its result counts towards the PR.
 *
 * Only Build policy evaluations are touched. Reviewer, work-item and comment
 * policies are left as they are. A PR with no build evaluation is reported and
 * skipped. `all` covers every active PR; `--dry-run` reads and changes nothing.
 */
async function cmdPrRequeueChecks(args) {
  const dryRun = (args || []).includes('--dry-run');
  const target = (args || []).filter(a => a !== '--dry-run')[0];
  if (!target) { err('Usage: ado.js pr-requeue-checks <prId|all> [--dry-run]'); return; }
  const repoId = await resolveRepoId();
  const projectId = await resolveProjectId();
  let prIds;
  if (target === 'all') {
    const res = await get(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests?searchCriteria.status=active&$top=200&api-version=7.1`);
    prIds = (res.value || []).map(pr => pr.pullRequestId);
  } else if (/^\d+$/.test(target)) {
    prIds = [Number(target)];
  } else {
    err('Usage: ado.js pr-requeue-checks <prId|all> [--dry-run]');
    return;
  }
  const results = [];
  for (const prId of prIds) {
    const artifactId = encodeURIComponent(`vstfs:///CodeReview/CodeReviewId/${projectId}/${prId}`);
    const evals = (await get(`/${PROJECT}/_apis/policy/evaluations?artifactId=${artifactId}&api-version=7.1-preview.1`)).value || [];
    const builds = evals.filter(e => e.configuration && e.configuration.type && e.configuration.type.displayName === 'Build');
    if (builds.length === 0) { results.push({ prId, skipped: 'no build policy evaluation' }); continue; }
    for (const e of builds) {
      const ctx = e.context || {};
      const row = {
        prId,
        evaluationId: e.evaluationId,
        policy: e.configuration.settings ? e.configuration.settings.displayName : null,
        previousStatus: e.status,
        previousBuildId: ctx.buildId || null,
        previousExpired: ctx.isExpired === true,
      };
      if (dryRun) { results.push({ ...row, wouldRequeue: true }); continue; }
      try {
        await patch(`/${PROJECT}/_apis/policy/evaluations/${e.evaluationId}?api-version=7.1-preview.1`);
        // The PATCH answer carries no build id (measured on PR 560); read the evaluation
        // back, so the id printed is the build the policy now tracks.
        const after = await get(`/${PROJECT}/_apis/policy/evaluations/${e.evaluationId}?api-version=7.1-preview.1`);
        const actx = after.context || {};
        const buildId = actx.buildId || null;
        results.push({
          ...row, requeued: true, status: after.status, buildId,
          // Seen on PRs 586, 588 and 594: the re-queue is accepted but no build starts,
          // because a PR in merge conflict has no merge commit to build.
          ...(buildId ? {} : { note: 'no build started: check pr-status; a PR in conflicts has nothing to build' }),
        });
      } catch (ex) {
        results.push({ ...row, requeued: false, error: ex && ex.body ? (ex.body.message || ex.body) : String(ex) });
      }
    }
  }
  const failed = results.filter(r => r.requeued === false).length;
  out({
    dryRun, prs: prIds.length,
    requeued: results.filter(r => r.requeued === true).length,
    failed,
    skipped: results.filter(r => r.skipped).length,
    results,
  });
  if (failed > 0) process.exitCode = 1;
}

/**
 * List open PRs — the periodic "check the PR queue for failures" step.
 *
 * Reports `autoCompleteSetBy` and a derived `stalled` flag, because the one state
 * that silently strands a PR is invisible in every other column. **AzDO CLEARS
 * auto-complete whenever a PR falls into `conflicts`, and never restores it when
 * the conflict clears.** So a PR can sit at `mergeStatus: succeeded`, with a build
 * that passed hours ago, and never merge — while looking completely healthy.
 *
 * That is not hypothetical: it is exactly how one PR — the one the entire queue was
 * waiting on for its CD guard — stayed unmerged for a day. Nobody thinks to check
 * an absent field, so `stalled` states it outright rather than leaving it to be
 * inferred from a `null`.
 *
 * `stalled` is scoped to ACTIVE PRs: a completed or abandoned one has no reason to
 * carry an arm, and flagging those would train the reader to ignore the column.
 *
 * MEASURED, not assumed: I first wrote this defensively, testing the key's PRESENCE
 * separately in case this LIST endpoint returned a slimmer projection than the
 * single-PR endpoint `pr-status` uses — reasoning that treating an absent field as
 * "not armed" would flag every active PR. Running it disproved that. AzDO **omits
 * `autoCompleteSetBy` entirely when auto-complete is NOT set**, and includes it with a
 * display name when it is: PRs 21/18/14 (armed) carried the field, 22/20/17/16 had no
 * key at all — and those four were genuinely unarmed. Absence IS the signal.
 *
 * So the guard was actively harmful: it converted the exact state worth flagging into
 * "unknown" and hid it. A plain falsy check is correct here. Do not "harden" this back
 * into presence-testing without re-measuring the payload first.
 */
async function cmdPrList(status) {
  const repoId = await resolveRepoId();
  const st = status || 'active';
  const res = await get(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests?searchCriteria.status=${st}&api-version=7.1`);
  // Shape kept as a flat array — `pr-list` output is read by humans, agents and the
  // docs' own examples, so the new fields are additive rather than a re-nesting.
  out((res.value || []).map(pr => {
    const autoCompleteSetBy = pr.autoCompleteSetBy ? pr.autoCompleteSetBy.displayName : null;
    return {
      id: pr.pullRequestId, title: pr.title, status: pr.status, mergeStatus: pr.mergeStatus,
      autoCompleteSetBy,
      stalled: pr.status === 'active' && !autoCompleteSetBy,
      sourceRefName: pr.sourceRefName, targetRefName: pr.targetRefName,
      createdBy: pr.createdBy ? pr.createdBy.displayName : null,
    };
  }));
}

// ---------------------------------------------------------------------------
// 5b-bis. dupe-check
//
// WHY THIS EXISTS. On 2026-07-29 three sessions independently built the SAME
// What's New fold. The existing "never pick up an item
// already In Progress" rule did not help, because the collision happened at
// CREATE time: no work item existed yet to check against, and the work in
// flight was invisible from `git log origin/main` — it was sitting in unmerged
// branches and open PRs. One of the three then merged and invalidated a branch
// that had been converged onto another, forcing a second rework. Two reworks in
// one day, one structural gap.
//
// Checking was already possible with `list` + `pr-list` + `git branch -r`, but
// three commands whose output nobody correlates is a check that gets skipped.
// This is the one call.
// ---------------------------------------------------------------------------

/** Words too common in this repo's titles to carry any signal. */
const DUPE_STOPWORDS = new Set([
  'the','a','an','and','or','of','to','in','on','for','with','from','by','at','is','are','was','were',
  'be','been','it','its','that','this','these','those','not','no','but','as','if','so','than','then',
  'add','fix','fixes','fixed','update','updates','updated','make','makes','use','uses','when','which',
  'now','only','every','all','into','onto','out','up','down','new','one','two','same','after','before',
]);

/**
 * Tokenise a phrase into scoreable keywords.
 *
 * Kept deliberately dumb — lowercase, split on non-alphanumerics, drop stopwords
 * and 1–2 character fragments. A smarter stemmer would make the score harder to
 * reason about, and the output is meant to be JUDGED by a human/agent rather
 * than trusted as a verdict.
 */
function dupeTokens(phrase) {
  return [...new Set(
    String(phrase || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 2 && !DUPE_STOPWORDS.has(t)),
  )];
}

/** How many of `tokens` appear in `text`, plus which ones. */
function dupeScore(text, tokens) {
  const hay = String(text || '').toLowerCase();
  const hit = tokens.filter((t) => hay.includes(t));
  return { score: hit.length, matched: hit };
}

/**
 * Search open work items, active PRs and remote branches for work resembling
 * `phrase` — run this BEFORE `ado.js create`.
 *
 * Scores by keyword overlap and reports everything with at least one hit,
 * ordered by score, because the caller is better placed than a threshold to
 * judge whether "transcript delete" and "remove staged transcript" are the same
 * job. `minScore` (default 1) raises the bar for a broad phrase.
 *
 * Three failure modes are surfaced rather than swallowed, because a check that
 * reports "clean" when it did not actually look is worse than no check at all
 * (that trap has bitten this repo before): each source records `checked: false`
 * with a reason if it could not be read, and `verdict` says so.
 */
async function cmdDupeCheck(phrase, minScore) {
  if (!phrase) { err('Usage: ado.js dupe-check "<keywords>" [minScore]  — run BEFORE create'); return; }
  const tokens = dupeTokens(phrase);
  if (tokens.length === 0) {
    err(`Usage: ado.js dupe-check "<keywords>" — "${phrase}" is all stopwords/short fragments; give distinctive words`);
    return;
  }
  const floor = Number(minScore) > 0 ? Number(minScore) : 1;

  const result = { phrase, tokens, minScore: floor };
  const problems = [];

  // --- open work items -----------------------------------------------------
  try {
    const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' AND [System.State] NOT IN ('Done','Closed','Removed') ORDER BY [System.ChangedDate] DESC`;
    const res = await post(`/${PROJECT}/_apis/wit/wiql?api-version=7.1`, { query: wiql });
    const ids = (res.workItems || []).map((w) => w.id).slice(0, 200);
    let items = [];
    if (ids.length) {
      const batch = await post(`/_apis/wit/workitemsbatch?api-version=7.1`, {
        ids,
        fields: ['System.Id','System.Title','System.State','System.AssignedTo','System.WorkItemType'],
      });
      items = batch.value || [];
    }
    const matches = items
      .map((wi) => {
        const f = wi.fields || {};
        const { score, matched } = dupeScore(f['System.Title'], tokens);
        return {
          id: wi.id, title: f['System.Title'], state: f['System.State'],
          type: f['System.WorkItemType'],
          assignedTo: f['System.AssignedTo'] ? f['System.AssignedTo'].displayName : null,
          score, matched,
          // The loudest signal: an item someone is actively holding. Never pick
          // one of these up — it is owned, possibly by a concurrent session of
          // your own identity.
          held: WORKING_STATES.includes(f['System.State']),
        };
      })
      .filter((m) => m.score >= floor)
      .sort((a, b) => b.score - a.score || (b.held ? 1 : 0) - (a.held ? 1 : 0));
    result.workItems = { checked: true, scanned: items.length, matches };
  } catch (e) {
    result.workItems = { checked: false, reason: `work-item query failed: ${e.message}`, matches: [] };
    problems.push('work items');
  }

  // --- active PRs ----------------------------------------------------------
  try {
    const repoId = await resolveRepoId();
    const res = await get(`/${PROJECT}/_apis/git/repositories/${repoId}/pullrequests?searchCriteria.status=active&api-version=7.1`);
    const prs = res.value || [];
    const matches = prs
      .map((pr) => {
        const branch = String(pr.sourceRefName || '').replace('refs/heads/', '');
        // Score title AND branch name: a PR titled in prose can still betray
        // itself through a slugged branch, and vice versa.
        const { score, matched } = dupeScore(`${pr.title} ${branch}`, tokens);
        return {
          id: pr.pullRequestId, title: pr.title, branch,
          mergeStatus: pr.mergeStatus,
          createdBy: pr.createdBy ? pr.createdBy.displayName : null,
          score, matched,
        };
      })
      .filter((m) => m.score >= floor)
      .sort((a, b) => b.score - a.score);
    result.pullRequests = { checked: true, scanned: prs.length, matches };
  } catch (e) {
    result.pullRequests = { checked: false, reason: `PR query failed: ${e.message}`, matches: [] };
    problems.push('pull requests');
  }

  // --- remote branches -----------------------------------------------------
  // Local `git branch -r` rather than the REST refs endpoint: it needs no extra
  // PAT scope, and a stale local remote-tracking list is itself worth knowing
  // about. Note this reads the last fetch, so an un-fetched branch is invisible
  // — hence the fetchedAt note below.
  try {
    // resolved rather than assumed on PATH — this source failed on every
    // PowerShell run, and it is the only one that sees an unmerged remote branch.
    const raw = git(['branch', '-r', '--format=%(refname:short)']);
    const branches = raw.split('\n').map((b) => b.trim()).filter(Boolean)
      .filter((b) => !b.includes('->') && b !== 'origin/main');
    const matches = branches
      .map((b) => {
        const { score, matched } = dupeScore(b, tokens);
        return { branch: b, score, matched };
      })
      .filter((m) => m.score >= floor)
      .sort((a, b) => b.score - a.score);
    result.branches = {
      checked: true, scanned: branches.length, matches,
      note: 'reads remote-tracking refs from your last fetch — run `git fetch --prune` first for a current answer',
    };
  } catch (e) {
    // Explicitly NOT an empty match list: "git unavailable" and "nothing
    // matched" must never look the same.
    // no longer "(git on PATH?)" — resolveGit() tries more than PATH, so
    // e.message names what was actually attempted. A hint that understates the
    // search sends the reader to fix the wrong thing.
    result.branches = { checked: false, reason: `git branch -r failed: ${e.message}`, matches: [] };
    problems.push('remote branches');
  }

  const hits = result.workItems.matches.length + result.pullRequests.matches.length + result.branches.matches.length;
  const held = result.workItems.matches.filter((m) => m.held);
  result.verdict = problems.length
    ? `INCONCLUSIVE — could not check ${problems.join(' + ')}; ${hits} match(es) among the sources that DID answer. Do not read this as clean.`
    : hits === 0
      ? 'no overlap found — safe to create'
      : held.length
        ? `${hits} possible overlap(s), and ${held.length} is/are HELD (${held.map((m) => `#${m.id} ${m.state}`).join(', ')}) — do NOT create a duplicate or pick those up`
        : `${hits} possible overlap(s) — read them before creating`;
  out(result);
}

// ---------------------------------------------------------------------------
// 5c. Branch policy commands (the build-validation policy that makes
//     pr-set-auto-complete actually wait on something, rather than merging
//     the instant it's called). Requires the PAT to carry "Code (Read &
//     Write)" — the same scope pr-create needs — since policy configs live
//     under the Git/Policy API surface.
// ---------------------------------------------------------------------------

/** Fixed, documented Azure DevOps policy-type GUID for "Build" (build validation). */
const BUILD_VALIDATION_POLICY_TYPE_ID = '0609b952-1397-4640-95ec-e00a01b2c241';

/** List policy configurations, optionally filtered to a branch (default: main). */
/**
 * read, or set, the TIMEOUT on an environment's Approval check.
 *
 *   ado.js env-approval-timeout Production          # read-only: prints the approval check(s)
 *   ado.js env-approval-timeout Production 15       # sets the timeout to 15 minutes, then READS IT BACK
 *
 * WHY. Owner decision 2026-09-21: shorten the Production approval timeout at source, so a
 * build nobody approves stops holding the `trigger: batch` queue for ~2 hours. It is an Azure DevOps
 * Environment setting, not repo content, so until now nothing here could apply or even read it -
 * and the measured parks (~120 min on builds 2470/2471, 2026-09-29) showed it was never applied.
 *
 * ⚠ CONVERGES CONTENT, NOT EXISTENCE (CLAUDE.md Verification Discipline). After the PATCH it re-reads
 * the check and compares the timeout it asked for with the timeout the server holds, and FAILS if they
 * differ - a 200 on the write is not evidence the value took.
 * ⚠ It changes ONLY `timeout`. Approvers, instructions and every other setting are sent back exactly
 * as read, so this cannot quietly remove an approver or switch the gate off.
 * ⚠ It refuses when the environment has no Approval check, or more than one - it will not guess which.
 */
async function cmdEnvApprovalTimeout(envName, minutesArg) {
  if (!envName) { err('Usage: ado.js env-approval-timeout <environment> [minutes]'); return; }
  const envs = await get(`/${PROJECT}/_apis/distributedtask/environments?name=${encodeURIComponent(envName)}&api-version=7.1`);
  const env = (envs.value || []).find((e) => String(e.name).toLowerCase() === envName.toLowerCase());
  if (!env) { err(`No environment named "${envName}" in ${PROJECT}.`); return; }
  const listPath = `/${PROJECT}/_apis/pipelines/checks/configurations?resourceType=environment&resourceId=${env.id}&$expand=settings&api-version=7.1-preview.1`;
  const approvals = (await get(listPath)).value?.filter((c) => c.type && String(c.type.name).toLowerCase() === 'approval') ?? [];
  const summary = (c) => ({ checkId: c.id, timeoutMinutes: c.timeout, approvers: (c.settings?.approvers || []).map((a) => a.displayName || a.id), minRequiredApprovers: c.settings?.minRequiredApprovers });
  if (minutesArg === undefined) { out({ environment: env.name, environmentId: env.id, approvalChecks: approvals.map(summary) }); return; }

  const minutes = Number(minutesArg);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) { err('minutes must be a whole number between 1 and 43200 (30 days).'); return; }
  if (approvals.length !== 1) { err(`Expected exactly one Approval check on "${env.name}", found ${approvals.length} - refusing to guess which to change.`); return; }
  const before = approvals[0];
  const body = { id: before.id, type: before.type, settings: before.settings, resource: before.resource, timeout: minutes };
  await patch(`/${PROJECT}/_apis/pipelines/checks/configurations/${before.id}?api-version=7.1-preview.1`, body);

  // Read it back from the COLLECTION the pipeline reads, not the write's own response.
  const after = ((await get(listPath)).value || []).find((c) => c.id === before.id);
  if (!after || after.timeout !== minutes) {
    err(`The PATCH was accepted but the check now reads timeout=${after ? after.timeout : 'MISSING'}, not ${minutes}.`);
    return;
  }
  const sameApprovers = JSON.stringify(summary(after).approvers) === JSON.stringify(summary(before).approvers);
  out({ environment: env.name, checkId: after.id, timeoutMinutesBefore: before.timeout, timeoutMinutesAfter: after.timeout, approversUnchanged: sameApprovers });
}

async function cmdBranchPolicyList(branch) {
  const res = await get(`/${PROJECT}/_apis/policy/configurations?api-version=7.1`);
  const ref = `refs/heads/${branch || 'main'}`;
  const rows = (res.value || [])
    .filter((p) => JSON.stringify(p.settings.scope || []).includes(ref))
    .map((p) => ({
      id: p.id, type: p.type && p.type.displayName, isEnabled: p.isEnabled,
      isBlocking: p.isBlocking, settings: p.settings,
    }));
  out(rows);
}

/**
 * build-service-can-push [branch=main] — may a pipeline push commits to this branch? (PODGovernance #8589)
 * Reads, without changing anything, the Git permissions on the branch of the two build service
 * identities a pipeline can run as (project scope and collection scope). With a blocking branch
 * policy a push also needs "Bypass policies when pushing". Exit 1 when the answer is no, so a script
 * can act on it; the verdict names the setting to change.
 */
async function cmdBuildServiceCanPush(branch) {
  const { GIT_NAMESPACE, branchToken, readBits, pushVerdict } = require('./lib/git-permissions.cjs');
  const name = (branch || 'main').replace(/^refs\/heads\//, '');
  const repoId = await resolveRepoId();
  const project = await get(`/_apis/projects/${PROJECT}?api-version=7.1`);
  const token = branchToken(project.id, repoId, name);
  const policies = await get(`/${PROJECT}/_apis/policy/configurations?api-version=7.1`);
  const ref = `refs/heads/${name}`;
  const branchHasPolicy = (policies.value || []).some((p) => p.isEnabled && p.isBlocking
    && JSON.stringify((p.settings && p.settings.scope) || []).includes(ref));
  const rows = [];
  for (const n of [`${project.name} Build Service (${ORG})`, `Project Collection Build Service (${ORG})`]) {
    const ids = await get(`/_apis/identities?searchFilter=General&filterValue=${encodeURIComponent(n)}&queryMembership=None&api-version=7.1`,
      `https://vssps.dev.azure.com/${ORG}`);
    const id = (ids.value || []).find((i) => i.providerDisplayName === n || i.customDisplayName === n) || (ids.value || [])[0];
    if (!id) { rows.push({ name: n, found: false }); continue; }
    const acl = await get(`/_apis/accesscontrollists/${GIT_NAMESPACE}?token=${encodeURIComponent(token)}`
      + `&descriptors=${encodeURIComponent(id.descriptor)}&includeExtendedInfo=true&recurse=false&api-version=7.1`);
    const aces = ((acl.value || [])[0] || {}).acesDictionary || {};
    const info = (aces[id.descriptor] && aces[id.descriptor].extendedInfo) || {};
    rows.push({ name: n, found: true, ...readBits(info.effectiveAllow, info.effectiveDeny), branchHasPolicy });
  }
  const v = pushVerdict(rows, name);
  out({ branch: name, branchHasPolicy, identities: rows, ...v });
  if (!v.ok) process.exitCode = 1;
}

/**
 * Create a build-validation branch policy on `branch` (default main) requiring
 * pipeline `buildDefinitionId` to pass before a PR can complete. This is what
 * gives pr-set-auto-complete a real check to wait on — without it, auto-complete
 * merges immediately (verified empirically on three PRs: zero policies
 * existed, so all three PRs completed with nothing validated).
 */
async function cmdBranchPolicyBuildCreate(buildDefinitionId, branch, displayName) {
  if (!buildDefinitionId) { err('Usage: ado.js branch-policy-build-create <buildDefinitionId> [branch=main] [displayName]'); return; }
  const repoId = await resolveRepoId();
  const body = {
    isEnabled:  true,
    isBlocking: true,
    type: { id: BUILD_VALIDATION_POLICY_TYPE_ID },
    settings: {
      buildDefinitionId: parseInt(buildDefinitionId, 10),
      queueOnSourceUpdateOnly: true,
      manualQueueOnly: false,
      displayName: displayName || 'CI - Build and Test',
      validDuration: 0,
      scope: [{ repositoryId: repoId, refName: `refs/heads/${branch || 'main'}`, matchKind: 'exact' }],
    },
  };
  const policy = await post(`/${PROJECT}/_apis/policy/configurations?api-version=7.1`, body);
  out({ id: policy.id, isEnabled: policy.isEnabled, isBlocking: policy.isBlocking, settings: policy.settings });
}

async function cmdBranchPolicyDelete(policyId) {
  if (!policyId) { err('Usage: ado.js branch-policy-delete <policyId>'); return; }
  await request('DELETE', `${BASE_URL}/${PROJECT}/_apis/policy/configurations/${policyId}?api-version=7.1`);
  out({ deleted: true, id: policyId });
}

async function cmdTeams() {
  const res = await get(`/_apis/projects/${PROJECT}/teams?api-version=7.1`);
  out((res.value || []).map(t => ({ id: t.id, name: t.name, description: t.description })));
}

async function cmdSprint(teamName) {
  // Default to first team if not specified
  if (!teamName) {
    const teams = await get(`/_apis/projects/${PROJECT}/teams?api-version=7.1`);
    const first = (teams.value || [])[0];
    if (!first) { err('No teams found'); return; }
    teamName = first.name;
  }
  const res = await get(`/${PROJECT}/${encodeURIComponent(teamName)}/_apis/work/teamsettings/iterations?$timeframe=current&api-version=7.1`);
  const iters = res.value || [];
  if (iters.length === 0) { out({ team: teamName, currentSprint: null }); return; }
  const cur = iters[0];
  out({ team: teamName, currentSprint: { id: cur.id, name: cur.name, startDate: cur.attributes?.startDate, finishDate: cur.attributes?.finishDate, path: cur.path } });
}

async function cmdRepos() {
  const res = await get(`/${PROJECT}/_apis/git/repositories?api-version=7.1`);
  out((res.value || []).map(r => ({ id: r.id, name: r.name, defaultBranch: r.defaultBranch, remoteUrl: r.remoteUrl })));
}

// ---------------------------------------------------------------------------
// 6a-ii. Dashboards
//   A dashboard belongs to a TEAM, so its routes carry the team name. The Azure Repos activity
//   dashboard is built by dashboard-repos-stats from the Git and Build APIs, into Markdown widgets
//   (scripts/lib/repos-stats.cjs), so it never depends on another widget's undocumented settings.
// ---------------------------------------------------------------------------
const DASHBOARD_API = 'api-version=7.1-preview.3';
const DEFAULT_TEAM  = process.env['ADO_TEAM'] || `${PROJECT} Team`;
const dashboardsPath = (team) => `/${PROJECT}/${encodeURIComponent(team || DEFAULT_TEAM)}/_apis/dashboard/dashboards`;
const dashboardUrl   = (team, id) => `${BASE_URL}/${PROJECT}/_dashboards/dashboard/${id}`;

async function cmdDashboards(team) {
  const res = await get(`${dashboardsPath(team)}?${DASHBOARD_API}`);
  // No widget count: the list answer leaves widgets out, so it would read 0 for every dashboard.
  out((res.value || res.dashboardEntries || []).map((d) => ({ id: d.id, name: d.name, url: dashboardUrl(team, d.id) })));
}

/** The widget catalogue, so a spec names real contribution ids rather than remembered ones. */
async function cmdDashboardWidgetTypes(filter) {
  // The query parameter is `$scope` (with the dollar); without it the route answers 404.
  const res = await get(`/${PROJECT}/_apis/dashboard/widgettypes?$scope=project_Team&api-version=7.1-preview.1`);
  const f = (filter || '').toLowerCase();
  out((res.widgetTypes || res.value || [])
    .map((w) => ({ id: w.contributionId || w.id, name: w.name, sizes: (w.supportedSizes || []).map((s) => `${s.columnSpan}x${s.rowSpan}`) }))
    .filter((w) => !f || `${w.id} ${w.name}`.toLowerCase().includes(f)));
}

/**
 * Create the team's dashboard called `name`, or, when it already exists, replace its widgets.
 * Reads it back and compares, so success is checked against the dashboard rather than taken from
 * the write's answer.
 */
async function saveDashboard(team, name, description, widgets) {
  const list = await get(`${dashboardsPath(team)}?${DASHBOARD_API}`);
  const existing = (list.value || list.dashboardEntries || []).find((d) => d.name === name);
  let saved;
  if (existing) {
    const current = await get(`${dashboardsPath(team)}/${existing.id}?${DASHBOARD_API}`);
    saved = await request('PUT', `${BASE_URL}${dashboardsPath(team)}/${existing.id}?${DASHBOARD_API}`, {
      id: current.id, name, description, eTag: current.eTag, refreshInterval: 0, widgets,
    });
  } else {
    saved = await post(`${dashboardsPath(team)}?${DASHBOARD_API}`, { name, description, refreshInterval: 0, widgets });
  }
  const back = await get(`${dashboardsPath(team)}/${saved.id}?${DASHBOARD_API}`);
  const stored = new Map((back.widgets || []).map((w) => [w.name, w]));
  const missing = widgets.filter((w) => !stored.has(w.name) || stored.get(w.name).settings !== w.settings).map((w) => w.name);
  // say HOW a stored widget differs (its length, and the text where it first differs), so a
  // mismatch can be read without a second tool.
  const differences = missing.filter((n) => stored.has(n)).map((n) => {
    const sent = widgets.find((w) => w.name === n).settings;
    const kept = String(stored.get(n).settings || '');
    let i = 0;
    while (i < Math.min(sent.length, kept.length) && sent[i] === kept[i]) i += 1;
    return { name: n, sentLength: sent.length, storedLength: kept.length, firstDifferenceAt: i, sentThere: sent.slice(i, i + 40), storedThere: kept.slice(i, i + 40) };
  });
  return { action: existing ? 'replaced' : 'created', id: back.id, name: back.name, url: dashboardUrl(team, back.id), widgets: [...stored.keys()], missingOrDifferent: missing, ...(differences.length ? { differences } : {}) };
}

/**
 * Read every page of a Git list endpoint. The two endpoints page differently: commits take
 * `searchCriteria.$top`/`$skip`, pushes take plain `$top`/`$skip` and silently ignore the other
 * form (it returned its default 100 and the loop stopped, hiding every older push).
 */
async function getAllPages(endpoint, pageSize, cap, prefix = '') {
  const all = [];
  for (let skip = 0; skip < cap; skip += pageSize) {
    const sep = endpoint.includes('?') ? '&' : '?';
    const res = await get(`${endpoint}${sep}${prefix}$top=${pageSize}&${prefix}$skip=${skip}`);
    const page = res.value || [];
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

/**
 * the Azure Repos activity dashboard. Reads commits to main (30 days), pushes, branches,
 * pull requests and the pipeline's runs on main (14 days), and writes them as Markdown widgets on
 * the team dashboard "Azure Repos activity". Run again to refresh. --dry-run prints the widgets
 * and writes nothing.
 */
async function cmdDashboardReposStats(args) {
  const { buildReposDashboardWidgets, parseNumstat } = require('./lib/repos-stats.cjs');
  const dryRun = args.includes('--dry-run');
  const team = args.find((a) => !a.startsWith('--'));
  const now = new Date().toISOString();
  const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
  const repos = await get(`/${PROJECT}/_apis/git/repositories?api-version=7.1`);
  const repo = (repos.value || []).find((r) => r.name === PROJECT) || (repos.value || [])[0];
  if (!repo) err('no repository found');
  const repoPath = `/${PROJECT}/_apis/git/repositories/${repo.id}`;
  const branch = String(repo.defaultBranch || 'refs/heads/main').replace(/^refs\/heads\//, '');

  const commitRows = await getAllPages(
    `${repoPath}/commits?searchCriteria.itemVersion.version=${encodeURIComponent(branch)}&searchCriteria.fromDate=${encodeURIComponent(daysAgo(30))}&api-version=7.1`, 1000, 20000, 'searchCriteria.');
  const pushRows = await getAllPages(`${repoPath}/pushes?searchCriteria.fromDate=${encodeURIComponent(daysAgo(14))}&api-version=7.1`, 1000, 20000, '');
  const refs = await get(`${repoPath}/refs?filter=heads/&api-version=7.1`);
  const prs = await get(`${repoPath}/pullrequests?searchCriteria.status=all&$top=1000&api-version=7.1`);
  const builds = await get(`/${PROJECT}/_apis/build/builds?branchName=${encodeURIComponent(`refs/heads/${branch}`)}&minTime=${encodeURIComponent(daysAgo(14))}&$top=1000&api-version=7.1`);

  // Lines added and deleted: the commits API counts files, never lines, so they come from git
  // (main is fetched first, so the local copy is current). On any git failure the tables say
  // "not available" rather than showing a made-up zero.
  let lines = null;
  let linesNote = null;
  try {
    git(['fetch', '-q', 'origin', branch], { timeout: 120_000 });
    const raw = git(['log', `origin/${branch}`, `--since=${daysAgo(30)}`, '--numstat', '--format=@@%cI'], { maxBuffer: 512 * 1024 * 1024 });
    lines = parseNumstat(raw);
  } catch (e) {
    linesNote = `line counts not available: ${String(e?.message || e).split('\n')[0]}`;
  }
  const widgets = buildReposDashboardWidgets({
    now,
    repoName: repo.name,
    lines,
    commits: commitRows.map((c) => ({ date: c.committer?.date || c.author?.date, subject: c.comment || '', add: c.changeCounts?.Add || 0, edit: c.changeCounts?.Edit || 0, del: c.changeCounts?.Delete || 0 })),
    pushes: pushRows.map((p) => ({ date: p.date })),
    branches: (refs.value || []).map((r) => r.name),
    pullRequests: (prs.value || []).map((p) => ({ status: p.status })),
    builds: (builds.value || []).map((b) => ({ result: b.result || null, reason: b.reason })),
  });
  const counts = {
    commits30d: commitRows.length, pushes14d: pushRows.length, branches: (refs.value || []).length,
    pullRequests: (prs.value || []).length, runs14d: (builds.value || []).length,
    gitCommits30d: lines ? lines.length : null, ...(linesNote ? { linesNote } : {}),
  };
  if (dryRun) { out({ dryRun: true, counts, widgets: widgets.map((w) => ({ name: w.name, position: w.position, size: w.size, markdown: w.settings })) }); return; }
  const saved = await saveDashboard(team, 'Azure Repos activity',
    // At most 128 characters: the API refuses a longer description (VS403360).
    'Repo activity: commits, pushes, kinds of change, branches, PRs, runs on main. Refresh: ado.js dashboard-repos-stats',
    widgets);
  out({ ...saved, counts });
}

/**
 * the "CI/CD status" dashboard (owner request 2026-11-29): the environments and the version
 * each serves, how far Production is behind main, the pipeline's recent runs and their stages, the
 * coverage gate, the E2E results, the pipeline-red bugs, the phone app's over-the-air updates, the
 * build agents and the schedule. The figures come from this script's own subcommands, run as child
 * processes so each keeps its own checks (the deploy JOBS, not the stage roll-up, #3664), and from
 * the servers' version endpoints. Markdown widgets (scripts/lib/cicd-dashboard.cjs). --dry-run
 * prints the widgets and writes nothing. [team] [--runs N] (default 10).
 */
async function cmdDashboardCicdStatus(args) {
  const { execFileSync } = require('child_process');
  const { buildCicdDashboardWidgets, stageStates, phoneAppCounts } = require('./lib/cicd-dashboard.cjs');
  const { parseGateLog } = require('./lib/coverage-gate.cjs');
  const dryRun = args.includes('--dry-run');
  const ri = args.indexOf('--runs');
  const runCount = ri >= 0 ? Math.max(1, Math.min(25, Number(args[ri + 1]) || 10)) : 10;
  const team = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--runs');
  const notes = [];
  /** Run one of this script's own subcommands; its JSON answer, its text, or null on a failure. */
  const self = (cmdArgs, { json = true } = {}) => {
    try {
      const text = execFileSync(process.execPath, [__filename, ...cmdArgs], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
      return json ? JSON.parse(text) : text;
    } catch (e) {
      notes.push(`${cmdArgs[0]} ${cmdArgs.slice(1).join(' ')}: ${String(e?.message || e).split('\n')[0].slice(0, 160)}`);
      return null;
    }
  };

  // Environments: each server reports its own release number.
  // Config "dashboard": { "site": "https://host", "environments": [{ "env": "Production",
  //   "path": "MyApp", "apps": [["API","api/health"],["Web","version.json"]] }],
  //   "mockup": { "path": "Drafts/", "versionPattern": "Iteration (v\\d+)" }, "mobileAppJson": "src/mobile/app.json" }
  const SITE = String(cfg('dashboard.site', '')).replace(/\/+$/, '');
  const readVersion = async (url, pick) => {
    try {
      const r = await fetch(url, { signal: globalThis.AbortSignal.timeout(20_000) });
      const t = await r.text();
      return { up: r.ok, version: r.ok ? pick(t) : null };
    } catch { return { up: false, version: null }; }
  };
  const fromJson = (t) => { try { const j = JSON.parse(t); return j.version || j.buildNumber || null; } catch { return null; } };
  const environments = [];
  if (!SITE) notes.push('environments: no "dashboard.site" in ado.config.json, so no server versions were read');
  for (const e of SITE ? cfg('dashboard.environments', []) : []) {
    for (const [app, p] of e.apps || [['API', 'api/health'], ['Web', 'version.json']]) {
      const v = await readVersion(`${SITE}/${e.path}/${p}`, fromJson);
      environments.push({ env: e.env, app, address: app === 'Web' ? `${SITE}/${e.path}/` : `${SITE}/${e.path}/${p}`, ...v });
    }
  }
  const mockCfg = cfg('dashboard.mockup', null);
  if (SITE && mockCfg && mockCfg.path) {
    const re = new RegExp(mockCfg.versionPattern || 'Iteration (v\\d+)');
    const mp = String(mockCfg.path).replace(/^\/+|\/+$/g, '');
    const mock = await readVersion(`${SITE}/${mp}/index.html`, (t) => { const m = re.exec(t); return m ? `iteration ${m[1] || m[0]}` : null; });
    environments.push({ env: 'Mockup site', app: mockCfg.app || 'Mockup', address: `${SITE}/${mp}/`, ...mock });
  }

  const lag = self(['prod-lag']);
  const prodLag = lag && lag.lastProductionDeploy ? {
    build: lag.lastProductionDeploy.id, number: lag.lastProductionDeploy.buildNumber, finishTime: lag.lastProductionDeploy.finishTime,
    commitsBehind: lag.triggerPathCommitsSince, verdict: lag.verdict,
  } : null;

  // The main pipeline's runs (the build list also holds the dashboard-refresh pipeline's).
  const listed = self(['builds', '40']) || [];
  const mainRuns = listed.filter((b) => b.definition === PROJECT).slice(0, runCount);
  const runs = [];
  const stages = [];
  const coverage = [];
  const e2e = [];
  for (const b of mainRuns) {
    const st = self(['build-status', String(b.id)]) || {};
    // A cancelled run is one of two things: a release that skipped itself while another ran
    // (tagged release-skipped, #7136), or a run that FAILED and was then cancelled by fail-fast
    //, whose stage reads canceled while a job inside it failed. Say which.
    let effective = st.effective || null;
    let why = '';
    if (b.result === 'canceled') {
      let tags = [];
      try { tags = (await get(`/${PROJECT}/_apis/build/builds/${b.id}?api-version=7.1`)).tags || []; } catch { /* tags unread: left as cancelled */ }
      if (tags.includes('release-skipped')) effective = 'skipped itself';
      else {
        const errs = self(['build-errors', String(b.id)]);
        const failedRec = errs && (errs.failedRecords || []).find((r) => r.result === 'failed' && r.type !== 'Stage');
        if (failedRec) { effective = 'failed'; why = failedRec.name; }
      }
    } else if (b.result === 'failed') {
      const errs = self(['build-errors', String(b.id)]);
      const failedRec = errs && (errs.failedRecords || []).find((r) => r.result === 'failed' && r.type !== 'Stage');
      if (failedRec) why = failedRec.name;
    }
    runs.push({
      id: b.id, number: b.buildNumber, reason: b.reason, queueTime: b.queueTime, status: b.status, result: b.result || null,
      minutes: b.elapsedMinutes, effective, why, url: b.web,
      deployedToDev: typeof st.deployedToDev === 'boolean' ? st.deployedToDev : null,
      e2eRan: typeof st.e2eRan === 'boolean' ? st.e2eRan : null,
      deployedToProduction: typeof st.deployedToProduction === 'boolean' ? st.deployedToProduction : null,
    });
    const tm = self(['build-timings', String(b.id)]);
    const stageRows = tm ? (tm.timings || []).filter((r) => r.type === 'Stage') : [];
    stages.push({ build: b.id, states: stageStates(stageRows) });
    const gate = stageRows.find((r) => String(r.name).startsWith('Coverage quality gate'));
    if (gate && ['succeeded', 'failed'].includes(gate.state)) {
      const log = self(['build-step-log', String(b.id), 'Coverage quality gate'], { json: false });
      const parsed = log ? parseGateLog(log) : null;
      if (parsed && parsed.readable) coverage.push({ build: b.id, number: b.buildNumber, ...parsed });
    }
    if (st.e2eRan) {
      const tf = self(['build-testfailures', String(b.id)]);
      if (tf && Number.isFinite(tf.totalTests)) e2e.push({ build: b.id, total: tf.totalTests, failed: tf.failed || 0 });
    }
  }

  const bugs = (self(['query', "SELECT [System.Id] FROM WorkItems WHERE [System.WorkItemType] = 'Bug' AND ([System.Tags] CONTAINS 'pipeline-red' OR [System.Tags] CONTAINS 'nightly-red') ORDER BY [System.Id] DESC"]) || [])
    // The query answer comes back by id ascending whatever the ORDER BY says, so sort here.
    .sort((x, y) => y.id - x.id).slice(0, 8).map((w) => ({ id: w.id, state: w.state, title: w.title }));

  // The phone app: the newest run carrying each publish's tag, and what its publish step printed.
  const mobile = [];
  for (const [channel, tag, api] of [['production', 'mobile-deployed', 'live'], ['preview', 'mobile-dev-deployed', 'Dev']]) {
    let run = null;
    try {
      const res = await get(`/${PROJECT}/_apis/build/builds?tagFilters=${tag}&statusFilter=completed&queryOrder=finishTimeDescending&$top=1&api-version=7.1`);
      run = (res.value || [])[0] || null;
    } catch (e) { notes.push(`builds tagged ${tag}: ${String(e?.message || e).split('\n')[0]}`); }
    // ios: the iPhone's update group on this channel (owner request 2026-12-05), beside Android's.
    // androidApps / iosApps (#7617): how many installed apps (not failed) have the update's runtime version, read from the
    // publish step's own lines; null = the log did not say.
    const row = { channel, api, build: run ? run.id : null, number: run ? run.buildNumber : null, group: null, runtime: null, ios: null, androidApps: null, iosApps: null };
    if (run) {
      const log = self(['build-step-log', String(run.id), 'Publish the'], { json: false }) || '';
      // Each step's section starts "===== <step name> (...)"; the Dev step's name says Dev.
      for (const section of log.split(/^===== /m).slice(1)) {
        const isDev = /^Publish the Dev update/.test(section);
        if (isDev !== (channel === 'preview')) continue;
        const apps = phoneAppCounts(section);
        if (row.androidApps === null) row.androidApps = apps.androidApps;
        if (row.iosApps === null) row.iosApps = apps.iosApps;
        // One line per platform: "Published update group <g> for runtime <r> on <platform>".
        for (const m of section.matchAll(/Published update group (\S+) for runtime (\S+)(?: on (\w+))?/g)) {
          if (m[3] === 'ios') { if (!row.ios) row.ios = { group: m[1], runtime: m[2] }; }
          else if (!row.group) { row.group = m[1]; row.runtime = m[2]; }
        }
      }
    }
    mobile.push(row);
  }

  const agentsRaw = self(['agents']);
  const agents = agentsRaw ? { verdict: agentsRaw.verdict, agents: (agentsRaw.agents || []).map((a) => ({ name: a.name, status: a.status, enabled: a.enabled, running: a.running })) } : null;

  // The schedule, read from the pipeline file itself so it cannot drift from it.
  const schedule = [];
  try {
    const yml = fs.readFileSync(path.join(PROJECT_ROOT, PIPELINE_FILE), 'utf8').replace(/\r\n/g, '\n');
    const re = /^- cron: "(\S+) (\S+) \* \* \*"\n\s+displayName: (.+)$/gm;
    for (const m of yml.matchAll(re)) schedule.push({ hours: `${m[2].split(',').map((h) => h.padStart(2, '0')).join(', ')}:${m[1].padStart(2, '0')}`, name: m[3].replace(/^['"]|['"]$/g, '') });
  } catch (e) { notes.push(`schedule: ${String(e?.message || e)}`); }

  // the phone app's own version, for its rows in the environments table.
  let mobileApp = null;
  const mobileJson = cfg('dashboard.mobileAppJson', null);
  if (mobileJson) {
    try { mobileApp = { version: JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, mobileJson), 'utf8')).expo.version || null }; }
    catch (e) { notes.push(`${mobileJson}: ${String(e?.message || e).split(/\r?\n/)[0]}`); }
  }
  const data = { now: new Date().toISOString(), environments, prodLag, runs, stages, coverage, e2e, bugs, mobile, mobileApp, agents, schedule };
  const widgets = buildCicdDashboardWidgets(data);
  if (dryRun) { out({ dryRun: true, notes, data, widgets: widgets.map((w) => ({ name: w.name, position: w.position, size: w.size, markdown: w.settings })) }); return; }
  const saved = await saveDashboard(team, 'CI/CD status',
    // At most 128 characters (VS403360).
    'Environments, versions, runs, stages, coverage, E2E, pipeline bugs, phone app. Refresh: ado.js dashboard-cicd-status',
    widgets);
  out({ ...saved, notes });
}

/**
 * PODGovernance #8539: the "Overview" dashboard, a 360° view of delivery from requirement to Production.
 * Reads the open work items (with how many were raised and done in 7 days), the commits on main in 7
 * days, and the CI/CD status command's own data (runs, coverage, E2E, environments, Production lag),
 * and writes them as Markdown widgets on the team dashboard "Overview". Run again to refresh.
 * --dry-run prints the widgets and writes nothing.
 */
async function cmdDashboardOverview(args) {
  const { execFileSync } = require('child_process');
  const { buildOverviewDashboardWidgets, commitFacts } = require('./lib/overview-dashboard.cjs');
  const dryRun = args.includes('--dry-run');
  const team = args.find((a) => !a.startsWith('--'));
  const now = new Date().toISOString();
  const notes = [];
  const wiql = async (q) => ((await post(`/${PROJECT}/_apis/wit/wiql?api-version=7.1`, { query: q })).workItems || []).map((w) => w.id);

  // Requirements: every open item (batched, 200 at a time), and the week's flow in and out.
  const workItems = { open: [], createdLast7: null, closedLast7: null };
  try {
    const ids = await wiql(`SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' AND [System.State] NOT IN ('Done','Closed','Removed') AND [System.WorkItemType] IN ('Product Backlog Item','Bug','Task','Feature','Epic','User Story') ORDER BY [System.Id] ASC`);
    for (let i = 0; i < ids.length; i += 200) {
      const batch = await post('/_apis/wit/workitemsbatch?api-version=7.1', {
        ids: ids.slice(i, i + 200),
        fields: ['System.Id', 'System.WorkItemType', 'System.Title', 'System.State', 'System.AssignedTo', 'System.Tags', 'System.CreatedDate'],
      });
      for (const w of batch.value || []) {
        const fl = w.fields || {};
        workItems.open.push({ id: w.id, type: fl['System.WorkItemType'], state: fl['System.State'], title: fl['System.Title'],
          assignedTo: fl['System.AssignedTo'] ? (fl['System.AssignedTo'].displayName || String(fl['System.AssignedTo'])) : null,
          tags: fl['System.Tags'] || '', createdDate: fl['System.CreatedDate'] });
      }
    }
    workItems.createdLast7 = (await wiql(`SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' AND [System.CreatedDate] >= @Today - 7`)).length;
    workItems.closedLast7 = (await wiql(`SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${PROJECT}' AND [System.State] = 'Done' AND [Microsoft.VSTS.Common.StateChangeDate] >= @Today - 7`)).length;
  } catch (e) { notes.push(`work items: ${String(e?.message || e).split('\n')[0]}`); }

  // Development: the commits on the default branch in 7 days.
  let commits = { total: 0, items: 0, perDay: [], kinds: [] };
  try {
    const repos = await get(`/${PROJECT}/_apis/git/repositories?api-version=7.1`);
    const repo = (repos.value || []).find((x) => x.name === PROJECT) || (repos.value || [])[0];
    const branch = String((repo && repo.defaultBranch) || 'refs/heads/main').replace(/^refs\/heads\//, '');
    const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const list = await getAllPages(`/${PROJECT}/_apis/git/repositories/${repo.id}/commits?searchCriteria.itemVersion.version=${encodeURIComponent(branch)}&searchCriteria.fromDate=${encodeURIComponent(from)}&api-version=7.1`, 500, 5000, 'searchCriteria.');
    commits = commitFacts(list, now, 7);
  } catch (e) { notes.push(`commits: ${String(e?.message || e).split('\n')[0]}`); }

  // Build, quality and deployment: the CI/CD status command's own data, so the two pages agree.
  let cicd = null;
  try {
    const text = execFileSync(process.execPath, [__filename, 'dashboard-cicd-status', ...(team ? [team] : []), '--dry-run', '--runs', '10'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 900_000 });
    const parsed = JSON.parse(text);
    cicd = parsed.data || null;
    for (const n of parsed.notes || []) notes.push(`cicd: ${n}`);
  } catch (e) { notes.push(`dashboard-cicd-status: ${String(e?.message || e).split('\n')[0].slice(0, 160)}`); }
  const mock = cicd && (cicd.environments || []).find((e) => e.env === 'Mockup site');

  // Links to the detail pages and the board.
  const links = {};
  try {
    for (const dsh of (await get(`${dashboardsPath(team)}?${DASHBOARD_API}`)).value || []) {
      if (dsh.name === 'CI/CD status') links.cicd = dashboardUrl(team, dsh.id);
      if (dsh.name === 'Azure Repos activity') links.repos = dashboardUrl(team, dsh.id);
    }
  } catch (e) { notes.push(`dashboards: ${String(e?.message || e).split('\n')[0]}`); }
  links.boards = `${BASE_URL}/${encodeURIComponent(PROJECT)}/_boards`;

  const data = { now, workItems, commits, cicd, links, mockupVersion: mock && mock.version ? mock.version : null };
  const widgets = buildOverviewDashboardWidgets(data);
  if (dryRun) { out({ dryRun: true, notes, widgets: widgets.map((w) => ({ name: w.name, position: w.position, size: w.size, markdown: w.settings })) }); return; }
  const saved = await saveDashboard(team, 'Overview',
    // At most 128 characters (VS403360).
    'Delivery at a glance: requirements, design, development, build, quality, deployment. Refresh: ado.js dashboard-overview',
    widgets);
  out({ ...saved, notes });
}

async function cmdGitInfo() {
  // Get repo ID + project ID for commit linking — the two values needed by link-commit
  const repos = await get(`/${PROJECT}/_apis/git/repositories?api-version=7.1`);
  const project = await get(`/_apis/projects/${PROJECT}?api-version=7.1`);
  out({
    projectId:  project.id,
    projectName: project.name,
    repos: (repos.value || []).map(r => ({ id: r.id, name: r.name })),
  });
}

// ---------------------------------------------------------------------------
// 6b. Build / Pipeline commands (Azure Pipelines runs are "builds")
//     Requires the PAT to carry the **Build (Read)** scope (vso.build) in
//     addition to the work-item/code scopes. A PAT without it gets 401/403 —
//     regenerate the PAT and add "Build (Read)" (or "Read & execute").
// ---------------------------------------------------------------------------

/**
 * List recent pipeline runs (builds), newest QUEUED first — in-flight runs included.
 *
 * ⚠ This used to order by `finishTimeDescending`, and **a build that has not finished has no
 * finishTime**, so in-flight runs sorted outside the window no matter how large it was. Measured
 * live: with 2270 and 2271 both `inProgress`, `builds 20` returned 2269 down to 2260 and neither
 * appeared. So the command an agent reaches for to ask *what is CI doing* omitted precisely the
 * builds it was being asked about, and reported a COMPLETED build as the newest.
 *
 * The docblock said "newest finished first", which was an accurate description of the query and
 * a false description of the command's job — the loop below has a dedicated
 * `status !== 'completed'` branch carrying three separate investments (the approval marker,
 * the note that AzDO pre-populates stage records at queue time, the raw-status-first
 * handling so a queued build reads `queued` rather than `running`). **That branch was unreachable**:
 * code written specifically to describe running builds sat behind a query that excluded them.
 *
 * ⚠ WHY IT HAD TEETH RATHER THAN BEING UNTIDY. CLAUDE.md's standing parked-build rule says to
 * check whether any build is currently `effective: running` before cancelling, because if one is,
 * the premise the cancel rests on is false. A reader answering that question with this command saw
 * no running build and proceeded toward a destructive action the rule exists to prevent.
 *
 * `queueTimeDescending` is the fix: EVERY build has a queueTime, including a running one. It also
 * makes this query consistent with every sibling in this file — the build-queue, cancel-superseded
 * and ci-health queries all order by queueTime already. **The honest trade:** rows come back in
 * QUEUE order rather than FINISH order, which differ only for runs that overlap.
 */
async function cmdBuilds(top) {
  const n = parseInt(top, 10) || 15;
  const res = await get(`/${PROJECT}/_apis/build/builds?api-version=7.1&$top=${n}&queryOrder=queueTimeDescending`);
  const rows = [];
  for (const b of res.value || []) {
    const row = {
      id:           b.id,
      buildNumber:  b.buildNumber,
      definition:   b.definition && b.definition.name,
      status:       b.status,   // notStarted | inProgress | completed
      result:       b.result,   // succeeded | partiallySucceeded | failed | canceled
      branch:       b.sourceBranch,
      commit:       b.sourceVersion ? b.sourceVersion.slice(0, 8) : null,
      reason:       b.reason,
      requestedFor: b.requestedFor && b.requestedFor.displayName,
      // queueTime and startTime were being DISCARDED while finishTime was kept,
      // so nothing in this repo could say when a build was RUNNING — only when it
      // stopped. That is half of every "did X happen while a build was on?" question,
      // and build-timings cannot fill it either: its records carry durations and no
      // timestamps, so the only workaround was finishTime minus a sum of stage seconds,
      // which is wrong the moment two stages overlap. One investigation had to publish a retraction
      // resting on exactly that approximation. All three values are already in the
      // response being parsed here; none of this costs an extra API call.
      //
      // Both are kept, not just startTime: ci-health already reasons about builds that
      // are queued but not started, and startTime minus queueTime IS the agent wait.
      queueTime:    b.queueTime,
      startTime:    b.startTime,
      finishTime:   b.finishTime,
      // the three above are ISO **UTC**, and a reader comparing them to the
      // local wall clock is an hour out under BST — measured, a 49.7-minute build read
      // as nearly two hours. The raw fields stay (other readers use them, and removing
      // a field to stop a bad derivation is a worse fix than supplying the right one —
      // the same reasoning as `parkMinutesSoFar`); this is the arithmetic already done.
      elapsedMinutes: buildElapsedMinutes(b.startTime, b.finishTime),
      // the fields above left `startTime` minus `queueTime` to the reader, saying only
      // that it IS the agent wait. ONE helper shared with `build` above, which is
      // the principle `elapsedMinutes` follows -- the two cannot then disagree.
      agentWaitMinutes: buildAgentWaitMinutes(b.queueTime, b.startTime),
      web:          b._links && b._links.web && b._links.web.href,
    };
    // a COMPLETED build's result is already unambiguous, so only the
    // in-flight entries need the extra timeline call (the approval marker).
    // Scanning a 15-build list would otherwise cost 15 requests to disambiguate
    // the one or two that are actually running.
    if (b.status !== 'completed') {
      // the RAW status first — a build no agent has picked up cannot be failing,
      // parked or executing, and AzDO's pre-populated stage records would otherwise call it
      // running. Skips the timeline call entirely for a queued build.
      if (isQueuedNotStarted(b.status)) {
        row.effective = QUEUED_LABEL;
        row.note = 'queued — NO agent has picked it up yet; nothing is executing';
      } else {
        const eff = await buildEffectiveState(b.id);
        if (eff.awaitingApproval) {
          row.effective = 'awaiting-approval';
          row.passed = !eff.failed;
          row.note = 'parked on a manual approval — not still building, not a failure';
        } else if (eff.failed) {
          row.effective = 'failing';
        } else if (!eff.unknown) {
          row.effective = 'running';
        }
      }
    }
    rows.push(row);
  }
  out(rows);
}

/**
 * parameters `build-queue` is allowed to set. An ALLOW-LIST, deliberately.
 *
 * This is the opposite choice from the repo's "prefer a denylist" guidance, and the
 * inversion is the point: that guidance is about SCANNERS, where a denylist can only
 * fail by scanning too much (loud, self-correcting). This is an AUTHORISATION gate,
 * where the failure directions swap — a denylist that has not caught up with a newly
 * added parameter PERMITS it, while an allow-list REFUSES it. `azure-pipelines.yml`
 * carries `resetDatabase` and `runDbRefresh` in the very same parameter block, so
 * "fails closed on anything it has not been told about" is the only safe default:
 * an agent must not be one typo away from re-seeding a shared database.
 *
 * The check therefore lands at the ADD — putting a parameter here is a deliberate act
 * with a reviewer, which is exactly where a decision about triggering VM installs or
 * data loss belongs.
 *
 * `type` is enforced so a bad value fails HERE, with a clear message, rather than as a
 * queued run that dies at template expansion minutes later.
 */
/**
 * the second token a `requiresConfirm` parameter must be accompanied by. Named
 * for what it means rather than for the parameter it guards, so a future destructive
 * parameter can reuse it instead of inventing a second spelling.
 */
const CONFIRM_PARAM_NAME = 'confirmSharedDataOverwrite';

// The built-in entries are test selection and reporting only: no infrastructure or data effect.
// Anything else — above all a parameter that touches infrastructure or shared data — is added
// per repo, in ado.config.json "queueParams", where adding it is a reviewed change in THAT repo:
//
//   "queueParams": {
//     "runDbTests":   { "type": "boolean" },
//     "runDbRefresh": { "type": "boolean", "requiresConfirm": true }
//   }
//
// `requiresConfirm` keeps the two-token rule: the run is refused unless
// `${CONFIRM_PARAM_NAME}=true` is passed in the same command, so a destructive parameter is
// never one typo away. Every name is also checked against the YAML's own `parameters:`.
const QUEUEABLE_PARAMS = {
  runE2E:                { type: 'boolean' },
  e2eOnHosted:           { type: 'boolean' },
  publishHtmlReportTab:  { type: 'boolean' },
  testsBase:             { type: 'string' },
  fullTests:             { type: 'boolean' },
  ...Object.fromEntries(Object.entries(cfg('queueParams', {})).map(([n, s]) => [n, {
    type: s && s.type === 'string' ? 'string' : 'boolean',
    ...(s && s.requiresConfirm ? { requiresConfirm: true } : {}),
  }])),

  // The confirmation token itself. Accepted here so the parser does not reject it, then
  // STRIPPED before the payload is sent: it is not a real pipeline parameter, and AzDO
  // fails a run that carries an undeclared templateParameter.
  [CONFIRM_PARAM_NAME]:  { type: 'boolean' },
};

/**
 * the names in azure-pipelines.yml's top-level `parameters:` list, or null when the file
 * cannot be read (the check is then skipped, and AzDO still validates the run).
 */
function declaredPipelineParams() {
  let yml;
  try { yml = fs.readFileSync(path.join(PROJECT_ROOT, PIPELINE_FILE), 'utf8'); } catch { return null; }
  const lines = yml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^parameters:\s*$/.test(l));
  if (start < 0) return null;
  const names = new Set();
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l) && !l.startsWith('-') && !l.startsWith('#')) break; // the next top-level key
    const m = l.match(/^- name:\s*([A-Za-z0-9_]+)\s*$/);
    if (m) names.add(m[1]);
  }
  return names.size ? names : null;
}

/** Parse `name=value` pairs against {@link QUEUEABLE_PARAMS}; exits on anything unknown. */
function parseQueueParams(pairs) {
  const params = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) err(`Bad parameter '${pair}' — expected name=value`);
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    const spec = QUEUEABLE_PARAMS[name];
    if (!spec) {
      err(`Parameter '${name}' is not queueable from this script.\n`
        + `  Allowed: ${Object.keys(QUEUEABLE_PARAMS).join(', ')}\n`
        + `  resetDatabase is deliberately excluded — it drops every table.\n`
        + `  Queue that from the Azure DevOps web UI, deliberately, as a human.`);
    }
    if (spec.type === 'boolean' && value !== 'true' && value !== 'false') {
      err(`Parameter '${name}' is a boolean — pass true or false, not '${value}'.`);
    }
    if (spec.type === 'string' && !value.trim()) {
      err(`Parameter '${name}' needs a non-empty value.`);
    }
    // AzDO takes templateParameters as strings even for booleans.
    params[name] = value;
  }

  // a parameter marked `requiresConfirm` needs the confirmation token passed in
  // the SAME command, so triggering a shared-data overwrite takes two deliberate tokens
  // rather than one. Checked after the loop so the order they are typed in cannot matter.
  const needConfirm = Object.keys(params).filter((n) => QUEUEABLE_PARAMS[n].requiresConfirm);
  if (needConfirm.length && params[CONFIRM_PARAM_NAME] !== 'true') {
    err(`${needConfirm.join(', ')} overwrite${needConfirm.length === 1 ? 's' : ''} data on a SHARED environment.\n`
      + `  Re-run with ${CONFIRM_PARAM_NAME}=true in the same command to confirm you mean it.\n`
      + `  A refresh now puts a BIT-EXACT copy of Production onto Dev:\n`
      + `  it is no longer anonymised, and it is no longer re-seeded afterwards.`);
  }
  // Strip the token — it is this script's own gate, NOT a pipeline parameter, and AzDO
  // rejects a run carrying a templateParameter the YAML does not declare.
  delete params[CONFIRM_PARAM_NAME];
  // refuse a name the pipeline no longer declares, here and with a reason, rather than
  // letting AzDO answer "Could not queue the build because there were validation errors".
  const declared = declaredPipelineParams();
  if (declared) {
    const unknown = Object.keys(params).filter((n) => !declared.has(n));
    if (unknown.length) {
      err(`${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not declared in azure-pipelines.yml any more.\n`
        + `  It declares: ${[...declared].join(', ')}.\n`
        + `  Remove ${unknown.length === 1 ? 'it' : 'them'} from "queueParams" in ado.config.json.`);
    }
  }

  return params;
}

/** Resolve a pipeline definition id by name. */
async function resolveDefinitionId(name) {
  const res = await get(`/${PROJECT}/_apis/build/definitions?api-version=7.1&name=${encodeURIComponent(name)}`);
  const defs = res.value || [];
  if (defs.length === 0) err(`No pipeline definition named '${name}' in ${PROJECT}.`);
  if (defs.length > 1) err(`'${name}' matched ${defs.length} definitions — ambiguous; refine the name.`);
  return defs[0].id;
}

/**
 * `pipeline-vars [name ...]`: the pipeline's variables, by NAME only. Read-only.
 *
 * Says whether each is secret and whether it has a value; never prints a value, not even a
 * non-secret one (Azure DevOps returns those, and a secret pasted unmarked would leak here).
 * Names given on the command line are checked: `ok` is false if any is missing or empty, so
 * an agent can see the secrets are in before switching on a deploy that needs them.
 */
async function cmdPipelineVars(names) {
  const definitionId = await resolveDefinitionId(DEFAULT_PIPELINE_NAME);
  const def = await get(`/${PROJECT}/_apis/build/definitions/${definitionId}?api-version=7.1`);
  const vars = def.variables || {};
  const variables = Object.keys(vars).sort().map((name) => ({
    name,
    isSecret: Boolean(vars[name].isSecret),
    // A secret's value is never returned (null), so a secret counts as set.
    hasValue: Boolean(vars[name].isSecret) || String(vars[name].value ?? '') !== '',
  }));
  const byName = new Map(variables.map((v) => [v.name.toUpperCase(), v]));
  const missing = names.filter((n) => !byName.get(n.toUpperCase())?.hasValue);
  const notSecret = names.filter((n) => byName.get(n.toUpperCase())?.hasValue && !byName.get(n.toUpperCase()).isSecret);
  out({
    pipeline: DEFAULT_PIPELINE_NAME,
    variables,
    ...(names.length ? { checked: names, missing, notSecret, ok: missing.length === 0 } : {}),
  });
}

/**
 * the definition's "Report build status" setting (Edit > Triggers > YAML > Get sources),
 * stored as the repository property `reportBuildStatus` (the string "true"/"false", or absent).
 *
 * When it is off, no run posts a status to its commit, so the Status column in Repos > Commits
 * stays blank for every build. A pipeline made in the web page has it on; one registered through
 * the Pipelines API (pipeline-create) does not.
 *
 * Reads the setting; with `turnOn`, switches it on and reads it back from a fresh GET, so the
 * answer comes from what Azure DevOps stored, not from what was sent.
 */
function isReportBuildStatusOn(def) {
  const props = (def && def.repository && def.repository.properties) || {};
  return String(props.reportBuildStatus).toLowerCase() === 'true';
}

async function ensureReportBuildStatus(definitionId, { turnOn = false, dryRun = false } = {}) {
  const endpoint = `/${PROJECT}/_apis/build/definitions/${definitionId}?api-version=7.1`;
  const def = await get(endpoint);
  const before = isReportBuildStatusOn(def);
  const result = { definitionId, name: def.name, reportBuildStatus: before, changed: false };
  if (before || !turnOn) return result;
  if (dryRun) return { ...result, dryRun: true, note: 'would switch reportBuildStatus on; nothing was changed' };
  def.repository.properties = { ...(def.repository.properties || {}), reportBuildStatus: 'true' };
  await request('PUT', BASE_URL + endpoint, def);
  const after = isReportBuildStatusOn(await get(endpoint));
  return { ...result, reportBuildStatus: after, changed: after };
}

/** `pipeline-report-status [on] [--dry-run]`. */
async function cmdPipelineReportStatus(args) {
  const turnOn = (args || []).includes('on');
  const dryRun = (args || []).includes('--dry-run');
  const definitionId = await resolveDefinitionId(DEFAULT_PIPELINE_NAME);
  const r = await ensureReportBuildStatus(definitionId, { turnOn, dryRun });
  const ok = r.reportBuildStatus || (dryRun && turnOn);
  out({
    pipeline: DEFAULT_PIPELINE_NAME, ...r, ok,
    ...(r.reportBuildStatus ? {} : { note: turnOn && !dryRun
      ? 'Azure DevOps did not keep the change - check the PAT has Build (Read & Execute) and edit rights on the pipeline.'
      : 'Off: runs post no status to their commit, so Repos > Commits shows none. Switch it on with `pipeline-report-status on`.' }),
  });
  if (!ok) process.exitCode = 1;
}

/**
 * queue a pipeline run, optionally with runtime parameters.
 *
 * Exists because the parameterised runs this project needs — provisioning the
 * speech-to-text engine and the diarisation models — CANNOT be triggered by a
 * push: those parameters default false precisely so a normal commit never installs
 * software on the VM. Until now the only way to set them was the web UI, so the step
 * was permanently a human handoff.
 *
 * `--dry-run` prints the exact payload and queues NOTHING. Use it to check a command
 * before firing, because queueing is not undoable — `build-cancel` stops a run but
 * cannot un-install what its provisioning steps already did.
 *
 * Usage:
 *   build-queue [branch] [name=value ...] [--dry-run] [--force "<why>"]
 *   build-queue main runE2E=true e2eOnHosted=true
 *
 * it REFUSES while any build of the pipeline is running, waiting,
 * cancelling or postponed, and names each one. --force "<why>" overrides it for an emergency.
 * --dry-run reports the same decision and queues nothing. The decision is queueDecision in
 * lib/build-state.cjs, fixtured in check-build-state.mjs.
 */
/**
 * `pipeline-preview [file] [--branch <name>]`: compile a LOCAL pipeline YAML on AzDO
 * without queueing anything.
 *
 * WHY. Every rule file says a pipeline edit "has no local test — watch a build". With
 * `trigger: batch: true` that build may not START for hours, and the class of mistake that costs
 * most is the one a compile catches in seconds: `#` lines inside twelve `condition: |`
 * blocks failed every run at COMPILE time — red builds with zero timeline records, for ~3 hours.
 * `POST pipelines/{id}/preview` with `yamlOverride` compiles the file exactly as a run would —
 * templates, conditions, parameters, expressions — and returns the expanded YAML or the error.
 *
 * ⚠ WHAT IT DOES NOT PROVE, so a green preview is not read as more than it is:
 *   - templates referenced by the YAML are resolved from the BRANCH (default main) on the server,
 *     not from the local tree — an unpushed template edit is not in the preview;
 *   - it proves the pipeline COMPILES, not that any script inside it behaves;
 *   - runtime expressions (`$[ ]`, conditions evaluated per run) are compiled, not evaluated.
 *
 * MEASURED, both ways, when this was written: the live pipeline compiles (12 stages); an
 * unbalanced condition expression is refused ("Unexpected symbol: ','"); a `#` line inside a
 * `condition: |` block — that incident's exact shape — is refused ("Unrecognized value: '#'"). But
 * `stageDependencies` in a STEP condition PREVIEWS CLEAN: that one fails at stage
 * INITIALISATION, after compilation, so it still needs a watched build.
 */
async function cmdPipelinePreview(args) {
  const a = [...(args || [])];
  const bi = a.indexOf('--branch');
  const branch = bi >= 0 ? a.splice(bi, 2)[1] : 'main';
  const file = a[0] || 'azure-pipelines.yml';
  const fullPath = path.isAbsolute(file) ? file : path.join(PROJECT_ROOT, file);
  let yaml;
  try { yaml = fs.readFileSync(fullPath, 'utf8'); } catch (e) {
    out({ ok: false, file, error: `cannot read ${fullPath}: ${e.message}` });
    process.exitCode = 1;
    return;
  }
  const definitionId = await resolveDefinitionId(DEFAULT_PIPELINE_NAME);
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  try {
    const res = await post(`/${PROJECT}/_apis/pipelines/${definitionId}/preview?api-version=7.1`, {
      previewRun: true,
      yamlOverride: yaml,
      resources: { repositories: { self: { refName: ref } } },
    });
    const finalYaml = String(res.finalYaml || '');
    const stages = [...finalYaml.matchAll(/^- stage: (\S+)/gm)].map((m) => m[1]);
    out({
      ok: true, file, pipeline: DEFAULT_PIPELINE_NAME, templatesFrom: ref,
      stages: stages.length, stageNames: stages, finalYamlLines: finalYaml.split('\n').length,
      note: 'COMPILES on AzDO. Templates were resolved from the branch, not the local tree; scripts were not run.',
    });
  } catch (e) {
    const msg = (e && e.body && (e.body.message || e.body.raw)) || (e && e.message) || String(e);
    out({ ok: false, file, pipeline: DEFAULT_PIPELINE_NAME, status: e && e.status, error: msg,
      note: 'AzDO refused to compile this YAML - a run of it would fail before any stage starts.' });
    process.exitCode = 1;
  }
}

/**
 * `pipeline-create [file] [name] [--dry-run]`: register a YAML file in this repo as a
 * pipeline definition, so `build-queue`, `pipeline-preview` and `build-status` have one to
 * work with. Convergent: when a definition of that name already exists it is read back and
 * left as it is, never duplicated or changed. The YAML must already be on the default
 * branch for AzDO to accept it.
 */
async function cmdPipelineCreate(args) {
  const dryRun = (args || []).includes('--dry-run');
  const rest = (args || []).filter((a) => a !== '--dry-run');
  // Accept both `[file] [name]` and `<name> <file>`: whichever argument is a .yml/.yaml is the file.
  if (rest.length >= 2 && !/\.ya?ml$/i.test(rest[0]) && /\.ya?ml$/i.test(rest[1])) rest.reverse();
  const file = (rest[0] || 'azure-pipelines.yml').replace(/\\/g, '/').replace(/^\/+/, '');
  const name = rest[1] || DEFAULT_PIPELINE_NAME;
  if (!fs.existsSync(path.join(PROJECT_ROOT, file))) {
    out({ ok: false, file, error: `no ${file} in this repo` });
    process.exitCode = 1;
    return;
  }
  const existing = (await get(`/${PROJECT}/_apis/build/definitions?api-version=7.1&name=${encodeURIComponent(name)}`)).value || [];
  if (existing.length > 0) {
    const d = existing[0];
    out({ ok: true, created: false, id: d.id, name: d.name, note: 'A definition of this name already exists; nothing was changed.' });
    return;
  }
  const repoId = await resolveRepoId();
  const body = {
    name,
    folder: '\\',
    configuration: { type: 'yaml', path: `/${file}`, repository: { id: repoId, type: 'azureReposGit' } },
  };
  if (dryRun) {
    out({ dryRun: true, wouldCreate: body, note: 'nothing was created' });
    return;
  }
  const created = await post(`/${PROJECT}/_apis/pipelines?api-version=7.1`, body);
  // Read back what AzDO stored, rather than trusting the create answer.
  const back = await get(`/${PROJECT}/_apis/pipelines/${created.id}?api-version=7.1`);
  // the Pipelines API leaves "Report build status" off, so runs would show no status
  // on their commits. Switch it on, as a pipeline made in the web page has it.
  const report = await ensureReportBuildStatus(created.id, { turnOn: true });
  out({
    ok: report.reportBuildStatus, created: true, id: back.id, name: back.name, folder: back.folder,
    reportBuildStatus: report.reportBuildStatus,
    yamlPath: back.configuration && back.configuration.path,
    repository: back.configuration && back.configuration.repository && back.configuration.repository.id,
  });
}

async function cmdBuildQueue(args) {
  const all = [...(args || [])];
  // --force takes the reason as its next argument.
  const fi = all.indexOf('--force');
  const force = fi >= 0;
  const forceReason = force ? (all.splice(fi, 2)[1] || '') : '';
  const rest = all.filter((a) => a !== '--dry-run');
  const dryRun = all.includes('--dry-run');
  // A bare `name=value` first argument is a parameter, not a branch — so the branch is
  // optional without needing a flag.
  const branchArg = rest[0] && !rest[0].includes('=') ? rest[0] : null;
  const pairs = branchArg ? rest.slice(1) : rest;
  const branch = branchArg || 'main';
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  const templateParameters = parseQueueParams(pairs);
  // #7603: an E2E release due within two hours would cancel itself behind this run, so turn E2E on.
  const { e2eWindowDecision, DEFAULT_E2E_RELEASE_HOURS } = require('./lib/build-state.cjs');
  const e2eWindow = e2eWindowDecision({ branch, now: new Date(), params: templateParameters, hours: cfg('e2eReleaseHours', DEFAULT_E2E_RELEASE_HOURS) });
  if (e2eWindow.add) templateParameters.runE2E = 'true';

  const definitionId = await resolveDefinitionId(DEFAULT_PIPELINE_NAME);
  const body = {
    definition: { id: definitionId },
    sourceBranch: ref,
    ...(Object.keys(templateParameters).length ? { templateParameters } : {}),
  };

  // only when nothing else is running or waiting. Every status but completed counts.
  const { queueDecision } = require('./lib/build-state.cjs');
  const listed = await get(`/${PROJECT}/_apis/build/builds?definitions=${definitionId}&statusFilter=inProgress,notStarted,cancelling,postponed&api-version=7.1`);
  const decision = queueDecision({ builds: listed.value || [], force, reason: forceReason });

  if (dryRun) {
    out({ dryRun: true, wouldQueue: body, pipeline: DEFAULT_PIPELINE_NAME, queueDecision: decision, e2eWindow, note: 'nothing was queued' });
    return;
  }
  if (!decision.allow) {
    out({ queued: false, pipeline: DEFAULT_PIPELINE_NAME, blockers: decision.blockers, why: decision.why });
    process.exitCode = 1;
    return;
  }

  const b = await post(`/${PROJECT}/_apis/build/builds?api-version=7.1`, body);
  out({
    id: b.id, buildNumber: b.buildNumber, definition: b.definition && b.definition.name,
    status: b.status, branch: b.sourceBranch,
    commit: b.sourceVersion ? b.sourceVersion.slice(0, 8) : null,
    templateParameters,
    ...(e2eWindow.add ? { e2eAdded: e2eWindow.why } : {}),
    ...(decision.forced ? { forced: true, forceReason: decision.reason, alreadyRunning: decision.blockers } : {}),
    web: b._links && b._links.web && b._links.web.href,
    next: 'Watch it with `build-status <id>`; a provisioning run is the FIRST execution of those steps.',
  });
}

/**
 * The pipeline `build-queue` targets. Single-pipeline project; resolved by name, so a
 * renamed pipeline only needs ADO_PIPELINE (or this default) changed.
 */
const DEFAULT_PIPELINE_NAME = process.env['ADO_PIPELINE'] || cfg('pipeline', PROJECT);

/** Get a single build's detail. */
async function cmdBuild(id) {
  if (!id) err('Usage: build <buildId>');
  const b = await get(`/${PROJECT}/_apis/build/builds/${id}?api-version=7.1`);
  const validation = buildValidation(b);
  out({
    id: b.id, buildNumber: b.buildNumber, definition: b.definition && b.definition.name,
    status: b.status, result: b.result, branch: b.sourceBranch, commit: b.sourceVersion,
    // queueTime was the one field of the `builds` timestamp block that never reached this
    // command. Without it the SINGULAR build reader cannot see agent starvation at
    // all, and starvation is what made the 02:00 nightly and the 04:00 DB refresh
    // run two minutes apart on 2026-09-23 -- 8h15m and 6h17m of queueing.
    reason: b.reason, queueTime: b.queueTime, startTime: b.startTime, finishTime: b.finishTime,
    // An earlier change added this to `builds` (the LIST) and missed `build` (the SINGULAR) —
    // which is the one CLAUDE.md's park procedure actually names, so the fix skipped its
    // own documented use case. Same helper, so the two cannot disagree.
    elapsedMinutes: buildElapsedMinutes(b.startTime, b.finishTime),
    // the arithmetic, not just the field -- the same reasoning as
    // `elapsedMinutes`, and the same hazard. `startTime` minus `queueTime` is a
    // subtraction over two ISO **UTC** strings, and CLAUDE.md records a reader
    // casting one with PowerShell's `[datetime]`, getting a LOCAL DateTime and
    // computing MINUS 23.8 minutes on build 2395.
    agentWaitMinutes: buildAgentWaitMinutes(b.queueTime, b.startTime),
    // the runtime parameters a manual run was queued with. A run queued with a report or
    // refresh option ticked skips every deploy BY DESIGN, and nothing else in this output says so.
    ...(b.templateParameters && Object.keys(b.templateParameters).length ? { templateParameters: b.templateParameters } : {}),
    // present only when Azure has something to say. `startTime === finishTime` to the
    // microsecond — which is what 2224 and 2225 both showed — means the run failed before it
    // started, and this is the field that explains it.
    ...(validation ? { validationResults: validation } : {}),
    web: b._links && b._links.web && b._links.web.href,
  });
}

/**
 * list IN-FLIGHT builds (notStarted + inProgress), newest-queued first,
 * optionally scoped to one branch. Backs the "one queued build per branch" push
 * rule: cancel every returned build EXCEPT the newest (index 0). `branch` may be a
 * short name ("main") or a full ref ("refs/heads/main"); it is normalised to a ref.
 */
async function cmdBuildsQueued(branch) {
  let q = `/${PROJECT}/_apis/build/builds?api-version=7.1&statusFilter=notStarted,inProgress&queryOrder=queueTimeDescending&$top=100`;
  if (branch) {
    const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
    q += `&branchName=${encodeURIComponent(ref)}`;
  }
  const res = await get(q);
  const builds = res.value || [];
  // every build here is by definition in-flight, which is exactly the set
  // the raw record describes wrongly — a run parked on the
  // Production approval is indistinguishable from one still executing. This is
  // the command asked "what is in flight / is anything blocked?", so it has to
  // answer with the effective state, not the raw one. One timeline call per
  // in-flight build; the set is small (usually 0-2) because that is what
  // in-flight means.
  // resolve EVERY effective state before writing a single row. The queued row's note
  // makes a claim about the whole queue — "nothing is executing" — and a loop that writes each
  // row as it goes cannot know about a build it has not reached yet, so the claim was asserted
  // rather than checked. Same defect an earlier fix closed in `ci-health`'s verdict, one command over,
  // and the same fix: consult the running set before naming a queue dead.
  const effs = new Map();
  for (const b of builds) effs.set(b.id, await buildEffectiveState(b.id));
  const executingIds = builds.filter((b) => isExecutingNow(b.status, effs.get(b.id))).map((b) => b.id);

  const rows = [];
  for (const b of builds) {
    const eff = effs.get(b.id);
    const row = {
      id: b.id, buildNumber: b.buildNumber, definition: b.definition && b.definition.name,
      status: b.status, branch: b.sourceBranch, commit: b.sourceVersion ? b.sourceVersion.slice(0, 8) : null,
      queueTime: b.queueTime, web: b._links && b._links.web && b._links.web.href,
    };
    // RAW status first, for the reason cancelDecision already records — the build's
    // own status is authoritative and the timeline is not. Without this arm a build sitting
    // in the queue with no agent reported `running`, which is the exact signal the
    // parked-build rule tells a reader to trust when deciding NOT to cancel.
    if (isQueuedNotStarted(b.status)) {
      row.effective = QUEUED_LABEL;
      // the second half of this sentence used to be asserted, not read. A queue with one
      // build running and one waiting behind it is FLOWING, and calling it stalled invites a
      // cancel against the build that is doing the work.
      const others = executingIds.filter((id) => id !== b.id);
      row.note = others.length
        ? `queued — no agent free for it YET, but build(s) ${others.join(', ')} are executing, so the queue is `
          + 'FLOWING rather than stalled; this build starts when the agent frees up'
        : 'queued — NO agent has picked it up yet; nothing else in flight is executing either, '
          + 'so the queue is STALLED rather than flowing';
    } else if (eff.awaitingApproval) {
      row.effective = 'awaiting-approval';
      row.passed = !eff.failed;
      row.note = 'parked on a manual approval — every stage before the gate succeeded, and NO stage is executing; it is NOT still building and NOT a failure';
    } else if (eff.failed) {
      row.effective = 'failing';
      row.note = 'a stage has already failed; the run is still winding down';
    } else if (!eff.unknown) {
      row.effective = 'running';
      // name what is executing. The dangerous case is an approval pending
      // while a stage runs — this used to report "parked … NOT still building",
      // and the standing cancel-a-parked-build rule would then have been applied
      // to a LIVE Production deploy.
      // keyed on the COUNT, not the name list. A nameless executing stage used
      // to make this whole block vanish, dropping the one line that says do NOT cancel.
      if (eff.executingCount) {
        if (eff.runningStages && eff.runningStages.length) row.runningStages = eff.runningStages;
        const what = eff.runningStages && eff.runningStages.length
          ? eff.runningStages.join(', ')
          : `${eff.executingCount} unnamed stage(s)`;
        row.note = eff.approvalPending
          ? `an approval is pending BUT a stage is executing — do NOT cancel: ${what}`
          : `executing: ${what}`;
      }
    }
    const lastDone = [...eff.stages].reverse().find((s) => s.result === 'succeeded');
    if (lastDone) row.lastSucceededStage = lastDone.name;
    rows.push(row);
  }
  out(rows);
}

// the discrete AzDO build queue-priority tiers, highest first. Only 5 exist,
// so with more than 5 concurrently in-flight PR builds the overflow shares "low"
// and falls back to AzDO's own queue-time tiebreak among themselves.
const QUEUE_PRIORITY_TIERS = ['high', 'aboveNormal', 'normal', 'belowNormal', 'low'];

/**
 * with one shared self-hosted agent, a build's stages re-enter the agent's
 * job queue as each stage becomes ready — and that re-entry is timestamped NOW, not
 * at the build's original queue time. So a brand-new PR push's first-stage job can
 * queue-jump an older PR build's now-ready NEXT stage, and the older build never
 * closes out (observed live: a PR's build sat at "CI - Build and Test" for 2+
 * hours while newer PRs' builds kept starting fresh). Fix: explicitly set the AzDO
 * build-level `priority` field (QueuePriority — high/aboveNormal/normal/belowNormal/
 * low) on every currently in-flight PR-triggered build, ranked oldest-queued=highest,
 * so the agent always prefers the OLDEST build's ready work over a newer build's.
 * Scoped to PR builds only (branch refs/pull/*) — `main`'s build is left alone.
 * Re-run this after every push to a PR branch / every pr-create, since a newly
 * queued build always starts at AzDO's default ("normal") priority.
 */
async function cmdPrQueuePrioritize() {
  const res = await get(`/${PROJECT}/_apis/build/builds?api-version=7.1&statusFilter=notStarted,inProgress&queryOrder=queueTimeAscending&$top=100&reasonFilter=pullRequest`);
  const builds = (res.value || []).filter((b) => (b.sourceBranch || '').startsWith('refs/pull/'));
  if (!builds.length) { out({ reprioritized: [], note: 'no in-flight PR builds' }); return; }

  const rows = [];
  for (let i = 0; i < builds.length; i++) {
    const b = builds[i];
    const priority = QUEUE_PRIORITY_TIERS[Math.min(i, QUEUE_PRIORITY_TIERS.length - 1)];
    if (b.priority !== priority) {
      await patch(`/${PROJECT}/_apis/build/builds/${b.id}?api-version=7.1`, { priority });
    }
    rows.push({ id: b.id, branch: b.sourceBranch, queueTime: b.queueTime, priority, changed: b.priority !== priority });
  }
  out(rows);
}

/**
 * cancel a queued/running build (PATCH status=cancelling). Needs a PAT with
 * Build (Read & Execute) — a Read-only PAT gets 403 here; if so, the error is
 * surfaced (no fallback, per the ado.js contract).
 */
/**
 * this used to PATCH `cancelling` onto any id with NO check at all — the rule about
 * which builds may be cancelled lived only in prose. The decision is
 * `cancelDecision` in scripts/lib/build-state.cjs, kept PURE so check-build-state.mjs can
 * fixture it; this function only fetches and reports. See that docblock for why `force`
 * exists and why `notStarted` is allowed.
 */
async function cmdBuildCancel(id, force) {
  if (!id) err('Usage: build-cancel <buildId> [--force]');
  const b = await get(`/${PROJECT}/_apis/build/builds/${id}?api-version=7.1`);
  const eff = await buildEffectiveState(id);
  const decision = cancelDecision({
    force: !!force,
    rawStatus: b.status,
    unknown: eff.unknown,
    awaitingApproval: eff.awaitingApproval,
    executingCount: eff.executingCount,
    runningStages: eff.runningStages,
  });

  if (!decision.allowed) {
    // Print the evidence, not just the verdict — a refusal whose remedy is not guessable
    // is worse than no gate, and --force is only a correct answer if you can see why.
    err(`REFUSED to cancel build ${id}: ${decision.reason}\n`
      + `  rawStatus=${b.status}  awaitingApproval=${eff.awaitingApproval}  executing=${eff.executingCount || 0}`
      + `${eff.runningStages && eff.runningStages.length ? ` (${eff.runningStages.join(', ')})` : ''}\n`
      + `  If this cancel IS intended, re-run with --force.`);
  }

  const res = await patch(`/${PROJECT}/_apis/build/builds/${id}?api-version=7.1`, { status: 'cancelling' });
  // the outcome rule: `requested` means it is STILL RUNNING. Report what came back.
  out({
    id: res.id, buildNumber: res.buildNumber, status: res.status, cancelled: true,
    allowedBecause: decision.code, note: decision.reason,
  });
}

/**
 * the pipeline's fail-fast step. Run at the end of a MockupSequence or CI job ONLY when that
 * job failed, it cancels the rest of the run so PipelineWatch (always()) files its Priority 1 bug
 * within minutes instead of after the slowest stage. pipeline-red.cjs counts a cancelled run with a
 * FAILED stage as red, so the cancel does not hide the failure.
 *
 * The decision is `failFastDecision` in scripts/lib/pipeline-red.cjs, kept PURE and fixtured by
 * check-pipeline-watch.mjs: an allowlist of stages that may be interrupted, main only, never a PR
 * or scheduled run, and fail closed on an unreadable timeline. A refusal is a normal outcome, not
 * an error, so it prints and exits 0: the job has already failed, and this step must never add a
 * second, misleading error to it.
 *
 * Needs the Build Service identity to hold "Stop builds" on the pipeline. Without it the PATCH is
 * refused (403) and the step, being continueOnError, changes nothing.
 */
async function cmdFailFastCancel(id, selfStage) {
  if (!id) { err('Usage: ado.js fail-fast-cancel <buildId> [stageId]'); return; }
  const b = await get(`/${PROJECT}/_apis/build/builds/${id}?api-version=7.1`);
  const eff = await buildEffectiveState(id);
  const { failFastDecision } = require('./lib/pipeline-red.cjs');
  const decision = failFastDecision({
    rawStatus: b.status, sourceBranch: b.sourceBranch, reason: b.reason,
    release: Array.isArray(b.tags) && b.tags.includes('release'), // the scheduled release run
    selfStage: selfStage || '', stages: eff.unknown ? null : eff.stages,
  });
  if (!decision.allowed) { out({ action: 'none', buildId: Number(id), code: decision.code, reason: decision.reason }); return; }
  const res = await patch(`/${PROJECT}/_apis/build/builds/${id}?api-version=7.1`, { status: 'cancelling' });
  out({ action: 'cancelling', buildId: Number(id), status: res.status, reason: decision.reason });
}

// below this many hours since the last COMPLETED build on a branch, the
// cancel sweep is skipped entirely (starvation floor — see cmdBuildsCancelSuperseded).
const STARVATION_FLOOR_HOURS = 2;

/**
 * enforce "one build per branch" — keep the NEWEST-queued in-flight build
 * (notStarted+inProgress) for `branch` and cancel every older one. This is the
 * push STAGE-1 rule: a fresh push's build supersedes all earlier queued builds, so
 * only the latest needs to run. Defaults to the current git branch's `main`. Each
 * cancel is best-effort — a single failure (e.g. a build that just completed) is
 * reported but does not abort the sweep.
 *
 * SAFETY: this rule is sound only if the newest build then runs to
 * completion. Measured reality: builds take ~40+ min, but with several
 * agents/people pushing every ~20-30 min, each build gets cancelled by the NEXT
 * push's STAGE 1 before it can finish — the replacement is cancelled in turn.
 * Steady state: the branch is never actually validated (11 of the last 14 builds
 * on main were cancelled; the last green build was 9 hours and 14 commits old).
 * Starvation floor: if no build on this branch has COMPLETED (succeeded, failed,
 * or partiallySucceeded — any of these ran to completion and told us something)
 * within STARVATION_FLOOR_HOURS, skip the cancel sweep entirely this run and let
 * the oldest in-flight build keep going. The next push's STAGE 1 call re-checks,
 * so this only ever delays a cancellation, never permanently disables the rule.
 */
async function cmdBuildsCancelSuperseded(branch) {
  const b = branch || 'main';
  const ref = b.startsWith('refs/') ? b : `refs/heads/${b}`;
  const res = await get(`/${PROJECT}/_apis/build/builds?api-version=7.1&statusFilter=notStarted,inProgress&queryOrder=queueTimeDescending&$top=500&branchName=${encodeURIComponent(ref)}`);
  const inflight = res.value || [];
  if (inflight.length <= 1) { out({ branch: ref, inFlight: inflight.length, kept: inflight[0] ? inflight[0].id : null, cancelled: [], note: 'nothing to supersede' }); return; }

  // SECOND FIX — the first one never fired once. `statusFilter=completed` in
  // the AzDO API means FINISHED, not SUCCEEDED: a cancelled build is
  // `status: completed, result: canceled`. So this query kept returning the build the
  // PREVIOUS push had just cancelled, hoursSinceLastCompleted came out ≈ 0, the floor
  // never tripped, and the sweep cancelled every single time — the exact starvation it
  // was written to stop. Measured 2026-07-17: 15 of the last 15 builds on main cancelled,
  // ZERO that ran to completion, i.e. CI validated nothing all day.
  //
  // `resultFilter` is the missing half. Ask only for builds that actually told us
  // something — succeeded, failed, or partiallySucceeded — which is precisely what the
  // doc comment above always claimed this measured.
  const completedRes = await get(`/${PROJECT}/_apis/build/builds?api-version=7.1&statusFilter=completed&resultFilter=succeeded,partiallySucceeded,failed&queryOrder=finishTimeDescending&$top=1&branchName=${encodeURIComponent(ref)}`);
  const lastCompleted = (completedRes.value || [])[0] || null;
  const hoursSinceLastCompleted = lastCompleted ? (Date.now() - new Date(lastCompleted.finishTime).getTime()) / 3_600_000 : Infinity;
  if (hoursSinceLastCompleted > STARVATION_FLOOR_HOURS) {
    out({
      branch: ref,
      inFlight: inflight.length,
      kept: null,
      cancelled: [],
      note: `starvation floor: last completed build on ${ref} was ${lastCompleted ? hoursSinceLastCompleted.toFixed(1) + 'h ago' : 'never'} (> ${STARVATION_FLOOR_HOURS}h floor) — skipping the cancel sweep so an in-flight build can finish`,
      lastCompletedBuildId: lastCompleted ? lastCompleted.id : null,
    });
    return;
  }

  const keep = inflight[0];            // newest-queued
  const toCancel = inflight.slice(1);  // everything older
  const cancelled = [];
  const failed = [];
  for (const target of toCancel) {
    try {
      await patch(`/${PROJECT}/_apis/build/builds/${target.id}?api-version=7.1`, { status: 'cancelling' });
      cancelled.push(target.id);
    } catch (e) {
      failed.push({ id: target.id, error: (e && e.status) || String(e) });
    }
  }
  out({ branch: ref, kept: keep.id, keptBuildNumber: keep.buildNumber, cancelledCount: cancelled.length, cancelled, failed });
}

// default wall-clock ceiling for the age-based zombie reaper. The longest
// per-job timeoutInMinutes in azure-pipelines.yml is 45 and the whole pipeline
// runs in ~40 min end to end, so 4 hours is uncontroversially generous —
// this can never touch a healthy in-flight build, only one truly stuck.
const ZOMBIE_DEFAULT_THRESHOLD_HOURS = 4;

// the YAML stage name of the Production deploy. Timeline Phase records
// under it are identified as `DeployProductionVM.<jobName>`.
const PROD_DEPLOY_STAGE_ID = cfg('deploy.prodStage', 'DeployProductionVM');
// These ids must match the deploy jobs in this repo's azure-pipelines.yml once it has one.
// Default: every deploy job name the ValueLabs pipelines use (an unknown name under-claims, safely).
const PROD_DEPLOY_JOB_IDS = cfg('deploy.prodJobs', ['DeployAPIToProd', 'DeployWebToProd', 'DeployMcpToProd', 'DeployAppToProd']);

// the Dev deploy and the E2E stage have the SAME shape already fixed for
// Production — a stage whose every deploy job skipped still reports
// `succeeded`, so the roll-up asserts a deploy that never happened. Measured on
// three readings in one day: build 2388's `DeployDev` read `succeeded` with
// DeployAPIToDev/DeployWebToDev/DeployMcpToDev all skipped (the Production
// deploy of that same build ran, and applied a migration), and builds 2385 and
// 2389 each read `E2E: succeeded` with `RunE2ETests` skipped — which reads as a
// recovered nightly and is not one.
//
// ⚠ These are NOT a copy of the Production case, and that is the design point.
// `DeployProductionVM` contains only deployments, so "did any job succeed?" is
// sound there. `DeployDev` also contains `GateDevDeploy` and `E2E` also
// contains `GateNightly` — gates that SUCCEED precisely when they decide to
// skip the deploy. A mirrored `.some(succeeded)` would therefore report build
// 2388's Dev deploy as deployed: the exact false answer this exists to remove.
//
// ⚠ So the DEPLOY jobs are NAMED rather than the gate jobs excluded — an
// allowlist, deliberately, against this file's usual preference for a denylist.
// The semantics are inverted here: the claim being made is "something was
// deployed". An unrecognised job is then ignored, which UNDER-claims (safe, and
// still visible in `jobs`), whereas an unrecognised GATE would be counted as a
// deploy, which over-claims in exactly the way the Production case was about. The rot an
// allowlist invites is answered by `deployJobsFound` rather than by hoping:
// zero recognised jobs under a stage that HAS phases means the names drifted,
// and that is reported instead of a confident "not deployed".
const DEV_DEPLOY_STAGE_ID = cfg('deploy.devStage', 'DeployDev');
const DEV_DEPLOY_JOB_IDS = cfg('deploy.devJobs', ['DeployAPIToDev', 'DeployWebToDev', 'DeployMcpToDev', 'DeployAppToDev']);
const E2E_STAGE_ID = cfg('deploy.e2eStage', 'E2E');
const E2E_RUN_JOB_IDS = cfg('deploy.e2eJobs', ['RunE2ETests']);
// PODGovernance #8752: true where Production deploys only after the E2E job SUCCEEDED (PODGovernance #7080).
const PROD_NEEDS_E2E = cfg('deploy.prodNeedsE2E', false) === true;

/**
 * read the deploy JOBS under one stage and say whether any of them ran.
 *
 * PURE over the timeline records, so it is fixtured by `--self-test-summaries`
 * rather than only exercised against a live build. That is deliberate: the
 * comment on `buildEffectiveState` notes this file fetches over HTTP and has no
 * tests, "which is precisely how the single-condition version survived".
 *
 * Keyed on the timeline `identifier` (`<stage>.<jobName>`), never the display
 * name — the names carry em-dashes and are edited freely, whereas the
 * identifier is the YAML job name and changing it is a deliberate act.
 *
 * `jobs` lists EVERY phase under the stage, including the gate, so nothing is
 * hidden from a reader; only `ran` is restricted to `deployJobIds`.
 */
function stageDeployOutcome(records, stageId, deployJobIds) {
  const prefix = `${stageId}.`;
  const jobs = (records || [])
    .filter((r) => r && r.type === 'Phase' && typeof r.identifier === 'string'
      && r.identifier.startsWith(prefix))
    .map((r) => ({ name: r.name, job: r.identifier.slice(prefix.length), result: r.result || r.state }));
  const deployJobs = jobs.filter((j) => deployJobIds.includes(j.job));
  const ran = deployJobs.some(
    (j) => j.result === 'succeeded' || j.result === 'succeededWithIssues',
  );
  return { jobs, deployJobsFound: deployJobs.length, ran };
}

/**
 * the allowlist's anti-vacuity check, as a NOTE rather than a silent
 * `ran: false`.
 *
 * An allowlist fails by matching nothing, and "nothing matched" is
 * indistinguishable from "nothing deployed" unless something says so. If the
 * stage has phases but none of them carries a name we recognise, the job names
 * in the YAML have drifted away from the constants above — report that, because
 * a confident "not deployed" derived from a stale list is the same class of
 * false answer this item exists to remove, just pointing the other way.
 *
 * Returns null (no note) in the ordinary cases: jobs recognised, or the stage
 * absent from the timeline entirely — a stage that never ran has no phases, and
 * saying the names drifted there would fire on correct behaviour.
 */
function stageJobsNote(outcome, deployJobIds) {
  if (outcome.deployJobsFound > 0) return null;
  if (outcome.jobs.length === 0) return null;
  return {
    note: `None of the ${outcome.jobs.length} job(s) under this stage matched a known deploy job `
      + `(${deployJobIds.join(', ')}) — the YAML job names have probably changed, so treat the `
      + 'deployed flag as UNKNOWN rather than false and update the ids in ado.js.',
  };
}

/**
 * cancel any build that has been `inProgress` for longer than
 * `thresholdHours` (default 4). This is DELIBERATELY NOT a revival of the
 * retired `builds-cancel-superseded` (push-time "cancel anything older than the
 * newest queued build") — that rule was retired 2026-07-17 because it defeated
 * `trigger.batch:true` by cancelling a healthy in-flight build the moment a
 * newer push landed, so CI validated nothing (see CLAUDE.md). This
 * reaper only ever fires on pure wall-clock age, so it can never touch a build
 * that is still progressing normally — the two rules cannot be confused for
 * each other and this one does not need (or use) the starvation floor.
 *
 * `notStarted` (queued, waiting for an agent) builds are deliberately left
 * alone — a long queue wait is a pool-capacity problem, not a zombie build,
 * and cancelling a build that never got to run would just make the queue
 * shorter without fixing why it's backed up. Only `inProgress` builds (an
 * agent picked it up, i.e. `startTime` is set) can be zombies in the sense
 * meant here: started, then never finished because the agent process
 * died or wedged mid-job with no ceiling that applies to that state.
 */
/**
 * Reads a build's timeline and works out what it is ACTUALLY doing.
 *
 * The plain build record is not enough. A run parked on the Production manual
 * approval reports `status: inProgress, result: null` — byte-for-byte
 * indistinguishable from a run that is genuinely still executing. That matters
 * twice over:
 *
 *   1. It is not a failure. Every stage up to and including the Dev smoke gate
 *      has succeeded; the run is waiting on a human, which is the approval gate
 *      doing its job. Reporting it as "in progress" or (worse) lumping it in
 *      with failures misreads a green pipeline as an unfinished or broken one.
 *   2. The zombie reaper would CANCEL it. An approval can easily sit overnight
 *      or over a weekend, far beyond the 4h staleness threshold, and the reaper
 *      has no way to tell that apart from a wedged agent.
 *
 * The reliable marker is a `Checkpoint.Approval` timeline record in state
 * `inProgress`. Returns { awaitingApproval, failed, stages } — `failed` is true
 * if any stage actually failed, so a genuine failure is never masked.
 */
async function buildEffectiveState(id) {
  let records = [];
  try {
    const tl = await get(`/${PROJECT}/_apis/build/builds/${id}/timeline?api-version=7.1`);
    records = tl.records || [];
  } catch {
    // Timeline unavailable — say so rather than guessing, so callers can fall
    // back to the raw status instead of silently treating it as healthy.
    return {
      awaitingApproval: false, failed: false, stages: [], unknown: true,
      // NULL, never 0. Zero covered wall clock is a real answer (a build whose
      // stages have not started), and a park derived from it would be the whole elapsed
      // time — the 63-minute figure this item exists to stop anyone quoting. Null says
      // UNKNOWN, and the verdict has an arm for that.
      stageWallSeconds: null,
      prodDeployJobs: [], prodDeployed: false, prodDeployReadable: false,
      // present on the unreadable path for the same reason given
      // below — a caller reading `devDeploy.jobs` gets [] rather than a crash,
      // and `readable: false` says the answer is UNKNOWN rather than "no".
      devDeploy: { jobs: [], deployJobsFound: 0, ran: false },
      e2eRun: { jobs: [], deployJobsFound: 0, ran: false },
      // present even on the unreadable path, so a caller reading it gets 0
      // rather than `undefined` — which would be falsy in a safety test either way,
      // but only by accident.
      runningStages: [], approvalPending: false, executingCount: 0,
    };
  }
  // PARKED requires BOTH a pending approval AND nothing executing.
  //
  // This used to be the approval check alone, and it asserted "it is NOT still
  // building" on that basis — a claim with no check behind it. An approval
  // checkpoint sitting `inProgress` says nothing about whether a stage is running,
  // and on 2026-09-04 build 2081 proved it: `builds-queued` reported
  // `awaiting-approval` / `passed: true` / "NOT still building" while
  // `CD - Deploy to Production` was `running`.
  //
  // That is dangerous in one specific direction. The standing user-approved rule
  // (memory: feedback_parked_build_cancel_policy) is to CANCEL a parked build once
  // `main` has moved past its commit — and for 2081 the rule's other preconditions
  // both held, so acting on this note would have cancelled a LIVE PRODUCTION
  // DEPLOY. The same memory records builds 2035 and 2036 hitting this within one
  // hour and being described identically by this tool; 2081 is the third, so it is
  // systematic rather than a fluke.
  //
  // A build with a pending approval AND a running stage is simply RUNNING, and that
  // answer is the truthful one for every caller at once — builds-queued,
  // build-status, ci-health's `blockedByApproval`, and the reaper (which must not
  // treat a live deploy as an idle parked run).
  // The classification itself lives in scripts/lib/build-state.cjs as a PURE function,
  // so it can be fixtured — this file fetches over HTTP and has no tests, which is
  // precisely how the single-condition version survived. See check-build-state.mjs.
  const { approvalPending, runningStages, awaitingApproval, executingCount } = classifyTimeline(records);

  // once the Production approval carries a TIMEOUT, an unattended run no
  // longer parks — it auto-rejects and COMPLETES, which is the whole point (the
  // batch queue keeps flowing). The side effect is that a routine, expected
  // timeout would otherwise read as a broken build, and a pipeline that is red
  // for an uninteresting reason teaches people to ignore red. So an approval
  // that was never granted is classified separately from a genuine failure.
  //
  // Deliberately matches ANY completed non-succeeded result rather than the
  // string 'rejected': no such run exists yet to observe (the timeout is not set
  // at the time of writing), and AzDO may report a timed-out approval as
  // rejected, canceled, abandoned or skipped. Asserting a contract that has not
  // been seen is exactly the mistake to avoid. Narrow this once a real run shows
  // which value it uses.
  const deniedApprovals = records.filter(
    (r) => r.type === 'Checkpoint.Approval' && r.state === 'completed'
      && r.result && r.result !== 'succeeded',
  );

  // Walk a record up to its owning Stage, so the deploy stage a denied approval
  // gated can be excluded from "did anything genuinely fail?". The approval sits
  // under a Checkpoint, which sits under the Stage.
  const byId = new Map(records.map((r) => [r.id, r]));
  const owningStageId = (rec) => {
    let cur = rec;
    for (let hops = 0; cur && hops < 10; hops += 1) {
      if (cur.type === 'Stage') return cur.id;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return null;
  };
  const gatedStageIds = new Set(deniedApprovals.map(owningStageId).filter(Boolean));

  const stageRecords = records
    .filter((r) => r.type === 'Stage')
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  // `identifier` alongside the display name. The nightly watcher has to ask
  // "did the CI stage fail?", and matching that on `name` would key on
  // "CI - Build and Test" — a display string carrying an em-dash elsewhere in this
  // file and edited freely. The identifier is the YAML `- stage: CI` id and only
  // changes when someone renames the stage itself. Same reasoning the Production
  // deploy check below already applies to job identifiers.
  const withFailedJob = require('./lib/pipeline-red.cjs').stagesWithFailedJob(records);
  const stages = stageRecords.map((r) => ({
    name: r.name, identifier: r.identifier, state: r.state, result: r.result,
    hasFailedJob: withFailedJob.has(r.identifier), // a cancelled stage can hold the job that failed
  }));

  // the WALL CLOCK this build's stages have covered, overlaps merged.
  // Exposed here rather than left to `build-timings` because `ci-health` needs it to
  // say how long a parked build has been WAITING, and re-fetching the timeline to
  // answer that would be a second HTTP call for a number already in hand.
  //
  // ⚠ A stage with a start and NO finish contributes NOTHING — `unionSeconds` drops a
  // non-finite bound. On a PARKED build that cannot happen, because parked means no
  // Stage is executing (see `classifyTimeline`), which is the only caller that derives
  // a park from this. Anywhere else the omission makes the covered time smaller and so
  // a derived park LARGER, i.e. it over-reports — the direction this file consistently
  // prefers, since over-reporting warns and under-reporting is the false calm
  // this file spent three defects removing.
  const stageWallSeconds = unionSeconds(
    stageRecords.map((r) => [Date.parse(r.startTime || ''), Date.parse(r.finishTime || '')]),
  );

  // A stage that failed only because its approval was refused is not a failure
  // of the build; every OTHER failed stage still is, so a real break is never
  // masked by a coincidental approval timeout.
  const failed = stageRecords.some((r) => r.result === 'failed' && !gatedStageIds.has(r.id));
  const approvalDenied = deniedApprovals.length > 0;
  const deniedStages = stageRecords.filter((r) => gatedStageIds.has(r.id)).map((r) => r.name);

  // the Production deploy STAGE succeeding is not evidence that anything
  // was deployed. Its three jobs each carry their own per-package condition, and
  // a stage whose every job skipped still reports `succeeded` — so the old
  // `deployedToProduction: effective === 'succeeded'` reported a deploy on runs
  // that shipped nothing. Build 1681 is the worked example: stage `succeeded`,
  // DeployAPIToProd / DeployWebToProd / DeployMcpToProd all `skipped`, and
  // Production consequently never received the fix that build "deployed".
  //
  // Keyed on the timeline `identifier` (`DeployProductionVM.<jobName>`), not the
  // display name: the names carry em-dashes and are edited freely, whereas the
  // identifier is the YAML stage/job name and changing it is a deliberate act.
  // routed through the shared pure helper. Behaviour for Production is
  // unchanged — `DeployProductionVM` holds only the three deployments, so
  // restricting the predicate to those names selects exactly what the previous
  // `.some()` over all jobs selected. What it buys is that a gate job added to
  // this stage later cannot silently start counting as a deploy, which is the
  // defect the Dev and E2E stages already have.
  const prod = stageDeployOutcome(records, PROD_DEPLOY_STAGE_ID, PROD_DEPLOY_JOB_IDS);
  const prodDeployJobs = prod.jobs;
  const prodDeployed = prod.ran;
  const dev = stageDeployOutcome(records, DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS);
  const e2e = stageDeployOutcome(records, E2E_STAGE_ID, E2E_RUN_JOB_IDS);

  return {
    awaitingApproval, approvalDenied, deniedStages, failed, stages, unknown: false,
    cancelRequested: require('./lib/pipeline-red.cjs').wasCancelRequested(records),
    // see the comment above the computation — this is COVERED wall clock, not a
    // sum of durations, and the two differ by ~8 minutes on this pipeline.
    stageWallSeconds,
    prodDeployJobs, prodDeployed, prodDeployReadable: true,
    // the same reading for the two stages that had only a roll-up.
    devDeploy: dev, e2eRun: e2e,
    // surfaced so a caller can SHOW what is executing rather than assert
    // that nothing is. `approvalPending` is kept separate from `awaitingApproval`
    // because the interesting case is exactly where they disagree — an approval
    // pending WHILE a stage runs is the shape that nearly got a live Production
    // deploy cancelled.
    // `executingCount` counts every executing stage; `runningStages` only the
    // ones with a usable name. Any caller making a SAFETY decision must read the count
    // — deciding from the name list is the defect that reintroduced the 2081 hazard.
    runningStages, approvalPending, executingCount,
  };
}

/**
 * Why a build did not reach Production, or null if it did.
 *
 * Each cause needs its own wording because the remedy differs — deliberately NOT
 * stated as a COUNT, which is what rots every time one is added (this said "five"
 * through two additions and was wrong by a third). The branches below are the list:
 * the timeline is unreadable, the approval was refused, the approval is still
 * pending, no deploy jobs are in the timeline, the whole stage was SKIPPED because
 * something upstream failed, the stage has not been REACHED yet,
 * or — the one that used to be invisible — the approval WAS granted, the stage ran
 * and reported `succeeded`, and every deploy job inside it skipped on its
 * per-package condition.
 *
 * ⚠ THERE IS NO LONGER A GUESSING FALLTHROUGH. Every branch is entered on
 * a condition that DESCRIBES its own case — including the change-flag one, which now
 * requires the stage record to say it RAN — and anything left over returns
 * "CAUSE NOT RECOGNISED", naming the states it observed and asserting no remedy.
 * Three defects paid for that: `pending` jobs on an in-flight build read as
 * skipped ones, a queued build read as still executing, and a stage
 * skipped wholesale read as a stage that ran — each one state the chain did not
 * recognise, reported AS the change-flag diagnosis with a confident root cause attached.
 *
 * The one deliberate exception: a caller carrying NO stage records still gets the
 * change-flag wording, because that is the original caller shape and an unknown would be worse
 * than the answer it has always given.
 *
 * When adding a cause, add its test to `--self-test-summaries` — the ordering is
 * still load-bearing, and a case must assert on a fragment of ONE branch's wording.
 */
/**
 * the runtime parameters that make a MANUAL run skip every deploy BY DESIGN (owner decision
 * 2026-10-05, azure-pipelines.yml's parameter block): the run does that one job and nothing is
 * deployed. Build 2707 was queued with runHealthReport ticked; its Production approval was given,
 * the deploy jobs stood down on their condition, and build-status blamed an approval instead.
 * AzDO hands parameter values back as strings, with either case ("true", "True"). PURE, fixtured
 * by `--self-test-summaries`.
 */
const DEPLOY_SKIPPING_PARAMS = ['runDbRefresh', 'runBackfillReport', 'runHealthReport', 'runIisCleanup'];
function deploySkippingParams(templateParameters) {
  if (!templateParameters || typeof templateParameters !== 'object') return [];
  return DEPLOY_SKIPPING_PARAMS.filter((k) => String(templateParameters[k] ?? '').toLowerCase() === 'true');
}

function prodNotDeployedReason(eff, rawStatus, skipParams = [], needsE2E = PROD_NEEDS_E2E) {
  if (eff.prodDeployed) return null;
  // FIRST, ahead of the approval arms. With one of these ticked no deploy was ever going
  // to run, so an approval that lapsed on a report stage is not the reason, and naming it sends
  // the reader to the Environments page for nothing.
  if (skipParams.length) {
    return `Queued with ${skipParams.map((k) => `${k}=true`).join(', ')}, which skips every deploy by design: this run only does that job. To deploy, queue a run without it (or let the next push build).`;
  }
  if (!eff.prodDeployReadable) {
    return 'Build timeline could not be read, so whether Production was deployed is UNKNOWN — not assumed.';
  }
  if (eff.approvalDenied) {
    return `Production approval was not granted (timed out or rejected) — stage(s): ${eff.deniedStages.join(', ') || 'unknown'}. CI itself passed.`;
  }
  if (eff.awaitingApproval) {
    return 'Parked on the Production approval — nothing deployed yet. This is the gate working, not a failure.';
  }
  if (eff.prodDeployJobs.length === 0) {
    return 'The Production deploy stage did not run at all (no deploy jobs in the timeline).';
  }
  // the SIXTH cause — the stage was SKIPPED WHOLESALE, so its jobs read
  // `skipped` for a reason that has nothing to do with their own conditions.
  //
  // Observed on build 2403: the api suite failed, `DeployProductionVM` is gated on
  // succeeded('CI'), the whole stage skipped, and its three deploy jobs each recorded
  // `skipped`. `skipped` is not in NOT_STARTED below, so the chain fell through and
  // reported the change-flag diagnosis — "the stage RAN but every deploy job skipped …
  // most likely the per-package change flags were false". Both halves were false, and
  // the remedy it names (the diff base) is unrelated to the real one (fix the test).
  // Exactly the failure this function's docblock warns the fallthrough can produce.
  //
  // ⚠ THE PREDICATE IS THE STAGE'S OWN RESULT, NOT A LIST OF UPSTREAM STAGES.
  // Naming the cause would mean hard-coding which stages Production depends on
  // (today CI, CoverageGate, DeployDev, SmokeGate) — a copy of the YAML that rots the
  // first time that list changes, and rots by asserting a FALSE cause, which is the
  // defect being fixed. `result === 'skipped'` on the stage record is direct evidence
  // it never ran and needs no knowledge of the graph. It also cannot collide with the
  // branches around it: the original change-flag case has the stage reading
  // `succeeded`, an in-flight stage has a null result, and a lapsed approval is caught
  // by `approvalDenied` above.
  //
  // Failed stages are listed as CONTEXT, not asserted as the cause — a build can carry
  // a failure in a stage Production does not depend on (MockupSequence is `dependsOn: []`).
  const prodStage = (eff.stages || []).find((s) => s && s.identifier === PROD_DEPLOY_STAGE_ID);
  if (prodStage && prodStage.result === 'skipped') {
    const failedStages = (eff.stages || [])
      .filter((s) => s && s.result === 'failed')
      .map((s) => s.identifier || s.name);
    // The wording deliberately shares no marker with the change-flag branch: the fixtures
    // below assert the absence of that branch's marker, and a shared prefix carrying
    // it would make those assertions pass or fail on punctuation.
    return 'The Production deploy stage was SKIPPED WHOLESALE — it never ran, so nothing can be '
      + 'read from its deploy jobs and the per-package change-flag diagnosis does not apply. '
      + (failedStages.length
        ? `Stage(s) that FAILED in this build: ${failedStages.join(', ')}. Production is gated on `
          + 'succeeded(CI) and succeeded(CoverageGate), so fix the failure and the deploy follows.'
        : 'No stage in this build recorded a FAILED result, so the skip came from the stage\'s own '
          + 'condition (a PR build, or an upstream stage that was itself skipped).');
  }
  // the stage has not been REACHED yet — a fifth cause the four above miss.
  // On a build still working through CI every deploy job's `result || state` is
  // `pending`, and `pending` is not `succeeded`, so the fallthrough below counted
  // them all as "skipped" and asserted the stage RAN, complete with a confident
  // root cause about per-package change flags. That is a summary claiming
  // more than its records carry: nothing had been attempted. Distinguish on
  // whether any job reached a COMPLETED result rather than on "not succeeded".
  const NOT_STARTED = new Set(['pending', 'notStarted', 'inProgress']);
  if (eff.prodDeployJobs.every((j) => !j.result || NOT_STARTED.has(j.result))) {
    // a build the agent has NOT PICKED UP still has timeline stage records reading
    // `inProgress` — AzDO pre-populates them at queue time — so `runningStages` is
    // non-empty and this used to assert the build was "still executing" when it had not
    // begun. The build record's own `status` is the authoritative answer and the timeline
    // is not; observed on build 2184, `notStarted` for 58 minutes while this sentence
    // named two stages as executing. Same shape as the pending-jobs fallthrough this function's
    // docblock warns about: an unrecognised state reported as the neighbouring diagnosis.
    const running = rawStatus === 'notStarted'
      ? ' The build has NOT STARTED — it is queued and no agent has picked it up.'
        + ' The stage records reading `inProgress` are the timeline pre-populated at queue'
        + ' time, not work under way.'
      : eff.runningStages && eff.runningStages.length
        ? ` The build is still executing: ${eff.runningStages.join(', ')}.`
        : '';
    return 'The Production deploy stage has not been reached yet — every deploy job is still '
      + `pending, so nothing has been attempted and no cause can be read from it.${running}`;
  }
  const skipped = eff.prodDeployJobs.filter((j) => j.result !== 'succeeded' && j.result !== 'succeededWithIssues');
  const observed = skipped.map((j) => `${j.job}=${j.result}`).join(', ');

  // the change-flag case is now identified POSITIVELY rather than being whatever is
  // left over. Three earlier defects were each ONE state this chain did not
  // recognise, reported AS this diagnosis complete with a root cause — and a
  // fallthrough cannot tell you it guessed. The condition below is simply the case's
  // own description: the stage RAN (its own record says so) and every deploy job
  // inside it skipped on its per-package condition.
  //
  // ⚠ `!prodStage` keeps today's answer DELIBERATELY. A caller carrying no stage
  // records is the original caller shape, and degrading it to "not recognised" would trade
  // a correct answer for an unknown one — the wrong direction.
  const stageResult = prodStage ? (prodStage.result ?? null) : null;
  const stageRan = stageResult === 'succeeded' || stageResult === 'succeededWithIssues';
  const everyJobSkipped = skipped.length > 0 && skipped.every((j) => j.result === 'skipped');
  // PODGovernance #8752: where Production deploys only after E2E passed, an E2E job that did not SUCCEED skips the
  // approval job and every deploy job after it while the stage reads succeeded. Build 3957: E2E was held by the
  // 6-hour limit and this said "change flags", a cause and a remedy that did not apply.
  if (needsE2E && stageRan && everyJobSkipped && eff.e2eRun) {
    const e2eJob = (eff.e2eRun.jobs || []).find((j) => E2E_RUN_JOB_IDS.includes(j.job));
    if (!e2eJob || e2eJob.result !== 'succeeded') {
      const what = !e2eJob || e2eJob.result === 'skipped'
        ? `did not run${e2eJob ? ` (${e2eJob.job}=skipped)` : ''}`
        : `did not pass (${e2eJob.job}=${e2eJob.result})`;
      return `Production deploys only after E2E passes on Dev, and in this build E2E ${what}, so the approval `
        + `and every deploy job skipped: ${observed}. To ship, queue a run with runE2E=true or wait for the next E2E release.`;
    }
  }
  if (!prodStage || (stageRan && everyJobSkipped)) {
    return 'The Production deploy stage ran but EVERY deploy job skipped, so nothing shipped — '
      + `${observed}. `
      + 'Most likely the per-package change flags (apiChanged/webChanged/mcpChanged) were false because the '
      + 'diff base is the last successful BUILD, not what Production actually has [change-flag case].';
  }

  // ⚠ THE HONEST ARM — reached only by a combination none of the branches above
  // describes. It names what it saw and asserts nothing else.
  //
  // Deliberately NOT a set of guesses for `canceled` / `failed` / `abandoned`.
  // Measured 2026-09-22: ZERO cancellations in the last 60 builds (the rule that
  // produced them had been retired), so wording for those states could not be checked
  // against a real build — and inventing text nobody can test is how this function
  // acquired three separate false diagnoses in the first place. Admitting the cause
  // is unknown covers every one of them without asserting a remedy.
  return 'CAUSE NOT RECOGNISED — Production was not deployed and none of the known causes fits, '
    + `so no root cause is asserted. The ${PROD_DEPLOY_STAGE_ID} stage record reads `
    + `${stageResult ?? prodStage.state ?? 'unknown'}, and its deploy jobs read ${observed || '(none)'}. `
    + 'Read the build itself rather than trusting a guess: build-timings for the stage records, '
    + 'build-errors for what failed.';
}

/**
 * Self-test for prodNotDeployedReason.
 *
 * The function is a chain of guards ending in a FALLTHROUGH that names a root
 * cause, so a state it does not recognise is not reported as unknown — it is
 * reported as the change-flag diagnosis. That failure mode is silent and confident,
 * which is exactly what the pending-jobs defect was. Each case below therefore asserts on a
 * distinctive fragment of ONE branch's wording, so a case cannot pass by landing
 * in a neighbouring branch that happens to also be non-empty.
 *
 * Both directions are covered deliberately: the pending case proves the new
 * guard FIRES, and the genuinely-skipped case proves it did not get greedy and
 * swallow the change-flag branch it sits in front of.
 */
function selfTestSummaries() {
  const base = {
    prodDeployed: false, prodDeployReadable: true, approvalDenied: false,
    awaitingApproval: false, deniedStages: [], prodDeployJobs: [], runningStages: [],
  };
  const job = (r) => ({ name: 'x', job: 'DeployAPIToProd', result: r });
  // a stage record in the shape `eff.stages` carries. Keyed on `identifier`
  // (the YAML `- stage:` id) rather than `name`, for the reason already recorded
  // one level up: the display name carries an em-dash and is edited freely.
  const st = (identifier, result, state = 'completed') => ({ name: identifier, identifier, state, result });
  const cases = [
    ['deployed → no reason at all', { ...base, prodDeployed: true }, null],
    ['unreadable timeline', { ...base, prodDeployReadable: false }, 'UNKNOWN'],
    ['approval refused', { ...base, approvalDenied: true, deniedStages: ['Prod'] }, 'was not granted'],
    // build 2707's shape. A ticked report option outranks the lapsed report-stage approval,
    // and the approval wording must NOT appear; with no option ticked the approval arm still wins.
    ['queued with runHealthReport → that is the reason, not the approval',
      { ...base, approvalDenied: true, deniedStages: ['Health report'], prodDeployJobs: [job('skipped')] },
      'runHealthReport=true', undefined, 'was not granted', ['runHealthReport']],
    ['two options are both named',
      base, 'runDbRefresh=true, runBackfillReport=true', undefined, undefined, ['runDbRefresh', 'runBackfillReport']],
    ['deployed anyway → still no reason', { ...base, prodDeployed: true }, null, undefined, undefined, ['runHealthReport']],
    ['parked on approval', { ...base, awaitingApproval: true }, 'Parked on the Production approval'],
    ['no deploy jobs in timeline', base, 'did not run at all'],
    // The pending-jobs case itself: an in-flight build, every job pending.
    ['all jobs pending → not reached', { ...base, prodDeployJobs: [job('pending'), job('pending')], runningStages: ['CI - Build and Test'] }, 'has not been reached yet'],
    ['all jobs pending, nothing running', { ...base, prodDeployJobs: [job('pending')] }, 'has not been reached yet'],
    ['job result absent entirely', { ...base, prodDeployJobs: [job(null)] }, 'has not been reached yet'],
    // the build the agent never picked up. Its timeline stage records read
    // `inProgress` (AzDO pre-populates them at queue time), so `runningStages` is
    // non-empty and this branch used to assert the build was "still executing".
    // Observed on build 2184: notStarted for 58 minutes while saying exactly that.
    ['notStarted → says QUEUED, never "still executing"',
      { ...base, prodDeployJobs: [job('pending')], runningStages: ['CI - Build and Test'] },
      'has NOT STARTED', 'notStarted', 'still executing'],
    ['notStarted → names the timeline as the reason the stages look busy',
      { ...base, prodDeployJobs: [job('pending')], runningStages: ['CI - Build and Test'] },
      'pre-populated at queue', 'notStarted', null],
    // The rejecting half: an in-flight build must STILL say it is executing, or the new
    // branch has gone greedy and swallowed the case the pending guard exists for.
    ['inProgress with running stages → still executing',
      { ...base, prodDeployJobs: [job('pending')], runningStages: ['CI - Build and Test'] },
      'still executing: CI - Build and Test', 'inProgress', 'has NOT STARTED'],
    // The other direction: the stage really did run and every job skipped. This
    // must STILL reach the change-flag wording, or the new guard swallowed it.
    ['all jobs skipped → change-flag diagnosis', { ...base, prodDeployJobs: [job('skipped'), job('skipped')] }, '[change-flag case]'],
    ['one skipped, one pending → change-flag diagnosis', { ...base, prodDeployJobs: [job('skipped'), job('pending')] }, '[change-flag case]'],
    ['a FAILED deploy job is not "not reached"', { ...base, prodDeployJobs: [job('failed')] }, '[change-flag case]'],
    // the SIXTH cause, measured on build 2403: the api suite failed, the whole
    // Production stage skipped on succeeded('CI'), and its three deploy jobs each
    // recorded `skipped`. `skipped` is not in NOT_STARTED, so this reached the change-flag
    // branch and named the change-flag diff base as the likely cause.
    //
    // `mustNot` carries the weight here, exactly as it does for the notStarted cases above: the defect
    // was a WRONG, CONFIDENT diagnosis appearing, so asserting the new wording alone
    // would still pass a message that emitted both.
    ['upstream failed → skipped wholesale, never the change-flag diagnosis',
      { ...base, prodDeployJobs: [job('skipped'), job('skipped')],
        stages: [st('CI', 'failed'), st('DeployProductionVM', 'skipped')] },
      'SKIPPED WHOLESALE', null, '[change-flag case]'],
    ['names the stage that actually failed',
      { ...base, prodDeployJobs: [job('skipped')],
        stages: [st('CI', 'failed'), st('DeployProductionVM', 'skipped')] },
      'FAILED in this build: CI', null, null],
    // A stage skipped with NOTHING failed — a PR build, or an upstream stage that was
    // itself skipped. It must not invent a failure to name.
    ['stage skipped with no failure → says so rather than naming one',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'skipped')] },
      'No stage in this build recorded a FAILED result', null, 'FAILED in this build:'],
    // ⚠ THE REJECTING HALVES, and they are what make this more than a restatement of the
    // fix. The original change-flag case is a stage that RAN and reported `succeeded`
    // while every job inside it skipped; the new guard must not swallow it.
    ['stage SUCCEEDED with jobs skipped → still the change-flag diagnosis',
      { ...base, prodDeployJobs: [job('skipped'), job('skipped')],
        stages: [st('CI', 'succeeded'), st('DeployProductionVM', 'succeeded')] },
      '[change-flag case]', null, 'SKIPPED WHOLESALE'],
    // PODGovernance #8752, build 3957: E2E held by the 6-hour limit, so the approval and every deploy job skipped.
    ['E2E skipped where Production needs it → names E2E, not the change flags',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'succeeded')],
        e2eRun: { jobs: [{ job: 'RunE2ETests', result: 'skipped' }] } },
      'E2E did not run (RunE2ETests=skipped)', null, '[change-flag case]', [], true],
    ['E2E tests failed (job succeededWithIssues) → did not pass',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'succeeded')],
        e2eRun: { jobs: [{ job: 'RunE2ETests', result: 'succeededWithIssues' }] } },
      'did not pass (RunE2ETests=succeededWithIssues)', null, '[change-flag case]', [], true],
    ['no E2E job in the timeline → did not run',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'succeeded')],
        e2eRun: { jobs: [] } },
      'E2E did not run, so', null, '[change-flag case]', [], true],
    ['E2E SUCCEEDED and jobs still skipped → the change-flag diagnosis, not E2E',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'succeeded')],
        e2eRun: { jobs: [{ job: 'RunE2ETests', result: 'succeeded' }] } },
      '[change-flag case]', null, 'E2E', [], true],
    ['E2E skipped but the project does not gate on E2E → unchanged',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'succeeded')],
        e2eRun: { jobs: [{ job: 'RunE2ETests', result: 'skipped' }] } },
      '[change-flag case]', null, 'E2E passes', [], false],
    ['no stages array at all → unchanged, still the change-flag diagnosis',
      { ...base, prodDeployJobs: [job('skipped')] }, '[change-flag case]', null, 'SKIPPED WHOLESALE'],
    // …and it must not steal the not-reached case: an in-flight stage carries a null result, so
    // a build whose CI has just failed while the deploy records are still pending is
    // still "not reached", not "skipped".
    ['does not steal the not-reached case',
      { ...base, prodDeployJobs: [job('pending')],
        stages: [st('CI', 'failed'), st('DeployProductionVM', null, 'pending')] },
      'has not been reached yet', null, 'SKIPPED WHOLESALE'],
    // the change-flag branch is now entered POSITIVELY, and anything left over says
    // so instead of borrowing its wording. Every accepting case carries `` as
    // `mustNot`, because the defect being closed is that diagnosis appearing on a
    // state nobody described.
    ['a FAILED deploy job under a succeeded stage → not recognised',
      { ...base, prodDeployJobs: [job('skipped'), job('failed')],
        stages: [st('DeployProductionVM', 'succeeded')] },
      'CAUSE NOT RECOGNISED', null, '[change-flag case]'],
    ['a FAILED deploy stage is not the change-flag case',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'failed')] },
      'CAUSE NOT RECOGNISED', null, '[change-flag case]'],
    ['a cancelled stage is named, not diagnosed',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'canceled')] },
      'stage record reads canceled', null, '[change-flag case]'],
    // ⚠ `mustNot` is NOT optional on this one. Written without it the case asserted
    // only `DeployAPIToProd=failed`, which the OLD wording also prints — so it passed
    // against the broken version and proved nothing. Caught by running the
    // falsification rather than by reading the case.
    ['the unknown arm prints the job states it actually saw',
      { ...base, prodDeployJobs: [job('failed')], stages: [st('DeployProductionVM', 'canceled')] },
      'DeployAPIToProd=failed', null, '[change-flag case]'],
    // ⚠ THE REJECTING HALVES. Measured on the 23 most recent completed builds: the only
    // two still reaching this branch (2401 and 2385) are the GENUINE change-flag case — stage
    // `succeeded`, all three deploy jobs `skipped` — so this change must leave them alone.
    ['the real 2401/2385 shape → still the change-flag diagnosis',
      { ...base, prodDeployJobs: [job('skipped'), job('skipped'), job('skipped')],
        stages: [st('CI', 'succeeded'), st('DeployProductionVM', 'succeeded')] },
      '[change-flag case]', null, 'CAUSE NOT RECOGNISED'],
    ['succeededWithIssues still counts as a stage that RAN',
      { ...base, prodDeployJobs: [job('skipped')], stages: [st('DeployProductionVM', 'succeededWithIssues')] },
      '[change-flag case]', null, 'CAUSE NOT RECOGNISED'],
    // The deliberate exception: no stage records is the original caller shape, and an
    // unknown would be worse than the answer it has always given.
    ['no stage records → still the change-flag diagnosis, never downgraded to unknown',
      { ...base, prodDeployJobs: [job('skipped')] }, '[change-flag case]', null, 'CAUSE NOT RECOGNISED'],
  ];
  // the stage-job reader, fixtured in BOTH directions. A rejecting case
  // alone catches a matcher gone blind; an accepting one alone catches a matcher
  // gone greedy; only the pair distinguishes them. Every fixture below is the
  // shape of a real timeline record (`type: 'Phase'`, `identifier`
  // `<stage>.<job>`), because the selection predicate is what this is about —
  // a perfect detector handed nothing reports 0 and exits clean.
  const ph = (identifier, result, state) => ({ type: 'Phase', name: 'x', identifier, result, state });
  const jobCases = [
    // THE CASE THAT PROMPTED THIS — build 2388, verbatim. The gate succeeded
    // and every deploy skipped, while the stage roll-up read `succeeded`.
    ['2388: gate succeeded, both Dev deploys skipped → NOT deployed',
      [ph('DeployDev.GateDevDeploy', 'succeeded'), ph('DeployDev.DeployAPIToDev', 'skipped'),
        ph('DeployDev.DeployWebToDev', 'skipped')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 2, jobs: 3 }],
    // The accepting half: a Dev deploy that genuinely ran must still read true,
    // or the allowlist has gone blind and reports every build as undeployed.
    ['a real Dev deploy → deployed',
      [ph('DeployDev.GateDevDeploy', 'succeeded'), ph('DeployDev.DeployAPIToDev', 'succeeded'),
        ph('DeployDev.DeployWebToDev', 'succeeded')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: true, deployJobsFound: 2, jobs: 3 }],
    ['one of two Dev deploys ran → deployed',
      [ph('DeployDev.DeployAPIToDev', 'succeeded'), ph('DeployDev.DeployWebToDev', 'skipped')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: true, deployJobsFound: 2, jobs: 2 }],
    ['succeededWithIssues counts as deployed',
      [ph('DeployDev.DeployAPIToDev', 'succeededWithIssues')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: true, deployJobsFound: 1, jobs: 1 }],
    // ⚠ THE WHOLE REASON THIS IS NOT A COPY OF THE PRODUCTION PREDICATE: the
    // gate alone must never read as a deploy. A mirrored `.some(succeeded)`
    // over all jobs passes every other case here and fails this one.
    ['the GATE alone succeeding is NOT a deploy',
      [ph('DeployDev.GateDevDeploy', 'succeeded')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 0, jobs: 1 }],
    ['E2E: GateNightly succeeded, RunE2ETests skipped → did NOT run (builds 2385/2389)',
      [ph('E2E.GateNightly', 'succeeded'), ph('E2E.RunE2ETests', 'skipped')],
      E2E_STAGE_ID, E2E_RUN_JOB_IDS, { ran: false, deployJobsFound: 1, jobs: 2 }],
    ['E2E: the suite genuinely ran',
      [ph('E2E.GateNightly', 'succeeded'), ph('E2E.RunE2ETests', 'succeeded')],
      E2E_STAGE_ID, E2E_RUN_JOB_IDS, { ran: true, deployJobsFound: 1, jobs: 2 }],
    // Selection, not detection. A record for ANOTHER stage must not leak in —
    // `DeployDev` is a prefix of nothing here, but `E2E` would match a stage
    // called `E2EExtra` without the dot the prefix carries.
    ['another stage does not leak in',
      [ph('DeployProductionVM.DeployAPIToProd', 'succeeded'), ph('DeployDev.DeployAPIToDev', 'skipped')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 1, jobs: 1 }],
    ['a stage whose name merely STARTS with the id does not leak in',
      [ph('E2EExtra.RunE2ETests', 'succeeded')],
      E2E_STAGE_ID, E2E_RUN_JOB_IDS, { ran: false, deployJobsFound: 0, jobs: 0 }],
    ['a non-Phase record with a matching identifier is ignored',
      [{ type: 'Job', name: 'x', identifier: 'DeployDev.DeployAPIToDev', result: 'succeeded' }],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 0, jobs: 0 }],
    // The not-reached distinction, inherited: pending is not skipped and is not deployed.
    ['pending jobs are not deployed',
      [ph('DeployDev.DeployAPIToDev', null, 'pending')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 1, jobs: 1 }],
    ['stage absent from the timeline entirely',
      [ph('CI.BuildAPI', 'succeeded')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 0, jobs: 0 }],
    ['Production is unchanged by the refactor',
      [ph('DeployProductionVM.DeployAPIToProd', 'succeeded'), ph('DeployProductionVM.DeployWebToProd', 'skipped')],
      PROD_DEPLOY_STAGE_ID, PROD_DEPLOY_JOB_IDS, { ran: true, deployJobsFound: 2, jobs: 2 }],
    ['Production: build 1681 — stage succeeded, every job skipped',
      [ph('DeployProductionVM.DeployAPIToProd', 'skipped'), ph('DeployProductionVM.DeployWebToProd', 'skipped')],
      PROD_DEPLOY_STAGE_ID, PROD_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 2, jobs: 2 }],
    // Production on Azure is one deployment job under the same stage id.
    ['Production on Azure: DeployAppToProd succeeded',
      [ph('DeployProductionVM.DeployAppToProd', 'succeeded')],
      PROD_DEPLOY_STAGE_ID, PROD_DEPLOY_JOB_IDS, { ran: true, deployJobsFound: 1, jobs: 1 }],
    ['Production on Azure: DeployAppToProd skipped (Dev did not deploy this run)',
      [ph('DeployProductionVM.DeployAppToProd', 'skipped')],
      PROD_DEPLOY_STAGE_ID, PROD_DEPLOY_JOB_IDS, { ran: false, deployJobsFound: 1, jobs: 1 }],
    ['a malformed record is skipped rather than throwing',
      [null, { type: 'Phase', name: 'x' }, ph('DeployDev.DeployAPIToDev', 'succeeded')],
      DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, { ran: true, deployJobsFound: 1, jobs: 1 }],
  ];
  // The allowlist-rot note: it must fire when the names drift, and stay SILENT
  // both when the jobs are recognised and when the stage simply did not run —
  // a note that fires on correct behaviour gets ignored.
  const stageNoteCases = [
    ['names drifted → the note fires',
      [ph('DeployDev.DeployApiToDevRenamed', 'succeeded')], DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, true],
    ['jobs recognised → silent', [ph('DeployDev.DeployAPIToDev', 'skipped')], DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, false],
    ['stage never ran → silent', [ph('CI.BuildAPI', 'succeeded')], DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, false],
    ['the gate alone → the note fires, because nothing recognised was found',
      [ph('DeployDev.GateDevDeploy', 'succeeded')], DEV_DEPLOY_STAGE_ID, DEV_DEPLOY_JOB_IDS, true],
  ];
  // the ci-health verdict, same shape of defect in the same file — a
  // one-line summary asserting more than its inputs carry. `mustNot` is carried
  // as well as `expect` because two of the three defects were about a WRONG word
  // appearing (STARVED with nothing waiting; "healthy" on an unknown count), and
  // a contains-check alone cannot catch a word that should be absent.
  const park = { id: 1411 };
  const red = { id: 2295, commit: '62bde6d2' };
  const verdictCases = [
    // the verdict could not say a build FAILED, while newestCompleted.result sat in the
    // same payload. Both directions, and the PRECEDENCE, because the whole design is that the
    // red note is PREFIXED rather than returned early: suppressing STARVED would change what the
    // reader is told to cancel, which is reserved as an owner decision.
    ['red build → the verdict says so', [null, 0, undefined, null, null, null, red], 'RED — build 2295', null],
    ['red build does NOT suppress the healthy-queue note',
      [null, 0, undefined, null, null, null, red], 'healthy — the newest commit has a run', null],
    ['red build does NOT suppress STARVED',
      [park, 8, undefined, null, [], null, red], 'STARVED', null],
    ['red build + STARVED reports BOTH',
      [park, 8, undefined, null, [], null, red], 'RED — build 2295', null],
    ['no red build → the word RED never appears',
      [null, 0, undefined], 'healthy — the newest commit has a run', 'RED —'],
    ['parked + commits waiting → STARVED', [park, 8, undefined], 'STARVED', null],
    // the verdict named the parked build as the CAUSE without checking whether
    // anything was running. Measured false on 2026-09-11: 2200 and 2201 had started behind a
    // parked 2199. Both directions, because the fix must not swallow the real case:
    ['parked + commits waiting + something RUNNING → not the park\'s fault',
      [park, 8, undefined, null, [2200, 2201]], 'are RUNNING behind it', 'STARVED'],
    ['parked + commits waiting + running list EMPTY → still STARVED',
      [park, 8, undefined, null, []], 'STARVED', 'RUNNING behind it'],
    ['parked + commits waiting + running UNDEFINED → still STARVED (old callers)',
      [park, 8, undefined, null, undefined], 'STARVED', 'RUNNING behind it'],
    // the count the verdict reads is now the TRIGGER-PATH count, so a backlog made
    // entirely of memento/scripts commits must read as healthy rather than as starvation.
    // Both directions, because the filter must not swallow a real backlog:
    ['parked + trigger-path count 0 → the no-backlog answer, not STARVED',
      [park, 0, undefined, null, []], 'nothing is waiting behind it', 'STARVED'],
    ['no park + trigger-path count 0 → healthy', [null, 0, undefined, null, []], 'healthy', 'STARVED'],
    // the STARVED arm DROPPED its git note, and it is the arm this verdict reaches
    // most often. When the trigger-path count cannot be computed the caller falls back to the
    // RAW count, which over-reports BY DESIGN; an unqualified number reads as exact. Both
    // directions, because appending the note must not make one appear when there is none.
    ['STARVED carries the git note when the count is approximate',
      [park, 8, 'falling back to the RAW count, which over-reports', null, []],
      'falling back to the RAW count', null],
    ['STARVED says nothing extra when there is no note',
      [park, 8, undefined, null, []], 'STARVED', 'falling back'],
    ['no park + trigger-path count 1 → still reports the one', [null, 1, undefined, null, []], '1 commit(s)', 'healthy'],
    // A running build must not turn "nothing is waiting" into a starvation sentence.
    ['parked + NOTHING waiting + something running → still the no-backlog answer',
      [park, 0, undefined, null, [2201]], 'nothing is waiting behind it', 'STARVED'],
    // STALLED outranks the park, and must keep doing so regardless of the new argument.
    ['stalled wins over parked even with a running list',
      [park, 4, undefined, { id: 2184, minutes: 56 }, [2201]], 'STALLED', 'RUNNING behind it'],
    ['parked + NOTHING waiting → not starved', [park, 0, undefined], 'nothing is waiting behind it', 'STARVED'],
    ['parked + count UNKNOWN → unknown, not zero', [park, null, 'git unavailable'], 'UNKNOWN, not zero', 'STARVED'],
    ['no park + commits waiting', [null, 3, undefined], 'pushed since the newest run', 'STARVED'],
    ['no park + nothing waiting → healthy', [null, 0, undefined], 'healthy', 'STARVED'],
    ['no park + count UNKNOWN → NOT healthy', [null, null, 'no runs found for this branch'], 'cannot tell', 'healthy'],
    // ⚠ `Number('')` is 0, NOT NaN — an earlier version of this case used it and
    // failed, which is how the empty-git-output path above was found. Use a value
    // that is genuinely NaN.
    ['NaN count is unmeasured, not zero', [null, Number('abc'), 'git printed nothing'], 'cannot tell', 'healthy'],
    ['the git reason is carried into the answer', [null, null, 'no runs found for this branch'], 'no runs found for this branch', null],
    // the fourth defect of this shape. A build queued and never started read as
    // "normal if a run is in flight". `mustNot` carries the weight in the first three:
    // the bug was a WRONG WORD appearing, so asserting STALLED alone would still pass a
    // verdict that said "STALLED … normal if a run is in flight".
    ['stalled queue + commits waiting → STALLED, never "normal"',
      [null, 9, undefined, { id: 2184, minutes: 56 }], 'STALLED', 'normal'],
    ['stalled queue names the build and the wait',
      [null, 9, undefined, { id: 2184, minutes: 56 }], 'build 2184 was queued 56 minute(s) ago', null],
    ['stalled queue does NOT blame an approval',
      [null, 9, undefined, { id: 2184, minutes: 56 }], 'NOT held by an approval', 'parked on a human approval'],
    // Nothing waiting is not a reason to call a dead queue healthy: the build still is
    // not running, and the next push lands behind it.
    ['stalled with NOTHING waiting is still stalled, not healthy',
      [null, 0, undefined, { id: 2184, minutes: 20 }], 'STALLED', 'healthy'],
    ['stalled with an UNKNOWN count still reports the stall',
      [null, null, 'git unavailable', { id: 2184, minutes: 20 }], 'STALLED', 'cannot tell whether'],
    // The rejecting half — without it, a `stalled` that had gone permanently truthy
    // would pass every case above.
    ['NOT stalled → the old answers are unchanged',
      [null, 3, undefined, null], 'pushed since the newest run', 'STALLED'],
    // a run that EXISTS but executed nothing. The accepting half proves the new
    // sentence appears; the rejecting half proves it is not permanently on, which is the
    // mutation that would otherwise make every case above pass for the wrong reason.
    ['newest completed run executed NOTHING → not healthy',
      [null, 0, undefined, null, [], { id: 2224, result: 'failed' }], 'executed NOTHING', 'healthy'],
    ['NO empty run → the healthy line is unchanged',
      [null, 0, undefined, null, [], null], 'healthy', 'executed NOTHING'],
    // ⚠ This `mustNot` was repointed. It read 'normal if a run is in flight' — a phrase that
    // no longer exists anywhere in the function, so the assertion would have passed VACUOUSLY
    // while still looking like it guarded something. It now names a phrase unique to the arm it
    // is actually guarding against.
    ['empty run + commits waiting → reports the empty run AND keeps the count',
      [null, 3, undefined, null, [], { id: 2224, result: 'failed' }],
      '3 commit(s) pushed since', 'NOTHING is executing'],
    // the last leftover in this function, identified POSITIVELY. The old arm asserted
    // "normal if a run is in flight" without ever reading `running`, so the reassurance was
    // offered whether or not it was true. Both directions, because either alone would pass
    // against a version that ignored the input again.
    ['commits waiting + something EXECUTING → says so positively',
      [null, 4, undefined, null, [2406, 2407], null],
      'are EXECUTING now', 'NOTHING is executing'],
    ['commits waiting + NOTHING executing → the reassurance is withdrawn, not reworded',
      [null, 4, undefined, null, [], null],
      'NOTHING is executing', 'are EXECUTING now'],
    ['commits waiting + nothing executing → batching is named as POSSIBLE, never established',
      [null, 4, undefined, null, [], null],
      'may still', null],
    // The parked-with-nothing-waiting line carries the SAME reassurance, so it gets the same
    // pair — this is where the unpropagated half would otherwise sit.
    ['empty run + parked + nothing waiting → the reassurance is withdrawn',
      [park, 0, undefined, null, [], { id: 2224, result: 'failed' }], 'executed NOTHING', 'every commit has a run'],
    ['NO empty run + parked + nothing waiting → unchanged',
      [park, 0, undefined, null, [], null], 'every commit has a run', 'executed NOTHING'],
    // Precedence is a DECISION, so it is pinned here rather than left to whoever reads the
    // chain next — an earlier fix had to argue its own ordering twice for want of these.
    ['STALLED still outranks an empty run',
      [null, 9, undefined, { id: 2184, minutes: 56 }, [], { id: 2224, result: 'failed' }], 'STALLED', 'executed NOTHING'],
    ['STARVED still outranks an empty run',
      [park, 8, undefined, null, [], { id: 2224, result: 'failed' }], 'STARVED', 'executed NOTHING'],
    ['an UNKNOWN count still outranks an empty run',
      [null, null, 'git unavailable', null, [], { id: 2224, result: 'failed' }], 'cannot tell', 'executed NOTHING'],
    ['NOT stalled and nothing waiting → still healthy',
      [null, 0, undefined, null], 'healthy', 'STALLED'],
    // the verdict asserted "no agent has picked it up" from QUEUE AGE, which counts
    // the minutes another build was legitimately holding the one shared agent. All four
    // directions, because three separate mutations would otherwise pass:
    //  - the accepting half (the idle figure appears and the false claim is gone);
    //  - the busy half (an executing build is NAMED, so the sentence cannot invite a cancel);
    //  - the old-caller half (no idleMinutes → no invented number, and still no false claim);
    //  - the rejecting half (the idle clause is not permanently on).
    ['stalled reports the IDLE minutes, not just the queue age',
      [null, 9, undefined, { id: 2244, minutes: 86, idleMinutes: 12 }],
      '12 of them with NO build running', 'no agent has picked it up'],
    ['stalled with a build EXECUTING names it and forbids the cancel',
      [null, 9, undefined, { id: 2244, minutes: 86, idleMinutes: 0, runningNow: [2243] }],
      'build(s) 2243 are executing right now', 'no agent has picked it up'],
    ['stalled with idleMinutes ZERO still says zero rather than omitting it',
      [null, 9, undefined, { id: 2244, minutes: 86, idleMinutes: 0, runningNow: [2243] }],
      '0 of them with NO build running', null],
    ['stalled from an OLD caller invents no idle figure',
      [null, 9, undefined, { id: 2184, minutes: 56 }],
      'was queued 56 minute(s) ago and has NOT started', 'with NO build running'],
    ['stalled with NOTHING executing does not claim a busy agent',
      [null, 9, undefined, { id: 2184, minutes: 56, idleMinutes: 56, runningNow: [] }],
      '56 of them with NO build running', 'are executing right now'],
  ];
  // Playwright summary parsing. The pipeline's `$e2eProvedGreen` has no term for tests
  // that never ran, and the test-results API cannot supply one because Playwright's JUnit maps a
  // deliberate `test.skip` and a `globalTimeout` abandonment to the SAME `NotExecuted` outcome.
  // These fixtures pin the discrimination the log CAN make.
  //
  // ⚠ THE FIRST CASE IS VERBATIM FROM BUILD 2245, timestamps and all, because a parser proven
  // only against hand-written input is proven against the author's idea of the format.
  const REAL_2245 = [
    '2026-09-13T07:58:27.6908727Z   6 failed',
    '2026-09-13T07:58:27.6909Z     [wf-01-happy-path] > tests\\01-happy-path.spec.ts:171:5 > 01-04: PL1',
    '2026-09-13T07:58:27.6913595Z   38 did not run',
    '2026-09-13T07:58:27.6913858Z   496 passed (1.0h)',
  ].join('\n');
  const summaryCases = [
    ['the real build-2245 summary is read exactly', REAL_2245, { failed: 6, didNotRun: 38, passed: 496, abandoned: true, readable: true }],
    // The whole point: a deliberate skip must NOT read as abandonment.
    ['`skipped` is NOT `did not run`', '  12 skipped\n  500 passed (30.0m)', { skipped: 12, didNotRun: 0, abandoned: false, readable: true }],
    ['both present are kept apart', '  9 skipped\n  4 did not run\n  100 passed', { skipped: 9, didNotRun: 4, abandoned: true }],
    // The false-green shape this item exists for: zero failures, tests abandoned anyway.
    ['zero failures with abandonment is NOT green', '  7 did not run\n  400 passed (1.4h)', { failed: 0, didNotRun: 7, abandoned: true }],
    ['a clean run is clean', '  1 flaky\n  547 passed (42.0m)', { failed: 0, didNotRun: 0, flaky: 1, abandoned: false, readable: true }],
    // ⚠ The LAST occurrence wins: a spec title or error text earlier in the log can contain
    // "<digits> failed", and taking the first match would read that instead of the summary.
    ['an earlier line mentioning a count does not win', 'Error: 99 failed assertions in a helper\n  2 failed\n  10 passed', { failed: 2, passed: 10 }],
    // Unmeasured is not zero, asserted at the source this time.
    ['no summary at all is UNREADABLE, not zero', 'nothing resembling a summary here', { readable: false, didNotRun: 0, abandoned: false }],
    ['empty input is unreadable', '', { readable: false }],
  ];

  // the ARITHMETIC behind the sentence above, fixtured separately because a verdict
  // handed a ready-made number proves only that it prints it. That is the exact gap
  // recorded for `isExecutingNow`: "the self-test exercised ciHealthVerdict with a ready-made
  // running list and never the loop that builds it".
  //
  // Times are epoch ms so the cases carry no timezone: T0 is the queue time, and NOW is 90
  // minutes later, mirroring the live 2244-behind-2243 measurement.
  const T0 = Date.UTC(2026, 8, 12, 21, 30);
  const NOW = T0 + 90 * 60000;
  const fin = (mins) => ({ finishTime: new Date(T0 + mins * 60000).toISOString() });
  // a build occupying an agent from `from` to `to` minutes after T0. `to` null
  // means still in flight, which is how an in-flight build actually arrives.
  const span = (from, to) => ({
    startTime: new Date(T0 + from * 60000).toISOString(),
    finishTime: to === null ? null : new Date(T0 + to * 60000).toISOString(),
  });
  // the pool width itself. The derivation is a sweep-line over build spans, and
  // "greatest overlap" is exactly the kind of thing that looks right and counts wrong, so
  // both directions are here: a table that only asserted the wide cases would pass for a
  // function that returned a large constant.
  const widthCases = [
    ['no builds at all -> the conservative floor of one', [[], NOW], 1],
    ['a missing list is tolerated', [null, NOW], 1],
    ['one build -> one', [[span(0, 30)], NOW], 1],
    ['two builds that do NOT overlap -> one, not two',
      [[span(0, 30), span(40, 70)], NOW], 1],
    ['back-to-back builds touching at the same instant do NOT overlap',
      [[span(0, 30), span(30, 60)], NOW], 1],
    ['two genuinely overlapping builds -> two', [[span(0, 30), span(10, 40)], NOW], 2],
    ['measured: three concurrent -> three',
      [[span(0, 30), span(1, 25), span(2, 40)], NOW], 3],
    ['the MAXIMUM overlap wins, not the overlap at the end of the window',
      [[span(0, 50), span(1, 5), span(2, 5), span(40, 50)], NOW], 3],
    ['an in-flight build (no finishTime) occupies an agent up to now',
      [[span(0, null), span(10, 20)], NOW], 2],
    ['a build with no startTime is skipped rather than assumed to start at zero',
      [[{ finishTime: new Date(NOW).toISOString() }, span(0, 30)], NOW], 1],
    ['an unreadable startTime is skipped', [[{ startTime: 'nope' }, span(0, 30)], NOW], 1],
    ['a finish BEFORE its start is discarded rather than counted backwards',
      [[span(30, 10), span(0, 5)], NOW], 1],
  ];

  const idleCases = [
    // The measured case: 2243 finished 67 minutes after 2244 queued, so only 23 are idle.
    ['a build that finished after the queue time moves the floor', [T0, [fin(67)], NOW, 0], 23],
    // The rejecting half — without it a function that returned 0 unconditionally would pass
    // the case above's SPIRIT but not its number, and one that ignored `builds` entirely
    // would pass nothing else here.
    ['nothing finished after the queue time → idle EQUALS queue age', [T0, [], NOW, 0], 90],
    ['a build that finished BEFORE the queue time cannot lower the wait', [T0, [fin(-30)], NOW, 0], 90],
    ['the LATEST finish wins, not the first or the last seen', [T0, [fin(80), fin(20), fin(50)], NOW, 0], 10],
    // An agent executing right now is the one signal that settles it outright.
    ['something executing NOW → zero idle whatever the history says', [T0, [], NOW, 1], 0],
    // Robustness: an in-flight build has no finishTime at all, and must not be read as one.
    ['builds with no finishTime are ignored, not treated as finishing now',
      [T0, [{ id: 1 }, { finishTime: null }, fin(67)], NOW, 0], 23],
    ['an unreadable finishTime is skipped rather than poisoning the floor',
      [T0, [{ finishTime: 'not-a-date' }, fin(67)], NOW, 0], 23],
    // Never negative: a build that finished AFTER "now" (clock skew) must not produce a
    // negative wait that would read as a fresh queue.
    ['a finish later than now clamps to zero, never negative', [T0, [fin(200)], NOW, 0], 0],
    // Unmeasured is null, never 0 — this file's standing rule, applied at the source this time.
    ['an unreadable queue time is UNMEASURED, not zero', [NaN, [], NOW, 0], null],
    ['a missing builds list is tolerated', [T0, null, NOW, 0], 90],
    // ─── the SAME question re-derived for a multi-agent pool ───────────────
    // The premise that broke: with ONE agent "something is running" and "the pool is
    // saturated" are the same statement. With four they are not, and the old line
    // excused every wait as soon as a single build was in flight.
    ['pool of 4, ONE running → capacity is free, so the wait is NOT excused',
      [T0, [], NOW, 1, 4], 90],
    ['pool of 4, all FOUR running → saturated, zero idle',
      [T0, [], NOW, 4, 4], 0],
    ['pool of 4, FIVE running (width is a lower bound) → still saturated',
      [T0, [], NOW, 5, 4], 0],
    // The compatibility half, and the reason every single-agent case above still passes:
    // an omitted width is 1, which is exactly the old `runningCount > 0` behaviour.
    ['width OMITTED behaves as a pool of one — the single-agent answer',
      [T0, [], NOW, 1], 0],
    ['width of 1 stated explicitly agrees with omitting it',
      [T0, [], NOW, 1, 1], 0],
    // A nonsense width must not widen the pool: it falls back to the conservative floor,
    // which can only SUPPRESS a stall claim, never manufacture one.
    ['a zero width falls back to one rather than excusing nothing',
      [T0, [], NOW, 1, 0], 0],
    ['a NaN width falls back to one', [T0, [], NOW, 1, NaN], 0],
    ['spare capacity still respects the finished-build floor',
      [T0, [fin(67)], NOW, 1, 4], 23],
  ];
  // the decision one fix wrote inline after an earlier one had already forbidden it. The NAMELESS case
  // is the whole reason this exists: it is the one `runningStages.length` gets wrong, and the
  // one that makes the running-build guard silently absent exactly when it is needed.
  const executingCases = [
    ['nameless executing stage still counts as RUNNING',
      ['inProgress', { executingCount: 1, runningStages: [] }], true],
    ['named executing stage counts as running',
      ['inProgress', { executingCount: 1, runningStages: ['CI - Build and Test'] }], true],
    ['nothing executing is NOT running',
      ['inProgress', { executingCount: 0, runningStages: [] }], false],
    // a queued build's stage records are pre-populated as inProgress.
    ['notStarted is NOT running even with executing stages',
      ['notStarted', { executingCount: 2, runningStages: ['CI - Build and Test'] }], false],
    ['completed is NOT running', ['completed', { executingCount: 1, runningStages: ['x'] }], false],
    // An unreadable timeline must not read as running — buildEffectiveState's failure path
    // returns executingCount 0, and a missing field must behave the same way.
    ['a state object with no executingCount is NOT running', ['inProgress', {}], false],
    ['an undefined state is NOT running', ['inProgress', undefined], false],
  ];
  // the two pure halves of "a build that failed before it started". Compared as a
  // SHAPE SUMMARY rather than against the prose, so improving a sentence does not red the
  // suite — the distinction is what is pinned, not the wording.
  const shapeOf = (v) => (v === null ? 'absent'
    : v.readable === false ? 'unreadable'
      : v.results.map((r) => `${r.result}:${r.message}`).join('|'));
  const validationCases = [
    ['no field at all → nothing to say', {}, 'absent'],
    ['an empty array → nothing to say', { validationResults: [] }, 'absent'],
    ['null → absent, which is not a failure to read', { validationResults: null }, 'absent'],
    ['entries are carried VERBATIM, never summarised',
      { validationResults: [{ result: 'error', message: 'Pool Default is offline' }] },
      'error:Pool Default is offline'],
    ['every entry survives, not just the first',
      { validationResults: [{ result: 'error', message: 'a' }, { result: 'warning', message: 'b' }] },
      'error:a|warning:b'],
    // ⚠ The rejecting half of the same discrimination made one level up: a shape this code
    // cannot read is NOT evidence the run was fine, and must never collapse to 'absent'.
    ['a non-array value is UNREADABLE, not absent', { validationResults: 'boom' }, 'unreadable'],
    ['an object is UNREADABLE too', { validationResults: { result: 'error' } }, 'unreadable'],
  ];
  const emptyNoteCases = [
    ['records present → nothing to say', [3, null], null, null],
    // The defect itself: `failedRecords: []` printed for a run where nothing executed.
    ['no records at all → refuses to read as clean', [0, null], 'NOT "no errors"', null],
    ['no records + no validation → names the suspect rather than shrugging',
      [0, null], 'disk exhaustion is the standing suspect', 'see validationResults'],
    ['no records + a readable reason → points at it',
      [0, { readable: true, results: [{ result: 'error', message: 'x' }] }],
      'see validationResults', 'Azure reported no validationResults'],
    ['no records + an UNREADABLE reason → says unreadable, never "Azure reported none"',
      [0, { readable: false, note: 'validationResults was string, not an array' }],
      'not an array', 'Azure reported no validationResults'],
  ];
  // the classification `build-errors` prints. Expected values are a compact shape
  // (`failed:<names>|other:<names>`) so a case pins WHICH BUCKET a record lands in, which is
  // the whole defect; asserting only "it appears somewhere" would pass against the version
  // that printed everything under `failedRecords`.
  const rec = (name, result, issues, logId) => ({
    name, type: 'Task', result, log: logId ? { id: logId } : undefined,
    issues: (issues || []).map((m) => ({ type: 'warning', message: m })),
  });
  const bucketsOf = (r) => {
    const c = classifyBuildErrorRecords(r);
    return `failed:${c.failedRecords.map((x) => x.name).join(',')}`
      + `|other:${c.otherRecordsWithIssues.map((x) => x.name).join(',')}`;
  };
  const classifyCases = [
    // The 2267 pair, which is the whole reason this function exists: the record that FAILED
    // carried no message, and the record with eight messages had SUCCEEDED.
    ['the failing record with NO issues is still a failure',
      [rec('Build React frontend', 'failed', [])], 'failed:Build React frontend|other:'],
    ['a SUCCEEDED record with warnings is NOT a failure',
      [rec('Run API tests with coverage', 'succeeded', ['Free memory is lower than 5%'])],
      'failed:|other:Run API tests with coverage'],
    ['both together → each in its own bucket, never one list',
      [rec('Run API tests with coverage', 'succeeded', ['Free memory is lower than 5%']),
        rec('Build React frontend', 'failed', [])],
      'failed:Build React frontend|other:Run API tests with coverage'],
    // The rejecting half: the selection must NOT have narrowed. The disk-exhaustion case is a
    // FAILED record whose issue names the cause, and it has to keep arriving in failedRecords.
    ['a failed record WITH issues stays in failedRecords',
      [rec('Robocopy React build to Development web path', 'failed', ['Free disk space on C:\\ is lower than 5%'])],
      'failed:Robocopy React build to Development web path|other:'],
    ['a clean succeeded record is selected by NEITHER bucket',
      [rec('Install dependencies', 'succeeded', [])], 'failed:|other:'],
    // The same conflation, one bucket over: canceled did not fail and did not succeed either,
    // which is why the second key is not named `succeededWithIssues`.
    ['a CANCELED record with issues is not a failure and not a success',
      [rec('CD Gate', 'canceled', ['Approval timed out'])], 'failed:|other:CD Gate'],
    ['a record with no result at all is not reported as failed',
      [rec('Prepare', undefined, ['note'])], 'failed:|other:Prepare'],
    ['no records at all → two empty buckets, not a crash', [], 'failed:|other:'],
  ];
  const classifyDetailCases = [
    ['the issue MESSAGE survives into the bucket',
      () => classifyBuildErrorRecords([rec('x', 'succeeded', ['Free memory is lower than 5%'])])
        .otherRecordsWithIssues[0].issues[0].message,
      'Free memory is lower than 5%'],
    ['the record carries its OWN result, which is the field to read',
      () => classifyBuildErrorRecords([rec('x', 'succeeded', ['m'])]).otherRecordsWithIssues[0].result,
      'succeeded'],
    ['logId still surfaces for a failed record, or build-log has nothing to fetch',
      () => classifyBuildErrorRecords([rec('x', 'failed', [], 42)]).failedRecords[0].logId, 42],
    ['a record with no log reports null rather than undefined',
      () => classifyBuildErrorRecords([rec('x', 'failed', [])]).failedRecords[0].logId, null],
  ];
  const noteCases = [
    // Fires only where the reader would otherwise take a warning as the cause.
    ['no failure, but messages present → says they did NOT fail',
      [[], [rec('x', 'succeeded', ['m'])]], 'did NOT fail', null],
    ['and it names the field to read instead',
      [[], [rec('x', 'succeeded', ['m'])]], '"result"', null],
    // The three silent directions: a real failure is present, nothing is present, or only a
    // failure is present. A note in any of those is noise on the reading that is already right.
    ['a real failure present → silent even if warnings are too',
      [[rec('a', 'failed', [])], [rec('b', 'succeeded', ['m'])]], null, null],
    ['nothing at all → silent (emptyTimelineNote owns that case)', [[], []], null, null],
    ['only a failure → silent', [[rec('a', 'failed', [])], []], null, null],
  ];
  // which parked build the verdict blames. The live failure was an ORDERING assumption,
  // so every case feeds the list in an order that would fool a "first one wins" implementation.
  const P = (id, queueTime) => ({ id, commit: 'abc12345', queueTime });
  const parkedCases = [
    ['no parked builds → nothing to blame', [], null],
    ['one parked build → that one', [P(2270, '2026-09-14T11:04:10Z')], 2270],
    // The measured case, fed NEWEST FIRST exactly as `queueTimeDescending` delivers it.
    ['newest first (as the query returns them) → still picks the OLDEST',
      [P(2271, '2026-09-14T12:31:00Z'), P(2270, '2026-09-14T11:04:10Z')], 2270],
    // ...and the same set the other way round, so a fix that merely took the LAST element
    // would pass one of these and fail the other.
    ['oldest first → same answer',
      [P(2270, '2026-09-14T11:04:10Z'), P(2271, '2026-09-14T12:31:00Z')], 2270],
    ['three, oldest in the middle',
      [P(2273, '2026-09-14T13:00:00Z'), P(2269, '2026-09-14T09:15:00Z'), P(2271, '2026-09-14T12:31:00Z')], 2269],
    // A build whose queueTime is missing must not win by accident: NaN comparisons are false,
    // so it can only be chosen when nothing comparable exists.
    ['an unparseable queueTime never beats a real one',
      [P(2280, 'not-a-date'), P(2270, '2026-09-14T11:04:10Z')], 2270],
    ['...but is still reported when it is all there is', [P(2280, 'not-a-date')], 2280],
    ['null entries are skipped rather than crashing',
      [null, P(2270, '2026-09-14T11:04:10Z')], 2270],
  ];
  let failures = 0;
  // The tuple was widened: `rawStatus` is the build's OWN status (the timeline is not
  // authoritative for "has it started"), and `mustNot` carries the same weight it does in
  // the verdict cases below — this defect was a wrong PHRASE appearing, and a
  // contains-check alone cannot catch that.
  for (const [label, eff, expect, rawStatus, mustNot, skipParams, needsE2E = false] of cases) {
    const got = prodNotDeployedReason(eff, rawStatus, skipParams, needsE2E);
    const ok = expect === null
      ? got === null
      : typeof got === 'string' && got.includes(expect) && (!mustNot || !got.includes(mustNot));
    if (!ok) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected to contain: ${expect}` +
        `${mustNot ? ` and NOT contain: ${mustNot}` : ''}\n        got: ${got}`);
    }
  }
  // the parameter reader, both cases of the value and both directions.
  const paramCases = [
    ['lower-case true', { runHealthReport: 'true' }, ['runHealthReport']],
    ['AzDO capitalised True', { runBackfillReport: 'True', runDbRefresh: 'False' }, ['runBackfillReport']],
    ['all false', { runDbRefresh: 'false', runBackfillReport: 'False', runHealthReport: 'False', runE2E: 'True' }, []],
    ['an unrelated option ticked is not a deploy skip', { runE2E: 'true', resetDatabase: 'true' }, []],
    ['no parameters at all (a push build)', undefined, []],
  ];
  for (const [label, tp, expected] of paramCases) {
    const got = deploySkippingParams(tp);
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      failures += 1;
      console.error(`  FAIL  ${label}
        expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
    }
  }
  for (const [label, args, expect, mustNot] of verdictCases) {
    const got = ciHealthVerdict(...args);
    const ok = typeof got === 'string' && got.includes(expect) && (mustNot === null || !got.includes(mustNot));
    if (!ok) { failures += 1; console.error(`  FAIL  ${label}\n        expected to contain: ${expect}${mustNot ? ` and NOT contain: ${mustNot}` : ''}\n        got: ${got}`); }
  }
  for (const [label, args, expected] of executingCases) {
    const got = isExecutingNow(...args);
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }
  // all three fields are asserted, not just `ran`. `deployJobsFound` is
  // what tells an allowlist that matched nothing from a stage that deployed
  // nothing, and `jobs` pins the SELECTION — the half that fails silently.
  for (const [label, records, stageId, jobIds, expected] of jobCases) {
    const got = stageDeployOutcome(records, stageId, jobIds);
    if (got.ran !== expected.ran || got.deployJobsFound !== expected.deployJobsFound
      || got.jobs.length !== expected.jobs) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ran=${expected.ran} `
        + `deployJobsFound=${expected.deployJobsFound} jobs=${expected.jobs}\n`
        + `        got      ran=${got.ran} deployJobsFound=${got.deployJobsFound} jobs=${got.jobs.length}`);
    }
  }
  for (const [label, records, stageId, jobIds, shouldWarn] of stageNoteCases) {
    const got = stageJobsNote(stageDeployOutcome(records, stageId, jobIds), jobIds);
    if ((got !== null) !== shouldWarn) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected note=${shouldWarn}, got ${got === null ? 'none' : got.note}`);
    }
  }
  for (const [label, text, expected] of summaryCases) {
    const got = parsePlaywrightSummary(text);
    for (const [k, v] of Object.entries(expected)) {
      if (got[k] !== v) {
        failures += 1;
        console.error(`  FAIL  ${label}
        ${k}: expected ${v}, got ${got[k]}`);
      }
    }
  }
  for (const [label, args, expected] of widthCases) {
    const got = observedPoolWidth(...args);
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}
        expected ${expected}, got ${got}`);
    }
  }
  for (const [label, args, expected] of idleCases) {
    const got = queueIdleMinutes(...args);
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }
  for (const [label, b, expected] of validationCases) {
    const got = shapeOf(buildValidation(b));
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }
  for (const [label, args, expect, mustNot] of emptyNoteCases) {
    const got = emptyTimelineNote(...args);
    const ok = expect === null
      ? got === null
      : typeof got === 'string' && got.includes(expect) && (!mustNot || !got.includes(mustNot));
    if (!ok) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected to contain: ${expect}` +
        `${mustNot ? ` and NOT contain: ${mustNot}` : ''}\n        got: ${got}`);
    }
  }
  for (const [label, records, expected] of classifyCases) {
    const got = bucketsOf(records);
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}\n        got      ${got}`);
    }
  }
  for (const [label, fn, expected] of classifyDetailCases) {
    const got = fn();
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }
  for (const [label, args, expect, mustNot] of noteCases) {
    const got = noFailedButIssuesNote(...args);
    const ok = expect === null
      ? got === null
      : typeof got === 'string' && got.includes(expect) && (!mustNot || !got.includes(mustNot));
    if (!ok) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected to contain: ${expect}\n        got: ${got}`);
    }
  }
  for (const [label, candidates, expectedId] of parkedCases) {
    const got = oldestParked(candidates);
    const gotId = got ? got.id : null;
    if (gotId !== expectedId) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expectedId}, got ${gotId}`);
    }
  }
  // stageOwnerNames: every row must carry the stage that owns it.
  // Both directions: a Task under a real chain resolves to its Stage, and the three
  // ways the resolver could LIE (orphan, cycle, same name in two stages) must not.
  const tlRecs = [
    { id: 's1', type: 'Stage', name: 'CD Gate - Smoke test Dev', parentId: null },
    { id: 'p1', type: 'Phase', name: 'gate phase', parentId: 's1' },
    { id: 'j1', type: 'Job',   name: 'gate job',   parentId: 'p1' },
    { id: 't1', type: 'Task',  name: 'HTTP smoke', parentId: 'j1' },
    { id: 's2', type: 'Stage', name: 'CD - Deploy to Production', parentId: null },
    { id: 'p2', type: 'Phase', name: 'prod phase', parentId: 's2' },
    { id: 'j2', type: 'Job',   name: 'prod job',   parentId: 'p2' },
    // The REAL confusion: same task name under a different stage.
    { id: 't2', type: 'Task',  name: 'HTTP smoke', parentId: 'j2' },
    { id: 'orph', type: 'Task', name: 'orphan', parentId: 'missing' },
    { id: 'noparent', type: 'Task', name: 'no parent at all', parentId: null },
    // Cycle: a diagnostic command must not hang on a malformed timeline.
    { id: 'c1', type: 'Task', name: 'cycle a', parentId: 'c2' },
    { id: 'c2', type: 'Task', name: 'cycle b', parentId: 'c1' },
  ];
  const owned = stageOwnerNames(tlRecs);
  const stageCases = [
    ['Task under the gate resolves to the gate stage', 't1', 'CD Gate - Smoke test Dev'],
    ['identically-named Task under Production resolves to Production', 't2', 'CD - Deploy to Production'],
    ['Job resolves to its stage', 'j2', 'CD - Deploy to Production'],
    ['Phase resolves to its stage', 'p1', 'CD Gate - Smoke test Dev'],
    ['a Stage resolves to ITSELF', 's2', 'CD - Deploy to Production'],
    ['orphan (parentId names no record) is null, never guessed', 'orph', null],
    ['no parentId at all is null', 'noparent', null],
    ['a parent CYCLE terminates and yields null', 'c1', null],
  ];
  for (const [label, recId, expected] of stageCases) {
    const got = owned.get(recId) ?? null;
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
    }
  }
  // Anti-vacuity: a resolver handed nothing returns an empty map and every lookup
  // above would read `null`, which four of the eight cases expect. Assert the map
  // actually covers the records, or those four pass for the wrong reason.
  if (owned.size !== tlRecs.length) {
    failures += 1;
    console.error(`  FAIL  stageOwnerNames covered ${owned.size} of ${tlRecs.length} record(s)`);
  }

  /*
   * `unionSeconds`, both directions. The one that matters is OVERLAP: a
   * summing implementation passes every disjoint case and fails only here, which
   * is exactly the defect measured on a real build.
   */
  const M = 60000; // one minute in ms, so the expectations read in minutes
  const unionCases = [
    ['two DISJOINT intervals sum normally', [[0, 2 * M], [5 * M, 6 * M]], 180],
    ['two OVERLAPPING intervals count the shared time ONCE', [[0, 10 * M], [8 * M, 12 * M]], 720],
    ['a NESTED interval adds nothing', [[0, 10 * M], [2 * M, 4 * M]], 600],
    ['touching intervals merge without a gap', [[0, 5 * M], [5 * M, 9 * M]], 540],
    ['order does not matter', [[5 * M, 6 * M], [0, 2 * M]], 180],
    ['an unfinished stage (null finish) is ignored, not treated as zero', [[0, 2 * M], [3 * M, null]], 120],
    ['a reversed interval contributes nothing rather than a negative', [[5 * M, 1 * M], [0, 2 * M]], 120],
    ['a zero-length interval contributes nothing', [[0, 0], [0, 2 * M]], 120],
    ['no intervals at all is zero, not NaN', [], 0],
    // The worked example: CI 41m with a 4m MockupSequence inside it, plus a
    // disjoint 8m gate. Summing gives 53m; the union is the 49m actually covered.
    ['the 2395 shape — a parallel stage inside CI', [[0, 41 * M], [10 * M, 14 * M], [41 * M, 49 * M]], 49 * 60],
  ];
  for (const [label, intervals, expected] of unionCases) {
    const got = unionSeconds(intervals);
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }

  /*
   * `approvalParkSeconds`. The live case is the first one: build 2395 started
   * 16:21:24Z, was read at 17:29:05Z (67.7 min elapsed) with 3256s of covered stage
   * wall clock, giving a park of ~13.4 minutes. The two WRONG answers a reader could
   * have given that moment are 67.7 (subtracting queueTime, the defect this closes) and
   * 6.1 (using the double-counting stage SUM) — so the case pins a value that
   * neither mistake produces.
   *
   * The null cases matter as much as the arithmetic: each one is an input that cannot
   * support an answer, and returning 0 for any of them would read as "measured, not
   * parked" — the false calm, not the loud one.
   */
  const t0 = Date.parse('2026-09-21T16:21:24.469Z');
  const parkSecCases = [
    ['the live 2395 reading', ['2026-09-21T16:21:24.469Z', Date.parse('2026-09-21T17:29:05.107Z'), 3256], 805],
    ['a build whose stages cover ALL of its elapsed time is not parked', ['2026-09-21T16:00:00Z', t0, 1284], 0],
    ['a two-minute park reads as two minutes', ['2026-09-21T16:00:00Z', Date.parse('2026-09-21T17:00:00Z'), 3480], 120],
    ['a two-HOUR park reads as two hours', ['2026-09-21T16:00:00Z', Date.parse('2026-09-21T19:00:00Z'), 3600], 7200],
    // ⚠ UTC, not local. The PowerShell equivalent of this parse is a known defect and
    // would be out by the machine's offset — 3600s under BST, which is a whole park.
    ['an offset-bearing timestamp is read as the instant it names',
      ['2026-09-21T17:00:00+01:00', Date.parse('2026-09-21T17:00:00Z'), 0], 3600],
    ['no start time → null, never 0', [null, Date.now(), 100], null],
    ['an unparseable start time → null', ['not a date', Date.now(), 100], null],
    ['an unreadable timeline (null union) → null, never the whole elapsed time', ['2026-09-21T16:00:00Z', t0, null], null],
    ['a NaN union → null', ['2026-09-21T16:00:00Z', t0, Number('x')], null],
    ['a negative union → null rather than an inflated park', ['2026-09-21T16:00:00Z', t0, -5], null],
    ['now BEFORE the start (clock skew) → null', ['2026-09-21T17:00:00Z', Date.parse('2026-09-21T16:00:00Z'), 0], null],
    ['now EQUAL to the start is measurable and zero', ['2026-09-21T16:00:00Z', Date.parse('2026-09-21T16:00:00Z'), 0], 0],
  ];
  for (const [label, args, expected] of parkSecCases) {
    const got = approvalParkSeconds(...args);
    if (got !== expected) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }

  /*
   * `buildElapsedMinutes`. The defect it removes is a READING, not a crash: a
   * 49.7-minute build read as "nearly two hours" because an ISO UTC `startTime` was
   * compared against a local wall clock. So the cases that matter most are the ones
   * pinning that no offset can leak in, and that "not started" stays distinguishable
   * from "started just now".
   */
  const elapsedCases = [
    ['a completed build reports its real duration', ['2026-09-21T16:00:00Z', '2026-09-21T17:10:00Z'], 70],
    ['the live 2396 reading, to a fixed end', ['2026-09-21T19:16:16.341Z', '2026-09-21T20:06:00Z'], 50],
    // ⚠ The whole point. Same instant written two ways must give the SAME answer; a
    // local-time reading of either would be out by the offset — an hour under BST,
    // which is the difference between "running normally" and "parked for two hours".
    // ⚠ 17:00+01:00 IS 16:00Z — the same instant written two ways, so this must be 0.
    // The first draft of this case paired +01:00 with 17:00Z and expected 0; that is a
    // 60-minute gap and the helper correctly said so. Writing a fixture ABOUT timezone
    // confusion and getting its arithmetic wrong is the trap demonstrating itself.
    ['an offset-bearing start is the instant it names, not a local reading',
      ['2026-09-21T17:00:00+01:00', '2026-09-21T16:00:00Z'], 0],
    ['and the offset is really honoured, not ignored',
      ['2026-09-21T17:00:00+01:00', '2026-09-21T17:00:00Z'], 60],
    ['both sides offset-bearing', ['2026-09-21T17:00:00+01:00', '2026-09-21T18:30:00+01:00'], 90],
    // "has not started" and "started just now" are OPPOSITE answers — 0 would merge them.
    ['no start time → null, never 0', [null, null], null],
    ['an unparseable start → null', ['not a date', null], null],
    ['a queued build (no start, but a finish somehow) → still null', [null, '2026-09-21T17:00:00Z'], null],
    // An absent finish means IN FLIGHT, measured to now — not "duration zero".
    ['an in-flight build measures to now and is not null', ['2026-09-21T16:00:00Z', null], 'POSITIVE'],
    ['an unparseable finish falls back to now rather than returning null',
      ['2026-09-21T16:00:00Z', 'not a date'], 'POSITIVE'],
    ['finish BEFORE start (clock skew) → null rather than a negative duration',
      ['2026-09-21T17:00:00Z', '2026-09-21T16:00:00Z'], null],
    ['start equal to finish is measurable and zero', ['2026-09-21T16:00:00Z', '2026-09-21T16:00:00Z'], 0],
  ];
  for (const [label, args, expected] of elapsedCases) {
    const got = buildElapsedMinutes(...args);
    const ok = expected === 'POSITIVE' ? (typeof got === 'number' && got > 0) : got === expected;
    if (!ok) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }

  /*
   * `buildAgentWaitMinutes`. The two REAL readings are pinned first, because this
   * helper exists for a measurement that was taken by hand off the LIST while the singular
   * command could not answer at all: on 2026-09-23 the 02:00 nightly (2413) and the 04:00
   * DB refresh (2414) both started at ~10:16Z, having queued 8h15m and 6h17m earlier, and
   * the refresh restored Dev underneath the E2E suite.
   */
  const agentWaitCases = [
    ['build 2413 - the 02:00 nightly starved until 10:15',
      ['2026-09-23T02:00:27.850206Z', '2026-09-23T10:15:30.5713745Z'], 495],
    ['build 2414 - the 04:00 DB refresh starved until 10:17',
      ['2026-09-23T04:00:13.7381539Z', '2026-09-23T10:17:14.825833Z'], 377],
    // The healthy case, and the reason a 0 must be a real answer rather than a null:
    // 2417 was picked up four seconds after queueing.
    ['build 2417 - picked up immediately rounds to 0, and 0 is a MEASUREMENT',
      ['2026-09-23T11:30:06.0948765Z', '2026-09-23T11:30:10.2532198Z'], 0],
    // ⚠ Same trap as the elapsed cases above: an offset-bearing timestamp is the INSTANT
    // it names. 11:00+01:00 IS 10:00Z, so this is a zero wait, not a 60-minute one.
    ['an offset-bearing queueTime is the instant it names, not a local reading',
      ['2026-09-23T11:00:00+01:00', '2026-09-23T10:00:00Z'], 0],
    ['and the offset is really honoured, not ignored',
      ['2026-09-23T11:00:00+01:00', '2026-09-23T11:00:00Z'], 60],
    // "never queued" and "queued this instant" are OPPOSITE answers - 0 would merge them.
    ['no queueTime → null, never 0', [null, '2026-09-23T10:00:00Z'], null],
    ['an unparseable queueTime → null', ['not a date', '2026-09-23T10:00:00Z'], null],
    // ⚠ THE LOAD-BEARING CASE. A build that has queued and NOT started is exactly the one
    // whose starvation you need to see; null here would hide it while it is happening.
    ['a still-queued build measures to NOW and is not null',
      ['2026-09-23T02:00:00Z', null], 'POSITIVE'],
    ['an unparseable startTime falls back to now rather than returning null',
      ['2026-09-23T02:00:00Z', 'not a date'], 'POSITIVE'],
    ['start BEFORE queue (clock skew) → null rather than a negative wait',
      ['2026-09-23T10:00:00Z', '2026-09-23T09:00:00Z'], null],
  ];
  for (const [label, args, expected] of agentWaitCases) {
    const got = buildAgentWaitMinutes(...args);
    const ok = expected === 'POSITIVE' ? (typeof got === 'number' && got > 0) : got === expected;
    if (!ok) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        expected ${expected}, got ${got}`);
    }
  }

  /*
   * the three verdict arms, because the defect was a SENTENCE and not a number:
   * "which is the likely cause" appeared whether the park was 1.9 minutes or two hours.
   * Each arm is pinned in both directions — the phrase that must appear, and the causal
   * phrase that must NOT — since a fix that merely added the duration beside the same
   * claim would pass a contains-check on the number alone.
   */
  const parkLong = { id: 2395, parkMinutesSoFar: 118 };
  const parkShort = { id: 2395, parkMinutesSoFar: 2 };
  const parkAtThreshold = { id: 2395, parkMinutesSoFar: PARK_CAUSE_MINUTES };
  const parkVerdictCases = [
    ['a LONG park is named as the cause, with its duration',
      [parkLong, 6, undefined, null, []], 'parked on a human approval for 118 minute(s), which is long enough to be the cause', null],
    ['a SHORT park is NOT named as the cause',
      [parkShort, 6, undefined, null, []], 'too short to be the cause', null],
    ['a SHORT park still reports the starvation — the backlog is real either way',
      [parkShort, 6, undefined, null, []], 'STARVED', null],
    ['a SHORT park says do not report it as a long park',
      [parkShort, 6, undefined, null, []], 'do not report it as one', 'long enough to be the cause'],
    ['exactly at the threshold counts as long enough',
      [parkAtThreshold, 6, undefined, null, []], 'long enough to be the cause', 'too short'],
    ['an UNMEASURED park claims no causation at all',
      [park, 6, undefined, null, []], 'whether it is the CAUSE is UNKNOWN', 'likely cause'],
    ['an UNMEASURED park warns against the queueTime derivation',
      [park, 6, undefined, null, []], 'Do NOT derive one from queueTime', null],
    ['an UNMEASURED park still reports the starvation',
      [park, 6, undefined, null, []], 'STARVED', null],
    ['every arm keeps the git note',
      [parkShort, 6, 'falling back to the RAW count, which over-reports', null, []], 'falling back to the RAW count', null],
    ['the long arm keeps the git note too',
      [parkLong, 6, 'falling back to the RAW count, which over-reports', null, []], 'falling back to the RAW count', null],
    // Precedence is unchanged by the new arms — a measured park must not outrank the
    // conditions that were already above it.
    ['something RUNNING still outranks even a two-hour park',
      [parkLong, 6, undefined, null, [2396]], 'are RUNNING behind it', 'long enough to be the cause'],
    ['STALLED still outranks a measured park',
      [parkLong, 6, undefined, { id: 2396, minutes: 40 }, []], 'STALLED', 'long enough to be the cause'],
    ['a measured park with NOTHING waiting is still the no-backlog answer',
      [parkLong, 0, undefined, null, []], 'nothing is waiting behind it', 'long enough to be the cause'],
  ];
  for (const [label, args, expect, mustNot] of parkVerdictCases) {
    const got = ciHealthVerdict(...args);
    if (!got.includes(expect) || (mustNot && got.includes(mustNot))) {
      failures += 1;
      console.error(`  FAIL  ${label}\n        got: ${got}`);
    }
  }

  /*
   * the total below is HAND-TYPED, so prove it names every case array that RUNS.
   *
   * WHY. A new array executes its own loop and counts its own failures, but contributes
   * nothing to the reported total until somebody adds its term. One change added ten cases and
   * the verdict still printed an unchanged `230/230 passed`. That is not a wrong pass/fail
   * - a genuinely failing case still reds the run - but it destroys the one thing the
   * number is FOR, which is noticing that a block stopped being exercised. The repo's own
   * "a guard that ENUMERATES a set rots when the set GROWS", inside the harness that proves
   * the guards, and it does not self-correct: the run stays green and the number merely
   * stops growing.
   *
   * WHY NOT COUNT WHAT RAN INSTEAD. A `ran` counter incremented in each loop is the tidier
   * repair and needs an edit to all twenty loops of a CI-wired self-test. This asserts the
   * same invariant in one place, and reading our own source is idiomatic here -
   * `testHeapContract` reads the pipeline YAML rather than restating its heap ceiling.
   *
   * ⚠ THE REGEX BELOW CANNOT MATCH ITS OWN SOURCE, and that is deliberate rather than
   * lucky. It searches for `cases.length` while its own text spells that `cases\.length`
   * with an escaped dot, so the first hit is always the real sum. A plain string needle
   * would appear twice in this file - once here and once in the sum - and would find
   * itself. Keep the escape.
   *
   * ⚠ HONEST LIMIT: this pairs a DECLARATION with the SUM and does not check that the array
   * is actually looped over. A declared-but-never-run array is therefore reported as one that
   * "RUNS but is missing", which is the wrong sentence about the right line - it asks you to
   * count cases that execute nothing. That errs toward over-counting, which is loud and
   * self-correcting; the direction it must never fail in is silently under-counting, and it
   * cannot.
   */
  const selfSource = fs.readFileSync(__filename, 'utf8');
  const declaredCaseArrays = [...selfSource.matchAll(/\bconst (\w*[Cc]ases)\s*=\s*\[/g)].map((m) => m[1]);
  const sumMatch = /const total = cases\.length[\s\S]*?;/.exec(selfSource);
  const summedNames = new Set(
    [...(sumMatch ? sumMatch[0] : '').matchAll(/(\w+)\.length/g)].map((m) => m[1]),
  );
  const uncountedArrays = declaredCaseArrays.filter((n) => !summedNames.has(n));

  // Anti-vacuity FIRST, and it is the guard on this guard: a predicate that silently stopped
  // matching would find nothing uncounted and report a clean tree, which is precisely the
  // defect this check exists to prevent. Both floors sit BELOW the live counts (20 and 20)
  // rather than at them, so legitimately retiring a block does not fire them.
  if (declaredCaseArrays.length < 15 || summedNames.size < 15) {
    failures += 1;
    console.error(
      `  FAIL  the sum-coverage check could not READ the case-array total (found ${declaredCaseArrays.length}`
      + ` declared array(s), ${summedNames.size} summed term(s)). This is a broken check, not a`
      + ' broken sum -- the declaration pattern or the sum statement moved.',
    );
  } else if (uncountedArrays.length) {
    failures += 1;
    console.error(
      `  FAIL  these case array(s) RUN but are missing from the hand-typed total, so their`
      + ` cases are not reported: ${uncountedArrays.join(', ')}.`
      + ' Add `+ <name>.length` to the sum below.',
    );
  }

  const total = cases.length + paramCases.length + verdictCases.length + executingCases.length
    + stageCases.length + 1 + 1  // the trailing +1 is the sum-coverage check above
    + idleCases.length + widthCases.length + summaryCases.length + validationCases.length + emptyNoteCases.length
    + classifyCases.length + classifyDetailCases.length + noteCases.length + parkedCases.length
    + jobCases.length + stageNoteCases.length + unionCases.length
    + parkSecCases.length + parkVerdictCases.length + elapsedCases.length
    // ⚠ THIS SUM IS A HAND-TYPED ENUMERATION OF THE CASE ARRAYS ABOVE, so a new
    // array runs but is NOT counted until its term is added here -- adding ten cases left
    // the verdict reading an unchanged `230/230 passed`. A wrong total is not a wrong
    // pass/fail (each loop increments `failures` itself), but it destroys the one thing
    // the number is for: noticing that a block stopped being exercised. It is this file's
    // own "a guard that ENUMERATES a set rots when the set GROWS", inside the harness
    // that proves the guards. ADD YOUR TERM WHEN YOU ADD AN ARRAY.
    + agentWaitCases.length;
  if (failures) {
    console.error(JSON.stringify({ selfTest: 'summaries', total, failures, verdict: 'FAILED' }));
    process.exit(1);
  }
  console.log(JSON.stringify({ selfTest: 'summaries', total, failures: 0, verdict: `${total}/${total} passed` }));
}

/**
 * The health of a build as a human would read it.
 *
 * `result` from the raw build record is unusable while a run is parked on the
 * Production approval: it is null, and the status says inProgress. This reports
 * an `effective` verdict instead:
 *
 *   failed             — some stage genuinely failed
 *   awaiting-approval  — everything up to the manual gate succeeded; PASSED for
 *                        every practical purpose, just not deployed to Prod yet
 *   succeeded / running / <raw result>
 *
 * Use this, not `build`, when answering "is the pipeline green?".
 *
 * `deployedToProduction` is a SEPARATE question from `effective`, and
 * conflating them was the bug — it used to be `effective === 'succeeded'`. A
 * build can be green end-to-end and have shipped nothing to Production, so that
 * field now reads the deploy JOBS. `passed` deliberately still tracks CI health
 * only: an un-deployed build is not a broken one.
 */
async function cmdBuildStatus(id) {
  if (!id) err('Usage: build-status <buildId>');
  const b = await get(`/${PROJECT}/_apis/build/builds/${id}?api-version=7.1`);
  const eff = await buildEffectiveState(id);

  let effective;
  // FIRST arm, ahead of even `failed` — a build AzDO has not handed to an agent
  // cannot have failed, and its timeline's pre-populated `inProgress` stage records
  // are not evidence of anything. Everything below this line reads the TIMELINE; only the
  // raw status can answer whether the run has begun at all.
  if (isQueuedNotStarted(b.status)) effective = QUEUED_LABEL;
  else if (eff.failed) effective = 'failed';
  else if (eff.awaitingApproval) effective = 'awaiting-approval';
  // checked BEFORE the raw result, which for a refused approval is
  // 'canceled'/'failed' and would otherwise report a healthy CI run as broken.
  // not when the run was queued to skip its deploys — then a lapsed report-stage approval is
  // not a refused deploy, and the build's own result is the honest answer.
  else if (eff.approvalDenied && !deploySkippingParams(b.templateParameters).length) effective = 'approval-not-granted';
  else if (b.status === 'completed') effective = b.result || 'unknown';
  else effective = 'running';

  const validation = buildValidation(b);
  // eff.stages is empty BOTH when nothing ran and when the timeline could not be read.
  // Only the first is this note's subject, and buildEffectiveState already tells them apart.
  const emptyNote = eff.unknown ? null : emptyTimelineNote(eff.stages.length, validation);
  const lastDone = [...eff.stages].reverse().find((s) => s.result === 'succeeded');
  // the build's OWN status, not the timeline's — see prodNotDeployedReason.
  const skipParams = deploySkippingParams(b.templateParameters);
  const notDeployedReason = prodNotDeployedReason(eff, b.status, skipParams);
  out({
    id: b.id,
    buildNumber: b.buildNumber,
    commit: b.sourceVersion ? b.sourceVersion.slice(0, 8) : null,
    rawStatus: b.status,
    rawResult: b.result || null,
    effective,
    // CI validated the commit in all three cases. 'approval-not-granted' means
    // the code is as proven as an approved run — it simply was not deployed.
    passed: effective === 'succeeded' || effective === 'awaiting-approval'
      || effective === 'approval-not-granted',
    // read the deploy JOBS, not the stage result. See buildEffectiveState.
    deployedToProduction: eff.prodDeployed,
    productionDeploy: {
      readable: eff.prodDeployReadable,
      jobs: eff.prodDeployJobs,
    },
    // the same reading for Dev and for the E2E stage, which until now
    // offered only `stages[].result` — the roll-up already shown to be wrong for Production.
    // `deployedToDev: false` beside a `DeployDev` stage reading `succeeded` is
    // the whole point: on build 2388 that stage succeeded and shipped nothing,
    // because GateDevDeploy skipped all three deploys while the Production
    // deploy of the same build ran and applied a migration.
    deployedToDev: eff.devDeploy.ran,
    developmentDeploy: {
      readable: eff.prodDeployReadable,
      jobs: eff.devDeploy.jobs,
      ...(stageJobsNote(eff.devDeploy, DEV_DEPLOY_JOB_IDS) || {}),
    },
    // The E2E stage runs the nightly Playwright suite. `e2eRan: false` on a
    // stage reading `succeeded` is the E2E trap: builds 2385 and 2389 both
    // read as a recovered nightly while `RunE2ETests` was skipped.
    e2eRan: eff.e2eRun.ran,
    e2eRun: {
      readable: eff.prodDeployReadable,
      jobs: eff.e2eRun.jobs,
      ...(stageJobsNote(eff.e2eRun, E2E_RUN_JOB_IDS) || {}),
    },
    ...(notDeployedReason ? { notDeployedReason } : {}),
    lastSucceededStage: lastDone ? lastDone.name : null,
    stages: eff.stages,
    // `stages: []` was printed with nothing beside it to explain it — correct, and
    // silent about the only field that could say why. Omitted entirely when there is nothing
    // to report, so a healthy run reads exactly as it did before.
    ...(validation ? { validationResults: validation } : {}),
    ...(emptyNote ? { note: emptyNote } : {}),
  });
}

async function cmdZombieReap(branch, thresholdHoursArg) {
  const thresholdHours = thresholdHoursArg ? Number(thresholdHoursArg) : ZOMBIE_DEFAULT_THRESHOLD_HOURS;
  if (!Number.isFinite(thresholdHours) || thresholdHours <= 0) err('thresholdHours must be a positive number');

  let q = `/${PROJECT}/_apis/build/builds?api-version=7.1&statusFilter=notStarted,inProgress&queryOrder=queueTimeDescending&$top=200`;
  if (branch) {
    const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
    q += `&branchName=${encodeURIComponent(ref)}`;
  }
  const res = await get(q);
  const inflight = res.value || [];

  const now = Date.now();
  const cancelled = [];
  const kept = [];
  for (const b of inflight) {
    if (b.status !== 'inProgress' || !b.startTime) {
      kept.push({ id: b.id, buildNumber: b.buildNumber, status: b.status, note: 'not running yet (queued, waiting for an agent) — not this reaper\'s concern' });
      continue;
    }
    const ageHours = (now - new Date(b.startTime).getTime()) / 3_600_000;
    const commit = b.sourceVersion ? b.sourceVersion.slice(0, 8) : null;
    if (ageHours < thresholdHours) {
      kept.push({ id: b.id, buildNumber: b.buildNumber, ageHours: Math.round(ageHours * 10) / 10, commit });
      continue;
    }
    // NEVER reap a run parked on a manual approval. It looks identical to
    // a wedged build from the build record alone, but it is healthy — waiting on
    // a human is the Production gate working as intended, and an approval can
    // legitimately sit overnight or across a weekend, well past any staleness
    // threshold. Checked only once a build is already over the threshold, so the
    // common path still costs no extra API call.
    const eff = await buildEffectiveState(b.id);
    if (eff.awaitingApproval) {
      kept.push({
        id: b.id, buildNumber: b.buildNumber, ageHours: Math.round(ageHours * 10) / 10, commit,
        note: 'awaiting a manual approval — healthy, not a zombie; every stage before the gate succeeded',
      });
      continue;
    }
    if (eff.unknown) {
      kept.push({
        id: b.id, buildNumber: b.buildNumber, ageHours: Math.round(ageHours * 10) / 10, commit,
        note: 'timeline unavailable — not cancelled, since it could be waiting on an approval',
      });
      continue;
    }
    try {
      await patch(`/${PROJECT}/_apis/build/builds/${b.id}?api-version=7.1`, { status: 'cancelling' });
      cancelled.push({ id: b.id, buildNumber: b.buildNumber, ageHours: Math.round(ageHours * 10) / 10, commit });
    } catch (e) {
      cancelled.push({ id: b.id, buildNumber: b.buildNumber, ageHours: Math.round(ageHours * 10) / 10, commit, error: (e && e.status) || String(e?.message || e) });
    }
  }
  out({ thresholdHours, checked: inflight.length, cancelled, kept });
}

/** Failed/erroring timeline records for a build — the fastest way to see WHAT broke + its logId. */
/**
 * is CI actually validating anything right now?
 *
 * A run parked on the Production manual approval never COMPLETES, and
 * trigger.batch:true only starts a new run when the current one completes — so
 * one unattended approval silently stops CI validating every commit pushed
 * after it. That happened twice on 2026-07-19: build 1408 held the queue for
 * ~4 hours, and 1411 did it again with 10 commits stacked behind it. Both times
 * the pipeline looked healthy; nothing was red, it simply was not running.
 *
 * Answers the one question that exposes it: how many commits on the branch have
 * had no run at all, and is something blocking the queue. Deliberately reports
 * the blocking run rather than just a count — "8 commits behind" is useless
 * without "because 1411 is waiting on a human".
 *
 * Read-only. Needs a local git checkout for the commit count; if git is
 * unavailable it says so instead of reporting a falsely reassuring 0.
 */
/**
 * The one-line answer for `ci-health`. Extracted from an inline ternary
 * so it can be self-tested — the inline form had three defects at once and none
 * was visible without running the command against a live queue in each state.
 *
 * 1. STARVED short-circuited on `blocking` ALONE and appended the count only when
 *    non-zero, so it could print STARVED directly beneath `commitsWithNoRun: 0` —
 *    a verdict contradicting the field above it.
 * 2. It asserted "so no new run can start" from the parked build alone.
 *    Observation falsifies the absolute: on 2026-09-10 build 2167 started while
 *    2166 sat parked, and 2167/2168 were both in flight. A parked run CAN hold the
 *    queue — 1408/1411 on 2026-07-19 are why this command exists — but not always,
 *    so starvation is read from the COMMIT COUNT, with the parked build named as
 *    its likely cause rather than as its proof.
 * 3. An UNKNOWN count fell through to "healthy". The code deliberately avoids
 *    reporting a falsely reassuring `0` and sets `gitNote` instead — and then the
 *    verdict said healthy anyway, which is the same false reassurance one field
 *    over. Unknown is now its own answer.
 *
 * `unvalidated` is a count, `null` when it could not be measured. NaN is treated
 * as unmeasured too: `Number('')` is NaN, so a git call that succeeds but prints
 * nothing must not read as zero.
 */
/**
 * Is this in-flight build ACTUALLY executing right now?
 *
 * Extracted from `cmdCiHealth`'s loop so it can be fixtured. One earlier fix records that its own
 * defect survived because "the fixture ASSERTED the buggy answer while its comment argued the
 * correct one"; a later reintroduction of the same defect survived because there was no
 * fixture at all — the self-test exercised `ciHealthVerdict` with a ready-made running list
 * and never the loop that builds it. A decision nothing can test is a decision nothing will
 * catch twice.
 *
 * Two conditions, and each is a separate documented trap:
 *  - `rawStatus === 'inProgress'` — AzDO PRE-POPULATES a queued build's stage records
 *    as `inProgress`, so a `notStarted` build looks busy while no agent holds it.
 *  - `executingCount > 0`, NEVER `runningStages.length` — the latter holds NAMES and
 *    drops any executing stage whose name is missing. Count for the decision, names for the
 *    message.
 */
function isExecutingNow(rawStatus, eff) {
  return rawStatus === 'inProgress' && (eff?.executingCount ?? 0) > 0;
}

/**
 * How many of a queued build's waiting minutes had NO build running?
 *
 * The STALLED threshold's own comment predicates on a FREE agent — "a free agent picks a build
 * up in a minute or two, so 15 minutes cannot be ordinary scheduling" — and then measured RAW
 * QUEUE AGE, which counts every minute a DIFFERENT build was legitimately occupying the one
 * shared agent. The code knew it was reasoning about a free agent and never checked that the
 * agent was free.
 *
 * Measured live 2026-09-12: build 2244 queued ~21:30 UTC while 2243 ran until 22:37 and then
 * went green. From 21:45 onwards the verdict asserted "no agent has picked it up" — for the 52
 * minutes an agent was demonstrably busy. That is not pedantry: the rule files tell an agent to
 * ACT on this verdict, and the remedy space for a dead queue includes cancelling builds, which
 * is the one thing CLAUDE.md forbids in capitals for a build that is running.
 *
 * ⚠ A LOWER BOUND on idle, deliberately, and said rather than implied. A build that FINISHED
 * after the queue time proves the agent was busy at that INSTANT, not for the whole interval
 * before it — so the gap between the queue time and that build's own start is counted here as
 * busy when it may not have been. Under-reporting idle can only SUPPRESS a stall claim, never
 * manufacture one, which is the safe direction for a verdict whose remedy includes a cancel.
 *
 * @param queueTimeMs epoch ms the queued build entered the queue.
 * @param builds recent builds for the branch, completed ones included — `finishTime` is the
 *   only field read, and a build that finished BEFORE `queueTimeMs` cannot raise the floor.
 * @param runningCount in-flight builds executing RIGHT NOW (see `isExecutingNow`). Non-zero
 *   means the agent is demonstrably busy at this instant, so none of the wait is idle.
 * @returns whole minutes with no build running, or null when the queue time is unreadable —
 *   null is "unmeasured", never 0, for the reason three earlier defects established.
 */
/**
 * the pool's OBSERVED concurrency — the greatest number of builds seen running at
 * the same instant in the window already fetched.
 *
 * ⚠ **A LOWER BOUND, and deliberately NOT the configured parallel-job ceiling.** A measurement
 * proved AT LEAST three-way concurrency (build 2293 initialised jobs on
 * `Agent_002` at 04:57:59 and `_003` one second later; 2292 ran its BuildAPI
 * on `_001` over the same window) and did not establish the maximum. Nothing in this tool
 * can read the ceiling, so nothing here claims it.
 *
 * ⚠ **DERIVED AT ANSWER TIME rather than baked in, which is the whole point.**
 * The change exists because a verdict was derived on a MEASURED-ONCE premise — one shared
 * agent — that later changed, and every consequence followed from the stale premise rather
 * than from anything observable. Hard-coding "4" here would reproduce the defect exactly,
 * one number later, and it would be wrong the moment a fifth agent appears.
 *
 * Falls back to 1 when nothing is observable, which is the single-agent behaviour: a floor
 * that can only make the verdict MORE conservative, never less.
 */
function observedPoolWidth(builds, nowMs) {
  const events = [];
  for (const b of builds || []) {
    if (!b || !b.startTime) continue;
    const s = new Date(b.startTime).getTime();
    if (!Number.isFinite(s)) continue;
    // An in-flight build has no finishTime; it is occupying an agent right now.
    const f = b.finishTime ? new Date(b.finishTime).getTime() : nowMs;
    if (!Number.isFinite(f) || f < s) continue;
    events.push([s, 1], [f, -1]);
  }
  if (!events.length) return 1;
  // Ends before starts at the same instant, so two back-to-back builds are not counted as
  // overlapping — that would inflate the width and excuse a genuine stall.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0;
  let max = 0;
  for (const [, delta] of events) { cur += delta; if (cur > max) max = cur; }
  return Math.max(1, max);
}

function queueIdleMinutes(queueTimeMs, builds, nowMs, runningCount, poolWidth) {
  if (!Number.isFinite(queueTimeMs)) return null;
  // SATURATION, not "something is running". With one agent those were the same
  // statement, which is why the original line read `runningCount > 0`. With a pool they
  // are not: one build running while three agents sit free does NOT excuse the wait, and
  // counting it as busy is what made the verdict describe a queue that was not there.
  //
  // `poolWidth` omitted → 1 → identical to the single-agent behaviour, so every existing
  // caller and case keeps its answer.
  const width = Number.isFinite(poolWidth) && poolWidth > 0 ? poolWidth : 1;
  if (runningCount >= width) return 0;
  let busyUntil = queueTimeMs;
  for (const b of builds || []) {
    if (!b || !b.finishTime) continue;
    const fin = new Date(b.finishTime).getTime();
    if (Number.isFinite(fin) && fin > busyUntil) busyUntil = fin;
  }
  return Math.max(0, Math.floor((nowMs - busyUntil) / 60000));
}

/**
 * WHY a build that produced no timeline failed — the one field Azure gives for it.
 *
 * Builds 2224 and 2225 completed as `failed` with `startTime === finishTime` to the
 * microsecond, zero timeline records, and Azure's DEFAULT build number rather than the one
 * `azure-pipelines.yml` sets. Nothing ran, and nothing in this tool could say why:
 * `build-errors` reads FAILED TIMELINE RECORDS and there is no timeline, `build-log` needs a
 * `logId` that does not exist, `build-timings` has nothing to time. The explanation was being
 * fetched on every `build` call and thrown away, because `validationResults` was not among the
 * fields printed.
 *
 * ⚠ ABSENT AND UNREADABLE ARE DIFFERENT CLAIMS, and keeping them apart is the whole job —
 * the same discrimination already made one level up, for the same reason. A run that
 * compiled cleanly reports no validation results at all, and saying "unreadable" there would
 * be a false alarm; a field present in a shape this code does not understand is NOT evidence
 * that the run was fine, and collapsing it to `null` would be the false calm this chain has
 * been removing.
 *
 * Returns null when there is genuinely nothing to say, `{ readable: false, note }` when the
 * field is present but not the documented shape, and `{ readable: true, results }` otherwise.
 * Messages are carried VERBATIM: the value of the field is the exact wording Azure chose, so
 * summarising it would discard the thing the caller came for.
 */
function buildValidation(b) {
  const raw = b && b.validationResults;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    return {
      readable: false,
      note: `validationResults was ${typeof raw}, not an array — this tool cannot read it, ` +
            'which is NOT the same as Azure reporting none',
    };
  }
  if (raw.length === 0) return null;
  return { readable: true, results: raw.map((v) => ({ result: v.result, message: v.message })) };
}

/**
 * what a reader must be told when a build reports NOTHING.
 *
 * `build-errors` answered `{ failedRecords: [] }` for builds 2224 and 2225 — a shape that is
 * indistinguishable from a clean run, printed for two runs where NOTHING EXECUTED AT ALL. An
 * empty list of failures is only good news if something ran to produce it.
 *
 * @param recordCount timeline records of ANY kind, not just failed ones — one succeeded record
 *   is enough to prove the run reached the agent, so the zero case is the only one this covers.
 */
function emptyTimelineNote(recordCount, validation) {
  if (recordCount > 0) return null;
  const base = 'this build produced NO timeline records at all — nothing executed, so an empty '
    + 'failedRecords list here is NOT "no errors"';
  if (!validation) {
    return `${base}. Azure reported no validationResults either, so the build resource does not ` +
           'carry the reason — check the agent pool, and disk space on the build VM ' +
           '(disk exhaustion is the standing suspect)';
  }
  if (validation.readable === false) return `${base}. ${validation.note}`;
  return `${base} — see validationResults for Azure's own explanation`;
}

/**
 * which records actually FAILED, and which merely carry a message.
 *
 * `build-errors` selects a record when it FAILED **or** when it has issues attached, and
 * admitting the second kind is deliberate — a disk exhaustion arrived as an issue on a
 * record, and dropping it would lose the one line that named the cause. What was wrong was
 * printing both kinds under ONE key called `failedRecords`: the key asserts "failed" about a
 * record whose own `result` says `succeeded`.
 *
 * ⚠ That is not a cosmetic complaint — it produced a confidently wrong published diagnosis.
 * On builds 2266/2267 the loud record was `Run API tests with coverage`, `result: succeeded`,
 * with eight `Free memory is lower than 5%` warnings; the record that actually failed was
 * `Build React frontend`, carrying NO issues at all. Reading the messages under a key that
 * says `failedRecords` gives "the agent ran out of memory", which was false, and it reached
 * the shared memory note before being retracted.
 *
 * So the SELECTION is unchanged and only the OUTPUT is split. The second key deliberately
 * does not say `succeeded`: a `canceled` record with an issue did not succeed either, and
 * naming it so would repeat this defect one bucket over — an earlier defect was that exact
 * conflation on this same field. Every entry carries its own `result`, which is the field to
 * read.
 */
function classifyBuildErrorRecords(records) {
  const shaped = (records || [])
    .filter((r) => r.result === 'failed' || (r.issues && r.issues.length))
    .map((r) => ({
      name:   r.name,
      type:   r.type,     // Stage | Phase | Job | Task
      result: r.result,
      logId:  (r.log && r.log.id) || null,
      issues: (r.issues || []).map((i) => ({ type: i.type, message: i.message })),
    }));
  return {
    failedRecords: shaped.filter((r) => r.result === 'failed'),
    otherRecordsWithIssues: shaped.filter((r) => r.result !== 'failed'),
  };
}

/**
 * say so when the only records carrying a message are ones that did NOT fail.
 *
 * Splitting the keys stops the output asserting something false; it does not stop a reader
 * treating the only messages present as the answer, which is the half that actually caused
 * the wrong diagnosis. Structurally exclusive with `emptyTimelineNote`: that one fires only when there are
 * no timeline records at all, in which case both lists here are empty.
 */
function noFailedButIssuesNote(failed, others) {
  if (failed.length > 0 || others.length === 0) return null;
  return `NO timeline record reports result: failed. The ${others.length} record(s) under `
    + 'otherRecordsWithIssues did NOT fail — their messages are attached warnings, not the '
    + 'cause. Read the "result" field of a record before believing any message on it';
}

/**
 * which parked build is actually holding the queue — the OLDEST, never the first seen.
 *
 * ⚠ MEASURED LIVE, not reasoned. On 2026-09-14 builds 2270 (older) and 2271 (newer) were both
 * parked on the Production approval with nothing running and 16 commits unvalidated. `ci-health`
 * named **2271**; cancelling it completed as `canceled` and left `commitsWithNoRun` at **16**,
 * starting nothing. Cancelling **2270** took it to **0** and build 2272 started immediately.
 *
 * The cause was ordering: `inFlight` is queried `queueTimeDescending` — NEWEST FIRST — and the
 * selection was `if (!blocking)`, i.e. keep the first, i.e. keep the newest. The batch queue is
 * FIFO, so the oldest in-progress build is the one everything else waits behind.
 *
 * ⚠ This function's own neighbour already said so for the queued-no-agent case — *"Reported for
 * the OLDEST such build, since that is the one holding everything behind it"* — so the right rule
 * was written a dozen lines away and simply not applied here.
 *
 * Why it mattered more than a wrong label: this verdict is the input to a DESTRUCTIVE action that
 * CLAUDE.md gates on two conditions. Following it cancelled a build that was blocking nothing, and
 * left the queue exactly as starved — inviting the reader to conclude the cancel rule is broken.
 *
 * PURE and fixtured (`--self-test-summaries`), because the async loop it was buried in could not
 * be tested at all — which is how a one-line ordering assumption survived two prior corrections to
 * this same verdict.
 *
 * @param candidates parked builds as `{ id, commit, queueTime }`, in ANY order.
 * @returns the oldest by `queueTime`, or null when there are none.
 */
function oldestParked(candidates) {
  let best = null;
  for (const c of candidates || []) {
    if (!c) continue;
    // A missing/unparseable queueTime must not win by accident: NaN comparisons are always
    // false, so such an entry can only be chosen when nothing comparable exists.
    if (!best) { best = c; continue; }
    const t = new Date(c.queueTime).getTime();
    const bt = new Date(best.queueTime).getTime();
    if (Number.isFinite(t) && (!Number.isFinite(bt) || t < bt)) best = c;
  }
  return best;
}

/**
 * THE QUEUE half of the verdict. Every input below is about the QUEUE: what is parked,
 * what is waiting, what is running, what executed nothing. Whether the newest completed build
 * PASSED is a different question, and this function has never been able to answer it — see
 * {@link ciHealthVerdict}, which now prefixes that answer rather than replacing any branch here.
 */
function queueVerdict(blocking, unvalidated, gitNote, stalled, running, emptyRun) {
  const known = Number.isFinite(unvalidated);
  const why = gitNote ? ` — ${gitNote}` : '';

  // the FOURTH instance of this function's own defect: a verdict asserting more
  // than its inputs carried. A build that was queued and NEVER STARTED is `status:
  // notStarted`, which the two inputs above cannot see, so it fell through to "normal if
  // a run is in flight" — reassuring the reader while nothing was running and could not.
  // Observed 2026-09-10: build 2184 queued 21:11 UTC, still notStarted 56 minutes later,
  // with nine commits behind it and the verdict saying normal.
  //
  // ⚠ Reported BEFORE the parked check and before the count, because it is a different
  // and more absolute condition: a parked build has at least run its CI stage, and the
  // parked-build rule can clear it. Nothing clears this but an agent appearing, so the answer
  // must not name an approval as the cause.
  if (stalled) {
    const tail = known && unvalidated > 0 ? `, and ${unvalidated} commit(s) are waiting behind it` : '';
    // "no agent has picked it up" was asserted from QUEUE AGE, which counts the time
    // another build was legitimately holding the one shared agent — so the sentence claimed a
    // dead queue for a queue that was merely single-threaded, and invited the cancel that
    // CLAUDE.md forbids for a running build. Say what was measured instead: the idle figure
    // when it is known, and the executing builds by id when the agent is busy right now.
    const idle = Number.isFinite(stalled.idleMinutes)
      ? `, ${stalled.idleMinutes} of them with NO build running,`
      : '';
    const busy = stalled.runningNow && stalled.runningNow.length
      ? `; build(s) ${stalled.runningNow.join(', ')} are executing right now, so the agent is NOT free — ` +
        'do NOT cancel anything on the strength of this line'
      : '';
    return `STALLED — build ${stalled.id} was queued ${stalled.minutes} minute(s) ago${idle} and has NOT started${busy}${tail}. ` +
           `The queue is NOT held by an approval, so the parked-build rule does not apply${why}`;
  }

  if (!known) {
    return blocking
      ? `build ${blocking.id} is parked on a human approval, and whether anything is waiting behind it is UNKNOWN, not zero${why}`
      : `cannot tell whether the newest commit has a run${why}`;
  }
  if (blocking) {
    if (unvalidated <= 0) {
      // "every commit has a run" is the SAME reassurance as the healthy line at the
      // bottom of this function, and it is false in the same way when that run executed
      // nothing. Fixed at BOTH sites — a fix applied only to the surface that bit is how
      // the next one hides.
      if (emptyRun) {
        return `build ${blocking.id} is parked on a human approval and nothing is waiting behind ` +
               `it, but build ${emptyRun.id} — the newest COMPLETED run — executed NOTHING ` +
               `(zero timeline stages), so every commit having a run means nothing here${why}`;
      }
      return `build ${blocking.id} is parked on a human approval, but nothing is waiting behind it — every commit has a run`;
    }
    // do NOT name the parked build as the cause while something is demonstrably
    // running. The old line asserted causation from the parked build alone, and it was
    // measured false on 2026-09-11: builds 2200 and 2201 had queued and STARTED behind a
    // parked 2199, so the queue was not held at all. That matters beyond wording, because
    // this verdict is what sends a reader to the parked-build cancel rule — and cancelling a build
    // that is not holding anything costs a run for nothing.
    if (running && running.length > 0) {
      return `${unvalidated} commit(s) have had no run, and build ${blocking.id} is parked on a human approval — ` +
             `but build(s) ${running.join(', ')} are RUNNING behind it, so the queue is NOT held by that approval. ` +
             'Not starved by the park; the parked-build rule does not apply';
    }
    // ⚠ `${why}` — this branch DROPPED the git note, and it is the branch this
    // verdict reaches most often. Every other arm above carries it. When the trigger-path
    // count cannot be computed the code falls back to the RAW count, which over-reports by
    // design; saying so is the whole reason that note is set, and swallowing it here left
    // the reader an unqualified number that reads as exact. Found by provoking the
    // fallback and seeing the verdict come back with no explanation attached.
    //
    // ⚠ The SIXTH instance of this function's own defect: a verdict asserting more
    // than its inputs carried. "which is the likely cause" was appended whenever a parked
    // build existed, with no duration anywhere in the answer — so it blamed a 1.9-minute
    // park for six commits going unvalidated over the previous hour. Same remedy as two earlier
    // fixes: carry the measurement, and say what it supports. The STARVED headline is
    // unchanged in all three arms, because the STARVATION is real either way; what changes
    // is only whether the approval is named as its CAUSE.
    const park = blocking.parkMinutesSoFar;
    if (!Number.isFinite(park)) {
      return `STARVED — ${unvalidated} commit(s) have had no run, and build ${blocking.id} is parked on a ` +
             'human approval, but the park DURATION could not be measured, so whether it is the CAUSE is ' +
             `UNKNOWN. Do NOT derive one from queueTime — that counts the minutes the build was legitimately running${why}`;
    }
    if (park < PARK_CAUSE_MINUTES) {
      return `STARVED — ${unvalidated} commit(s) have had no run. Build ${blocking.id} is parked on a human ` +
             `approval, but only for ${park} minute(s), which is too short to be the cause — the backlog is the ` +
             `build's own run time plus trigger batching. NOT a long park; do not report it as one${why}`;
    }
    return `STARVED — ${unvalidated} commit(s) have had no run, and build ${blocking.id} has been parked on a ` +
           `human approval for ${park} minute(s), which is long enough to be the cause${why}`;
  }
  // the FIFTH instance of this function's own defect, and the first seen live.
  // Build 2224 completed with ZERO timeline stages: no CI, no Coverage gate, nothing ran at
  // all. `unvalidated` could not see it, because that count is commits with NO RUN and this
  // commit HAS one — so the verdict returned "healthy — the newest commit has a run". Both
  // halves true, and together a false calm over a branch that nothing had validated.
  //
  // Same root as four earlier defects: a verdict asserting more than its inputs
  // carried. The `rawStatus` fix is the precedent followed here — ADD an input rather than
  // reinterpret the ones already present.
  //
  // ⚠ SCOPE, stated rather than implied. STALLED, STARVED and the unknown-count line
  // deliberately still outrank this: none of the three claims anything was VALIDATED, and a
  // stalled queue is both more acute and more current. The two sentences that DID claim it —
  // this one and the parked-with-nothing-waiting line above — are the two that are fixed.
  //
  // ⚠ `emptyRun` must be null when the timeline could not be READ. An unreadable timeline is
  // not a timeline with no stages, and announcing "executed nothing" on an HTTP failure would
  // be a false alarm exactly as damaging as the false calm it removes.
  if (emptyRun) {
    const behind = unvalidated > 0
      ? `, and ${unvalidated} commit(s) pushed since have no run of their own`
      : '';
    return `build ${emptyRun.id} is the newest COMPLETED run and it executed NOTHING — zero ` +
           'timeline stages, so no CI and no coverage gate ran for that commit. It reports as ' +
           `${emptyRun.result || 'completed'}, which reads like a code regression and is not ` +
           `one${behind}${why}`;
  }
  // ⚠ THE SEVENTH INSTANCE OF THIS FUNCTION'S OWN DEFECT, and the last leftover in it.
  // This arm used to read "normal if a run is in flight or batching is holding them" — a
  // SPECULATION offered as reassurance, while `running` sat in the parameter list unread. The
  // branch above consults it to avoid blaming a parked build; this one did not consult
  // it at all, so the benign explanation was asserted whether or not it was true.
  //
  // Identified POSITIVELY now, the way `prodNotDeployedReason` was rebuilt after three
  // defects had each been one unrecognised state wearing the neighbouring diagnosis: say which
  // of the two cases actually holds, rather than naming one and hedging with "if".
  //
  // ⚠ BATCHING IS STILL NAMED AS POSSIBLE AND NEVER AS ESTABLISHED. `trigger: batch` genuinely
  // can hold commits with nothing executing, so the no-run case is not an alarm — but it is also
  // not the reassurance the old wording gave. The honest answer is that one benign explanation is
  // RULED OUT and the other is unverified from here.
  if (unvalidated > 0) {
    if (running && running.length > 0) {
      return `${unvalidated} commit(s) pushed since the newest run, and build(s) ${running.join(', ')} ` +
             'are EXECUTING now — the backlog is being worked through';
    }
    return `${unvalidated} commit(s) pushed since the newest run, and NOTHING is executing. ` +
           'A run in flight is therefore ruled OUT as the explanation; trigger batching may still ' +
           'be holding them, which this cannot confirm from here. Not an alarm on its own — but ' +
           'do not read it as "a build is coming"';
  }
  return 'healthy — the newest commit has a run';
}

/**
 * the verdict, with the one question the queue half cannot answer: DID THE LAST BUILD PASS?
 *
 * ⚠ THE DEFECT THIS CLOSES. `queueVerdict`'s six inputs are all about the queue, so the sentence
 * could not mention a FAILED build — while `newestCompleted.result` sat in the very same payload,
 * one field away. CLAUDE.md mandates `ci-health` immediately after every push (*"check that
 * something will actually VALIDATE it"*), so this is the check an agent runs at the exact moment
 * it asks *is my work OK* — and on 2026-09-15 it answered **"healthy — the newest commit has a
 * run"** with build 2292 FAILED, then **"normal if a run is in flight"** with 2295 FAILED, while
 * `main` was red for 70+ minutes. An unrelated coverage run found it, not this.
 *
 * It is the fifth instance of CLAUDE.md's *"a filter over diagnostic output that discards the
 * field deciding the answer"* (after `build-errors`' `result`, `dupe-check`'s `verdict`, the exit
 * code behind a pipe, and `build-testfailures`' Playwright-only view) — and the fifth of this
 * function's OWN lineage.
 *
 * ⚠ **PREFIXED, NEVER RETURNED EARLY, AND THAT IS THE WHOLE DESIGN.** Returning a red-build
 * verdict first would suppress the STARVED and parked branches and therefore change what the
 * reader is told to CANCEL — which is reserved as an owner decision. Prefixing replaces no
 * branch, moves no cancel guidance, and tells the reader both facts. A red build and a starved
 * queue are independent conditions and both can be true at once.
 *
 * ⚠ `redBuild` is the newest COMPLETED build only when it genuinely failed. A `canceled` build is
 * NOT passed here: cancelling is how this repo clears a parked queue, so reporting it as
 * a failure would fire on correct work — the surest way to get a warning ignored.
 */
function ciHealthVerdict(blocking, unvalidated, gitNote, stalled, running, emptyRun, redBuild) {
  const rest = queueVerdict(blocking, unvalidated, gitNote, stalled, running, emptyRun);
  if (!redBuild) return rest;
  return `RED — build ${redBuild.id} is the newest COMPLETED run and it FAILED` +
         `${redBuild.commit ? ` (commit ${redBuild.commit})` : ''}. ` +
         'Read its step log before anything else; the queue note that follows is a SEPARATE ' +
         `question and does not mean the code is fine. ${rest}`;
}

/**
 * when did Production last REALLY deploy, and how far has main moved past it?
 *
 * ci-health answers about the CI queue, not about what users run, and the deployed
 * /api/health version cannot answer either: a web-only deploy leaves the API's version as it
 * was. So this walks the newest main builds through buildEffectiveState, which reads the
 * Production deploy JOBS, and stops at the first that deployed. One timeline read per
 * build, at most `limit` of them.
 */
async function cmdProdLag(limitArg) {
  // 100 by default: on 2026-10-11 the last real deploy was 41 builds back, past a default of 30.
  const limit = Math.min(Math.max(Number(limitArg) || 100, 1), 200);
  const q = `/${PROJECT}/_apis/build/builds?api-version=7.1&branchName=${encodeURIComponent('refs/heads/main')}` +
            `&queryOrder=queueTimeDescending&$top=${limit}`;
  const builds = ((await get(q)).value || []).filter((b) => b.status === 'completed');
  let lastDeploy = null;
  let skippedSince = 0;
  for (const b of builds) {
    const eff = await buildEffectiveState(b.id);
    if (eff.prodDeployed) {
      lastDeploy = { id: b.id, buildNumber: b.buildNumber, commit: (b.sourceVersion || '').slice(0, 8), sourceVersion: b.sourceVersion, finishTime: b.finishTime };
      break;
    }
    skippedSince += 1;
  }
  let commitsBehind = null;
  let gitNote = null;
  if (lastDeploy && lastDeploy.sourceVersion) {
    try {
      // The same trigger-path derivation ci-health uses: read from the YAML, never copied.
      const paths = readTriggerIncludePaths().paths;
      // after a history rewrite the deployed commit may not be on main at all, and then
      // `<it>..origin/main` counts nearly the whole history. Count from its same-subject twin on
      // main instead, and say so; with no twin the count is unknown, never a false number.
      let from = lastDeploy.sourceVersion;
      let onMain = true;
      try { git(['merge-base', '--is-ancestor', from, 'origin/main']); } catch { onMain = false; }
      if (!onMain) {
        let subject = '';
        try { subject = git(['log', '-1', '--format=%s', from]).trim(); } catch { /* not in this clone */ }
        const twin = rewrittenTwin(subject, git(['log', 'origin/main', '--format=%H%x1f%s', '-n', '20000']));
        if (!twin) throw new Error(`the deployed commit ${lastDeploy.commit} is not on origin/main and has no same-subject commit there (history rewritten?)`);
        gitNote = `the deployed commit ${lastDeploy.commit} is not on origin/main (history rewritten); counted from its same-subject twin ${twin.slice(0, 9)}`;
        from = twin;
      }
      const range = `${from}..origin/main`;
      const s = git(['rev-list', '--count', range, ...(paths.length ? ['--', ...paths] : [])]).trim();
      const n = Number(s);
      if (s !== '' && Number.isFinite(n)) commitsBehind = n;
      else gitNote = `git rev-list returned no usable count (${JSON.stringify(s)})`;
    } catch (e) {
      gitNote = `git could not count commits since ${lastDeploy.commit}: ${e.message.split('\n')[0]} (is origin/main fetched?)`;
    }
  }
  const verdict = prodLagVerdict({ lastDeploy, commitsBehind, skippedSince, scanned: builds.length, nowMs: Date.now() });
  // what Production itself says it runs, from a second source. Report only; the verdict
  // above stays the AzDO one. A part not redeployed by the last deploy keeps an older build.
  const host = readPipelineVariable('STAGING_HOST');
  const app = readPipelineVariable('IIS_PROD_APP_NAME');
  let productionServes = { error: 'STAGING_HOST or IIS_PROD_APP_NAME not found in azure-pipelines.yml' };
  if (host && app) {
    const base = `https://${host}/${app}`;
    const [api, web, mcp] = await Promise.all([
      fetchServedVersion(`${base}/api/health`),
      fetchServedVersion(`${base}/version.json`),
      fetchServedVersion(`${base}/mcp/health`),
    ]);
    productionServes = { api, web, mcp };
  }
  const { sourceVersion, ...lastDeployOut } = lastDeploy || {};
  void sourceVersion;
  out({
    lastProductionDeploy: lastDeploy ? lastDeployOut : null,
    completedBuildsSinceNotDeployed: skippedSince,
    triggerPathCommitsSince: commitsBehind,
    scanned: builds.length,
    ...(gitNote ? { gitNote } : {}),
    ...(lastDeploy ? {} : { hint: `scan further back: node scripts/ado.js prod-lag ${Math.min(limit * 2, 200)}` }),
    productionServes,
    status: verdict.status,
    verdict: verdict.text,
  });
}

async function cmdCiHealth(branch) {
  const ref = branch || 'main';
  const q = `/${PROJECT}/_apis/build/builds?api-version=7.1&branchName=${encodeURIComponent('refs/heads/' + ref)}` +
            `&queryOrder=queueTimeDescending&$top=20`;
  const res = await get(q);
  const builds = res.value || [];

  const newestCompleted = builds.find((b) => b.status === 'completed');
  const inFlight = builds.filter((b) => b.status !== 'completed');

  // Which in-flight run, if any, is holding the queue by waiting on a human — AND whether
  // anything else is demonstrably executing behind it.
  //
  // ⚠ THE LOOP NO LONGER BREAKS ON THE FIRST PARKED BUILD, and that is the fix. It used to
  // stop there, so it could never know that a later build had queued and started anyway —
  // and the verdict then named the parked build as the cause of a starvation it was not
  // causing. Measured 2026-09-11: 2200 and 2201 had both started behind a parked 2199, and
  // the verdict blamed 2199 regardless. `feedback_parked_build_cancel_policy` records this
  // exact phenomenon and says it is a premise to CHECK, never to assume; the tool was
  // asserting the thing the note says never to assume.
  //
  // ⚠ `notStarted` is EXCLUDED from "running", and that exclusion is load-bearing:
  // AzDO pre-populates a queued build's stage records as `inProgress`, so a
  // queued build looks busy while no agent has it at all. Reading that as running would swap
  // this defect for the pre-populated-records one.
  //
  // ⚠ THE DECISION READS `executingCount`, NEVER `runningStages.length` (a rule
  // reinstated after it regressed). One change wrote this check as `runningStages.length > 0` — the exact form
  // `build-state.cjs` forbids three lines above the function it was reading. `runningStages`
  // holds stage NAMES and therefore drops any executing stage whose name is missing, so a
  // build whose only live stage is nameless would not land in `runningIds`, and the verdict
  // would go back to blaming the parked build for a starvation it is not causing — silently
  // absent in exactly the case the check exists for. Count for the decision, names for the
  // message; the message here prints build ids, so that half was already right.
  const parkedCandidates = [];
  const runningIds = [];
  for (const b of inFlight) {
    const eff = await buildEffectiveState(b.id);
    if (eff.awaitingApproval) {
      // ⚠ the OLDEST parked build, not the first one seen. `inFlight` is ordered
      // queueTimeDescending — NEWEST FIRST — so the original `if (!blocking)` kept the NEWEST,
      // while the batch queue is FIFO and it is the oldest in-progress build that holds
      // everything behind it.
      //
      // Measured live 2026-09-14 with 2270 (older) and 2271 (newer) both parked and nothing
      // running: the verdict named 2271, cancelling it left `commitsWithNoRun` at 16 and started
      // nothing, and cancelling 2270 took it to 0 with build 2272 starting immediately. So the
      // verdict sent an operator to cancel a build that was blocking nothing — and this verdict
      // is the input to a DESTRUCTIVE action the standing rule governs with two conditions.
      //
      // ⚠ The correct principle was ALREADY WRITTEN in this function, a dozen lines below, for
      // the queued-no-agent case: "Reported for the OLDEST such build, since that is the one
      // holding everything behind it." It simply was not applied here.
      // the park is carried as a MEASUREMENT, not left to the reader. `queueTime`
      // stays — other readers use it and removing a field to stop a bad derivation is a
      // worse fix than supplying the right one — but `elapsedMinutes` and
      // `parkMinutesSoFar` are now beside it, so the arithmetic is visible rather than
      // guessable. Measured on 2395: queueTime says 67.7, the stage SUM says 6.1, the
      // union says 13.4. Only the last one is the park.
      const parkSec = approvalParkSeconds(b.startTime, Date.now(), eff.stageWallSeconds);
      // was an inline copy of this arithmetic, now ONE definition so the two
      // cannot drift. A build in this branch is in flight by definition, so it has no
      // finishTime and the helper measures to now.
      // ⚠ NOT byte-identical, and the difference is stated rather than glossed: the
      // inline form rounded TWICE (ms→s, then s→min), this rounds once, so the two can
      // differ by a minute at a rounding boundary. Single-rounding is the more accurate
      // form, and the consumer is a 15-minute threshold, so a boundary minute cannot
      // change a verdict.
      parkedCandidates.push({
        id: b.id,
        commit: b.sourceVersion ? b.sourceVersion.slice(0, 8) : null,
        queueTime: b.queueTime,
        // ⚠ Named "SoFar" because the build is by definition still in flight here, and a
        // park on an in-flight build grows while you read it.
        parkMinutesSoFar: parkSec === null ? null : Math.round(parkSec / 60),
        elapsedMinutes: buildElapsedMinutes(b.startTime, null),
        stageWallMinutes: Number.isFinite(eff.stageWallSeconds) ? Math.round(eff.stageWallSeconds / 60) : null,
      });
    } else if (isExecutingNow(b.status, eff)) {
      runningIds.push(b.id);
    }
  }

  // the OLDEST parked build is the one holding the FIFO batch queue — see the pure
  // picker's docblock for the live measurement that produced this.
  const blocking = oldestParked(parkedCandidates);

  // Commits with no run at all: everything after the newest run's commit.
  // a build can sit in the queue with NO agent to run it, and `status` is the only
  // field that says so — `inFlight` above counts it, and buildEffectiveState calls it
  // "running". Threshold is deliberate slack: a free agent picks a build up in a minute or
  // two, so 15 minutes cannot be ordinary scheduling and needs no judgement from the reader.
  // Reported for the OLDEST such build, since that is the one holding everything behind it.
  const STALL_MINUTES = 15;
  let stalled = null;
  const notStarted = inFlight
    .filter((b) => b.status === 'notStarted' && b.queueTime)
    .sort((a, b) => new Date(a.queueTime) - new Date(b.queueTime));
  if (notStarted.length) {
    const oldest = notStarted[0];
    const now = Date.now();
    const queueMs = new Date(oldest.queueTime).getTime();
    const minutes = Math.floor((now - queueMs) / 60000);
    // the threshold is applied to IDLE minutes, not to queue age. Both numbers are
    // carried into the verdict and into `queuedNotStarted`, because they answer different
    // questions and the old sentence conflated them: queue age is how long the reader has
    // been waiting, idle is the only one that supports "no agent has picked it up".
    //
    // ⚠ THIS IS ARITHMETIC, NOT PRECEDENCE. STALLED still outranks a parked build and an
    // empty run in `ciHealthVerdict` — a deliberate choice with its own case-table entry,
    // which is not mine to reverse. What changes is whether a stall EXISTS at all when an
    // agent is demonstrably busy, and the refinement is strict: with nothing finishing after
    // the queue time and nothing running, idle EQUALS queue age and the old behaviour stands.
    // Owner decision 2026-09-15: re-derived for a MULTI-AGENT pool. The width is
    // read from what is observably running at the time of the answer, never hard-coded —
    // see `observedPoolWidth` for why that distinction is the change's whole subject.
    const poolWidth = observedPoolWidth(builds, now);
    const idleMinutes = queueIdleMinutes(queueMs, builds, now, runningIds.length, poolWidth);
    const gate = Number.isFinite(idleMinutes) ? idleMinutes : minutes;
    if (gate >= STALL_MINUTES) {
      stalled = {
        id: oldest.id, minutes, idleMinutes, queueTime: oldest.queueTime, runningNow: runningIds.slice(),
        // Carried so the reader can see the BASIS of the claim rather than trusting it: a
        // stall asserted while 4 of 4 agents are busy would be an old defect returning.
        observedPoolWidth: poolWidth,
      };
    }
  }

  // did the newest COMPLETED run actually execute anything? A build can complete as
  // `failed` having produced no timeline records at all — observed on 2224, which died before
  // the pipeline YAML was ever evaluated: its build number is Azure's DEFAULT format rather
  // than the one the YAML sets, and `build-errors` returns zero records for it, so it is not
  // diagnosable from this tool at all. That is precisely why the VERDICT has to say it.
  //
  // `stages: []` with `unknown: false` is that state. `unknown: true` means the timeline could
  // not be READ, which is deliberately NOT the same claim and must stay null here.
  let emptyRun = null;
  let redBuild = null;
  if (newestCompleted) {
    const st = await buildEffectiveState(newestCompleted.id);
    if (!st.unknown && st.stages.length === 0) {
      emptyRun = { id: newestCompleted.id, result: newestCompleted.result };
    }
    // the newest COMPLETED run genuinely failed — the fact the verdict could not carry.
    // ⚠ Only `failed`. A `canceled` build is NOT red: cancelling a parked build is how this repo
    // clears a held queue, so reporting that as a failure would fire on correct work.
    // ⚠ And NOT when it is the `emptyRun` — that branch already explains a build reporting
    // `failed` while having executed nothing, and says in terms that it is NOT a code
    // regression. Prefixing RED there would contradict the sentence immediately after it.
    if (newestCompleted.result === 'failed' && !emptyRun) {
      redBuild = { id: newestCompleted.id, commit: (newestCompleted.sourceVersion || '').slice(0, 8) };
    }
  }

  const newestRunCommit = builds.length && builds[0].sourceVersion ? builds[0].sourceVersion : null;
  let unvalidated = null;
  let unvalidatedAll = null;
  let gitNote;
  if (!newestRunCommit) {
    gitNote = 'no runs found for this branch';
  } else {
    try {
      // same PATH dependency as dupe-check's branch scan. Fixed at BOTH
      // sites — a fix applied to only the surface that bit is how the next one hides.
      const range = `${newestRunCommit}..origin/${ref}`;
      const outStr = git(['rev-list', '--count', range]).trim();
      // `Number('')` is 0, not NaN — so a git call that exits cleanly but
      // prints NOTHING used to land here as a confident zero and read as
      // "healthy", which is precisely the falsely reassuring 0 the catch below
      // exists to avoid. Parse, then require the result to be a real count.
      const n = Number(outStr);
      if (outStr === '' || !Number.isFinite(n)) {
        gitNote = `git rev-list returned no usable count (${JSON.stringify(outStr)}) — count unknown, NOT zero`;
      } else {
        unvalidatedAll = n;
        // count only commits that could TRIGGER a build. The raw count above treats
        // every commit as unvalidated, but `azure-pipelines.yml`'s own `trigger.paths` says
        // otherwise: it includes src/**, mockup/**, azure-pipelines.yml and templates/**, and
        // EXCLUDES memento/**, scripts/** and *.md. A memento-and-scripts commit was never
        // going to produce a run, so counting it as "had no run" inflates the number the
        // STARVED verdict is read from — and this repo pushes a great many of them.
        //
        // ⚠ AN APPROXIMATION, AND SAID SO RATHER THAN IMPLIED. This applies the INCLUDE list
        // as a git pathspec and does not model the exclude patterns, because AzDO's own
        // matcher for `*.md` inside an included directory is not something I can verify
        // without a watched build. The error therefore runs in the SAFE direction: a commit
        // touching only `mockup/PAGES.md` may be counted here while AzDO would skip it, so
        // this can OVER-report and never under-report. Over-reporting warns; under-reporting
        // would be the false calm this file spent three defects removing.
        // ⚠ DERIVED FROM THE YAML, NEVER COPIED. This was a hardcoded
        // `['src', 'mockup', 'azure-pipelines.yml', 'templates']`, and a later change then added a
        // FIFTH entry to the real trigger — `scripts/whats-new.skip.json`, because a web
        // test reads it — updating the pipeline and `detect-changes.yml` and leaving this
        // copy behind. The paragraph above promises this can "OVER-report and never
        // under-report"; with the stale list it did the opposite. Measured on the range
        // live: 9 against a real 11, so the STARVED verdict was reading a number two too
        // low, which is the false calm that paragraph says three defects were spent
        // removing. Same remedy as `coverage:gate`'s floors — read it out of the
        // file it predicts, so the two cannot disagree again.
        const trigger = readTriggerIncludePaths();
        const TRIGGER_PATHS = trigger.paths;
        // FAIL TO THE RAW COUNT, never to a hardcoded list. A silent fallback to a copy
        // would rebuild exactly the drift this derivation removes, and would do it
        // invisibly. The raw count OVER-reports, which is the safe direction here.
        const trigStr = TRIGGER_PATHS.length
          ? git(['rev-list', '--count', range, '--', ...TRIGGER_PATHS]).trim()
          : '';
        const t = Number(trigStr);
        if (trigStr === '' || !Number.isFinite(t)) {
          // Fall back to the raw count rather than to zero, and say why: an unreadable
          // pathspec count must not silently become "nothing is waiting".
          unvalidated = n;
          // ⚠ The PARSE reason wins over the generic one. Both are true when the include
          // list could not be read — the pathspec is empty, so the count is empty too —
          // and the generic sentence would overwrite the only message that names WHY.
          // Caught by provoking the failure rather than by reading the code: the first
          // version set the specific note above this block and the line below silently
          // replaced it.
          gitNote = trigger.none
            ? `trigger: none: no run on push, so every commit since the newest run waits for the next scheduled release run${trigger.releases.length ? ` (${trigger.releases.join(', ')} UTC)` : ''}; that is expected, not starvation`
            : TRIGGER_PATHS.length
            ? 'could not count trigger-path commits; falling back to the RAW count, which over-reports'
            : `could not read trigger paths from azure-pipelines.yml (${trigger.why}); falling back to the RAW count, which over-reports`;
        } else {
          unvalidated = t;
        }
      }
    } catch {
      // Say so rather than reporting 0, which would read as "all validated".
      gitNote = 'git unavailable or commit not in local history — count unknown, NOT zero';
    }
  }

  out({
    branch: ref,
    newestRunCommit: newestRunCommit ? newestRunCommit.slice(0, 8) : null,
    newestCompleted: newestCompleted
      ? { id: newestCompleted.id, result: newestCompleted.result, commit: (newestCompleted.sourceVersion || '').slice(0, 8) }
      : null,
    inFlight: inFlight.map((b) => b.id),
    blockedByApproval: blocking,
    // in evidence, so the verdict can be checked rather than believed. `inFlight`
    // above counts a build nobody has started, which is exactly how a stalled queue read
    // as healthy — and this tool's own build-status calls the same build `effective:
    // "running"` with a note saying "executing: CI - Build and Test".
    queuedNotStarted: stalled,
    // in evidence for the verdict's reason — a reader must be able to check the verdict's
    // premise against a field rather than take the sentence on trust. Null covers BOTH "the
    // run executed stages" and "its timeline could not be read", and the latter is why the
    // verdict stays silent rather than alarming.
    newestRunExecutedNothing: emptyRun,
    commitsWithNoRun: unvalidated,
    // both numbers, because the verdict is read from the first and a reader comparing
    // them against `git log` would otherwise think one of us is wrong. The gap is commits that
    // touch only paths `trigger.paths` excludes — memento, scripts, docs — which were never
    // going to produce a run.
    commitsWithNoRunAllPaths: unvalidatedAll,
    ...(gitNote ? { note: gitNote } : {}),
    // STARVED is a claim about CONSEQUENCE, so it needs the consequence in
    // evidence — not just the parked build. The old form short-circuited on
    // `blocking` alone and appended the count only when non-zero, so it could
    // print STARVED directly beneath `commitsWithNoRun: 0`, a verdict
    // contradicting the field above it. And "no new run can start" was asserted
    // from the parked build alone; observation falsifies the absolute — on
    // 2026-09-10 build 2167 started while 2166 sat parked, and 2167/2168 were
    // both in flight at once. A parked run CAN hold the queue (1408/1411 on
    // 2026-07-19, which is why this command exists) but does not always, so the
    // starvation is read from the commit count, with the parked build as its
    // cause rather than as its proof. Same class as the pending-jobs defect in this same file.
    // `runningIds` is reported as well as used, so a reader can check the verdict's
    // premise against the field rather than taking the sentence on trust.
    runningBuilds: runningIds,
    verdict: ciHealthVerdict(blocking, unvalidated, gitNote, stalled, runningIds, emptyRun, redBuild),
  });
}

/**
 * per-record durations for a run, so CI-speed work can be MEASURED.
 *
 * The whole CI-speed initiative (per-package detection, jest cache,
 * job topology) is justified by wall-clock, and none of it was readable
 * from a run: `build-status` reports results without durations and `build-log`
 * returns raw text. Speed claims kept having to be argued from local benchmarks.
 *
 * Two states are reported explicitly rather than collapsed to a number, because
 * each is a signal in its own right:
 *   • still running  → no finishTime yet; reporting 0s would read as instant
 *   • skipped        → no duration at all, and for per-package detection a SKIPPED BuildAPI on a
 *                      web-only push is precisely the proof that per-package
 *                      detection works. Silently showing 0s would hide it.
 *
 * @param filter optional name substring, for comparing one step across runs.
 */
/**
 * resolve every timeline record to the STAGE that owns it.
 *
 * WHY: `build-timings` sorts globally by duration and printed no parent, so a
 * `nameFilter` returns Tasks from every stage in one flat list that READS as if it
 * were grouped. That is not hypothetical — it made me attribute
 * `Smoke test — verify API deployed + health check (Production)` to the required
 * SmokeGate stage and publish the claim on a work item, when the task belongs to
 * `deploy-api.yml` running inside the Production deploy. The tell was there in the
 * timestamp and I did not look. CLAUDE.md's own rule is that a raw hit list is a
 * candidate list and never a finding list; this makes the list carry its own grouping
 * so the mistake is not available.
 *
 * PURE over the records array, so it is fixtured by `--self-test-summaries`.
 * A Stage resolves to ITSELF, which keeps `stage` populated on every row rather than
 * leaving a hole exactly where the grouping is most obvious.
 * An orphan (a `parentId` naming no record) resolves to `null` and is reported as such
 * rather than guessed — a wrong parent is worse than an absent one, since the whole
 * point is to stop a row implying a stage it does not belong to.
 */
function stageOwnerNames(records) {
  const byId = new Map();
  for (const r of records || []) if (r && r.id) byId.set(r.id, r);
  const memo = new Map();
  const resolve = (rec, seen) => {
    if (!rec) return null;
    if (rec.type === 'Stage') return rec.name || rec.identifier || null;
    if (memo.has(rec.id)) return memo.get(rec.id);
    // Cycle guard. A malformed timeline that points a parent chain at itself must
    // return "unknown", never recurse forever inside a diagnostic command.
    if (seen.has(rec.id)) return null;
    seen.add(rec.id);
    const parent = rec.parentId ? byId.get(rec.parentId) : null;
    const name = parent ? resolve(parent, seen) : null;
    memo.set(rec.id, name);
    return name;
  };
  const owners = new Map();
  for (const r of records || []) if (r && r.id) owners.set(r.id, resolve(r, new Set()));
  return owners;
}

/**
 * the WALL CLOCK covered by a set of stages, merging overlaps.
 *
 * `stageTotalSeconds` SUMS stage durations, and this pipeline runs stages
 * CONCURRENTLY by design — MockupSequence alongside `CI`, `PublishCoverage`
 * alongside `CoverageGate`. So the sum counts the same wall clock twice and
 * CLAUDE.md's park arithmetic (elapsed minus stage time) goes NEGATIVE on
 * a healthy build: measured on 2395, elapsed 57.2 against a sum of 61.6, i.e.
 * −4.4. About 7.8 minutes double-counted.
 *
 * Merging the intervals answers the question the park actually asks — how much
 * wall clock did stages COVER — so `elapsed - stageUnionSeconds` is exact rather
 * than good to roughly ±8 minutes.
 *
 * PURE over `[start, finish]` millisecond pairs, so it is fixtured by
 * `--self-test-summaries`. A zero-length or reversed interval contributes
 * nothing rather than a negative.
 */
function unionSeconds(intervals) {
  const valid = (intervals || [])
    .filter((iv) => Array.isArray(iv) && Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] > iv[0])
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = null;
  let curEnd = null;
  for (const [s, e] of valid) {
    if (curEnd === null) { curStart = s; curEnd = e; continue; }
    if (s <= curEnd) { if (e > curEnd) curEnd = e; continue; }
    total += curEnd - curStart;
    curStart = s;
    curEnd = e;
  }
  if (curEnd !== null) total += curEnd - curStart;
  return Math.round(total / 1000);
}

/**
 * how long has a PARKED build actually been waiting on its approval?
 *
 * ⚠ THE DEFECT THIS CLOSES. `ci-health`'s STARVED verdict named a parked build as the
 * likely cause of unvalidated commits whenever `blockedByApproval` was non-null, with no
 * duration anywhere in the answer. Measured live 2026-09-21: it blamed a park of **1.9
 * minutes** for six commits going unvalidated over the previous hour. A two-minute park
 * cannot cause that; the cause was ordinary — ~62 minutes of stage work plus trigger
 * batching. CLAUDE.md sends readers to this verdict specifically to decide whether to
 * REPORT a long park (cancelling was retired), so a verdict that cannot tell two
 * minutes from two hours is answering a question it never measured.
 *
 * ⚠ AND THE FIELD BESIDE IT INVITED THE WRONG DERIVATION. `blockedByApproval` carries
 * `queueTime`, so a reader deriving a duration subtracts THAT from now and gets the whole
 * run — 63 minutes against a real 1.9, because it counts every minute the build was
 * legitimately executing. This is an earlier defect's shape one field over: that fix stopped the
 * queued-build verdict claiming a dead queue from raw QUEUE AGE for the same reason.
 *
 * THE ARITHMETIC: elapsed since the build STARTED, minus the wall clock its stages
 * COVERED (a union — the SUM double-counts this pipeline's concurrent stages and
 * hides up to ~8 minutes of park).
 *
 * ⚠ PARKED BUILDS ONLY, and the precondition is what makes it exact. `unionSeconds` drops
 * a stage with no finish time, so on a build with something executing the covered time is
 * short and the park correspondingly long. Parked means no Stage is executing
 * (`classifyTimeline`), so on the only builds this is derived for there is no such stage.
 *
 * ⚠ IT ANSWERS "SO FAR", NOT "IN TOTAL", and the caller's field name says so. A park on an
 * in-flight build is a moving target: two readings of build 2395 an hour apart gave −4.4
 * and +1.9 from an IDENTICAL stage sum, because elapsed keeps growing while the stages
 * have stopped.
 *
 * ⚠ `Date.parse` on an ISO-8601 `Z` string is UTC in JavaScript. The equivalent PowerShell
 * cast is NOT — `[datetime]"…Z"` yields a LOCAL DateTime and silently subtracts
 * the offset, which is why this arithmetic belongs in code with fixtures rather than in a
 * shell one-liner in a rule file.
 *
 * PURE, so it is fixtured by `--self-test-summaries`.
 *
 * @returns seconds, or null when an input cannot support an answer — never 0, which would
 *          read as "measured, and it is not parked".
 */
function approvalParkSeconds(startTimeIso, nowMs, stageWallSeconds) {
  const start = Date.parse(startTimeIso || '');
  if (!Number.isFinite(start)) return null;
  if (!Number.isFinite(nowMs) || nowMs < start) return null;
  // A null/absent union is UNKNOWN (an unreadable timeline), not zero — see the
  // `stageWallSeconds: null` comment in `buildEffectiveState` for why the distinction
  // is load-bearing rather than tidy.
  if (!Number.isFinite(stageWallSeconds) || stageWallSeconds < 0) return null;
  return Math.round((nowMs - start) / 1000) - Math.round(stageWallSeconds);
}

/**
 * how long a build has been running, or ran. Minutes, from the timestamps
 * the build list stopped discarding.
 *
 * ⚠ THIS EXISTS BECAUSE THE RAW FIELD INVITES A LOCAL-TIME READING. `builds` prints
 * `startTime` as an ISO **UTC** string, and the natural move is to compare it against
 * the wall clock in front of you. Under BST that is an hour out; measured, a build
 * running 49.7 minutes read as "nearly two hours" and was almost reported as a park.
 * The same session had documented the PowerShell form of this trap two items
 * earlier and still made it — twice. A warning did not work; a field does.
 *
 * `Date.parse` on an ISO `Z` string is absolute, which is the whole point: no part of
 * this arithmetic can pick up the reader's timezone.
 *
 * Completed build → `finishTime - startTime`, its real duration. In flight → measured
 * to now, so it GROWS while you read it, exactly like `parkMinutesSoFar`.
 * A queued build has no `startTime` and returns null — **not zero**: "has not started"
 * and "started just now" are opposite answers and the caller must be able to tell them
 * apart (the `stageWallSeconds: null` distinction, one field over).
 */
function buildElapsedMinutes(startTimeIso, finishTimeIso) {
  const start = Date.parse(startTimeIso || '');
  if (!Number.isFinite(start)) return null;
  const finish = Date.parse(finishTimeIso || '');
  const end = Number.isFinite(finish) ? finish : Date.now();
  if (end < start) return null;
  return Math.round((end - start) / 60000);
}

/**
 * minutes a build spent QUEUED: `startTime` minus `queueTime`.
 *
 * The fourth link in a chain this file documents in its own comments. One change added
 * `queueTime` and `startTime` to the LIST and wrote that the difference "IS the agent
 * wait"; the next added `elapsedMinutes` to the LIST; a third propagated `elapsedMinutes` to
 * the SINGULAR, noting that one "is the one CLAUDE.md's park procedure actually names,
 * so the fix skipped its own documented use case" -- and propagated `queueTime` nowhere.
 * That sentence was true again, one field over.
 *
 * ⚠ WHY THE ARITHMETIC AND NOT JUST THE FIELD. Both operands are ISO **UTC**. CLAUDE.md
 * records a reader casting one with PowerShell's `[datetime]` -- which returns a LOCAL
 * DateTime -- and computing an elapsed of MINUS 23.8 minutes on build 2395. That is
 * exactly why `elapsedMinutes` exists; leaving the sibling subtraction to the reader
 * leaves the same trap open.
 *
 * ⚠ A BUILD STILL WAITING MEASURES TO **NOW**, deliberately, and this is the load-bearing
 * choice. Returning null until an agent picks the build up would hide starvation during
 * the only window in which anything can be done about it -- the build that is starving
 * right now is the one you most need to see. It mirrors `buildElapsedMinutes`, which
 * measures an in-flight build to now rather than calling it zero, and `parkMinutesSoFar`
 *, whose name says the same thing. So the number GROWS while you read it, and two
 * readings of a queued build legitimately differ.
 *
 * Null -- never 0 and never NaN -- for a missing or unparseable `queueTime`, and for a
 * start BEFORE the queue (clock skew). A 0 there would read as "no wait", which is the
 * false-clean direction on the very signal this exists to surface.
 */
function buildAgentWaitMinutes(queueTimeIso, startTimeIso) {
  const queued = Date.parse(queueTimeIso || '');
  if (!Number.isFinite(queued)) return null;
  const started = Date.parse(startTimeIso || '');
  const end = Number.isFinite(started) ? started : Date.now();
  if (end < queued) return null;
  return Math.round((end - queued) / 60000);
}

/**
 * above this many minutes, a park is long enough to be blamed for a backlog.
 *
 * A SEPARATE constant from `STALL_MINUTES`, deliberately, though both are 15 today: that
 * one answers "has an agent failed to pick this up", this one "is the approval or the
 * build's own run time holding the queue". Collapsing them would tie two unrelated
 * judgements together the next time either moves.
 *
 * The basis: a build here does ~60 minutes of stage work, and under `trigger: batch` every
 * commit pushed during that hour gets no run whatever the approval does. A park shorter
 * than a quarter of that is not what is holding anything. The signature CLAUDE.md actually
 * asks readers to report is ~115 minutes, an order of magnitude above this, so the
 * threshold is not near the decision it guards.
 */
const PARK_CAUSE_MINUTES = 15;

async function cmdBuildTimings(id, filter) {
  if (!id) err('Usage: build-timings <buildId> [nameFilter]');
  const tl = await get(`/${PROJECT}/_apis/build/builds/${id}/timeline?api-version=7.1`);
  const records = tl.records || [];
  const needle = (filter || '').toLowerCase();
  // Resolved over ALL records, never the filtered subset: a Task's ancestors are
  // Phase -> Job -> Stage and a name filter almost never matches those, so resolving
  // after filtering would answer null for exactly the rows that need an answer.
  const owners = stageOwnerNames(records);

  const rows = records
    .filter((r) => !needle || String(r.name || '').toLowerCase().includes(needle))
    .map((r) => {
      const start = r.startTime ? new Date(r.startTime).getTime() : null;
      const finish = r.finishTime ? new Date(r.finishTime).getTime() : null;
      let seconds = null;
      let state;
      if (r.result === 'skipped') state = 'skipped';
      else if (start && finish) { seconds = Math.round((finish - start) / 1000); state = r.result || r.state; }
      else if (start && !finish) state = 'running';
      else state = r.state || 'pending';
      return {
        name: r.name,
        type: r.type,
        stage: owners.get(r.id) ?? null, // which stage this row belongs to
        state,
        seconds,
        duration: seconds === null ? state : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`,
        // when it ran and on which agent, so time a job spent WAITING for an agent (the gap
        // between one job's finish and the next one's start on the same agent) can be read rather
        // than guessed. ISO UTC, as AzDO gives them; null when the record has not started.
        startTime: r.startTime || null,
        finishTime: r.finishTime || null,
        agent: r.workerName || null,
      };
    })
    // Longest first so the expensive steps surface immediately; records with no
    // duration (skipped/running) sort last rather than pretending to be fastest.
    .sort((a, b) => (b.seconds ?? -1) - (a.seconds ?? -1));

  const measured = rows.filter((r) => r.seconds !== null);
  // `measuredTotalSeconds` sums EVERY record type, and the timeline nests
  // Stage > Phase > Job > Task, so it counts the same wall-clock three or four times
  // over. Measured on build 2389: it reports 14368s (239 min) for a build whose real
  // elapsed was 189.6 min and whose stages total 77.7. It is kept because callers may
  // read it, but the number people actually want is the stage-only sum — that is what
  // CLAUDE.md's parked-build arithmetic (elapsed minus stage time) needs, and
  // it currently tells you to compute it by hand.
  const stageTotalSeconds = rows
    .filter((r) => r.type === 'Stage' && r.seconds !== null)
    .reduce((t, r) => t + r.seconds, 0);
  /*
   * the park arithmetic wants WALL CLOCK COVERED, not stage time SPENT,
   * because stages overlap here by design. `stageTotalSeconds` double-counts that
   * overlap and reads NEGATIVE on a healthy build; this does not.
   *
   * ⚠ Computed over ALL records, never `rows`, for the same reason `owners` is
   * (see the note above it): a `nameFilter` almost never matches a Stage row, so
   * filtering first would report a union of nearly zero for exactly the build
   * somebody is inspecting.
   *
   * ⚠ Known limit, stated rather than silently changed: `stageTotalSeconds` above
   * IS computed from the filtered rows, as it always has been. That is latent
   * rather than live — nobody passes a filter while measuring a park — and
   * changing a field three rule files quote is a separate decision.
   */
  const stageUnionSeconds = unionSeconds(
    records
      .filter((r) => r && r.type === 'Stage' && r.startTime && r.finishTime)
      .map((r) => [new Date(r.startTime).getTime(), new Date(r.finishTime).getTime()]),
  );
  out({
    buildId: Number(id),
    records: rows.length,
    measuredTotalSeconds: measured.reduce((t, r) => t + r.seconds, 0),
    stageTotalSeconds,
    stageUnionSeconds,
    skipped: rows.filter((r) => r.state === 'skipped').map((r) => r.name),
    timings: rows,
  });
}

async function cmdBuildErrors(id) {
  if (!id) err('Usage: build-errors <buildId>');
  // the build resource as well as the timeline. This is the command a reader reaches
  // for when a build is red, and for the whole class that fails BEFORE an agent is involved
  // it was answering an empty list — the reason lives on the build, not in the timeline.
  const b = await get(`/${PROJECT}/_apis/build/builds/${id}?api-version=7.1`);
  const tl = await get(`/${PROJECT}/_apis/build/builds/${id}/timeline?api-version=7.1`);
  // two keys, because one of them used to assert "failed" about records that had
  // SUCCEEDED. `otherRecordsWithIssues` is printed even when empty — an absent key is
  // ambiguous between "none" and "this build of ado.js does not report them".
  const { failedRecords, otherRecordsWithIssues } = classifyBuildErrorRecords(tl.records);
  const validation = buildValidation(b);
  const note = emptyTimelineNote((tl.records || []).length, validation)
    || noFailedButIssuesNote(failedRecords, otherRecordsWithIssues);
  out({
    buildId: Number(id),
    failedRecords,
    otherRecordsWithIssues,
    ...(validation ? { validationResults: validation } : {}),
    ...(note ? { note } : {}),
  });
}

/**
 * `build-errors` only surfaces logId for a FAILED record — there was no way to read
 * a SUCCEEDED step's own log, which is exactly the gap the "green is not evidence
 * unless it could fail" rule warns about: a step reporting `succeeded` in a handful
 * of seconds can still have no-opped rather than done the real work. Finds every
 * timeline record whose name contains `namePattern` (case-insensitive) regardless of
 * result, and prints each one's raw log text in one call — the direct way to check
 * what a passing step actually printed, not just that it exited 0.
 */
/**
 * the verdict of the newest main build's "Coverage quality gate" step, as JSON.
 *
 * Walks recent COMPLETED non-PR main builds newest first and returns the first one whose gate step
 * actually ran (succeeded or failed) — a build that failed earlier, or skipped the stage, has no
 * verdict to read. `passed` is the step's OWN closing line (scripts/lib/coverage-gate.cjs), never a
 * number compared here. `found: false` means nothing was readable in the window; the caller (the
 * memento coverage hook) must treat that as "not checked", never as a pass.
 */
/**
 * the pool's agents — online or offline, enabled, machine, the job each runs now and the last one
 * it finished. Read-only, org-level (agent pools are not project resources). The summary is the PURE
 * scripts/lib/pool-agents.cjs. A 401/403 means the PAT lacks the Agent Pools (read) scope; that is said
 * plainly rather than reported as an empty pool, which would read as "no agents".
 */
async function cmdAgents(poolName) {
  const { summarise, withEnvironments } = require('./lib/pool-agents.cjs');
  const name = poolName || 'Default';
  let pools;
  try {
    pools = await get(`/_apis/distributedtask/pools?poolName=${encodeURIComponent(name)}&api-version=7.1`);
  } catch (e) {
    if (e && (e.status === 401 || e.status === 403)) {
      throw new Error(`cannot read agent pools (HTTP ${e.status}) — the PAT needs the Agent Pools (Read) scope`);
    }
    throw e;
  }
  const pool = (pools.value || [])[0];
  if (!pool) throw new Error(`no agent pool named "${name}"`);
  const agentsOf = async (poolId) => (await get(`/_apis/distributedtask/pools/${poolId}/agents?api-version=7.1` +
    '&includeCapabilities=true&includeAssignedRequest=true&includeLastCompletedRequest=true')).value;
  const now = Date.now();
  const build = summarise(await agentsOf(pool.id), now);

  // every deploy job (Dev, Production, the smoke gate, the mockup deploy) runs on a deployment
  // ENVIRONMENT's VM resource, a separate agent the build pool never lists. Each environment is backed by
  // a deployment pool named "environment-<environmentId>-<guid>", whose agents read like any pool's.
  const envs = (await get(`/${PROJECT}/_apis/distributedtask/environments?api-version=7.1`)).value || [];
  const dpools = (await get('/_apis/distributedtask/pools?poolType=deployment&api-version=7.1')).value || [];
  const environments = [];
  for (const env of envs.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    const dp = dpools.find((p) => String(p.name).startsWith(`environment-${env.id}-`));
    if (!dp) continue; // an environment with no VM resource (none today) has nothing to wait for
    const s = summarise(await agentsOf(dp.id), now);
    if (s.agents.length) environments.push({ environment: env.name, ...s });
  }
  out({ pool: pool.name, poolId: pool.id, ...build, verdict: withEnvironments(build.verdict, environments), environments });
}

/**
 * `agent-capabilities [pool=Default] [filter]`: each agent's OS and the tools its capability
 * scan found (system capabilities, user capabilities, and the PATH entries), so a job can be moved
 * to a self-hosted agent knowing what is really there. Values that look like secrets are never
 * printed: only names, paths and versions are kept. Read-only.
 */
async function cmdAgentCapabilities(poolName, filter) {
  const name = poolName || 'Default';
  const pool = ((await get(`/_apis/distributedtask/pools?poolName=${encodeURIComponent(name)}&api-version=7.1`)).value || [])[0];
  if (!pool) throw new Error(`no agent pool named "${name}"`);
  const agents = (await get(`/_apis/distributedtask/pools/${pool.id}/agents?api-version=7.1&includeCapabilities=true`)).value || [];
  const re = filter ? new RegExp(filter, 'i') : null;
  const secretish = /(secret|token|pat|password|key|connectionstring)/i;
  out({
    pool: pool.name,
    agents: agents.map((a) => {
      const sys = a.systemCapabilities || {};
      const user = a.userCapabilities || {};
      const keep = (o) => Object.fromEntries(Object.entries(o)
        .filter(([k]) => !secretish.test(k) && k.toUpperCase() !== 'PATH' && (!re || re.test(k)))
        .sort(([x], [y]) => x.localeCompare(y)));
      const pathVar = Object.entries(sys).find(([k]) => k.toUpperCase() === 'PATH');
      return {
        name: a.name, status: a.status, os: sys['Agent.OS'] || null, osDescription: sys['Agent.OSDescription'] || null,
        machine: sys['Agent.ComputerName'] || null,
        path: pathVar ? String(pathVar[1]).split(';').filter(Boolean) : [],
        system: keep(sys), user: keep(user),
      };
    }),
  });
}

/**
 * Owner decision 2026-10-06, measure first: what was running on the build VM when it ran out
 * of memory. Reads the last N main builds' timelines (any status, so a build still running counts) and
 * hands them to the PURE analysis in scripts/lib/memory-report.cjs: every low-memory warning (task, job,
 * agent, peak percent), every lost agent, and the jobs from any of those builds overlapping each
 * warning on the clock. Read-only. A build with no timeline yet (not started) is skipped and counted.
 */
async function cmdMemoryReport(count) {
  const { analyse } = require('./lib/memory-report.cjs');
  const n = Math.min(Math.max(parseInt(count, 10) || 20, 1), 100);
  const res = await get(`/${PROJECT}/_apis/build/builds?api-version=7.1&$top=${n}` +
    '&queryOrder=queueTimeDescending&branchName=refs/heads/main');
  const builds = [];
  let noTimeline = 0;
  for (const b of res.value || []) {
    let tl = null;
    try { tl = await get(`/${PROJECT}/_apis/build/builds/${b.id}/timeline?api-version=7.1`); } catch { tl = null; }
    if (!tl || !Array.isArray(tl.records) || tl.records.length === 0) { noTimeline += 1; continue; }
    builds.push({ id: b.id, records: tl.records });
  }
  const report = analyse(builds);
  out({
    builds: (res.value || []).map((b) => b.id),
    ...(noTimeline ? { buildsWithoutTimeline: noTimeline } : {}),
    ...report,
  });
}

async function cmdCoverageGate(maxBuilds) {
  const { parseGateLog } = require('./lib/coverage-gate.cjs');
  const n = parseInt(maxBuilds, 10) || 15;
  const res = await get(`/${PROJECT}/_apis/build/builds?api-version=7.1&$top=${n}` +
    '&queryOrder=queueTimeDescending&branchName=refs/heads/main&statusFilter=completed');
  for (const b of res.value || []) {
    if (b.reason === 'pullRequest') continue;
    const tl = await get(`/${PROJECT}/_apis/build/builds/${b.id}/timeline?api-version=7.1`);
    const rec = (tl.records || []).find((r) => r.type === 'Task'
      && /coverage quality gate/i.test(String(r.name || ''))
      && (r.result === 'succeeded' || r.result === 'failed')
      && r.log && r.log.id);
    if (!rec) continue;
    const log = await get(`/${PROJECT}/_apis/build/builds/${b.id}/logs/${rec.log.id}?api-version=7.1`);
    const text = log && typeof log.raw === 'string' ? log.raw
      : log && Array.isArray(log.value) ? log.value.join('\n')
        : typeof log === 'string' ? log : '';
    out({
      found:      true,
      buildId:    b.id,
      commit:     b.sourceVersion ? b.sourceVersion.slice(0, 8) : null,
      finishTime: b.finishTime,
      stepResult: rec.result,
      ...parseGateLog(text),
    });
    return;
  }
  out({ found: false, scannedBuilds: n, note: 'no completed main build in the window ran the Coverage quality gate' });
}

async function cmdBuildStepLog(id, namePattern) {
  if (!id || !namePattern) err('Usage: build-step-log <buildId> <namePattern>');
  const tl = await get(`/${PROJECT}/_apis/build/builds/${id}/timeline?api-version=7.1`);
  const needle = namePattern.toLowerCase();
  const matches = (tl.records || []).filter(r => String(r.name || '').toLowerCase().includes(needle));
  if (matches.length === 0) {
    out({ buildId: Number(id), namePattern, matches: 0, note: 'no timeline record matched — check the exact step name via build-timings' });
    return;
  }
  for (const r of matches) {
    const logId = r.log && r.log.id;
    console.log(`\n===== ${r.name} (${r.type}, result=${r.result || r.state}) =====`);
    if (!logId) { console.log('(no log attached to this record)'); continue; }
    const res = await get(`/${PROJECT}/_apis/build/builds/${id}/logs/${logId}?api-version=7.1`);
    if (res && typeof res.raw === 'string') console.log(res.raw);
    else if (res && Array.isArray(res.value)) console.log(res.value.join('\n'));
    else console.log(typeof res === 'string' ? res : JSON.stringify(res, null, 2));
  }
}

/**
 * Playwright's OWN summary counts, parsed from the E2E task log.
 *
 * WHY THIS EXISTS RATHER THAN READING THE TEST-RESULTS API. `azure-pipelines.yml`'s
 * `$e2eProvedGreen` is `e2eRan AND readable AND totalTests > 0 AND failed == 0` — there is no
 * term for tests that NEVER RAN, and `totalTests` counts them. Playwright's JUnit maps BOTH a
 * deliberate `test.skip(...)` and a test abandoned at `globalTimeout` to `NotExecuted`, so the
 * API physically cannot separate them. The pipeline's own comment block says so and defers the
 * fix to an item that was already DONE, so the deferral pointed at a closed item and nobody could pick
 * it up.
 *
 * Playwright's terminal summary CAN separate them: it prints `N skipped` and `N did not run` as
 * DIFFERENT lines. Confirmed against a real nightly (build 2245): `6 failed`, `38 did not run`,
 * `496 passed (1.0h)`.
 *
 * ⚠ `skipped` IS NORMAL AND MUST NOT COUNT. The suite uses conditional `test.skip` heavily and
 * on purpose. Only `did not run` is the abandonment signal, and conflating the two is precisely
 * what this function exists to stop.
 *
 * ⚠ READS THE LAST OCCURRENCE OF EACH COUNT. Playwright prints the summary at the END; a spec
 * NAME or an error message earlier in the log can contain a digit followed by one of these
 * words, and taking the first match would read a random line instead of the summary.
 *
 * @param logText raw task-log text (timestamp-prefixed lines are fine).
 * @returns counts plus `readable` — false when NO summary line was found at all, which the
 *   caller must treat as "unknown", never as zero. The standing rule: unmeasured is not zero.
 */
function parsePlaywrightSummary(logText) {
  const text = String(logText || '');
  // `did not run` first: the phrase contains no other keyword, so ordering cannot cross-match.
  const last = (re) => {
    const all = [...text.matchAll(re)];
    return all.length ? Number(all[all.length - 1][1]) : null;
  };
  const didNotRun = last(/(\d+)\s+did not run/g);
  const skipped   = last(/(\d+)\s+skipped/g);
  const failed    = last(/(\d+)\s+failed/g);
  const passed    = last(/(\d+)\s+passed/g);
  const flaky     = last(/(\d+)\s+flaky/g);
  const readable  = [didNotRun, skipped, failed, passed, flaky].some((n) => n !== null);
  return {
    readable,
    passed:    passed    ?? 0,
    failed:    failed    ?? 0,
    flaky:     flaky     ?? 0,
    skipped:   skipped   ?? 0,
    didNotRun: didNotRun ?? 0,
    // The whole point of the command, stated as an answer rather than left to the caller:
    // tests were ABANDONED, as distinct from deliberately skipped.
    abandoned: (didNotRun ?? 0) > 0,
  };
}

/**
 * `e2e-summary <buildId>` — Playwright's own counts for a build's E2E step.
 *
 * The pipeline reads `abandoned` to add the missing term to `$e2eProvedGreen`. It must FAIL
 * CLOSED on `readable: false` (do not close the nightly bug), which is the fail-safe direction
 * that block already documents: "A bug left open one night too long is visible and a human can
 * close it in seconds. A bug auto-closed on no evidence is invisible."
 */
async function cmdE2eSummary(id, namePattern) {
  if (!id) err('Usage: e2e-summary <buildId> [stepNamePattern]');
  const needle = String(namePattern || 'Run Playwright E2E tests').toLowerCase();
  const tl = await get(`/${PROJECT}/_apis/build/builds/${id}/timeline?api-version=7.1`);
  const matches = (tl.records || []).filter((r) => String(r.name || '').toLowerCase().includes(needle));
  let text = '';
  for (const r of matches) {
    const logId = r.log && r.log.id;
    if (!logId) continue;
    const res = await get(`/${PROJECT}/_apis/build/builds/${id}/logs/${logId}?api-version=7.1`);
    if (res && typeof res.raw === 'string') text += `\n${res.raw}`;
    else if (res && Array.isArray(res.value)) text += `\n${res.value.join('\n')}`;
  }
  const summary = parsePlaywrightSummary(text);
  out({
    buildId: Number(id),
    step: matches.length ? matches[0].name : null,
    stepsMatched: matches.length,
    ...summary,
    note: summary.readable
      ? (summary.abandoned
        ? `${summary.didNotRun} test(s) DID NOT RUN — abandoned, not skipped. The suite did not finish, so a 0-failure verdict proves nothing about them.`
        : 'every test reached a verdict (skips are deliberate and do not count here)')
      : 'NO Playwright summary line found — treat as UNKNOWN, never as zero. Fail closed.',
  });
}

/** Fetch a timeline record's raw log text (use the logId from `build-errors`). */
async function cmdBuildLog(id, logId) {
  if (!id || !logId) err('Usage: build-log <buildId> <logId>');
  const res = await get(`/${PROJECT}/_apis/build/builds/${id}/logs/${logId}?api-version=7.1`);
  if (res && typeof res.raw === 'string') { console.log(res.raw); return; }
  if (res && Array.isArray(res.value)) { console.log(res.value.join('\n')); return; }
  console.log(typeof res === 'string' ? res : JSON.stringify(res, null, 2));
}

/**
 * what a run actually published.
 *
 * Needed before `build-artifact` because artifact NAMES are pipeline-authored and
 * change (`coverage-web`, the Playwright report, drops per package) — guessing one
 * gets a 404 that reads like the artifact is missing rather than misnamed.
 */
async function cmdBuildArtifacts(id) {
  if (!id) err('Usage: build-artifacts <buildId>');
  const res = await get(`/${PROJECT}/_apis/build/builds/${id}/artifacts?api-version=7.1`);
  const artifacts = (res.value || []).map((a) => {
    const props = (a.resource && a.resource.properties) || {};
    const size  = Number(props.artifactsize || 0);
    return {
      name:         a.name,
      type:         (a.resource && a.resource.type) || null,
      sizeBytes:    size || null,
      sizeMb:       size ? Math.round((size / 1048576) * 10) / 10 : null,
      downloadable: Boolean(a.resource && a.resource.downloadUrl),
    };
  });
  out({ buildId: Number(id), count: artifacts.length, artifacts });
}

/**
 * download ONE artifact as a zip. See {@link downloadToFile} for why this
 * cannot go through `request()` and why the PAT is dropped on a cross-host hop.
 *
 * Defaults into the gitignored `.output/` per the generated-output rule, so a
 * multi-hundred-megabyte report cannot land in the repo root by accident.
 */
async function cmdBuildArtifact(id, ...rest) {
  const args = rest.filter((a) => a !== undefined && a !== null && String(a) !== '');
  const name = args.find((a) => !String(a).startsWith('--'));
  if (!id || !name) err('Usage: build-artifact <buildId> <artifactName> [outDir] [--max-mb=N]');

  const positional = args.filter((a) => !String(a).startsWith('--'));
  const dir    = positional[1] || path.join(PROJECT_ROOT, '.output');
  const mbFlag = args.find((a) => String(a).startsWith('--max-mb='));
  const maxMb  = mbFlag ? Number(String(mbFlag).split('=')[1]) : 500;
  if (!Number.isFinite(maxMb) || maxMb <= 0) err('--max-mb must be a positive number');

  const res  = await get(`/${PROJECT}/_apis/build/builds/${id}/artifacts?api-version=7.1`);
  const list = res.value || [];
  const hit  = list.find((a) => String(a.name).toLowerCase() === String(name).toLowerCase());
  // Name the alternatives: a typo and a genuinely absent artifact look identical otherwise.
  if (!hit) err(`No artifact named "${name}" on build ${id}. Published: ${list.map((a) => a.name).join(', ') || '(none)'}`);

  const dl = hit.resource && hit.resource.downloadUrl;
  if (!dl) err(`Artifact "${hit.name}" reports no downloadUrl (type ${(hit.resource && hit.resource.type) || 'unknown'}).`);

  const safe = String(hit.name).replace(/[^A-Za-z0-9._-]+/g, '-');
  const dest = path.resolve(dir, `${id}-${safe}.zip`);
  const r    = await downloadToFile(dl, dest, { maxBytes: Math.round(maxMb * 1048576) });
  out({
    buildId:  Number(id),
    artifact: hit.name,
    path:     r.path,
    bytes:    r.bytes,
    mb:       Math.round((r.bytes / 1048576) * 10) / 10,
    next:     'Unzip it locally; Playwright traces open with: npx playwright show-trace <trace.zip>',
  });
}

// ---------------------------------------------------------------------------
// 7. Output helpers
// ---------------------------------------------------------------------------
function out(data)  { console.log(JSON.stringify(data, null, 2)); }
function err(msg)   { console.error(JSON.stringify({ error: msg })); process.exit(1); }

// ---------------------------------------------------------------------------
// 8. Dispatch
// ---------------------------------------------------------------------------
async function main() {
  const [,, cmd, ...rest] = process.argv;

  // Help is available without a PAT
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      '',
      '  ado.js — PAT-based Azure DevOps CLI',
      '  ================================================',
      '  ⚠️  THE ONLY PERMITTED AzDO INTERFACE — for Claude Code and every other',
      '      AI IDE/agent. mcp_ado_* tools are STRICTLY FORBIDDEN, and there is',
      '      NO FALLBACK: if this script fails, stop and tell the user why.',
      '',
      '  Commands:',
      '    me                                        Current identity',
      '    query  [wiql]                             WIQL query (default: active WIs)',
      '    list   [state]                            Active WIs (optional state filter)',
      '    get    <id>                               Get single WI',
      '    create <type> <title> [desc]              Create WI',
      '    update <id> <field> <value>               Update WI field',
      '    untag  <id> <tag>                         Remove one tag (update tags only ever adds one)',
      '    state  <id> <newState>                   Transition state (Done/Closed/Removed also drop keep-open, impl-pending)',
      '    assign <id> <assignee|me|none>           Assign WI (`me` = the PAT identity, `none` clears it)',
      '    comment <id> <text>                      Add comment',
    '    comments <id> [limit=50]                 READ the comment thread, oldest-first',
      '    build-testfailures <buildId>              PUBLISHED results only — Playwright smoke/E2E. jest+vitest are NOT published, so a red unit suite reports 0: use build-step-log. Breakdown: failed + abandoned + full map + NAMES when failed>0',
    '    nightly-alert <buildId> [stage]           Nightly FAILED: comment on the one open `nightly-red` bug, or create+tag it at Priority 1',
    '    pipeline-alert <buildId> [--dry-run]      Any main run FAILED: comment on the one open `pipeline-red` bug, or create it at Priority 1',
    '    deploy-report <buildId> [--dry-run]       Say on each work item its change reached Dev/Production; close at the Dev deploy (keep-open waits for a "[#id last]" subject)',
    '    keep-open-review [--days N] [--fix]       keep-open items: finished, never shipped a slice, or idle N days (7); --fix untags the finished',
      '    nightly-ok    <buildId>                   Nightly PASSED: comment and close that bug, so the next outage opens a fresh one',
      '    stale  [hours]                            Abandoned leases: working-state items idle >= N hours (default 3)',
      '    claim  <id> [hours]                       Take a lease: sets state+assignee atomically (rev CAS); refuses if held',
      '    heartbeat <id>                            Refresh a lease you hold during long work',
      '    link-commit <id> <sha> <repoId> <projId> Link commit to WI',
      '    attach <id> <file> [comment]              Attach a file (such as a screenshot) to a WI',
      '    parent <childId> <parentId>               Put a WI under its parent; confirmed from the returned relations',
      '    link-pr     <id> <prId> <repoId> <projId> Link PR to WI',
      '    pr-create <src> <tgt> <wiId> <title> [desc]   Create a PR; description gets AB#<wiId> appended',
      '    pr-set-auto-complete <prId> [mergeStrategy]   Auto-merge once policies pass; closes the linked WI',
      '    pr-status <prId>                          PR status/mergeStatus/autoComplete state',
      '    pr-threads <prId>                         READ a PR\'s review comment threads (system threads dropped)',
      '    pr-requeue-checks <prId|all> [--dry-run]  Run a PR\'s build-policy checks again (the policy\'s own build, not a manual run)',
      '    pr-comment <prId> <text> [--active]       Post a note on a PR as a new thread; resolved unless --active (no backticks)',
      '    pr-abandon <prId>                         Abandon a PR that must never merge',
      '    pr-list [status=active]                   List PRs by status; flags `stalled` (active, auto-complete NOT armed)',
      '    dupe-check "<keywords>" [minScore]        RUN BEFORE create: open WIs + active PRs + remote branches',
      '    branch-policy-list [branch=main]              List build-validation policies on a branch',
      '    build-service-can-push [branch=main]          May a pipeline push to the branch? Reads the build service permissions; exit 1 if not',
      '    env-approval-timeout <env> [minutes]          Read, or set and verify, an environment Approval check timeout',
      '    branch-policy-build-create <defId> [branch] [name]  Require a pipeline definition to pass before PR completion',
      '    branch-policy-delete <policyId>                Remove a branch policy',
      '    teams                                     List project teams',
      '    sprint  [team]                            Current sprint',
      '    repos                                     List repositories',
      '    dashboards [team]                         List a team\'s dashboards with their links',
      '    dashboard-widget-types [filter]           The widget catalogue: contribution ids and sizes',
      '    dashboard-repos-stats [team] [--dry-run]  Build or refresh the "Azure Repos activity" dashboard: commits, pushes, kinds of change, branches, PRs, runs on main',
      '    dashboard-cicd-status [team] [--runs N] [--dry-run]  Build or refresh the "CI/CD status" dashboard: environments and versions, runs, stages, coverage, E2E, pipeline bugs, phone app',
      '    dashboard-overview [team] [--dry-run]     Build or refresh the "Overview" dashboard: one view from requirements to deployment (work items, commits, builds, coverage, E2E, environments)',
      '    git-info                                  Project ID + repo IDs (for link-commit)',
      '    builds [top]                              Recent pipeline runs (default 15, newest first)',
      '    builds-queued [branch]                    In-flight builds (notStarted+inProgress), newest first',
      '    pr-queue-prioritize                       Rank in-flight PR builds oldest=highest so a new push never queue-jumps an older PR build',
      '    build  <id>                               Single build/pipeline-run detail',
      '    build-queue [branch] [name=value ...] [--dry-run] [--force "<why>"]  Queue a run; refused while another build runs or waits.',
      '    pipeline-preview [file] [--branch <b>]  COMPILE a local pipeline YAML on AzDO; queues nothing.',
      '    pipeline-vars [name ...]                  The pipeline\'s variable NAMES (secret? set?), never values; checks the names given.',
      '    pipeline-create [file] [name] [--dry-run]  Register a repo YAML as a pipeline definition; leaves an existing one as it is.',
      '    process                                   The project\'s process: its types, the defect type, working and closed states.',
      '    pipeline-report-status [on] [--dry-run]  Read (or switch on) "Report build status", which puts each run on its commit in Repos.',
      '                                              Only an ALLOW-LIST of parameters is settable — runE2E, e2eOnHosted,',
      '                                              publishHtmlReportTab — and each must still be declared',
      '                                              in azure-pipelines.yml.',
      '                                              runDbRefresh is queueable ONLY with confirmSharedDataOverwrite=true',
      '                                              in the same command — it restores Production over Dev, and',
      '                                              that copy is now neither anonymised nor re-seeded.',
      '                                              resetDatabase remains NOT queueable here (it drops every table —',
      '                                              use the web UI). --dry-run prints the payload and queues nothing.',
      '    build-cancel <id> [--force]               Cancel a build — REFUSES if a stage is executing; --force overrides',
      '    fail-fast-cancel <buildId> [stageId]      Pipeline step: cancel a failed main run unless a deploy is executing',
      '    builds-cancel-superseded [branch]         Keep newest in-flight build for branch, cancel all older (push stage-1 rule)',
      '    zombie-reap [branch] [thresholdHours]    Cancel any inProgress build older than thresholdHours (default 4) — age-based only, never touches a healthy build',
      '    build-status <id>                         Effective health — treats a run parked on the Production approval as PASSED',
      '    ci-health [branch]                        Is CI validating anything? Flags a queue starved by a pending approval',
      '    prod-lag [limit]                          When Production last REALLY deployed, and the main commits not in it yet',
      '    build-timings <id> [filter]               Per-job/step durations, longest first; flags skipped + running',
      '    build-errors <id>                         Failed timeline records + issues + logId — plus validationResults when the run failed BEFORE it started',
      '    build-log <id> <logId>                    Raw log text for a timeline record',
    '    build-step-log <id> <namePattern>         Raw log text for EVERY timeline record whose name matches, any result (gap: build-errors only surfaces logId for FAILED records)',
    '    coverage-gate [maxBuilds=15]              JSON verdict of the newest main build whose Coverage quality gate ran (read by the memento coverage hook)',
    '    memory-report [count=20]                  Low-memory warnings and lost agents across recent main builds, with the jobs running at the time (read-only)',
    '    agents [pool=Default]                     The pool\'s agents, and each deployment environment\'s VM agent: online/offline, enabled, machine, the job running now and the last one finished (read-only)',
    '    e2e-summary <id> [stepPattern]            Playwright OWN counts for the E2E step — separates `did not run` (abandoned) from `skipped` (deliberate), which the test-results API cannot',
      '    build-artifacts <id>                      What the run PUBLISHED — names, types, sizes',
      '    build-artifact <id> <name> [outDir] [--max-mb=N]  Download one artifact zip (default .output/, cap 500 MB)',
      '',
      '  Pipeline commands need a PAT with the Build (Read) scope (vso.build).',
      '',
      '  Fields aliases for `update`:',
      '    title | state | assignedto | description | priority | tags | iterpath | areapath',
      '',
      '  State values come from the project process; `process` lists them.',
      '    Basic: "To Do" | "Doing" | "Done"    Scrum: "New" | "Committed" | "Done"    Agile: "New" | "Active" | "Closed"',
      '',
      '  Environment (root .env):',
      '    AZURE_DEVOPS_PAT  — PAT token (required)',
      '    ADO_ORG           — Organization (else ado.config.json "org"; required)',
      '    ADO_PROJECT       — Project     (else ado.config.json "project"; required)',
      '    ADO_PIPELINE      — Pipeline    (else ado.config.json "pipeline"; default: the project)',
      '',
    ].join('\n'));
    return;
  }

  // the deploy-reason self-test is a PURE function over synthetic records —
  // it opens no socket — so it must not be gated on a credential. Gating it would
  // make a CI guard-verification step fail for a reason unrelated to the guard on
  // any agent without a PAT, which is the exact anti-pattern the pipeline's own
  // self-test placement comments warn about. Handled BEFORE assertPAT deliberately.
  if (cmd.toLowerCase() === '--self-test-summaries') { selfTestSummaries(); return; }
  if (cmd.toLowerCase() === '--self-test-attach') { selfTestAttach(); return; } // no PAT needed
  if (cmd.toLowerCase() === '--self-test-parent') { selfTestParent(); return; } // no PAT needed
  if (cmd.toLowerCase() === '--self-test-process') { selfTestProcess(); return; } // no PAT needed

  // All non-help commands require a valid PAT
  assertPAT();

  try {
    switch (cmd.toLowerCase()) {
      case 'me':           await cmdMe();                                      break;
      case 'query':        await cmdQuery(rest.join(' '));                      break;
      case 'list':         await cmdList(rest[0]);                             break;
      case 'get':          await cmdGet(rest[0]);                              break;
      case 'create':       await cmdCreate(rest[0], rest[1], rest.slice(2).join(' ')); break;
      case 'update':       await cmdUpdate(rest[0], rest[1], rest.slice(2).join(' ')); break;
      case 'untag':        await cmdUntag(rest[0], rest.slice(1).join(' ')); break;
      case 'state':        await cmdState(rest[0], rest.slice(1).join(' '));   break;
      case 'assign':       await cmdAssign(rest[0], rest.slice(1).join(' ')); break;
      case 'comment':      await cmdComment(rest[0], rest.slice(1).join(' ')); break;
      case 'comments':     await cmdComments(rest[0], rest[1]); break;
      case 'build-testfailures': await cmdBuildTestFailures(rest[0]); break;
      case 'nightly-alert': await cmdNightlyAlert(rest[0], rest.slice(1).join(' ')); break;
      case 'pipeline-alert': await cmdPipelineAlert(rest[0], rest[1] === '--dry-run'); break;
      case 'deploy-report':  await cmdDeployReport(rest[0], rest[1] === '--dry-run'); break;
      case 'keep-open-review': await cmdKeepOpenReview(rest); break;
      case 'nightly-ok':    await cmdNightlyOk(rest[0]);                        break;
      case 'stale':        await cmdStale(rest[0]);                            break;
      case 'claim':        await cmdClaim(rest[0], rest[1]);                   break;
      case 'heartbeat':    await cmdHeartbeat(rest[0]);                        break;
      case 'link-commit':  await cmdLinkCommit(rest[0], rest[1], rest[2], rest[3]); break;
      case 'attach':       await cmdAttach(rest[0], rest[1], rest.slice(2).join(' ')); break;
      case 'parent':       await cmdParent(rest[0], rest[1]);                  break;
      case 'link-pr':      await cmdLinkPR(rest[0], rest[1], rest[2], rest[3]);     break;
      case 'pr-create':            await cmdPrCreate(rest[0], rest[1], rest[2], rest[3], rest.slice(4).join(' ')); break;
      case 'pr-set-auto-complete':  await cmdPrSetAutoComplete(rest[0], rest[1]);   break;
      case 'pr-status':            await cmdPrStatus(rest[0]);                     break;
      case 'pr-threads':           await cmdPrThreads(rest[0]);                    break;
      case 'pr-requeue-checks':    await cmdPrRequeueChecks(rest);                 break;
      case 'pr-comment':           await cmdPrComment(rest);                       break;
      case 'pr-abandon':           await cmdPrAbandon(rest[0]);                    break;
      case 'pr-list':               await cmdPrList(rest[0]);                      break;
      case 'dupe-check':            await cmdDupeCheck(rest[0], rest[1]);          break;
      case 'branch-policy-list':        await cmdBranchPolicyList(rest[0]);                        break;
      case 'build-service-can-push':    await cmdBuildServiceCanPush(rest[0]);                     break;
      case 'env-approval-timeout':      await cmdEnvApprovalTimeout(rest[0], rest[1]);             break;
      case 'branch-policy-build-create': await cmdBranchPolicyBuildCreate(rest[0], rest[1], rest.slice(2).join(' ')); break;
      case 'branch-policy-delete':       await cmdBranchPolicyDelete(rest[0]);                      break;
      case 'teams':        await cmdTeams();                                   break;
      case 'sprint':       await cmdSprint(rest[0]);                           break;
      case 'repos':        await cmdRepos();                                   break;
      case 'dashboards':   await cmdDashboards(rest[0]);                       break;
      case 'dashboard-widget-types': await cmdDashboardWidgetTypes(rest[0]);   break;
      case 'dashboard-repos-stats': await cmdDashboardReposStats(rest);        break;
      case 'dashboard-cicd-status': await cmdDashboardCicdStatus(rest);       break;
      case 'dashboard-overview':    await cmdDashboardOverview(rest);         break;
      case 'git-info':     await cmdGitInfo();                                 break;
      case 'builds':        await cmdBuilds(rest[0]);                          break;
      case 'builds-queued': await cmdBuildsQueued(rest[0]);                    break;
      case 'pr-queue-prioritize': await cmdPrQueuePrioritize();                 break;
      case 'build':         await cmdBuild(rest[0]);                           break;
      case 'build-queue':   await cmdBuildQueue(rest);                          break;
      case 'pipeline-preview': await cmdPipelinePreview(rest);                  break;
      case 'pipeline-vars':  await cmdPipelineVars(rest);                     break;
      case 'pipeline-create':  await cmdPipelineCreate(rest);                   break;
      case 'pipeline-report-status': await cmdPipelineReportStatus(rest);       break;
      case 'process':        await cmdProcess();                                break;
      case 'agent-capabilities': await cmdAgentCapabilities(rest[0], rest[1]);  break;
      case 'build-cancel':  await cmdBuildCancel(rest[0], rest.includes('--force')); break;
      case 'fail-fast-cancel': await cmdFailFastCancel(rest[0], rest[1]); break;
      case 'builds-cancel-superseded': await cmdBuildsCancelSuperseded(rest[0]); break;
      case 'zombie-reap':   await cmdZombieReap(rest[0], rest[1]);              break;
      case 'build-status':  await cmdBuildStatus(rest[0]);                     break;
      case 'ci-health':     await cmdCiHealth(rest[0]);                        break;
      case 'prod-lag':      await cmdProdLag(rest[0]);                         break;
      case 'build-timings': await cmdBuildTimings(rest[0], rest[1]);            break;
      case 'build-errors':  await cmdBuildErrors(rest[0]);                     break;
      case 'build-log':     await cmdBuildLog(rest[0], rest[1]);              break;
      case 'build-step-log': await cmdBuildStepLog(rest[0], rest[1]);         break;
      case 'coverage-gate':  await cmdCoverageGate(rest[0]);                  break;
      case 'memory-report':  await cmdMemoryReport(rest[0]);                  break;
      case 'agents':         await cmdAgents(rest[0]);                        break;
      case 'e2e-summary':   await cmdE2eSummary(rest[0], rest[1]);           break;
      case 'build-artifacts': await cmdBuildArtifacts(rest[0]);               break;
      case 'build-artifact':  await cmdBuildArtifact(rest[0], ...rest.slice(1)); break;
      default:
        err(`Unknown command: ${cmd}. Run "node scripts/ado.js help" for usage.`);
    }
  } catch (e) {
    if (e && e.status) {
      const msg = e.body?.message || e.body?.value || JSON.stringify(e.body);
      console.error(JSON.stringify({ error: `AzDO API error ${e.status}`, detail: msg }));
    } else {
      console.error(JSON.stringify({ error: describeError(e) }));
    }
    process.exit(1);
  }
}

main();
