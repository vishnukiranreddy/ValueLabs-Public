'use strict';
/**
 * tags — work item tag lists, as Azure DevOps stores them ("a; b; c").
 *
 * `ado.js update <id> tags <value>` sends an "add" on System.Tags, and Azure DevOps MERGES tags on
 * an add, so the CLI could put a tag on and never take it off (a keep-open tag, for one, stayed on
 * after an item's last slice shipped). `ado.js untag` reads the tags, drops one with tagsWithout and
 * REPLACES the field with what is left. Pure, so the offline tests can check it without a PAT.
 */

/** The tags in an Azure DevOps tag string, trimmed, empty ones dropped. */
function parseTags(value) {
  return String(value || '').split(';').map((t) => t.trim()).filter(Boolean);
}

/**
 * The tag string without `tag` (Azure DevOps compares tags without regard to case).
 * Returns { removed, remaining }: removed is false when the item did not carry the tag, and
 * remaining is the new tag string ('' when no tag is left).
 */
function tagsWithout(value, tag) {
  const want = String(tag || '').trim().toLowerCase();
  const before = parseTags(value);
  const keep = before.filter((t) => t.toLowerCase() !== want);
  return { removed: want !== '' && keep.length < before.length, remaining: keep.join('; ') };
}

module.exports = { parseTags, tagsWithout };
