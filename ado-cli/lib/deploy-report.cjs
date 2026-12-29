'use strict';
/**
 * deploy-report.cjs — #6300 (owner request 2026-11-19): the pure decisions behind
 * `ado.js deploy-report`, which says on each work item when its change reaches Dev and Production,
 * and closes it at the Dev deploy (#5276: passed the Dev deploy = done).
 *
 * Why the pipeline does it: the work item Deployment panel ("Report deployment status to Boards")
 * works for Classic release pipelines only, and this pipeline is YAML.
 *
 * Pure so `check-build-state.mjs --self-test` can pin every rule without Azure DevOps.
 */

/** Work item types this reports on. An Epic or Feature is the sum of its children, so not here. */
const REPORTED_TYPES = new Set(['Product Backlog Item', 'Bug', 'Task', 'User Story']);
/** States the Dev deploy moves to Done. Never New or To Do (work not started), never reopened. */
// The working states of the Basic (Doing), Scrum (Committed, In Progress) and Agile/CMMI (Active) processes.
const CLOSE_AT_DEV = new Set(['Doing', 'Committed', 'In Progress', 'Active']);

/**
 * An item shipped in slices carries this tag until its last slice ships. Its deploys are still
 * reported, but the Dev deploy does not close it, so an item is not closed at its first slice while
 * the rest is still to come. Take the tag off (ado.js untag <id> keep-open) with the last slice.
 */
const KEEP_OPEN_TAG = 'keep-open';
/** States that are finished. Reported on, never changed. */
const FINISHED = new Set(['Done', 'Closed', 'Removed']);

/**
 * PODGovernance #8590: tags that only mean something while an item is open. keep-open says more
 * slices are to come; impl-pending says the build is still to do. Both were left on finished items
 * (13 Done items kept keep-open on 2026-12-21), because only a session running untag removed them.
 * They come off when an item closes: at the Dev deploy, by ado.js state, or when deploy-report finds
 * a finished item still carrying one.
 */
const OPEN_ONLY_TAGS = [KEEP_OPEN_TAG, 'impl-pending'];

/** The open-only tags this tag string carries, as written on the item. */
function openOnlyTags(tags) {
  return String(tags || '').split(';').map((t) => t.trim()).filter((t) => OPEN_ONLY_TAGS.includes(t.toLowerCase()));
}
/** Tags of the bugs the pipeline files itself; they close only on a later green build. */
const PIPELINE_BUG_TAGS = ['pipeline-red', 'nightly-red'];

const ENV_LABEL = { dev: 'Dev', prod: 'Production' };

/**
 * The work items a commit SUBJECT names. The ones in brackets, such as "(#6297)" or
 * "(#6288, #6284)", are the commit's own; a number mentioned in passing outside them is not. Only
 * when a subject has no bracketed reference does any "#NNNN" in it count. The body is never read.
 */
function subjectRefs(subject) {
  const s = String(subject || '');
  const nums = (text) => [...text.matchAll(/(?:AB)?#(\d{1,7})\b/g)].map((m) => Number(m[1]));
  const bracketed = [...s.matchAll(/\(([^()]*#\d[^()]*)\)/g)].flatMap((m) => nums(m[1]));
  const found = bracketed.length ? bracketed : nums(s);
  return [...new Set(found)];
}

/**
 * PODGovernance #8590: the items a commit subject marks as their LAST slice, written as the item
 * number followed by the word last, such as "[#8575 last]" or "(#8575 last, #8576)". The Dev deploy
 * then takes keep-open off that item and closes it, so the tag no longer waits for a session to
 * remember ado.js untag (#8523 and #8509 said they were finished and kept the tag). Only an item the
 * subject names itself counts.
 */
function lastSliceRefs(subject) {
  const s = String(subject || '');
  const own = new Set(subjectRefs(s));
  const marked = [...s.matchAll(/(?:AB)?#(\d{1,7})\s+last\b/gi)].map((m) => Number(m[1]));
  return [...new Set(marked.filter((id) => own.has(id)))];
}

/** The items any commit in a `git log --format=%H%x1f%s` list marks as its last slice. */
function lastSlicesFromLog(log) {
  const ids = new Set();
  for (const line of String(log || '').split('\n')) {
    const subject = line.split('\x1f')[1];
    if (subject) for (const id of lastSliceRefs(subject)) ids.add(id);
  }
  return ids;
}

/**
 * The work items a list of commits names, each with the newest commit that named it.
 * `log` is `git log --format=%H%x1f%s` output, newest first.
 */
function itemsFromLog(log) {
  const items = new Map();
  for (const line of String(log || '').split('\n')) {
    if (!line.trim()) continue;
    const [sha, subject = ''] = line.split('\x1f');
    for (const id of subjectRefs(subject)) if (!items.has(id)) items.set(id, sha.trim());
  }
  return items;
}

/** The comment text, which is also how a second run sees it is already done. */
function deployComment(env, buildNumber, sha) {
  return `Deployed to ${ENV_LABEL[env]} in build ${buildNumber} (commit ${String(sha || '').slice(0, 9)}).`;
}

/** Whether a comment for this deploy is already on the item (the run was retried). */
function alreadyReported(commentTexts, env, buildNumber) {
  const marker = `Deployed to ${ENV_LABEL[env]} in build ${buildNumber} `;
  return (commentTexts || []).some((t) => String(t).includes(marker));
}

/**
 * What to do with one work item for one deploy: { comment, close, dropTags, reason }.
 * `wi` is { type, state, tags } (tags as AzDO gives them, "a; b"). `opts.lastSlice` is true when a
 * commit in the range marked this item's last slice (#8590). dropTags lists the tags to take off:
 * the open-only tags of an item this deploy closes, or of one already finished.
 */
function deployAction(wi, env, opts = {}) {
  const act = deployDecision(wi, env, opts);
  return { dropTags: [], ...act };
}

function deployDecision(wi, env, { lastSlice = false } = {}) {
  if (!wi) return { comment: false, close: false, reason: 'not found' };
  const tags = String(wi.tags || '').split(';').map((t) => t.trim().toLowerCase());
  if (PIPELINE_BUG_TAGS.some((t) => tags.includes(t))) {
    return { comment: false, close: false, reason: 'a pipeline bug: it closes on a green build' };
  }
  if (!REPORTED_TYPES.has(wi.type)) return { comment: false, close: false, reason: `a ${wi.type} is not reported` };
  if (wi.state === 'Removed') return { comment: false, close: false, reason: 'removed' };
  if (FINISHED.has(wi.state)) {
    const stale = openOnlyTags(wi.tags);
    return { comment: true, close: false, dropTags: stale, reason: `already ${wi.state}; never reopened${stale.length ? `; ${stale.join(', ')} taken off` : ''}` };
  }
  if (env === 'dev' && CLOSE_AT_DEV.has(wi.state) && tags.includes(KEEP_OPEN_TAG) && !lastSlice) {
    return { comment: true, close: false, reason: `left ${wi.state}: tagged ${KEEP_OPEN_TAG}, more to ship` };
  }
  const close = env === 'dev' && CLOSE_AT_DEV.has(wi.state);
  if (!close) return { comment: true, close, reason: `left ${wi.state}` };
  const kept = tags.includes(KEEP_OPEN_TAG);
  return { comment: true, close, dropTags: openOnlyTags(wi.tags), reason: kept ? `last slice shipped: ${KEEP_OPEN_TAG} taken off, passed the Dev deploy` : 'passed the Dev deploy' };
}

/**
 * PODGovernance #10269: the link that shows the run in the item's Development section. The Deployment
 * section takes Classic releases only. Dev and Production of one run are the same link.
 */
function buildLinkPatch(buildId) {
  return [{
    op: 'add',
    path: '/relations/-',
    value: { rel: 'ArtifactLink', url: `vstfs:///Build/Build/${buildId}`, attributes: { name: 'Integrated in build' } },
  }];
}

/** One line saying why a call failed. An HTTP refusal is { status, body }, with no message of its own. */
function whyFailed(e) {
  const text = e?.body?.message || e?.message || (e?.status ? `HTTP ${e.status}` : String(e));
  return String(text).split('\n')[0];
}

/** Whether a refused link only means the item has it already (Production after Dev, or a retried run). */
const linkAlreadyThere = (message) => /already exists/i.test(String(message || ''));

/** Whether this run's timeline counts as a deploy to `env`. Dev also needs the Smoke gate to pass. */
function deployedTo(eff, env) {
  if (!eff || eff.unknown) return false;
  if (env === 'prod') return eff.prodDeployed === true;
  const smoke = (eff.stages || []).find((s) => s.identifier === 'SmokeGate');
  return eff.devDeploy?.ran === true && smoke?.result === 'succeeded';
}

/**
 * #6462 (owner request 2026-11-21: "build and deployment in the work item should be updated"): the
 * Smoke gate's result when the Dev deploy jobs RAN but the gate did not pass, or null. Dev then runs
 * the change, yet deployedTo says no, so until #6462 nothing was said on the item: on 2026-11-21
 * builds 3353, 3354 and 3356 all deployed Dev, failed the gate, and fifteen items heard nothing.
 * Such a deploy is REPORTED (unverifiedDevComment) but never closes an item: #5276's "passed the Dev
 * deploy" still needs the gate.
 */
function devDeployUnverified(eff) {
  if (!eff || eff.unknown || eff.devDeploy?.ran !== true) return null;
  const smoke = (eff.stages || []).find((s) => s.identifier === 'SmokeGate');
  if (smoke?.result === 'succeeded') return null;
  return smoke?.result || smoke?.state || 'not run';
}

/** #6462: the comment for a Dev deploy whose Smoke gate did not pass. Starts like deployComment, so alreadyReported finds it. */
function unverifiedDevComment(buildNumber, sha, smokeResult) {
  return `${deployComment('dev', buildNumber, sha)} The Dev smoke gate did not pass (${smokeResult}), so this is not closed and has not gone to Production; a later run that passes the gate reports and closes it.`;
}

module.exports = {
  subjectRefs, itemsFromLog, lastSliceRefs, lastSlicesFromLog, openOnlyTags, OPEN_ONLY_TAGS, deployComment, alreadyReported, deployAction, deployedTo,
  devDeployUnverified, unverifiedDevComment, buildLinkPatch, linkAlreadyThere, whyFailed, ENV_LABEL, KEEP_OPEN_TAG,
};
