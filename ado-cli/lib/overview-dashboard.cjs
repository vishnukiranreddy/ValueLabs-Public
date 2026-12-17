/**
 * overview-dashboard.cjs — PODGovernance #8539: the pure half of the "Overview" Azure DevOps dashboard, a
 * 360° view of delivery from requirements to deployment.
 *
 * `node scripts/ado.js dashboard-overview` gathers the data (open work items and their flow, the
 * commits on main, and the CI/CD status command's own data: runs, coverage, E2E, environments and
 * Production lag) and hands it here. This file only shapes it into Markdown widgets, so it needs no
 * network and is covered by the project's scripts/check-cicd-dashboard.mjs. The detail stays on the
 * "CI/CD status" and "Azure Repos activity" dashboards; this page links to them.
 */
'use strict';

const { mdTable, lastDays, commitType, tally } = require('./repos-stats.cjs');
const { utcMinute, duration, environmentPivot, runKind } = require('./cicd-dashboard.cjs');

const MARKDOWN = 'ms.vss-dashboards-web.Microsoft.VisualStudioOnline.Dashboards.MarkdownWidget';

/** The open states a work item moves through, in order. Other states are counted under "Other". */
const OPEN_STATES = ['New', 'To Do', 'Approved', 'Committed', 'In Progress'];
const CLOSED = ['Done', 'Closed', 'Removed'];

/** ✅ / ⚠️ / ❌ for a stage of the flow: fine, worth a look, or blocking. */
const LIGHT = { ok: '✅', warn: '⚠️', bad: '❌', none: '—' };

/** Whole days between two ISO times, or null. */
function ageDays(fromIso, nowIso) {
  const a = Date.parse(fromIso);
  const b = Date.parse(nowIso);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.floor((b - a) / 86_400_000)) : null;
}

/** The middle value of a list of numbers, or null for none. */
function median(xs) {
  const v = (xs || []).filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
}

/** Tags as a list, from "a; b" or an array. */
function tagList(tags) {
  if (Array.isArray(tags)) return tags.map((t) => String(t).trim()).filter(Boolean);
  return String(tags || '').split(';').map((t) => t.trim()).filter(Boolean);
}

/** The requirements side: open items by type and state, and the ones that need a person. */
function requirementsFacts(d) {
  const open = (d.workItems && d.workItems.open) || [];
  const types = [...new Set(open.map((w) => w.type || 'Other'))].sort();
  const stateOf = (w) => (OPEN_STATES.includes(w.state) ? w.state : 'Other');
  const states = [...OPEN_STATES.filter((s) => open.some((w) => stateOf(w) === s)), ...(open.some((w) => stateOf(w) === 'Other') ? ['Other'] : [])];
  const grid = types.map((t) => {
    const mine = open.filter((w) => (w.type || 'Other') === t);
    return [t, ...states.map((s) => mine.filter((w) => stateOf(w) === s).length || ''), mine.length];
  });
  const decisions = open.filter((w) => /OWNER DECISION/i.test(w.title || ''));
  const implPending = open.filter((w) => tagList(w.tags).includes('impl-pending'));
  const keepOpen = open.filter((w) => tagList(w.tags).includes('keep-open'));
  const waiting = open.filter((w) => ['New', 'To Do'].includes(w.state) && !w.assignedTo);
  const inFlight = open.filter((w) => ['Committed', 'In Progress'].includes(w.state));
  const oldest = waiting.slice().sort((a, b) => a.id - b.id).slice(0, 5);
  return { open, types, states, grid, decisions, implPending, keepOpen, waiting, inFlight, oldest };
}

/** The build side: finished runs of the main pipeline, what they ended as, and how long they took. */
function buildFacts(d) {
  const runs = (d.cicd && d.cicd.runs) || [];
  const finished = runs.filter((r) => r.result);
  const end = (r) => r.effective || r.result;
  const passed = finished.filter((r) => end(r) === 'succeeded').length;
  const failed = finished.filter((r) => end(r) === 'failed').length;
  const skipped = finished.filter((r) => end(r) === 'skipped itself').length;
  const other = finished.length - passed - failed - skipped;
  const mins = median(finished.filter((r) => end(r) === 'succeeded').map((r) => r.minutes));
  return { runs, finished, passed, failed, skipped, other, medianMinutes: mins };
}

/** The deploy side: the newest run that reached Dev, and Production's lag. */
function deployFacts(d) {
  const runs = (d.cicd && d.cicd.runs) || [];
  const lastDev = runs.find((r) => r.deployedToDev === true) || null;
  const lastProdRun = runs.find((r) => r.deployedToProduction === true) || null;
  const lag = (d.cicd && d.cicd.prodLag) || null;
  return { lastDev, lastProdRun, lag };
}

/** Each stage of the flow, as one row of the summary: a light, its key figure, and what to look at. */
function flowRows(d) {
  const req = requirementsFacts(d);
  const dev = d.commits || { total: 0, items: 0 };
  const b = buildFacts(d);
  const cov = ((d.cicd && d.cicd.coverage) || [])[0];
  const agg = cov && cov.aggregate && !cov.aggregate.skipped ? cov.aggregate : null;
  const e2e = ((d.cicd && d.cicd.e2e) || [])[0];
  const dep = deployFacts(d);
  const bugs = ((d.cicd && d.cicd.bugs) || []).filter((x) => !CLOSED.includes(x.state));
  const flow = d.workItems || {};

  const reqLight = req.decisions.length ? LIGHT.warn : LIGHT.ok;
  const devLight = dev.total > 0 ? LIGHT.ok : LIGHT.warn;
  const buildLight = bugs.length ? LIGHT.bad : (b.failed ? LIGHT.warn : (b.finished.length ? LIGHT.ok : LIGHT.none));
  const qualityLight = agg ? (agg.branch >= agg.min ? (e2e && e2e.failed ? LIGHT.warn : LIGHT.ok) : LIGHT.bad) : (e2e && e2e.failed ? LIGHT.warn : LIGHT.none);
  const lagN = dep.lag && Number.isFinite(dep.lag.commitsBehind) ? dep.lag.commitsBehind : null;
  const deployLight = !dep.lag ? LIGHT.none : (lagN !== null && lagN > 100 ? LIGHT.warn : LIGHT.ok);

  return [
    ['1. Requirements', reqLight,
      `${req.open.length} open · ${req.inFlight.length} in progress · ${req.waiting.length} waiting to be picked up`,
      `${Number.isFinite(flow.createdLast7) ? flow.createdLast7 : '?'} raised, ${Number.isFinite(flow.closedLast7) ? flow.closedLast7 : '?'} done in 7 days${req.decisions.length ? ` · **${req.decisions.length} need an owner decision**` : ''}`],
    ['2. Design (mockups)', req.implPending.length ? LIGHT.warn : LIGHT.ok,
      `${req.implPending.length} mockup change${req.implPending.length === 1 ? '' : 's'} waiting to be built`,
      d.mockupVersion ? `Mockup site on ${d.mockupVersion}` : ''],
    ['3. Development', devLight,
      `${dev.total} commit${dev.total === 1 ? '' : 's'} on main in 7 days`,
      `${dev.items} work item${dev.items === 1 ? '' : 's'} touched${req.keepOpen.length ? ` · ${req.keepOpen.length} shipping in slices` : ''}`],
    ['4. Build (CI)', buildLight,
      b.finished.length ? `${b.passed} of ${b.finished.length} recent runs passed` : 'no finished runs',
      `${b.failed} failed, ${b.skipped} skipped themselves${b.medianMinutes !== null ? ` · a green run takes ${duration(b.medianMinutes)}` : ''}${bugs.length ? ` · **pipeline red: ${bugs.map((x) => `#${x.id}`).join(', ')}**` : ''}`],
    ['5. Quality', qualityLight,
      agg ? `Pooled branch coverage ${agg.branch}% (floor ${agg.min}%)` : 'Coverage not measured in range',
      e2e ? `E2E ${e2e.total - e2e.failed} of ${e2e.total} passed (build ${e2e.build})` : 'No E2E run in range'],
    ['6. Deployment', deployLight,
      dep.lag && dep.lag.number ? `Production on **${dep.lag.number}**` : 'Production version not read',
      `${lagN !== null ? `${lagN} commit${lagN === 1 ? '' : 's'} on main not yet in Production` : ''}${dep.lastDev ? `${lagN !== null ? ' · ' : ''}last Dev deploy: run ${dep.lastDev.id}` : ''}`],
  ];
}

function buildOverviewDashboardWidgets(d) {
  const updated = `Updated ${utcMinute(d.now)} UTC by \`node scripts/ado.js dashboard-overview\`.`;
  const links = d.links || {};
  const linkLine = [links.cicd ? `[CI/CD status](${links.cicd})` : '', links.repos ? `[Azure Repos activity](${links.repos})` : '', links.boards ? `[Boards](${links.boards})` : '']
    .filter(Boolean).join(' · ');

  // 1. The flow, one row per stage, requirements to deployment.
  const flowMd = [
    '## Delivery at a glance: from requirement to Production',
    updated,
    '',
    mdTable(['Stage', '', 'Now', 'Detail'], flowRows(d)),
    '',
    `✅ fine · ⚠️ worth a look · ❌ blocking.${linkLine ? ` More detail: ${linkLine}.` : ''}`,
  ].join('\n');

  // 2. Requirements: open work by type and state.
  const req = requirementsFacts(d);
  const reqMd = [
    '### Requirements: open work items',
    `${req.open.length} open. Raised in the last 7 days: ${d.workItems && Number.isFinite(d.workItems.createdLast7) ? d.workItems.createdLast7 : '?'}; done: ${d.workItems && Number.isFinite(d.workItems.closedLast7) ? d.workItems.closedLast7 : '?'}.`,
    '',
    req.grid.length ? mdTable(['Type', ...req.states, 'Total'], req.grid) : 'No open work items.',
  ].join('\n');

  // 3. What needs a person: owner decisions, mockups to build, the oldest unclaimed items.
  const row = (w) => [`#${w.id}`, w.type || '', w.state || '', String(w.title || '').slice(0, 90), ageDays(w.createdDate, d.now) ?? ''];
  const needsMd = [
    '### Needs attention',
    `**Owner decisions waiting:** ${req.decisions.length}`,
    '',
    req.decisions.length ? mdTable(['Item', 'Type', 'State', 'Title', 'Days open'], req.decisions.slice(0, 5).map(row)) : '_None._',
    '',
    `**Oldest unclaimed items** (picked up oldest first):`,
    '',
    req.oldest.length ? mdTable(['Item', 'Type', 'State', 'Title', 'Days open'], req.oldest.map(row)) : '_None waiting._',
  ].join('\n');

  // 4. Development: commits on main per day, and their kinds.
  const c = d.commits || { perDay: [], kinds: [], total: 0, items: 0 };
  const devMd = [
    '### Development: commits on main, last 7 days',
    `${c.total} commit${c.total === 1 ? '' : 's'}, ${c.items} work item${c.items === 1 ? '' : 's'} named in them.`,
    '',
    mdTable(['Day', 'Commits'], (c.perDay || []).map(([day, n]) => [day, n])),
    '',
    (c.kinds || []).length ? mdTable(['Kind', 'Commits'], c.kinds.map(([k, n]) => [k, n])) : '',
  ].join('\n');

  // 5. Build and quality: the recent runs.
  const b = buildFacts(d);
  const cov = ((d.cicd && d.cicd.coverage) || [])[0];
  const pk = (cov && cov.packages) || {};
  const agg = cov && cov.aggregate && !cov.aggregate.skipped ? cov.aggregate : null;
  const covRows = cov ? [
    ...['api', 'web', 'mcp'].filter((p) => pk[p] && !pk[p].skipped).map((p) => [p, `${pk[p].line}%`, `${pk[p].branch}% (floor ${pk[p].branchFloor})`]),
    ...(agg ? [['pooled', `${agg.line}%`, `${agg.branch}% (floor ${agg.min})`]] : []),
  ] : [];
  const e2e = ((d.cicd && d.cicd.e2e) || [])[0];
  const buildMd = [
    '### Build and quality',
    b.finished.length
      ? `Last ${b.finished.length} finished runs: ✅ ${b.passed} passed · ❌ ${b.failed} failed · ⏭️ ${b.skipped} skipped themselves${b.other ? ` · ${b.other} other` : ''}.`
      : 'No finished runs in range.',
    '',
    b.runs.length ? mdTable(['Run', 'Kind', 'Result', 'Took', 'Dev', 'Prod'], b.runs.slice(0, 6).map((r) => [
      r.url ? `[${r.id}](${r.url})` : r.id, runKind(r), r.effective || r.result || r.status || '', duration(r.minutes),
      r.deployedToDev === true ? '✅' : '', r.deployedToProduction === true ? '✅' : '',
    ])) : '',
    '',
    covRows.length ? mdTable([`Coverage (build ${cov.build})`, 'Lines', 'Branches'], covRows) : '',
    '',
    e2e ? `**E2E on Dev:** ${e2e.total - e2e.failed} of ${e2e.total} passed (build ${e2e.build}).` : '**E2E on Dev:** no run in range.',
  ].join('\n');

  // 6. Deployment: what each environment runs.
  const dep = deployFacts(d);
  const envRows = d.cicd ? environmentPivot(d.cicd) : [];
  const deployMd = [
    '### Deployment: what each environment runs',
    dep.lag && dep.lag.number
      ? `Production runs **${dep.lag.number}** (build ${dep.lag.build}), deployed ${utcMinute(dep.lag.finishTime)} UTC${Number.isFinite(dep.lag.commitsBehind) ? `; ${dep.lag.commitsBehind} commit${dep.lag.commitsBehind === 1 ? '' : 's'} on main are not in it yet` : ''}.`
      : 'Production\'s version could not be read.',
    '',
    envRows.length ? mdTable(['App', 'Production', 'Dev'], envRows) : '',
  ].join('\n');

  const md = (name, rowN, column, rowSpan, columnSpan, text) => ({
    name, position: { row: rowN, column }, size: { rowSpan, columnSpan },
    contributionId: MARKDOWN, settings: text, settingsVersion: { major: 1, minor: 0, patch: 0 },
  });
  return [
    md('Delivery at a glance', 1, 1, 4, 6, flowMd),
    md('Requirements', 1, 7, 4, 3, reqMd),
    md('Needs attention', 5, 1, 4, 6, needsMd),
    md('Development', 5, 7, 4, 3, devMd),
    md('Build and quality', 9, 1, 5, 5, buildMd),
    md('Deployment', 9, 6, 5, 4, deployMd),
  ];
}

/** The commits' side, from the Git commits API's items: per day, by kind, and the work items named. */
function commitFacts(commits, nowIso, days = 7) {
  const list = (commits || []).map((x) => ({ day: String((x.committer && x.committer.date) || x.date || '').slice(0, 10), subject: String(x.comment || x.subject || '') }));
  const window = lastDays(nowIso, days);
  const inWindow = list.filter((x) => window.includes(x.day));
  const ids = new Set();
  for (const x of inWindow) for (const m of x.subject.matchAll(/#(\d{3,6})\b/g)) ids.add(m[1]);
  return {
    total: inWindow.length,
    items: ids.size,
    perDay: window.map((day) => [day, inWindow.filter((x) => x.day === day).length]),
    kinds: tally(inWindow, (x) => commitType(x.subject) || 'other').slice(0, 6),
  };
}

module.exports = { OPEN_STATES, ageDays, median, tagList, requirementsFacts, buildFacts, deployFacts, flowRows, commitFacts, buildOverviewDashboardWidgets };
