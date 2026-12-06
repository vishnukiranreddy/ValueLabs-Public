/**
 * cicd-dashboard.cjs — #7217: the pure half of the "CI/CD status" Azure DevOps dashboard.
 *
 * `node scripts/ado.js dashboard-cicd-status` gathers the data (the servers' own version endpoints,
 * the pipeline's runs and stages, the coverage gate's log, the E2E results, the pipeline-red bugs,
 * the build agents and the phone app's last over-the-air updates) and hands it here. This file only
 * shapes it into Markdown widgets, so it needs no network and is covered by
 * scripts/check-cicd-dashboard.mjs. Markdown widgets, like the Azure Repos activity dashboard
 * (#6509): they never depend on another widget's undocumented settings.
 */
'use strict';

const { mdTable } = require('./repos-stats.cjs');

const MARKDOWN = 'ms.vss-dashboards-web.Microsoft.VisualStudioOnline.Dashboards.MarkdownWidget';

/** "2026-11-29 17:30" from an ISO time, or "" when there is none. */
function utcMinute(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16).replace('T', ' ');
}

/** "1 h 25 min", "42 min", or "" for nothing measurable. */
function duration(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(Number(minutes))) return '';
  const m = Math.max(0, Math.round(Number(minutes)));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

/** A state or result as a short mark that reads at a glance. Unknown states pass through. */
function mark(state) {
  const s = String(state || '').toLowerCase();
  // 'completed' is a stage that finished with no result recorded (seen on MockupSequence).
  if (s === 'succeeded' || s === 'completed') return '✅';
  if (s === 'succeededwithissues' || s === 'partiallysucceeded') return '⚠️';
  if (s === 'failed') return '❌';
  if (s === 'canceled' || s === 'cancelled') return '⛔';
  if (s === 'skipped') return '·';
  if (s === 'skipped itself') return '⏭️';
  if (s === 'running' || s === 'inprogress' || s === 'awaiting-approval' || s === 'queued-no-agent' || s === 'notstarted') return '⏳';
  if (!s || s === 'pending') return '';
  return s;
}

/** True/false/null as Yes / No / blank (null is "could not tell", never a No). */
function yesNo(v) {
  return v === true ? 'Yes' : v === false ? 'No' : '';
}

/**
 * The stages a reader follows, in pipeline order, with the short name the matrix shows. Matched
 * on the start of the stage's display name (what build-timings reports). Stages not listed here
 * (the watchers, the HTTPS stage, the database refresh, the nightly smoke test) are left out.
 */
const STAGES = [
  ['MockupSequence', 'Mockup'],
  ['CI - Build and Test', 'CI'],
  ['Merge + publish combined coverage', 'Coverage'],
  ['Coverage quality gate', 'Gate'],
  ['CD - Deploy to Development', 'Dev'],
  ['CD Gate - Smoke test Dev', 'Smoke'],
  ['CD - Mobile app over-the-air update to Dev', 'App Dev'],
  ['E2E - Playwright', 'E2E'],
  ['Production approval', 'Approval'],
  ['CD - Deploy to Production', 'Prod'],
  ['CD - Mobile app over-the-air update to Production', 'App Prod'],
];

/** The short name of a stage display name, or null for a stage the matrix leaves out. */
function stageShort(displayName) {
  const n = String(displayName || '');
  const hit = STAGES.find(([prefix]) => n.startsWith(prefix));
  return hit ? hit[1] : null;
}

/** {short: state} from build-timings' Stage rows. A later row for the same stage wins. */
function stageStates(stageRows) {
  const out = {};
  for (const r of stageRows || []) {
    const short = stageShort(r.name);
    if (short) out[short] = r.state;
  }
  return out;
}

/**
 * What a run was: the scheduled release, the release with E2E, the database refresh, or a run
 * someone queued. Taken from the queue time's UTC hour for a scheduled run, since the schedule
 * name is not in the build list.
 */
function runKind(run) {
  if (run.reason !== 'schedule') return run.reason === 'manual' ? 'Manual' : String(run.reason || '');
  const h = new Date(run.queueTime).getUTCHours();
  if (h === 1) return 'DB refresh';
  if ([2, 8, 14, 20].includes(h)) return 'Release + E2E';
  return 'Release';
}

const PIVOT_ENVS = ['Production', 'Dev'];

/** One cell: the version (linked to where it was read) and ✅ / ❌ for whether the server answered. */
function versionCell(e) {
  if (!e) return '—';
  const v = e.version || 'not read';
  const text = e.address ? `[${v}](${e.address})` : v;
  const up = e.up === true ? ' ✅' : e.up === false ? ' ❌' : '';
  return `${text}${up}`;
}

/**
 * The environments table's rows: API, Web, MCP and the rest in the order the servers were read, each
 * with its Production and Dev cell; a site read once (the mockup site) shows in Production; then the
 * phone app on Android and on iPhone.
 */
function environmentPivot(d) {
  const rows = [];
  const byApp = new Map();
  for (const e of d.environments || []) {
    if (PIVOT_ENVS.includes(e.env)) {
      if (!byApp.has(e.app)) { byApp.set(e.app, {}); rows.push({ app: e.app, cells: byApp.get(e.app) }); }
      byApp.get(e.app)[e.env] = e;
    } else {
      // A site with one copy (the mockup site): its own row, its value under Production.
      rows.push({ app: `${e.env} (${e.app})`, cells: { Production: e } });
    }
  }
  const out = rows.map((r) => [r.app, ...PIVOT_ENVS.map((env) => versionCell(r.cells[env]))]);
  const appVersion = d.mobileApp && d.mobileApp.version ? `app ${d.mobileApp.version}` : 'app';
  const phone = (m, group) => {
    if (!m) return '—';
    if (!m.build) return `${appVersion}, no update yet`;
    // #7617: an update reaches only an installed app with its runtime version. None installed = a warning, no tick.
    if (group && m.androidApps === 0) return `${appVersion}, update from ${m.number} ⚠️ no app has its runtime, so Android phones take no update`;
    return `${appVersion}, update from ${m.number}${group ? ' ✅' : ''}`;
  };
  // #7613: the iPhone cell reads the channel's own iOS update group, on Production and on Dev alike
  // (the Dev one is the iPhone Preview app's).
  const iphone = (m) => {
    if (!m) return '—';
    if (!m.build) return `${appVersion}, no update yet`;
    if (m.ios && m.iosApps === 0) return `${appVersion}, update from ${m.number} ⚠️ no app has its runtime, so iPhones take no update`;
    return `${appVersion}, ${m.ios ? `update from ${m.number} ✅` : 'no iPhone update yet'}`;
  };
  const prod = (d.mobile || []).find((m) => m.api === 'live');
  const dev = (d.mobile || []).find((m) => m.api !== 'live');
  if (d.mobile && d.mobile.length) {
    out.push(['Phone app (Android)', phone(prod, prod && prod.group), phone(dev, dev && dev.group)]);
    out.push(['Phone app (iPhone)', iphone(prod), iphone(dev)]);
  }
  return out;
}

/** The one-line verdict at the top: what Production runs, and whether main is green. */
function headline(d) {
  const lag = d.prodLag || {};
  const lastDone = (d.runs || []).find((r) => r.result);
  const prod = lag.number ? `Production runs **${lag.number}** (build ${lag.build})` : 'Production\'s version could not be read';
  const behind = Number.isFinite(lag.commitsBehind) ? `, ${lag.commitsBehind} commit${lag.commitsBehind === 1 ? '' : 's'} behind main` : '';
  const last = lastDone ? `The last finished run, ${lastDone.id}, ${lastDone.effective === 'succeeded' || lastDone.result === 'succeeded' ? 'passed' : `ended **${lastDone.effective || lastDone.result}**`}.` : '';
  const bugs = (d.bugs || []).filter((b) => !['Done', 'Closed', 'Removed'].includes(b.state));
  const red = bugs.length ? ` **${bugs.length} pipeline-red bug${bugs.length === 1 ? '' : 's'} open** (${bugs.map((b) => `#${b.id}`).join(', ')}).` : ' No pipeline-red bug is open.';
  return `${prod}${behind}. ${last}${red}`;
}

function buildCicdDashboardWidgets(d) {
  const now = d.now;
  const updated = `Updated ${utcMinute(now)} UTC by \`node scripts/ado.js dashboard-cicd-status\`.`;

  // 1. Summary
  const cov = (d.coverage || [])[0];
  const agg = cov && cov.aggregate && !cov.aggregate.skipped ? cov.aggregate : null;
  const e2e = (d.e2e || [])[0];
  const finished = (d.runs || []).filter((r) => r.result);
  const passed = finished.filter((r) => (r.effective || r.result) === 'succeeded').length;
  const summary = [
    '## CI/CD status',
    updated,
    '',
    headline(d),
    '',
    mdTable(['Measure', 'Now'], [
      ['Production version', d.prodLag && d.prodLag.number ? d.prodLag.number : 'not read'],
      ['Commits on main not in Production', d.prodLag && Number.isFinite(d.prodLag.commitsBehind) ? d.prodLag.commitsBehind : ''],
      ['Last Production deploy', d.prodLag && d.prodLag.finishTime ? `${utcMinute(d.prodLag.finishTime)} UTC` : ''],
      [`Runs passed (last ${finished.length} finished)`, finished.length ? `${passed} of ${finished.length}` : 'no finished runs'],
      ['Pooled branch coverage', agg ? `${agg.branch}% (floor ${agg.min}%)` : 'not measured'],
      ['Last E2E run', e2e ? `${e2e.total - e2e.failed} of ${e2e.total} passed (build ${e2e.build})` : 'none in range'],
    ]),
  ].join('\n');

  // 2. Environments, as a pivot (owner request 2026-12-05): one row per app, one column per
  // environment, each cell the version and whether it answered. #7277: the phone app joins it, one
  // column per update branch: the app's own version (src/mobile/app.json) and the run whose
  // over-the-air update it gets; it is not a server, so a cell is ✅ only when an update was published.
  // The iPhone row reads each channel's iOS update group (#7613): TestFlight takes Production, the Preview app takes Dev.
  const envMd = [
    '### Environments and the versions they run',
    'Read from each server\'s own `api/health`, `version.json` and `mcp/health`, the mockup site\'s page, and the phone app\'s last published update.',
    '',
    mdTable(['App', 'Production', 'Dev'], environmentPivot(d)),
  ].join('\n');

  // 3. Recent runs
  const runsMd = [
    '### Recent pipeline runs',
    mdTable(['Run', 'Kind', 'Queued (UTC)', 'Took', 'Result', 'Dev', 'E2E', 'Prod', 'Failed at'], (d.runs || []).map((r) => [
      r.url ? `[${r.id}](${r.url})` : r.id, runKind(r), utcMinute(r.queueTime), duration(r.minutes),
      `${mark(r.effective || r.result || r.status)} ${r.effective || r.result || r.status || ''}`.trim(),
      yesNo(r.deployedToDev), yesNo(r.e2eRan), yesNo(r.deployedToProduction), r.why || '',
    ])),
    '',
    'Dev / E2E / Prod read the deploy and test **jobs**, not the stage, since a stage whose jobs all skipped still reads succeeded (#3664).',
  ].join('\n');

  // 4. Stage matrix
  const short = STAGES.map(([, s]) => s);
  const stagesMd = [
    '### Stages of the last runs',
    mdTable(['Run', ...short], (d.stages || []).map((s) => [s.build, ...short.map((k) => mark(s.states[k]))])),
    '',
    '✅ passed · ❌ failed · ⛔ cancelled (fail-fast stops the rest of a run once a job fails) · ⚠️ with issues · ⏳ running or waiting · · skipped · blank: not reached',
  ].join('\n');

  // 5. Coverage
  const pkgRows = cov ? ['api', 'web', 'mcp'].map((p) => {
    const c = cov.packages && cov.packages[p];
    if (!c) return [p, '', '', ''];
    if (c.skipped) return [p, 'not rebuilt', '', ''];
    return [p, `${c.line}% (≥ ${c.lineFloor})`, `${c.branch}% (≥ ${c.branchFloor})`, c.line >= c.lineFloor && c.branch >= c.branchFloor ? '✅' : '❌'];
  }) : [];
  const trend = (d.coverage || []).map((c) => [c.build,
    ...['api', 'web', 'mcp'].map((p) => (c.packages && c.packages[p] && !c.packages[p].skipped ? `${c.packages[p].branch}%` : '')),
    c.aggregate && !c.aggregate.skipped ? `${c.aggregate.branch}%` : '', mark(c.passed === true ? 'succeeded' : c.passed === false ? 'failed' : '')]);
  const covMd = [
    '### Test coverage',
    cov ? `From the coverage gate of build ${cov.build}${cov.passed === true ? ' (passed)' : cov.passed === false ? ' (**failed**)' : ''}.` : 'No coverage gate in the recent runs.',
    '',
    cov ? mdTable(['Package', 'Lines', 'Branches', ''], [...pkgRows,
      ['pooled', agg ? `${agg.line}%` : '', agg ? `${agg.branch}% (≥ ${agg.min})` : '', agg ? (agg.branch >= agg.min ? '✅' : '❌') : '']]) : '',
    '',
    trend.length > 1 ? '**Branch coverage by run**' : '',
    trend.length > 1 ? mdTable(['Run', 'api', 'web', 'mcp', 'pooled', 'Gate'], trend) : '',
  ].filter((x) => x !== '').join('\n');

  // 6. E2E
  const e2eMd = [
    '### Playwright E2E on Dev',
    (d.e2e || []).length
      ? mdTable(['Run', 'Tests', 'Failed', 'Passed'], d.e2e.map((t) => [t.build, t.total, t.failed, t.total ? `${Math.round(((t.total - t.failed) / t.total) * 100)}%` : '']))
      : 'No E2E run in the recent runs.',
    '',
    'E2E runs in the 02, 08, 14 and 20 UTC releases; Production deploys only after it passes (#7080).',
  ].join('\n');

  // 7. Pipeline bugs
  const bugsMd = [
    '### Pipeline-red bugs',
    (d.bugs || []).length
      ? mdTable(['Bug', 'State', 'Title'], d.bugs.map((b) => [`#${b.id}`, b.state, b.title]))
      : 'None.',
    '',
    'A red run on main files or updates one Priority 1 bug; it is picked up before any other work.',
  ].join('\n');

  // 8. Phone app
  const mobileMd = [
    '### Phone app (Expo over-the-air updates)',
    (d.mobile || []).length
      ? mdTable(['Branch', 'API', 'Last update from run', 'Update group', 'Runtime'], d.mobile.map((m) => [
        m.channel, m.api, m.build ? `${m.build} (${m.number})` : 'none yet', m.group ? m.group.slice(0, 8) : '', m.runtime ? m.runtime.slice(0, 8) : '']))
      : 'No mobile update has been published yet.',
    '',
    'An update reaches only an app built from the same native code (runtime). Install apps from expo.dev, Builds.',
  ].join('\n');

  // 9. Agents
  const ag = d.agents || {};
  const agentsMd = [
    '### Build agents',
    ag.verdict || '',
    '',
    (ag.agents || []).length
      ? mdTable(['Agent', 'Online', 'Enabled', 'Now'], ag.agents.map((a) => [a.name, a.status === 'online' ? '✅' : '❌', a.enabled ? 'Yes' : 'No',
        a.running ? `running ${a.running.build || ''}`.trim() : 'idle']))
      : '',
  ].join('\n');

  // 10. Schedule and gates
  const schedMd = [
    '### When the pipeline runs (UTC)',
    mdTable(['Hours', 'What runs'], (d.schedule || []).map((s) => [s.hours, s.name])),
    '',
    'No run on push (`trigger: none`). A release skips itself while an older run is going (#7105).',
    '',
    '### Gates',
    mdTable(['Gate', 'Fails when'], [
      ['Commit-time guards', 'memento, work item, tests, lint, typecheck or a `check-*` guard'],
      ['Coverage gate', 'api 99/97, web 98/95, mcp 99/97 (line/branch); pooled branch 96'],
      ['Dev smoke gate', 'Dev does not answer, or a `@smoke` test fails'],
      ['E2E', 'a Playwright test fails (blocks Production)'],
      ['Production approval', 'Reject; no answer deploys after 5 minutes'],
    ]),
  ].join('\n');

  const md = (name, row, column, rowSpan, columnSpan, text) => ({
    name, position: { row, column }, size: { rowSpan, columnSpan },
    contributionId: MARKDOWN, settings: text, settingsVersion: { major: 1, minor: 0, patch: 0 },
  });
  return [
    md('Summary', 1, 1, 4, 3, summary),
    md('Environments', 1, 4, 4, 4, envMd),
    md('Recent runs', 5, 1, 5, 5, runsMd),
    md('Test coverage', 5, 6, 5, 3, covMd),
    md('Stages', 10, 1, 4, 5, stagesMd),
    md('E2E', 10, 6, 4, 3, e2eMd),
    md('Pipeline bugs', 14, 1, 3, 4, bugsMd),
    md('Phone app', 14, 5, 3, 4, mobileMd),
    md('Build agents', 17, 1, 3, 4, agentsMd),
    md('Schedule and gates', 17, 5, 4, 4, schedMd),
  ];
}

/**
 * #7617: from one publish step's log section, how many installed apps (not failed) have the update's
 * runtime version, for Android and for iPhone. null = the log did not say (an older run), never 0.
 */
function phoneAppCounts(section) {
  const am = String(section || '').match(/builds listed: \d+; with channel \S+, this runtime version and profile \S+, not failed: (\d+)/);
  const im = String(section || '').match(/iPhone \S+ builds with channel \S+ and this runtime version, not failed: (\d+)/);
  return { androidApps: am ? Number(am[1]) : null, iosApps: im ? Number(im[1]) : null };
}

module.exports = { phoneAppCounts, utcMinute, duration, mark, yesNo, STAGES, stageShort, stageStates, runKind, headline, environmentPivot, buildCicdDashboardWidgets };
