'use strict';
/**
 * keep-open-review.cjs — PODGovernance #8591: the pure decisions behind `ado.js keep-open-review`.
 *
 * keep-open holds an item shipped in slices open at the Dev deploy (#7326), and since #8590 a
 * "[#id last]" subject or a close takes it off. What still needed a person reading 70 items on
 * 2026-12-21: an item tagged at its claim that never shipped a slice (#8485), and items left idle for
 * weeks (#7848, #7849, #7851, #7884). This lists them; only a finished item's tag is safe to take off
 * without a person deciding.
 */

const FINISHED = new Set(['Done', 'Closed', 'Removed']);

/** Comments written by the pipeline or by a lease, not by someone working on the item. */
function isNoiseComment(text) {
  const t = String(text || '').replace(/<[^>]+>/g, ' ').trim();
  return /^Deployed to (Dev|Production) in build /.test(t);
}

/** The newest ISO date of a list, or null. */
function newest(dates) {
  const ok = (dates || []).filter(Boolean).map((d) => new Date(d)).filter((d) => !Number.isNaN(d.getTime()));
  return ok.length ? new Date(Math.max(...ok.map((d) => d.getTime()))).toISOString() : null;
}

/**
 * One item's verdict: { kind, reason }. kind is
 *   finished  — Done, Closed or Removed and still tagged: the tag can come off;
 *   noSlice   — open, and no commit subject on main names it: a claim tagged before any slice;
 *   idle      — open, and no commit or comment for `days` days;
 *   active    — open with recent work.
 * `item` is { state, lastCommit, lastComment } (ISO dates or null).
 */
function classify(item, now, days = 7) {
  if (FINISHED.has(item.state)) return { kind: 'finished', reason: `${item.state}, still tagged keep-open` };
  if (!item.lastCommit) return { kind: 'noSlice', reason: 'no commit subject on main names it: tagged before any slice shipped' };
  const last = newest([item.lastCommit, item.lastComment]);
  const ageDays = (new Date(now).getTime() - new Date(last).getTime()) / 86400000;
  if (ageDays >= days) return { kind: 'idle', reason: `no commit or comment for ${Math.floor(ageDays)} days` };
  return { kind: 'active', reason: `last work ${Math.floor(ageDays)} day(s) ago` };
}

/**
 * The newest commit date of each item a `git log --format=%H%x1f%cI%x1f%s` list names (newest
 * first), using deploy-report's own reading of a subject so the two agree on whose commit it is.
 */
function commitDatesFromLog(log, subjectRefs) {
  const dates = new Map();
  for (const line of String(log || '').split('\n')) {
    const [, date, subject] = line.split('\x1f');
    if (!subject) continue;
    for (const id of subjectRefs(subject)) if (!dates.has(id)) dates.set(id, date);
  }
  return dates;
}

module.exports = { classify, isNoiseComment, newest, commitDatesFromLog, FINISHED };
