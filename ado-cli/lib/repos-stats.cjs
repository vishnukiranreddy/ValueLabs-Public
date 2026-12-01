'use strict';
/**
 * #6509: the pure half of the Azure Repos activity dashboard. ado.js reads the Git and Build APIs;
 * everything here only counts and formats, so it can be checked without a network
 * (scripts/check-repos-stats.mjs).
 */

/** "2026-11-21" in UTC. */
function utcDay(iso) {
  return new Date(iso).toISOString().slice(0, 10);
}

/** The last `n` UTC days ending on `today`, oldest first. */
function lastDays(today, n) {
  const end = Date.parse(`${utcDay(today)}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(end - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

/**
 * The kind of change a commit subject names. This repo writes `<gitmoji> <type>(<scope>): ...`;
 * a subject without a type is "other", and git's own merge and revert subjects are named as such.
 */
function commitType(subject) {
  const s = String(subject || '').split('\n')[0].trim();
  if (/^Merge\b/.test(s)) return 'merge';
  if (/^Revert\b/.test(s)) return 'revert';
  const m = s.match(/^(?:\S+\s+)?([a-z]+)(?:\([^)]*\))?!?:/);
  if (m) return m[1];
  const bare = s.match(/^([a-z]+)(?:\([^)]*\))?!?:/);
  return bare ? bare[1] : 'other';
}

/** Count items into named buckets, most first, then by name. */
function tally(items, keyOf) {
  const map = new Map();
  for (const it of items) {
    const k = keyOf(it);
    map.set(k, (map.get(k) || 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
}

/** Per-day counts for each series over `days` (missing days are 0). */
function perDay(days, series) {
  return days.map((d) => ({ day: d, ...Object.fromEntries(Object.entries(series).map(([name, list]) => [name, list.filter((x) => utcDay(x) === d).length])) }));
}

/** The branch "family": the part before the first slash, or the whole name. */
function branchFamily(refName) {
  const name = String(refName).replace(/^refs\/heads\//, '');
  return name.includes('/') ? name.split('/')[0] : name;
}

/** A Markdown table. Pipes in cells are escaped so a value cannot break the table. */
function mdTable(headers, rows) {
  const cell = (v) => String(v).replace(/\|/g, '\\|');
  return [
    `| ${headers.map(cell).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ].join('\n');
}

/** "86%" or "no runs". */
function pct(part, whole) {
  return whole ? `${Math.round((part / whole) * 100)}%` : 'no runs';
}

/**
 * Lines added and deleted per commit, from `git log --numstat --format=@@%cI`. The Azure DevOps
 * commits API counts FILES changed, never lines, so the line counts come from git itself. A
 * binary file shows `-` for both counts and adds nothing.
 */
function parseNumstat(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      cur = { date: line.slice(2).trim(), added: 0, deleted: 0 };
      out.push(cur);
      continue;
    }
    const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
    if (m && cur) {
      if (m[1] !== '-') cur.added += Number(m[1]);
      if (m[2] !== '-') cur.deleted += Number(m[2]);
    }
  }
  return out;
}

/** 12345 -> "12,345". */
function num(n) {
  return Number(n).toLocaleString('en-GB');
}

/**
 * The dashboard's widgets: Markdown only, so nothing depends on another widget's undocumented
 * settings. `data` holds what ado.js read; the result is the API's widget list.
 */
function buildReposDashboardWidgets(data) {
  const { now, repoName, commits, pushes, branches, pullRequests, builds, windowDays = 14, typeDays = 30 } = data;
  // Per-commit line counts from git; null when git could not be read (the tables then say so).
  const lines = Array.isArray(data.lines) ? data.lines : null;
  const days = lastDays(now, windowDays);
  const since = days[0];
  const within24h = (iso) => Date.parse(now) - Date.parse(iso) <= 86_400_000;
  const recentCommits = commits.filter((c) => utcDay(c.date) >= since);
  const recentPushes = pushes.filter((p) => utcDay(p.date) >= since);
  const typeSince = lastDays(now, typeDays)[0];
  const typeCommits = commits.filter((c) => utcDay(c.date) >= typeSince);
  const sum = (list, key) => list.reduce((n, x) => n + (x[key] || 0), 0);
  const recentLines = lines ? lines.filter((l) => utcDay(l.date) >= since) : [];
  const dayLines = lines ? lines.filter((l) => within24h(l.date)) : [];
  const na = 'not available';

  const header = [
    `## ${repoName}: Azure Repos activity`,
    `Updated ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC. Counts are for \`main\` unless a table says otherwise.`,
    '',
    mdTable(['Measure', `Last ${windowDays} days`, 'Last 24 hours'], [
      ['Commits to main', recentCommits.length, commits.filter((c) => within24h(c.date)).length],
      ['Pushes (all branches)', recentPushes.length, pushes.filter((p) => within24h(p.date)).length],
      ['Lines added', lines ? num(sum(recentLines, 'added')) : na, lines ? num(sum(dayLines, 'added')) : na],
      ['Lines deleted', lines ? num(sum(recentLines, 'deleted')) : na, lines ? num(sum(dayLines, 'deleted')) : na],
      ['Files added', recentCommits.reduce((n, c) => n + (c.add || 0), 0), ''],
      ['Files edited', recentCommits.reduce((n, c) => n + (c.edit || 0), 0), ''],
      ['Files deleted', recentCommits.reduce((n, c) => n + (c.del || 0), 0), ''],
    ]),
    '',
    'Lines are counted by git (`--numstat`) and include generated files. Refreshed by `node scripts/ado.js dashboard-repos-stats`.',
  ].join('\n');

  const daily = perDay(days, { commits: recentCommits.map((c) => c.date), pushes: recentPushes.map((p) => p.date) });
  const linesOn = (d, key) => (lines ? num(sum(recentLines.filter((l) => utcDay(l.date) === d), key)) : na);
  const dailyMd = [
    `### Per day (UTC), last ${windowDays} days`,
    mdTable(['Day', 'Commits', 'Pushes', 'Lines added', 'Lines deleted'],
      daily.slice().reverse().map((d) => [d.day, d.commits, d.pushes, linesOn(d.day, 'added'), linesOn(d.day, 'deleted')])),
  ].join('\n');

  const types = tally(typeCommits, (c) => commitType(c.subject));
  const typesMd = [
    `### Kinds of change, last ${typeDays} days`,
    mdTable(['Type', 'Commits', 'Share'], types.map(([t, n]) => [t, n, pct(n, typeCommits.length)])),
  ].join('\n');

  const fams = tally(branches, (b) => branchFamily(b));
  const prs = tally(pullRequests, (p) => p.status);
  const branchMd = [
    '### Branches and pull requests',
    `${branches.length} branch${branches.length === 1 ? '' : 'es'} on the server.`,
    '',
    mdTable(['Branch family', 'Branches'], fams.map(([f, n]) => [f, n])),
    '',
    pullRequests.length
      ? mdTable(['Pull requests', 'Count'], prs.map(([s, n]) => [s, n]))
      : 'No pull requests: work merges straight to `main` (#2049).',
  ].join('\n');

  const done = builds.filter((b) => b.result);
  const byResult = tally(done, (b) => b.result);
  const byReason = tally(builds, (b) => b.reason);
  const ok = done.filter((b) => b.result === 'succeeded').length;
  const ciMd = [
    `### Pipeline runs on main, last ${windowDays} days`,
    `${builds.length} run${builds.length === 1 ? '' : 's'}; ${pct(ok, done.length)} of finished runs succeeded.`,
    '',
    mdTable(['Result', 'Runs'], byResult.map(([r, n]) => [r, n])),
    '',
    mdTable(['Started by', 'Runs'], byReason.map(([r, n]) => [r, n])),
  ].join('\n');

  const md = (name, row, column, rowSpan, columnSpan, text) => ({
    name, position: { row, column }, size: { rowSpan, columnSpan },
    contributionId: 'ms.vss-dashboards-web.Microsoft.VisualStudioOnline.Dashboards.MarkdownWidget',
    settings: text, settingsVersion: { major: 1, minor: 0, patch: 0 },
  });
  return [
    md('Repos summary', 1, 1, 3, 3, header),
    md('Per day', 1, 4, 3, 3, dailyMd),
    md('Kinds of change', 4, 1, 3, 3, typesMd),
    md('Branches and pull requests', 4, 4, 3, 3, branchMd),
    md('Pipeline runs on main', 7, 1, 3, 3, ciMd),
  ];
}

module.exports = { utcDay, lastDays, commitType, tally, perDay, branchFamily, mdTable, pct, parseNumstat, num, buildReposDashboardWidgets };
