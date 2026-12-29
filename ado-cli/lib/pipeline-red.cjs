/**
 * pipeline-red.cjs — does this pipeline run on `main` count as RED, and which stages?
 *
 * OWNER DIRECTIVE 2026-09-30: full test suites no longer run on a developer's or agent's machine;
 * the AzDO pipeline is the full run. So a failed run must reach an agent by itself, as a
 * Priority 1 Bug that the next agent picks up before anything else. `ado.js pipeline-alert` asks
 * this module, and `scripts/check-pipeline-watch.mjs` pins it with fixtures.
 *
 * A pure function over what `ado.js build-status` already reads: the build's own status and the
 * timeline's Stage records (`identifier`, `result`). No network, so every decision is fixtured.
 *
 * WHAT COUNTS AS RED
 *  - a stage whose result is `failed`;
 *  - a stage whose result is `canceled` WHILE THE RUN ITSELF WAS NOT CANCELLED. A job that hits its
 *    timeout lands on `canceled`, and that is a failure somebody must look at.
 *  - a CANCELLED run is red only if a stage genuinely FAILED. The fail-fast step (below)
 *    cancels the rest of a run the moment a job fails, so "cancelled" no longer means "a person
 *    stopped it", and the failed stage it leaves behind is the evidence. A run cancelled with
 *    nothing failed (status `cancelling`, or result `canceled`, and no `failed` stage) is still not
 *    red, and its `canceled` stages are not counted, because the cancel itself caused them.
 *  - EXCEPT a stage that holds a failed JOB (`hasFailedJob`, stagesWithFailedJob below): when the cancel
 *    also stops another job of that stage, Azure DevOps records the stage as `canceled`, not `failed`.
 *  - NOT `skipped`: a stage whose condition was false (a docs-only push, a lapsed Production
 *    approval) did not fail.
 *  - NOT `succeededWithIssues`: the E2E stage lands there routinely, which is why an earlier watcher
 *    refused to promote it (alert fatigue gets a watcher ignored).
 *
 *  - while the watcher runs, the build still reads as in progress even after a cancel, so its status
 *    and result alone cannot tell a cancel from a timeout. `cancelRequested` (wasCancelRequested,
 *    below) can: Azure DevOps writes who cancelled the build on each job the cancel stopped.
 *
 * The watcher stages themselves (`PipelineWatch`, `NightlyWatch`) are never counted: the one
 * running is still in progress, and the other belongs to a different kind of run.
 */
'use strict';

const WATCH_STAGES = new Set(['PipelineWatch', 'NightlyWatch']);

/**
 * #7136: the build tag a scheduled release sets on itself just before it cancels itself because an
 * older run is still going (#7105, scripts/ci-wait-for-turn.mjs). That run is not a failure. The run
 * status cannot say so reliably: build 3475's watcher, which keeps running after the cancel
 * (always()), read the run as neither `cancelling` nor `canceled` and filed #7136 for its two
 * cancelled stages. The tag is set by the run itself, so it cannot be mistaken for a timeout.
 */
const RELEASE_SKIPPED_TAG = 'release-skipped';

/**
 * Did somebody, or a step, cancel this build? Read from its timeline records: each job a cancel
 * stops carries "The build was canceled by <name>." A job that ran out of time says something else.
 */
function wasCancelRequested(records) {
  return (records || []).some((r) => ((r && r.issues) || []).some((i) => /^The build was canceled by /i.test(String((i && i.message) || ''))));
}

/** The identifiers of the stages that hold a job whose result is `failed` (a job reads `<stage>.<job>...`). */
function stagesWithFailedJob(records) {
  return new Set((records || [])
    .filter((r) => r && r.type === 'Job' && String(r.result || '').toLowerCase() === 'failed')
    .map((r) => String(r.identifier || '').split('.')[0]));
}

/**
 * @param {{ rawStatus?: string, rawResult?: string, cancelRequested?: boolean, stages?: Array<{ identifier?: string, name?: string, result?: string|null, hasFailedJob?: boolean }> }} build
 * @returns {{ red: boolean, reason: string, stages: Array<{ identifier: string, name: string, result: string }> }}
 */
function pipelineRedDecision(build) {
  // #7136: a release that skipped itself is not red, whatever its stages and status read.
  if (Array.isArray(build && build.tags) && build.tags.includes(RELEASE_SKIPPED_TAG)) {
    return { red: false, reason: 'the scheduled release skipped itself because an older run was still going (#7105), which is not a failure', stages: [] };
  }
  const status = String(build && build.rawStatus || '').toLowerCase();
  const result = String(build && build.rawResult || '').toLowerCase();
  const runCancelled = status === 'cancelling' || result === 'canceled' || (build && build.cancelRequested) === true;
  const notRed = runCancelled ? 'the run was cancelled and no stage failed, which is not a failure' : 'no stage failed';
  const stages = Array.isArray(build && build.stages) ? build.stages : null;
  if (!stages) {
    return { red: false, reason: runCancelled ? 'the run was cancelled, which is not a failure' : 'no stage records were readable', stages: [] };
  }
  // on a cancelled run only a FAILED stage counts; its `canceled` stages are the cancel's own doing.
  const redResults = runCancelled ? ['failed'] : ['failed', 'canceled'];
  const redStages = stages
    .filter((s) => s && !WATCH_STAGES.has(String(s.identifier || '')))
    .map((s) => ({
      identifier: String(s.identifier || ''), name: String(s.name || s.identifier || ''),
      result: runCancelled && s.hasFailedJob === true ? 'failed' : String(s.result || '').toLowerCase(),
    }))
    .filter((s) => redResults.includes(s.result));
  if (redStages.length === 0) return { red: false, reason: notRed, stages: [] };
  return {
    red: true,
    reason: redStages.map((s) => `${s.name} (${s.result})`).join(', '),
    stages: redStages,
  };
}

/**
 * The stages the fail-fast step may interrupt: they build and test, and write to nothing shared.
 * An ALLOWLIST on purpose. Every deploy, the smoke gates, the HTTPS step, E2E and the database
 * refresh are left out, and so is any stage added later until somebody vets it, so an unknown
 * stage means NO cancel. MockupSequence is left out too: its last job copies the mockup to IIS.
 */
const SAFE_TO_CANCEL = new Set(['CI', 'PublishCoverage', 'CoverageGate']);
const EXECUTING_STATES = new Set(['inprogress', 'running']);

/**
 * may the fail-fast step cancel the rest of this run?
 *
 * The step runs at the end of a MockupSequence or CI job, only when that job has failed, and
 * cancels the run so PipelineWatch (always()) files its Priority 1 bug within minutes instead of
 * after the slowest stage. Cancelling interrupts whatever else is executing, so every OTHER
 * executing stage must be in SAFE_TO_CANCEL. The failing job's own stage (`selfStage`, from
 * $(System.StageName)) is always allowed: it has already failed.
 *
 * Refuses for anything that is not a push or manual run of main (a PR build is not watched; a
 * scheduled run belongs to NightlyWatch and may be restoring a database), for a run that is not in
 * progress, and when the timeline cannot be read (fail CLOSED, as cancelDecision does).
 * #6410: except the RELEASE run (`release`: the run carries the 'release' build tag), which is the
 * even-hour schedule that replaced the push run; it is watched by PipelineWatch as a push run was.
 *
 * @param {{ rawStatus?: string, sourceBranch?: string, reason?: string, release?: boolean, selfStage?: string,
 *           stages?: Array<{ identifier?: string, name?: string, state?: string }> | null }} input
 * @returns {{ allowed: boolean, code: string, reason: string }}
 */
function failFastDecision(input) {
  const s = input || {};
  const no = (code, reason) => ({ allowed: false, code, reason });
  if (String(s.rawStatus || '') !== 'inProgress') return no('not-running', `the run is ${s.rawStatus || 'in an unknown state'}, not in progress`);
  if (String(s.sourceBranch || '') !== 'refs/heads/main') return no('not-main', `the run is on ${s.sourceBranch || 'an unknown branch'}, not main`);
  const why = String(s.reason || '').toLowerCase();
  if (why === 'pullrequest') return no('pull-request', 'a pull request build is not watched');
  if (why === 'schedule' && !s.release) return no('scheduled', 'a scheduled run belongs to NightlyWatch and may be restoring a database');
  if (!Array.isArray(s.stages)) return no('timeline-unreadable', 'the timeline could not be read, so what is executing is unknown');
  const self = String(s.selfStage || '');
  const blocking = s.stages
    .filter((st) => st && EXECUTING_STATES.has(String(st.state || '').toLowerCase()))
    .filter((st) => !WATCH_STAGES.has(String(st.identifier || '')))
    .filter((st) => !self || String(st.identifier || '') !== self)
    .filter((st) => !SAFE_TO_CANCEL.has(String(st.identifier || '')));
  if (blocking.length) {
    const names = blocking.map((st) => st.identifier || st.name || '(unnamed stage)').join(', ');
    return no('unsafe-stage-executing', `${names} is executing, and cancelling could interrupt a deploy or a database write`);
  }
  return { allowed: true, code: 'cancel', reason: `a job in ${self || 'this run'} failed and nothing unsafe is executing` };
}

module.exports = { pipelineRedDecision, wasCancelRequested, stagesWithFailedJob, failFastDecision, SAFE_TO_CANCEL, WATCH_STAGES, RELEASE_SKIPPED_TAG };
