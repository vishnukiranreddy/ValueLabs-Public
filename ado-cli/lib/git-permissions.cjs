'use strict';
// Pure parts of `ado.js build-service-can-push` (PODGovernance #8589): the Git security token for a
// branch, and the verdict on whether the pipeline's build service may push to it. No network here.

/** Git security namespace and the bits this check reads. */
const GIT_NAMESPACE = '2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87';
const READ = 2;
const CONTRIBUTE = 4;
const BYPASS_PUSH_POLICIES = 128; // "Bypass policies when pushing" (PolicyExempt)

/** A branch as the Git namespace names it: each path part in UTF-16LE hex, each followed by a slash. */
function branchToken(projectId, repoId, branch) {
  const parts = String(branch).replace(/^refs\/heads\//, '').split('/').filter(Boolean)
    .map((p) => Buffer.from(p, 'utf16le').toString('hex'));
  return `repoV2/${projectId}/${repoId}/refs/heads/${parts.map((p) => `${p}/`).join('')}`;
}

/** One identity's effective bits -> what it may do. allow/deny are the ACL's effectiveAllow/Deny. */
function readBits(allow, deny) {
  const can = (bit) => ((allow || 0) & bit) !== 0 && ((deny || 0) & bit) === 0;
  return { read: can(READ), contribute: can(CONTRIBUTE), bypassPushPolicies: can(BYPASS_PUSH_POLICIES) };
}

/**
 * rows: [{ name, found, read, contribute, bypassPushPolicies, branchHasPolicy }]. A pipeline runs as
 * one of the two build services (project or collection scope, by the "limit job authorization scope"
 * setting). One with no Read on the repository cannot be the one a pipeline that checks it out runs
 * as, so it is left out; every other one must be able to push.
 */
function pushVerdict(rows, branch) {
  const found = rows.filter((r) => r.found && r.read);
  if (!found.length) return { ok: false, verdict: `no build service identity can read the repository; cannot tell whether a pipeline may push to ${branch}` };
  const blocked = found.filter((r) => !r.contribute || (r.branchHasPolicy && !r.bypassPushPolicies));
  if (!blocked.length) return { ok: true, verdict: `the build service may push to ${branch}` };
  const fix = blocked.map((r) => `${r.name}: ${!r.contribute ? 'Contribute' : 'Bypass policies when pushing'}`).join('; ');
  return { ok: false, verdict: `the build service may NOT push to ${branch}. In Project settings, Repositories, Security, set to Allow: ${fix}` };
}

function selfTest() {
  const fails = [];
  const eq = (name, a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) fails.push(`${name}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
  eq('main token', branchToken('P', 'R', 'main'), 'repoV2/P/R/refs/heads/6d00610069006e00/');
  eq('refs/heads/ prefix is dropped', branchToken('P', 'R', 'refs/heads/main'), branchToken('P', 'R', 'main'));
  eq('each path part is its own segment', branchToken('P', 'R', 'a/b'), 'repoV2/P/R/refs/heads/6100/6200/');
  eq('allowed', readBits(2 | 4 | 128, 0), { read: true, contribute: true, bypassPushPolicies: true });
  eq('deny beats allow', readBits(4, 4), { read: false, contribute: false, bypassPushPolicies: false });
  eq('not set is not allowed', readBits(0, 0), { read: false, contribute: false, bypassPushPolicies: false });
  eq('read and create tag only (34)', readBits(34, 0).contribute, false);
  const row = (o) => ({ name: 'B', found: true, read: true, contribute: true, bypassPushPolicies: false, branchHasPolicy: false, ...o });
  eq('can push', pushVerdict([row({})], 'main').ok, true);
  eq('no contribute', pushVerdict([row({ contribute: false })], 'main').ok, false);
  eq('a policy needs bypass', pushVerdict([row({ branchHasPolicy: true })], 'main').ok, false);
  eq('a policy with bypass', pushVerdict([row({ branchHasPolicy: true, bypassPushPolicies: true })], 'main').ok, true);
  eq('one of two blocked', pushVerdict([row({}), row({ name: 'C', contribute: false })], 'main').ok, false);
  eq('a missing identity is ignored', pushVerdict([row({}), row({ name: 'C', found: false, contribute: false })], 'main').ok, true);
  eq('none found', pushVerdict([row({ found: false })], 'main').ok, false);
  eq('an identity with no Read is not the one in use', pushVerdict([row({}), row({ name: 'C', read: false, contribute: false })], 'main').ok, true);
  eq('only identities without Read', pushVerdict([row({ read: false })], 'main').ok, false);
  eq('the fix names the setting', /Contribute/.test(pushVerdict([row({ contribute: false })], 'main').verdict), true);
  return fails;
}

module.exports = { GIT_NAMESPACE, READ, CONTRIBUTE, BYPASS_PUSH_POLICIES, branchToken, readBits, pushVerdict, selfTest };
