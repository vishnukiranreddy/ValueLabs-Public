/**
 * build-state — classify an Azure DevOps build timeline.
 *
 * PURE ON PURPOSE. This lived inside `ado.js`'s `buildEffectiveState`, which fetches the
 * timeline over HTTP, so the classification could not be tested without a live build —
 * and `ado.js` has no tests at all. That is how the defect below survived.
 *
 * THE DEFECT THIS EXISTS TO PREVENT. "Parked on a manual approval" used to be decided by
 * a single condition: a `Checkpoint.Approval` record in state `inProgress`. On that
 * basis the tool asserted *"it is NOT still building"* — a claim with no check behind it.
 * On 2026-09-04, build 2081 reported exactly that while
 * `CD - Deploy to Production` was `running`.
 *
 * Why that is dangerous rather than merely wrong: there is a standing user-approved rule
 * to CANCEL a parked build once `main` has moved past its commit (a parked build can
 * hold the `trigger: batch` queue). For 2081 the rule's other preconditions both held, so
 * acting on the tool's own note would have cancelled a LIVE PRODUCTION DEPLOY. The memory
 * `feedback_parked_build_cancel_policy` records builds 2035 and 2036 hitting this within
 * one hour and being described identically; 2081 was the third. Systematic, not a fluke.
 *
 * THE RULE: a build is PARKED only when an approval is pending AND nothing is executing.
 * An approval pending alongside a running stage is simply RUNNING — which is the truthful
 * answer for every caller at once (builds-queued, build-status, ci-health's
 * `blockedByApproval`, and the zombie reaper, which must never treat a live deploy as an
 * idle parked run).
 */

/** Timeline states that mean "this is executing right now". */
const EXECUTING = new Set(['inProgress', 'running']);

/**
 * ⚠ THE DECISION IS TAKEN FROM `executingCount`, NEVER FROM `runningStages.length`.
 *
 * Those two numbers are not the same, and the difference is a live reintroduction of the
 * very hazard above. `runningStages` is a list of stage NAMES, so it drops any executing
 * stage whose `name` is missing or empty. Deciding from its length meant a stage that was
 * genuinely `inProgress` but nameless classified as PARKED — and a caller acting on the
 * standing cancel rule would then have cancelled a live deploy, which is exactly what this
 * module exists to prevent.
 *
 * It survived because the fixture ASSERTED the buggy answer while its comment argued the
 * correct one ("the name filter only affects REPORTING, never the decision"). It did not;
 * now it does. Keep the split: count for the decision, names for the message.
 *
 * @param {Array<{type?:string,state?:string,result?:string,name?:string}>} records
 *        raw `timeline.records` from the AzDO API.
 * @returns {{approvalPending:boolean, runningStages:string[], executingCount:number,
 *           awaitingApproval:boolean}}
 */
function classifyTimeline(records) {
  const rows = Array.isArray(records) ? records : [];

  // Every executing stage, named or not. This is the safety-relevant set.
  const executing = rows.filter((r) => r && r.type === 'Stage' && EXECUTING.has(r.state));

  // Reporting only — a nameless stage cannot be printed, but it still counts above.
  const runningStages = executing
    .map((r) => r.name)
    .filter((n) => typeof n === 'string' && n.length > 0);

  const approvalPending = rows.some(
    (r) => r && r.type === 'Checkpoint.Approval' && r.state === 'inProgress',
  );

  return {
    approvalPending,
    runningStages,
    executingCount: executing.length,
    // The whole point: BOTH conditions, never the approval alone — and the second
    // condition counts EXECUTION, not labels.
    awaitingApproval: approvalPending && executing.length === 0,
  };
}

/**
 * May `build-cancel` proceed?
 *
 * WHY THIS IS A FUNCTION AND NOT AN `if`. Until now `cmdBuildCancel` was four lines: it
 * PATCHed `status: 'cancelling'` onto whatever id it was handed, with no check of any
 * kind. The rule about WHICH builds may be cancelled lived only in prose, in three rule
 * files — and this repo's recorded history is that a rule enforced by nothing gets broken,
 * including by whoever wrote it down (once nineteen commits in a row; once twice in one day,
 * the second time by the session that had just extended the note about it).
 *
 * A near miss prompted it: the documented test passed for a build whose
 * `CD Gate` was `inProgress`, and only a manual cross-check of two unrelated builds caught
 * it. The thing being protected — an interrupted Production deploy — is irreversible and
 * externally visible.
 *
 * ⚠ REFUSE BY DEFAULT, NEVER REFUSE ABSOLUTELY. The rule files document two legitimate
 * cancels of a RUNNING build: a stale-fork PR build heading for an approval gate (it must
 * never reach one), and a stuck `PublishCoverage`/`CoverageGate` holding the single shared
 * agent. A hard refusal would break both, and a guard that fires on correct work gets
 * switched off. Hence `force`.
 *
 * ⚠ `notStarted` IS SAFE, and reading the timeline would say otherwise. AzDO
 * pre-populates stage records as `inProgress` at queue time, so a build no agent has
 * picked up reports stages executing. The build's own status is authoritative; the
 * timeline is not. Getting this backwards would refuse exactly the cancel that is always
 * safe.
 *
 * @param {{force?:boolean, rawStatus?:string, unknown?:boolean, awaitingApproval?:boolean,
 *          executingCount?:number, runningStages?:string[]}} state
 * @returns {{allowed:boolean, code:string, reason:string}}
 */
function cancelDecision(state) {
  const s = state || {};
  const names = Array.isArray(s.runningStages) && s.runningStages.length
    ? s.runningStages.join(', ')
    : `${s.executingCount || 0} unnamed stage(s)`;

  // An explicit override wins over everything below, and says so out loud.
  if (s.force) {
    return { allowed: true, code: 'forced', reason: 'refusal overridden with --force — caller asserts this cancel is intended' };
  }

  // A finished build cannot be cancelled, and AzDO accepts the call anyway with a 200
  // that changes nothing — so without this the no-op returns through the SUCCESS path.
  if (s.rawStatus === 'completed') {
    return { allowed: false, code: 'already-completed', reason: 'this build has already COMPLETED — cancelling it would be a silent no-op (AzDO answers 200 and changes nothing)' };
  }

  // the timeline lies for a queued build; the raw status does not.
  if (s.rawStatus === 'notStarted') {
    return { allowed: true, code: 'not-started', reason: 'queued and not picked up by an agent — nothing is executing, so cancelling is safe' };
  }

  // Fail CLOSED. A guard that cannot read its input must never answer "go ahead".
  if (s.unknown) {
    return { allowed: false, code: 'timeline-unreadable', reason: 'the build timeline could not be read, so whether a stage is executing is UNKNOWN — refusing rather than guessing' };
  }

  if (s.awaitingApproval) {
    return { allowed: true, code: 'parked', reason: 'parked on a manual approval with NO stage executing — the standing cancel rule applies' };
  }

  if (s.executingCount > 0) {
    return { allowed: false, code: 'executing', reason: `a stage is EXECUTING (${names}) — cancelling could interrupt a live deploy` };
  }

  // inProgress, nothing executing, no approval pending: between stages, or winding down.
  // Not obviously dangerous, but not the documented case either — so the destructive
  // action stays behind the override.
  return { allowed: false, code: 'not-parked', reason: 'the build is still in progress and is NOT parked on an approval — the standing rule does not cover this' };
}

/**
 * Has AzDO not yet handed this build to an agent?
 *
 * ⚠ THE TIMELINE CANNOT ANSWER THIS, and that is the whole reason the function exists.
 * AzDO PRE-POPULATES stage records as `inProgress` at queue time, so
 * `classifyTimeline` sees `executingCount > 0` for a build nothing is executing, and every
 * caller that asks "is anything running?" is told YES.
 *
 * `cancelDecision` above already knew this — *"the build's own status is authoritative; the
 * timeline is not"* — but the insight stopped at the cancel path. The REPORTING path fell
 * through `if (completed) … else 'running'` with no `notStarted` arm, so `build-status`,
 * `builds` and `builds-queued` all labelled a queued build **running**.
 *
 * ⚠ WHY THAT MATTERS RATHER THAN BEING COSMETIC. CLAUDE.md's parked-build rule tells a
 * reader to check whether any build reads `effective: running` before acting on a STARVED
 * verdict, *"because the premise the cancel rests on (nothing can start until this clears)
 * is false"* if one does. A queued build reporting `running` INVERTS that check: a genuinely
 * stalled queue reads as flowing, and the build actually holding it is left in place.
 * Measured live on build 2244 — `rawStatus: notStarted`, `effective: running`, 41 minutes
 * after queueing with no agent — which is how this was found.
 *
 * Callers should treat this as the FIRST arm: a build that has not started cannot be failing,
 * parked, or executing, so no later branch can be more truthful than the raw status.
 *
 * @param {string|undefined} rawStatus the build's own `status` field, NOT a timeline state.
 * @returns {boolean}
 */
function isQueuedNotStarted(rawStatus) {
  return rawStatus === 'notStarted';
}

/** The label every caller uses for that state, so three call sites cannot invent three words. */
const QUEUED_LABEL = 'queued-no-agent';

/**
 * how far is Production behind main?  Pure, so check-build-state can pin it.
 *
 * `lastDeploy` is the newest build whose Production deploy JOBS ran, or null when none
 * was found in the builds scanned. `commitsBehind` is the trigger-path commit count on main since
 * that build's commit, or null when git could not answer. Either unknown makes the verdict
 * UNKNOWN, never CURRENT: a missing number must not read as "nothing to ship".
 *
 * @returns {{ status: 'current'|'behind'|'unknown', text: string }}
 */
function prodLagVerdict({ lastDeploy, commitsBehind, skippedSince, scanned, nowMs }) {
  if (!lastDeploy) {
    return { status: 'unknown', text: `no Production deploy found in the last ${scanned} build(s); Production is at least that far behind, and how far is UNKNOWN` };
  }
  const finished = Date.parse(lastDeploy.finishTime || '');
  const ageHours = Number.isFinite(finished) ? Math.round(((nowMs - finished) / 3600000) * 10) / 10 : null;
  const age = ageHours === null ? 'at an unknown time' : ageHours < 48 ? `${ageHours} h ago` : `${Math.round(ageHours / 24 * 10) / 10} days ago`;
  const head = `Production last deployed with build ${lastDeploy.buildNumber} (${lastDeploy.id}, commit ${lastDeploy.commit}) ${age}`;
  if (commitsBehind === null || commitsBehind === undefined || !Number.isFinite(commitsBehind)) {
    return { status: 'unknown', text: `${head}; ${skippedSince} build(s) since did not deploy; commits since are UNKNOWN (git could not count them)` };
  }
  if (commitsBehind === 0) {
    return { status: 'current', text: `${head}; main has no trigger-path commit since, so Production runs what main has` };
  }
  return { status: 'behind', text: `${head}; ${commitsBehind} trigger-path commit(s) on main are not in Production, and ${skippedSince} build(s) since did not deploy it` };
}

/**
 * the commit on main that a rewritten-away commit became. After the 2026-10-12 history
 * rewrite every commit got a new id, so a build's sourceVersion from before it is not on main and
 * `<old>..origin/main` counts nearly the whole history. The rewrite kept every subject, so the
 * newest main commit with the SAME subject is its twin. `mainLog` is `git log --format=%H%x1f%s`
 * output, newest first. Null when the subject is empty or nothing on main carries it.
 */
function rewrittenTwin(subject, mainLog) {
  const want = String(subject || '').trim();
  if (!want) return null;
  for (const line of String(mainLog || '').split('\n')) {
    const at = line.indexOf('\x1f');
    if (at > 0 && line.slice(at + 1).trim() === want) return line.slice(0, at);
  }
  return null;
}

/**
 * #7094 (owner rule 2026-11-27): a build may be queued only when no other build of the pipeline is
 * running or waiting. With one VM agent (#7024) a second run only queues behind the first, and on
 * 2026-11-27 four runs (3453 to 3456) shared the agent until they had to be cancelled.
 *
 * `builds` are the pipeline's builds as AzDO lists them ({id, status, sourceBranch}). A build in any
 * status but `completed` counts, `cancelling` included: a cancelled job can keep the agent until it
 * ends. `force` is the emergency override and needs a reason, like build-cancel's --force.
 */
const QUEUE_BLOCKING_STATUSES = ['inProgress', 'notStarted', 'cancelling', 'postponed'];
function queueDecision({ builds, force = false, reason = '' }) {
  const blockers = (builds || [])
    .filter((b) => b && QUEUE_BLOCKING_STATUSES.includes(String(b.status)))
    .map((b) => ({ id: b.id, status: b.status, branch: String(b.sourceBranch || '').replace(/^refs\/heads\//, '') }))
    .sort((x, y) => x.id - y.id);
  if (blockers.length === 0) return { allow: true, blockers };
  if (force && String(reason).trim() !== '') return { allow: true, forced: true, blockers, reason: String(reason).trim() };
  if (force) return { allow: false, blockers, why: '--force needs a reason: build-queue <branch> --force "<why>"' };
  return {
    allow: false,
    blockers,
    why: `refused (#7094): ${blockers.length} build(s) already running or queued: ${blockers.map((b) => `${b.id} (${b.status}, ${b.branch})`).join(', ')}. Queue again when they have finished, or add --force "<why>" for an emergency.`,
  };
}

/**
 * #7603: a manual run queued shortly before an E2E release makes that release cancel itself (the
 * release skips itself while an older run is in progress, #7105), and the next E2E release is hours
 * away. So `build-queue` on main turns runE2E on by itself when an E2E release hour falls within the
 * next `windowMinutes`. An explicit runE2E (true or false) is always kept. Another branch is untouched.
 *
 * `now` is a Date (UTC hours are used), `params` are the template parameters already given,
 * `hours` the UTC hours of the E2E releases (the 02, 08, 14 and 20 UTC releases by default).
 * Both ends count: exactly `windowMinutes` before a release is inside, and so is the release minute.
 */
const DEFAULT_E2E_RELEASE_HOURS = [2, 8, 14, 20];
function e2eWindowDecision({ branch = 'main', now, params = {}, hours = DEFAULT_E2E_RELEASE_HOURS, windowMinutes = 120 }) {
  const b = String(branch || '').replace(/^refs\/heads\//, '');
  if (b !== 'main') return { add: false, why: 'not main: left as given' };
  if (params && Object.prototype.hasOwnProperty.call(params, 'runE2E')) {
    return { add: false, why: `runE2E=${params.runE2E} was given: kept` };
  }
  const t = now instanceof Date ? now : new Date(now);
  const minuteOfDay = t.getUTCHours() * 60 + t.getUTCMinutes();
  let soonest = null;
  for (const h of hours || []) {
    let wait = h * 60 - minuteOfDay;
    if (wait < 0) wait += 24 * 60;
    if (soonest === null || wait < soonest.wait) soonest = { hour: h, wait };
  }
  if (soonest === null || soonest.wait > windowMinutes) {
    return { add: false, why: soonest === null ? 'no E2E release hours are set' : `the next E2E release (${String(soonest.hour).padStart(2, '0')}:00 UTC) is ${soonest.wait} minutes away, outside the ${windowMinutes}-minute window` };
  }
  return {
    add: true,
    hour: soonest.hour,
    minutesAway: soonest.wait,
    why: `#7603: the ${String(soonest.hour).padStart(2, '0')}:00 UTC release (which runs E2E) is ${soonest.wait} minutes away, so runE2E=true was added; without it that release would cancel itself behind this run. Pass runE2E=false to keep it off.`,
  };
}

/**
 * The UTC times ("03:00") of a project's release runs, read from the `schedules:` block of its
 * pipeline YAML, so no project's hours are written into this shared file. A release schedule is one
 * whose displayName contains "release", the word the pipelines' change detection matches too.
 * Returns [] when there is none, or when any release cron cannot be read: part of a list would
 * read as the whole of it.
 */
function releaseTimes(yml) {
  const lines = String(yml || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^schedules:\s*(#.*)?$/.test(l));
  if (start === -1) return [];
  const entries = [];
  for (const line of lines.slice(start + 1)) {
    if (/^[^\s#-]/.test(line)) break; // the next top-level key; a list item may sit in column 0
    const m = /^\s*(-\s+)?(cron|displayName):\s*(?:"([^"]*)"|'([^']*)'|(.*?))\s*(?:\s#.*)?$/.exec(line);
    if (/^\s*-\s+(cron|displayName):/.test(line)) entries.push({});
    if (m && entries.length) entries[entries.length - 1][m[2]] = m[3] ?? m[4] ?? m[5];
  }
  const times = new Set();
  for (const e of entries.filter((x) => /release/i.test(x.displayName || ''))) {
    const [minute, hour] = String(e.cron || '').trim().split(/\s+/);
    const hours = cronHours(hour);
    if (!/^[0-5]?\d$/.test(minute || '') || !hours) return [];
    for (const h of hours) times.add(`${String(h).padStart(2, '0')}:${minute.padStart(2, '0')}`);
  }
  return [...times].sort();
}

/** The hours a cron hour field names (lists, ranges and steps), or null when it is not valid. */
function cronHours(field) {
  const hours = [];
  for (const part of String(field || '').split(',')) {
    const m = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) return null;
    const from = m[1] === undefined ? 0 : Number(m[1]);
    const to = m[2] !== undefined ? Number(m[2]) : m[1] === undefined || m[3] !== undefined ? 23 : from;
    const step = m[3] === undefined ? 1 : Number(m[3]);
    if (from > to || to > 23 || step < 1) return null;
    for (let h = from; h <= to; h += step) hours.push(h);
  }
  return hours;
}

module.exports = { releaseTimes, e2eWindowDecision, DEFAULT_E2E_RELEASE_HOURS, classifyTimeline, cancelDecision, EXECUTING, isQueuedNotStarted, QUEUED_LABEL, prodLagVerdict, rewrittenTwin, queueDecision, QUEUE_BLOCKING_STATUSES };
