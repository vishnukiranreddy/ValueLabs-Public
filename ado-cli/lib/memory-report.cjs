#!/usr/bin/env node
'use strict';
/**
 * memory-report.cjs — what was running on the build VM when it ran out of memory.
 *
 * Every self-hosted agent shares one VM with IIS for Dev and Production, and when
 * builds overlap, free memory drops below 5 percent and runs fail for reasons that are not in the
 * code . The owner chose to MEASURE before choosing between more
 * RAM, fewer agents and a separate CI machine. This is the measuring half: a PURE analysis of
 * build timelines, so it can be tested without AzDO. `ado.js memory-report` fetches the data.
 *
 * What it reads from each timeline record (all present in the AzDO timeline API):
 *   type, name, id, parentId, startTime, finishTime, workerName (the agent), result,
 *   issues[] — the agent writes "Free memory is lower than 5%; Currently used: 95.83%" as an
 *   issue on the task that was running, and "We stopped hearing from agent ..." on a lost one.
 *
 * Usage: node scripts/lib/memory-report.cjs --self-test
 */

const LOW_MEMORY = /Free memory is lower than (\d+)%;\s*Currently used:\s*([\d.]+)%/i;
const AGENT_LOST = /stopped hearing from agent|lost communication with the server|received a shutdown signal/i;

const t = (s) => (s ? Date.parse(s) : NaN);

/** The Job record a task belongs to (tasks hang off jobs by parentId). */
function jobOf(rec, byId) {
  let cur = rec;
  for (let i = 0; i < 6 && cur; i += 1) {
    if (cur.type === 'Job') return cur;
    cur = byId.get(cur.parentId);
  }
  return null;
}

/**
 * Analyse timelines. `builds` is [{ id, records }]. Returns warnings, agent losses and, for each
 * warning, the jobs from ANY of the builds whose run overlapped it on the clock.
 */
function analyse(builds) {
  const jobs = [];       // every job with a known window, across all builds
  const warnings = [];
  const agentLosses = [];
  for (const b of builds) {
    const recs = b.records || [];
    const byId = new Map(recs.map((r) => [r.id, r]));
    for (const r of recs) {
      if (r.type === 'Job' && !Number.isNaN(t(r.startTime))) {
        jobs.push({ buildId: b.id, job: r.name, agent: r.workerName || null, start: t(r.startTime), end: Number.isNaN(t(r.finishTime)) ? Infinity : t(r.finishTime) });
      }
      for (const issue of r.issues || []) {
        const msg = String(issue && issue.message || '');
        const job = jobOf(r, byId);
        const m = LOW_MEMORY.exec(msg);
        if (m) {
          warnings.push({
            buildId: b.id, task: r.name, job: job ? job.name : null, agent: job ? job.workerName || null : null,
            usedPct: Number(m[2]), result: r.result || null,
            start: t(r.startTime), end: Number.isNaN(t(r.finishTime)) ? t(r.startTime) : t(r.finishTime),
          });
        } else if (AGENT_LOST.test(msg)) {
          agentLosses.push({ buildId: b.id, record: r.name, job: job ? job.name : null, agent: job ? job.workerName || null : null, message: msg.slice(0, 200) });
        }
      }
    }
  }

  // One row per (build, task): the agent writes the warning many times while a task runs.
  const merged = new Map();
  for (const w of warnings) {
    const k = `${w.buildId}|${w.task}|${w.job}`;
    const prev = merged.get(k);
    if (!prev) merged.set(k, { ...w, count: 1 });
    else { prev.count += 1; prev.usedPct = Math.max(prev.usedPct, w.usedPct); }
  }
  const rows = [...merged.values()].map((w) => {
    const overlapping = Number.isNaN(w.start) ? [] : jobs
      .filter((j) => !(j.buildId === w.buildId && j.job === w.job) && j.start <= w.end && j.end >= w.start)
      .map((j) => `${j.buildId}: ${j.job}${j.agent ? ` @ ${j.agent}` : ''}`);
    return {
      buildId: w.buildId, task: w.task, job: w.job, agent: w.agent, peakUsedPct: w.usedPct,
      warnings: w.count, result: w.result,
      at: Number.isNaN(w.start) ? null : new Date(w.start).toISOString(),
      concurrentJobs: overlapping.length, overlapping,
    };
  }).sort((a, b) => b.peakUsedPct - a.peakUsedPct || a.buildId - b.buildId);

  // One loss per (build, job, agent): AzDO can write the message on more than one record.
  const lossKeys = new Set();
  const losses = agentLosses.filter((a) => {
    const k = `${a.buildId}|${a.job}|${a.agent}`;
    if (lossKeys.has(k)) return false;
    lossKeys.add(k);
    return true;
  });
  // How many OTHER jobs were running at each warning. If memory runs out with nothing else running,
  // fewer agents will not help; if it only runs out with several jobs at once, it will.
  const byConcurrency = {};
  for (const r of rows) byConcurrency[r.concurrentJobs] = (byConcurrency[r.concurrentJobs] || 0) + 1;
  const byJob = {};
  for (const r of rows) byJob[r.job || '(unknown job)'] = (byJob[r.job || '(unknown job)'] || 0) + 1;
  const agents = [...new Set([...rows.map((r) => r.agent), ...losses.map((a) => a.agent)].filter(Boolean))].sort();
  return {
    summary: {
      buildsScanned: builds.length,
      buildsWithLowMemory: new Set(rows.map((r) => r.buildId)).size,
      buildsWithAgentLoss: new Set(losses.map((a) => a.buildId)).size,
      peakUsedPct: rows.length ? Math.max(...rows.map((r) => r.peakUsedPct)) : null,
      maxConcurrentJobsAtAWarning: rows.length ? Math.max(...rows.map((r) => r.concurrentJobs)) : null,
      lowMemoryTasksByOtherJobsRunning: byConcurrency,
      lowMemoryTasksByJob: byJob,
      agentsInvolved: agents,
    },
    lowMemory: rows,
    agentLosses: losses,
  };
}

function selfTest() {
  const issue = (pct) => ({ type: 'warning', message: `Free memory is lower than 5%; Currently used: ${pct}%` });
  const builds = [
    { id: 1, records: [
      { id: 'j1', type: 'Job', name: 'Build and test Node.js API', workerName: 'A1', startTime: '2026-10-06T10:00:00Z', finishTime: '2026-10-06T11:00:00Z' },
      { id: 't1', parentId: 'j1', type: 'Task', name: 'Run API tests with coverage', result: 'failed', startTime: '2026-10-06T10:10:00Z', finishTime: '2026-10-06T10:50:00Z', issues: [issue(95.4), issue(96.2), { type: 'error', message: 'Cmd.exe exited with code 1.' }] },
      { id: 'j2', type: 'Job', name: 'Build React frontend', workerName: 'A2', startTime: '2026-10-06T10:05:00Z', finishTime: '2026-10-06T10:30:00Z', issues: [{ type: 'error', message: 'We stopped hearing from agent A2. Verify the agent machine is running.' }] },
      // The same loss written again on the job's task: one loss, not two.
      { id: 't2', parentId: 'j2', type: 'Task', name: 'Run Web tests', startTime: '2026-10-06T10:06:00Z', finishTime: '2026-10-06T10:30:00Z', issues: [{ type: 'error', message: 'We stopped hearing from agent A2.' }] },
    ] },
    { id: 2, records: [
      { id: 'k1', type: 'Job', name: 'Deploy to Dev', workerName: 'A3', startTime: '2026-10-06T10:40:00Z', finishTime: '2026-10-06T10:45:00Z' },
      // A job that ran LATER must not count as overlapping.
      { id: 'k2', type: 'Job', name: 'Smoke test', workerName: 'A3', startTime: '2026-10-06T12:00:00Z', finishTime: '2026-10-06T12:05:00Z' },
    ] },
    { id: 3, records: [
      { id: 'q1', type: 'Job', name: 'Build and test MCP server', workerName: 'A1', startTime: '2026-10-06T13:00:00Z', finishTime: null },
      { id: 'q2', parentId: 'q1', type: 'Task', name: 'Run MCP tests', startTime: '2026-10-06T13:01:00Z', finishTime: null, issues: [{ type: 'warning', message: 'Some other warning' }] },
    ] },
  ];
  const r = analyse(builds);
  const checks = [
    ['two warnings on one task merge into one row with the peak and a count', r.lowMemory.length === 1 && r.lowMemory[0].peakUsedPct === 96.2 && r.lowMemory[0].warnings === 2],
    ['the row names its job and the job\'s agent', r.lowMemory[0].job === 'Build and test Node.js API' && r.lowMemory[0].agent === 'A1'],
    ['jobs overlapping the task on the clock are listed, from any build', r.lowMemory[0].concurrentJobs === 2
      && r.lowMemory[0].overlapping.includes('1: Build React frontend @ A2') && r.lowMemory[0].overlapping.includes('2: Deploy to Dev @ A3')],
    ['a job that ran later is NOT overlapping', !r.lowMemory[0].overlapping.some((s) => s.includes('Smoke test'))],
    ['the task\'s own job is not counted as overlapping itself', !r.lowMemory[0].overlapping.some((s) => s.startsWith('1: Build and test Node.js API'))],
    ['a lost agent is reported with its job and agent', r.agentLosses.length === 1 && r.agentLosses[0].agent === 'A2' && r.agentLosses[0].job === 'Build React frontend'],
    ['an unrelated warning is neither low memory nor an agent loss', r.summary.buildsWithLowMemory === 1 && r.summary.buildsWithAgentLoss === 1],
    ['the summary counts builds scanned and names the agents', r.summary.buildsScanned === 3 && r.summary.agentsInvolved.join(',') === 'A1,A2'],
    ['the warnings are counted by how many other jobs were running', JSON.stringify(r.summary.lowMemoryTasksByOtherJobsRunning) === '{"2":1}'],
    ['an empty input is an empty report, not a crash', (() => { const e = analyse([]); return e.lowMemory.length === 0 && e.summary.peakUsedPct === null; })()],
  ];
  let ok = 0;
  for (const [name, pass] of checks) { if (pass) ok += 1; else console.error(`  FAIL ${name}`); }
  console.log(`memory-report self-test: ${ok}/${checks.length} passed`);
  return ok === checks.length ? 0 : 1;
}

module.exports = { analyse, LOW_MEMORY, AGENT_LOST };

if (require.main === module) {
  process.exit(process.argv.includes('--self-test') ? selfTest() : (console.error('Usage: node scripts/lib/memory-report.cjs --self-test'), 2));
}
