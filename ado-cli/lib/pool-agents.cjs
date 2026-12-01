'use strict';
/**
 * scripts/lib/pool-agents.cjs — a build pool's agents, read for a person deciding whether a
 * waiting job waits for a BUSY agent, an OFFLINE one, or a DISABLED one. PURE: it takes the agent list
 * the distributedtask API returns (with includeAssignedRequest and includeLastCompletedRequest) and a
 * clock, and returns the summary `ado.js agents` prints.
 *
 * Born from an investigation whose first reading named three agents as offline when two of them had not taken a
 * job in weeks and the third was back: telling those apart meant reading the Initialize job log of
 * twenty builds.
 */

function minutesBetween(fromIso, nowMs) {
  const t = Date.parse(fromIso || '');
  return Number.isFinite(t) ? Math.round((nowMs - t) / 60000) : null;
}

function jobOf(req, nowMs, field) {
  if (!req) return null;
  const owner = req.owner || {};
  const def = req.definition || {};
  return {
    build: Number(owner.id) || null,
    pipeline: def.name || null,
    result: req.result || null,
    at: req[field] || null,
    minutesAgo: minutesBetween(req[field], nowMs),
  };
}

function summarise(agents, nowMs) {
  const rows = (agents || []).map((a) => {
    const caps = a.systemCapabilities || {};
    return {
      name: a.name,
      status: a.status || 'unknown',
      enabled: a.enabled !== false,
      machine: caps['Agent.ComputerName'] || null,
      version: a.version || null,
      running: jobOf(a.assignedRequest, nowMs, 'assignTime'),
      lastFinished: jobOf(a.lastCompletedRequest, nowMs, 'finishTime'),
    };
  }).sort((x, y) => String(x.name).localeCompare(String(y.name)));

  const offline = rows.filter((r) => r.status !== 'online').map((r) => r.name);
  const disabled = rows.filter((r) => !r.enabled).map((r) => r.name);
  const ready = rows.filter((r) => r.status === 'online' && r.enabled);
  const busy = ready.filter((r) => r.running).length;

  let verdict;
  if (rows.length === 0) verdict = 'NO AGENTS — the pool holds none, or none could be read';
  else if (ready.length === 0) verdict = 'NONE READY — every agent is offline or disabled, so no job can start';
  else {
    verdict = `${ready.length} of ${rows.length} agent(s) online and enabled, ${busy} busy`;
    if (offline.length) verdict += `; OFFLINE: ${offline.join(', ')}`;
    if (disabled.length) verdict += `; DISABLED: ${disabled.join(', ')}`;
  }
  return { verdict, online: ready.length, busy, offline, disabled, agents: rows };
}

// the build pool's verdict, extended with the deployment environments' VM agents, which every
// deploy job waits for. An environment none of whose agents is online and enabled is named loudly.
function withEnvironments(buildVerdict, environments) {
  if (!environments || environments.length === 0) return buildVerdict;
  const notReady = environments.filter((e) => e.online === 0).map((e) => e.environment);
  if (notReady.length) return `${buildVerdict}; ENVIRONMENT(S) WITH NO READY VM AGENT, so their deploys cannot start: ${notReady.join(', ')}`;
  return `${buildVerdict}; every environment's VM agent is online (${environments.map((e) => e.environment).join(', ')})`;
}

module.exports = { summarise, withEnvironments };
