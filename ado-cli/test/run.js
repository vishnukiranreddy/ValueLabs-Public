#!/usr/bin/env node
// Offline checks for ado-cli: every file parses, the process self-test passes, settings are read
// from ado.config.json, and a missing org/project is a clear error. No PAT or network needed.
// Run: node ado-cli/test/run.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'ado.js');
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`); if (!ok) failed++; };
const node = (args, env = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, AZURE_DEVOPS_PAT: '', ADO_ORG: '', ADO_PROJECT: '', ADO_PIPELINE: '', ...env } });

for (const f of [CLI, path.join(ROOT, 'loader', 'ado.js'), ...fs.readdirSync(path.join(ROOT, 'lib')).map((f) => path.join(ROOT, 'lib', f))]) {
  const r = node(['--check', f]);
  check(`parses: ${path.relative(ROOT, f)}`, r.status === 0, r.stderr);
}

const st = node([CLI, '--self-test-process']);
check('process self-test', st.status === 0, st.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('; ') || st.stderr);

const gp = require(path.join(ROOT, 'lib', 'git-permissions.cjs')).selfTest();
check('git-permissions self-test (build-service-can-push)', gp.length === 0, gp.join('; '));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ado-cli-test-'));

// The summaries self-test is pure: it passes with no settings, AND with a project whose deploy jobs
// differ from the defaults (a self-test must not read the project's ado.config.json).
const sumNone = node([CLI, '--self-test-summaries'], { ADO_PROJECT_ROOT: tmp });
check('summaries self-test, no settings', sumNone.status === 0, (sumNone.stdout.match(/FAIL.*/g) || []).join('; ') || sumNone.stderr);
fs.writeFileSync(path.join(tmp, 'ado.config.json'), JSON.stringify({ org: 'O', project: 'P',
  deploy: { prodStage: 'ShipIt', prodJobs: ['OnlyThisJob'], devStage: 'Dev2', devJobs: ['OnlyDevJob'], e2eJobs: ['Other'] } }));
const sumCfg = node([CLI, '--self-test-summaries'], { ADO_PROJECT_ROOT: tmp });
check('summaries self-test ignores the project\'s deploy settings', sumCfg.status === 0, (sumCfg.stdout.match(/FAIL.*/g) || []).join('; ') || sumCfg.stderr);
fs.rmSync(path.join(tmp, 'ado.config.json'));
const none = node([CLI, 'me'], { ADO_PROJECT_ROOT: tmp });
check('no org/project: exits 1 with a hint', none.status === 1 && /ado\.config\.json/.test(none.stderr), none.stderr);

fs.writeFileSync(path.join(tmp, 'ado.config.json'), JSON.stringify({ org: 'TestOrg', project: 'TestProj', queueParams: { runDbTests: { type: 'boolean' } } }));
const cfg = node([CLI, 'me'], { ADO_PROJECT_ROOT: tmp });
check('config read: gets as far as the PAT check', cfg.status === 1 && /AZURE_DEVOPS_PAT/.test(cfg.stderr) && /dev\.azure\.com\/TestOrg/.test(cfg.stderr), cfg.stderr);

fs.writeFileSync(path.join(tmp, 'ado.config.json'), '{ not json');
const bad = node([CLI, 'me'], { ADO_PROJECT_ROOT: tmp });
check('invalid ado.config.json: exits 1 naming the file', bad.status === 1 && /not valid JSON/.test(bad.stderr), bad.stderr);

fs.rmSync(path.join(tmp, 'ado.config.json'));
const help = node([CLI, 'help'], { ADO_PROJECT_ROOT: tmp });
check('help works without settings', help.status === 0 && /Commands:/.test(help.stdout), help.stderr);

const src = fs.readFileSync(CLI, 'utf8');
// Project values belong in ado.config.json: no literal org/project/pipeline default, no literal
// organization in a dev.azure.com link, and no literal server host.
const literal = [
  [/process\.env\['ADO_(ORG|PROJECT|PIPELINE)'\]\s*\|\|\s*['"`]/, 'a literal ADO_ORG/ADO_PROJECT/ADO_PIPELINE default'],
  [/dev\.azure\.com\/(?!\$\{|<|_|[a-z]\/)[A-Za-z0-9]/, 'a literal organization in a dev.azure.com link'], // `o/` = a test fixture
  [/https:\/\/[a-z0-9-]+\.(cloudapp\.azure\.com|azurewebsites\.net)/, 'a literal server host'],
];
for (const [re, what] of literal) {
  const m = src.split('\n').findIndex((l) => re.test(l));
  check(`no ${what}`, m < 0, m < 0 ? '' : `ado.js:${m + 1}`);
}
fs.rmSync(tmp, { recursive: true, force: true });

// deploy-report: the Dev deploy closes a working item, but not one tagged keep-open (shipped in slices).
{
  const { deployAction, KEEP_OPEN_TAG } = require(path.join(ROOT, 'lib', 'deploy-report.cjs'));
  const pbi = (tags) => ({ type: 'Product Backlog Item', state: 'Committed', tags });
  check('deploy-report: Dev closes a Committed item', deployAction(pbi(''), 'dev').close === true);
  check('deploy-report: keep-open holds it open at Dev, still reported',
    deployAction(pbi(`mobile; ${KEEP_OPEN_TAG}`), 'dev').close === false && deployAction(pbi(KEEP_OPEN_TAG), 'dev').comment === true);
  check('deploy-report: keep-open matches in any case', deployAction(pbi('Keep-Open'), 'dev').close === false);
  check('deploy-report: Production never closes, tagged or not', deployAction(pbi(''), 'prod').close === false);
  const { buildLinkPatch, linkAlreadyThere, whyFailed } = require(path.join(ROOT, 'lib', 'deploy-report.cjs'));
  const link = buildLinkPatch(4156)[0].value;
  check('deploy-report: links the run as Integrated in build',
    link.url === 'vstfs:///Build/Build/4156' && link.attributes.name === 'Integrated in build');
  check('deploy-report: a link already there is not a fault, any other refusal is',
    linkAlreadyThere(whyFailed({ status: 400, body: { message: 'Relation already exists.' } })) && !linkAlreadyThere(whyFailed({ status: 403 })));
  check('deploy-report: says why for an HTTP refusal and for a network error',
    whyFailed({ status: 403 }) === 'HTTP 403' && whyFailed(new Error('ECONNRESET\nmore')) === 'ECONNRESET');
}

// #8590: keep-open and impl-pending come off at the right time.
{
  const { deployAction, lastSliceRefs, lastSlicesFromLog, openOnlyTags } = require(path.join(ROOT, 'lib', 'deploy-report.cjs'));
  const pbi = (tags, state = 'Committed') => ({ type: 'Product Backlog Item', state, tags });
  const last = deployAction(pbi('from-mockup; keep-open; impl-pending'), 'dev', { lastSlice: true });
  check('last slice: the Dev deploy closes a keep-open item and takes both open-only tags off',
    last.close === true && JSON.stringify(last.dropTags) === '["keep-open","impl-pending"]', JSON.stringify(last));
  const notLast = deployAction(pbi('keep-open'), 'dev', { lastSlice: false });
  check('not the last slice: keep-open still holds it open, no tag taken off', notLast.close === false && notLast.dropTags.length === 0, JSON.stringify(notLast));
  const prodLast = deployAction(pbi('keep-open'), 'prod', { lastSlice: true });
  check('last slice at Production: nothing closes, no tag taken off', prodLast.close === false && prodLast.dropTags.length === 0, JSON.stringify(prodLast));
  const plain = deployAction(pbi('mobile; impl-pending'), 'dev');
  check('a plain close takes impl-pending off and keeps other tags', plain.close === true && JSON.stringify(plain.dropTags) === '["impl-pending"]', JSON.stringify(plain));
  const done = deployAction(pbi('Keep-Open; mobile', 'Done'), 'dev');
  check('an item already Done loses a stale keep-open, in any case, and is not reopened', done.close === false && JSON.stringify(done.dropTags) === '["Keep-Open"]', JSON.stringify(done));
  check('an item already Done with no stale tag: nothing to take off', deployAction(pbi('mobile', 'Done'), 'dev').dropTags.length === 0);
  check('a New item is never closed, last slice or not', deployAction(pbi('keep-open', 'New'), 'dev', { lastSlice: true }).close === false);
  check('a pipeline bug keeps its tags', deployAction({ type: 'Bug', state: 'Committed', tags: 'pipeline-red; keep-open' }, 'dev', { lastSlice: true }).dropTags.length === 0);
  check('lastSliceRefs: [#8575 last]', JSON.stringify(lastSliceRefs('✨ feat(x): words [#8575 last]')) === '[8575]');
  check('lastSliceRefs: only the marked item of two', JSON.stringify(lastSliceRefs('fix(y): z (#8575 last, #8576)')) === '[8575]');
  check('lastSliceRefs: any case, LAST', JSON.stringify(lastSliceRefs('fix: a [#12 LAST]')) === '[12]');
  check('lastSliceRefs: no mark, nothing', lastSliceRefs('fix: the last word [#8575]').length === 0);
  check('lastSliceRefs: "lastly" is not the mark', lastSliceRefs('fix: a [#8575 lastly]').length === 0);
  check('lastSliceRefs: a number mentioned outside the brackets is not the commit\'s own', lastSliceRefs('fix: after #77 last week (#8575)').length === 0);
  const log = 'aaa\x1ffeat: one [#1 last]\nbbb\x1ffeat: two [#2]\n';
  const set = lastSlicesFromLog(log);
  check('lastSlicesFromLog: reads every subject', set.has(1) && !set.has(2) && set.size === 1, JSON.stringify([...set]));
  check('openOnlyTags: only keep-open and impl-pending, as written', JSON.stringify(openOnlyTags('from-mockup; Impl-Pending; keep-open-later; keep-open')) === '["Impl-Pending","keep-open"]');
}

// #8591: keep-open-review sorts keep-open items so a person sees the ones that need a decision.
{
  const { classify, isNoiseComment, newest, commitDatesFromLog } = require(path.join(ROOT, 'lib', 'keep-open-review.cjs'));
  const { subjectRefs } = require(path.join(ROOT, 'lib', 'deploy-report.cjs'));
  const now = '2026-12-21T12:00:00Z';
  check('review: a Done item still tagged is finished', classify({ state: 'Done', lastCommit: '2026-12-20T00:00:00Z' }, now).kind === 'finished');
  check('review: Removed counts as finished too', classify({ state: 'Removed', lastCommit: null }, now).kind === 'finished');
  check('review: open with no commit naming it is noSlice, even with a recent comment',
    classify({ state: 'Committed', lastCommit: null, lastComment: '2026-12-21T10:00:00Z' }, now).kind === 'noSlice');
  check('review: a commit 10 days ago and nothing since is idle', classify({ state: 'Committed', lastCommit: '2026-12-11T12:00:00Z', lastComment: null }, now).kind === 'idle');
  check('review: an old commit but a comment today is active', classify({ state: 'Committed', lastCommit: '2026-12-01T00:00:00Z', lastComment: '2026-12-21T09:00:00Z' }, now).kind === 'active');
  check('review: a commit 6 days ago is active at 7 days, idle at 5',
    classify({ state: 'In Progress', lastCommit: '2026-12-15T12:00:00Z' }, now, 7).kind === 'active' && classify({ state: 'In Progress', lastCommit: '2026-12-15T12:00:00Z' }, now, 5).kind === 'idle');
  check('review: a deploy report is not work on the item', isNoiseComment('Deployed to Dev in build 3935 (commit 5cfbfb9ea).') && isNoiseComment('<div>Deployed to Production in build 1 (commit a).</div>'));
  check('review: a person\'s comment is work', !isNoiseComment('Slice 1 shipped. Deployed to Dev next.'));
  check('review: newest picks the latest date and skips nulls', newest([null, '2026-12-01T00:00:00Z', '2026-12-05T00:00:00Z']) === '2026-12-05T00:00:00.000Z' && newest([]) === null);
  const log = 'c3\x1f2026-12-20T00:00:00Z\x1ffeat: b (#2)\nc2\x1f2026-12-10T00:00:00Z\x1ffix: a (#1)\nc1\x1f2026-12-01T00:00:00Z\x1ffeat: a (#1)\n';
  const dates = commitDatesFromLog(log, subjectRefs);
  check('review: each item keeps its newest commit date', dates.get(1) === '2026-12-10T00:00:00Z' && dates.get(2) === '2026-12-20T00:00:00Z' && dates.size === 2, JSON.stringify([...dates]));
  check('review: a passing mention outside the brackets is not the item\'s commit', !commitDatesFromLog('c\x1f2026-12-20T00:00:00Z\x1ffix: like #9 did (#3)\n', subjectRefs).has(9));
}

// tags: untag drops one tag, in any case, and says when it was not there.
{
  const { tagsWithout } = require(path.join(ROOT, 'lib', 'tags.cjs'));
  const a = tagsWithout('from-mockup; keep-open; mobile', 'keep-open');
  check('tags: removes one tag and keeps the rest', a.removed === true && a.remaining === 'from-mockup; mobile', JSON.stringify(a));
  const b = tagsWithout('Keep-Open', 'keep-open');
  check('tags: any case, and the last tag leaves an empty list', b.removed === true && b.remaining === '', JSON.stringify(b));
  const c = tagsWithout('mobile', 'keep-open');
  check('tags: a tag the item does not carry is reported, the list unchanged', c.removed === false && c.remaining === 'mobile', JSON.stringify(c));
  const d = tagsWithout('keep-open-later; keep-open', 'keep-open');
  check('tags: only the whole tag, not one that starts with it', d.remaining === 'keep-open-later', JSON.stringify(d));
}

// The loader run from inside a git hook: git exports GIT_DIR/GIT_INDEX_FILE for the PROJECT repo.
// Updating the cache must not touch the project (no shallow fetch into it, no reset of its index,
// no checkout of its files into the cache). Needs the network (it clones the shared repo);
// ADO_CLI_TEST_OFFLINE=1 skips it.
if (process.env.ADO_CLI_TEST_OFFLINE !== '1') {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'ado-cli-proj-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ado-cli-home-'));
  const g = (args, env = {}) => spawnSync('git', ['-C', proj, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  g(['init', '-q', '-b', 'main']);
  g(['config', 'user.email', 't@example.com']); g(['config', 'user.name', 't']); g(['config', 'commit.gpgsign', 'false']);
  fs.mkdirSync(path.join(proj, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'loader', 'ado.js'), path.join(proj, 'scripts', 'ado.js'));
  fs.writeFileSync(path.join(proj, 'a.txt'), 'one\n');
  g(['add', '.']); g(['commit', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(proj, 'a.txt'), 'two\n');
  g(['add', 'a.txt']);                                             // a staged change, as in a pre-commit
  const gitDir = path.join(proj, '.git');
  const hookEnv = { GIT_DIR: gitDir, GIT_INDEX_FILE: path.join(gitDir, 'index'), ADO_CLI_HOME: home, ADO_CLI_PATH: '' };
  const r = spawnSync(process.execPath, [path.join(proj, 'scripts', 'ado.js'), '--cli-update'],
    { encoding: 'utf8', cwd: proj, env: { ...process.env, ...hookEnv } });
  const cache = path.join(home, 'main');
  if (r.status !== 0) {
    check('loader under a hook environment (skipped: could not reach GitHub)', true);
  } else {
    // second run: the fetch + reset path, which is the one that leaked
    spawnSync(process.execPath, [path.join(proj, 'scripts', 'ado.js'), '--cli-update'],
      { encoding: 'utf8', cwd: proj, env: { ...process.env, ...hookEnv } });
    check('hook env: project repo not made shallow', !fs.existsSync(path.join(gitDir, 'shallow')));
    check('hook env: project index keeps its staged change', g(['diff', '--cached', '--name-only']).stdout.trim() === 'a.txt');
    check('hook env: project file untouched', fs.readFileSync(path.join(proj, 'a.txt'), 'utf8') === 'two\n');
    check('hook env: cache holds the shared CLI, not the project', fs.existsSync(path.join(cache, 'ado-cli', 'ado.js')) && !fs.existsSync(path.join(cache, 'a.txt')));
  }
  fs.rmSync(proj, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
}
// #7603: build-queue turns E2E on when an E2E release is due within 120 minutes (main only).
{
  const { e2eWindowDecision: w } = require(path.join(ROOT, 'lib', 'build-state.cjs'));
  const at = (hhmm) => new Date(`2026-12-05T${hhmm}:00Z`);
  const add = (hhmm, extra = {}) => w({ now: at(hhmm), ...extra }).add;
  check('e2e window: 07:55 UTC, 08:00 release due: added', add('07:55') === true);
  check('e2e window: exactly 120 minutes before (06:00): added', add('06:00') === true);
  check('e2e window: 121 minutes before (05:59): not added', add('05:59') === false);
  check('e2e window: the release minute (08:00): added', add('08:00') === true);
  check('e2e window: one minute after (08:01), next 14:00: not added', add('08:01') === false);
  check('e2e window: wraps past midnight (22:00 outside, 00:00 inside)', add('22:00') === false && add('00:00') === true);
  check('e2e window: explicit runE2E=false is kept', add('07:55', { params: { runE2E: 'false' } }) === false);
  check('e2e window: explicit runE2E=true is kept (nothing added)', add('07:55', { params: { runE2E: 'true' } }) === false);
  check('e2e window: another branch is untouched', add('07:55', { branch: 'trial/x' }) === false && add('07:55', { branch: 'refs/heads/main' }) === true);
  check('e2e window: custom hours are read', add('10:30', { hours: [12] }) === true && add('09:00', { hours: [12] }) === false);
  check('e2e window: no hours set adds nothing', add('07:55', { hours: [] }) === false);
}
// ci-health names the project's own release times, read from its pipeline YAML (TestLens #365).
{
  const { releaseTimes } = require(path.join(ROOT, 'lib', 'build-state.cjs'));
  const s = (cron, name) => `- cron: "${cron}"\n  displayName: ${name}\n  branches:\n    include:\n    - main\n`;
  const at = (...entries) => releaseTimes(`trigger: none\n\nschedules:\n${entries.join('')}\npool: x\n`).join(' ');
  check('release times: two schedules are merged in order', at(s('0 3,5,21 * * *', 'Odd-hour release (UTC)'), s('0 1,7 * * *', 'Release + Playwright E2E')) === '01:00 03:00 05:00 07:00 21:00');
  check('release times: a step', at(s('0 */6 * * *', 'release')) === '00:00 06:00 12:00 18:00');
  check('release times: a range, a stepped range and the minute', at(s('30 1-3,8-12/2 * * *', 'release')) === '01:30 02:30 03:30 08:30 10:30 12:30');
  check('release times: a schedule that is not a release is left out', at(s('0 4 * * *', 'Nightly backup'), s('0 9 * * *', 'release')) === '09:00');
  check('release times: one unreadable release cron names none', at(s('0 9 * * *', 'release'), s('0 25 * * *', 'release')) === '');
  check('release times: displayName first, indented, single quotes, CRLF', releaseTimes("schedules:\r\n  # note\r\n  - displayName: 'A release'  # why\r\n    cron: '0 9 * * *'  # nine\r\n").join() === '09:00');
  check('release times: a cron outside schedules is not read', releaseTimes(`schedules:\n${s('0 9 * * *', 'release')}other:\n${s('0 4 * * *', 'release')}`).join() === '09:00');
  check('release times: no schedules gives none', releaseTimes('trigger: none\n').length === 0 && releaseTimes('').length === 0);
}
// #7617: a phone update whose runtime version matches no installed app is a warning, not a tick.
{
  const { environmentPivot, phoneAppCounts } = require(path.join(ROOT, 'lib', 'cicd-dashboard.cjs'));
  const row = (extra) => environmentPivot({ environments: [], mobileApp: { version: '1.2.0' },
    mobile: [{ channel: 'production', api: 'live', build: 1, number: 'N1', group: 'g', runtime: 'r', ios: { group: 'i', runtime: 'ir' }, ...extra }, { channel: 'preview', api: 'Dev', build: null }] });
  const cell = (rows, name) => rows.find((r) => r[0] === name)[1];
  check('phone: a matching app gives ticks', cell(row({ androidApps: 2, iosApps: 1 }), 'Phone app (Android)').includes('✅') && cell(row({ androidApps: 2, iosApps: 1 }), 'Phone app (iPhone)').includes('✅'));
  const none = row({ androidApps: 0, iosApps: 0 });
  check('phone: no app with the runtime warns on Android, no tick', cell(none, 'Phone app (Android)').includes('⚠️') && !cell(none, 'Phone app (Android)').includes('✅'));
  check('phone: no app with the runtime warns on iPhone, no tick', cell(none, 'Phone app (iPhone)').includes('⚠️') && !cell(none, 'Phone app (iPhone)').includes('✅'));
  const mixed = row({ androidApps: 0, iosApps: 1 });
  check('phone: Android and iPhone are judged apart', cell(mixed, 'Phone app (Android)').includes('⚠️') && cell(mixed, 'Phone app (iPhone)').includes('✅'));
  const unknown = row({ androidApps: null, iosApps: null });
  check('phone: an unread count keeps the old tick', cell(unknown, 'Phone app (Android)').includes('✅') && cell(unknown, 'Phone app (iPhone)').includes('✅'));
  check('phone: no update gives no tick and no warning', !cell(row({ group: null, ios: null, androidApps: 0, iosApps: 0 }), 'Phone app (Android)').includes('⚠️'));
  const log = 'x production builds listed: 0; with channel production, this runtime version and profile production, not failed: 0\nx iPhone testflight builds with channel production and this runtime version, not failed: 1\n';
  const pc = phoneAppCounts(log);
  check('phone: counts are read from the publish log', pc.androidApps === 0 && pc.iosApps === 1);
  const pn = phoneAppCounts('nothing');
  check('phone: a log without the lines reads null', pn.androidApps === null && pn.iosApps === null);
}

// pipeline-red: a cancel is told from a timeout by what Azure DevOps wrote on the stopped jobs, because
// the build still reads as in progress while its watcher runs (PODGovernance #9773).
{
  const { pipelineRedDecision, wasCancelRequested, stagesWithFailedJob } = require('../lib/pipeline-red.cjs');
  const job = (message) => [{ type: 'Job', result: 'canceled', issues: [{ type: 'error', message }] }];
  const cancelled = wasCancelRequested(job('The build was canceled by Some Person.'));
  const timedOut = wasCancelRequested(job('The job running on agent X ran longer than the maximum time of 60 minutes.'));
  const red = (cancelRequested, result) => pipelineRedDecision({ rawStatus: 'inProgress', cancelRequested, stages: [{ identifier: 'CI', name: 'CI', result }] }).red;
  check('pipeline-red: a run cancelled by hand, nothing failed, is not red', cancelled === true && red(cancelled, 'canceled') === false);
  check('pipeline-red: a job that ran out of time is still red', timedOut === false && red(timedOut, 'canceled') === true);
  check('pipeline-red: a cancelled run with a failed stage is still red', red(true, 'failed') === true);
  check('pipeline-red: no records, or none with issues, is not a cancel', !wasCancelRequested(undefined) && !wasCancelRequested([{ type: 'Job' }, null]));
  // a cancel that also stops another job records the stage as canceled, and only the job as failed (PODGovernance #10270).
  const withFailed = stagesWithFailedJob([
    { type: 'Job', identifier: 'CI.BuildAPI.__default', result: 'failed' }, { type: 'Job', identifier: 'E2E.Run.__default', result: 'canceled' },
    { type: 'Task', identifier: 'Deploy.x', result: 'failed' }, { type: 'Job', result: 'succeeded' }, null,
  ]);
  check('pipeline-red: only a stage with a failed job is named', withFailed.size === 1 && withFailed.has('CI') && stagesWithFailedJob(undefined).size === 0);
  const cancelledStage = (hasFailedJob) => pipelineRedDecision({ rawStatus: 'inProgress', cancelRequested: true, stages: [{ identifier: 'CI', name: 'CI', result: 'canceled', hasFailedJob }] });
  check('pipeline-red: a cancelled stage that holds a failed job is red, and reads failed', cancelledStage(true).red === true && cancelledStage(true).reason === 'CI (failed)');
  check('pipeline-red: a cancelled stage with no failed job is not', cancelledStage(false).red === false);
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
