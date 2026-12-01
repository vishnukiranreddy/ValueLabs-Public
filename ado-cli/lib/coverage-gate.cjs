/**
 * coverage-gate.cjs — read the verdict of CI's "Coverage quality gate" step from its log.
 *
 * WHY. A local coverage hook used to compute
 * the pooled figure from the LOCAL Cobertura files. Once local full suites were ruled out, those
 * files are stale or partial: on 2026-10-04 the api one was a scoped run of 118 branches out of
 * ~10,500, the hook computed 95.4% and denied, while CI's own gate passed at 96.36.
 * The owner's decision: keep the hook, but take the numbers from CI's gate.
 *
 * The gate prints lines like these (timestamps stripped by the parser):
 *   api : line 99.54% (floor 99%)  branch 97.06% (floor 97%)
 *   mcp : no coverage report — package not rebuilt in this run, skipping (not treated as 0%)
 *   AGGREGATE (all 3 packages) -> line 99.32%  branch 96.37%  (minimum 96%)
 *   AGGREGATE: skipped — only [api, web] rebuilt in this run. ...
 *   Coverage quality gate PASSED.
 *
 * `passed` comes from the step's OWN closing line, never from comparing numbers here: the gate is
 * the authority, and re-deriving its rule in a second place is how two copies drift.
 * Unreadable is `null`, never false and never true: unmeasured is not a verdict.
 */
'use strict';

const PKG = /\b(api|web|mcp)\s*:\s*line\s+([\d.]+)%\s*\(floor\s+([\d.]+)%\)\s+branch\s+([\d.]+)%\s*\(floor\s+([\d.]+)%\)/;
const PKG_SKIPPED = /\b(api|web|mcp)\s*:\s*no coverage report\b/;
const AGG = /AGGREGATE\b[^\n]*?->\s*line\s+([\d.]+)%\s+branch\s+([\d.]+)%\s*\(minimum\s+([\d.]+)%\)/;
const AGG_SKIPPED = /AGGREGATE:\s*skipped\b/;
const VERDICT = /Coverage quality gate (PASSED|FAILED)\b/g;

function parseGateLog(text) {
  const lines = String(text || '').split(/\r?\n/);
  const packages = {};
  let aggregate = null;
  for (const raw of lines) {
    const line = raw.replace(/^\S*Z\s+/, ''); // drop the ISO timestamp AzDO prefixes
    let m = PKG.exec(line);
    if (m) {
      packages[m[1]] = { line: Number(m[2]), lineFloor: Number(m[3]), branch: Number(m[4]), branchFloor: Number(m[5]) };
      continue;
    }
    m = PKG_SKIPPED.exec(line);
    if (m) { packages[m[1]] = { skipped: true }; continue; }
    m = AGG.exec(line);
    if (m) { aggregate = { line: Number(m[1]), branch: Number(m[2]), min: Number(m[3]) }; continue; }
    if (AGG_SKIPPED.test(line)) aggregate = { skipped: true };
  }
  // The LAST verdict line wins: the step echoes its own name in a header and the log can repeat.
  const verdicts = [...String(text || '').matchAll(VERDICT)];
  const passed = verdicts.length ? verdicts[verdicts.length - 1][1] === 'PASSED' : null;
  return { readable: passed !== null, passed, packages, aggregate };
}

module.exports = { parseGateLog };

if (require.main === module && process.argv.includes('--self-test')) {
  let failed = 0;
  let total = 0;
  const check = (name, actual, expected) => {
    total += 1;
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      console.error(`  FAIL ${name}\n    expected ${JSON.stringify(expected)}\n    actual   ${JSON.stringify(actual)}`);
      failed += 1;
    }
  };
  const T = '2026-10-04T19:15:21.9349698Z ';
  // Real lines from build 2585 / 2580.
  const full = [
    `${T}##[section]Starting: Coverage quality gate (per-package floors + aggregate)`,
    `${T}api : line 99.54% (floor 99%)  branch 97.06% (floor 97%)`,
    `${T}web : line 99.01% (floor 98%)  branch 95.79% (floor 95%)`,
    `${T}mcp : line 99.64% (floor 99%)  branch 98.74% (floor 97%)`,
    `${T}AGGREGATE (all 3 packages) -> line 99.32%  branch 96.37%  (minimum 96%)`,
    `${T}Coverage quality gate PASSED.`,
    `${T}##[section]Finishing: Coverage quality gate (per-package floors + aggregate)`,
  ].join('\r\n');
  const r = parseGateLog(full);
  check('passed', r.passed, true);
  check('readable', r.readable, true);
  check('api numbers', r.packages.api, { line: 99.54, lineFloor: 99, branch: 97.06, branchFloor: 97 });
  check('aggregate', r.aggregate, { line: 99.32, branch: 96.37, min: 96 });

  const partial = [
    `${T}api : line 99.54% (floor 99%)  branch 97.08% (floor 97%)`,
    `${T}mcp : no coverage report — package not rebuilt in this run, skipping (not treated as 0%)`,
    `${T}AGGREGATE: skipped — only [api, web] rebuilt in this run. The project-level aggregate is enforced on the next full run.`,
    `${T}Coverage quality gate PASSED.`,
  ].join('\n');
  const p = parseGateLog(partial);
  check('skipped package', p.packages.mcp, { skipped: true });
  check('skipped aggregate', p.aggregate, { skipped: true });
  check('partial run still passed', p.passed, true);

  const failedLog = `${T}api : line 99.54% (floor 99%)  branch 96.90% (floor 97%)\n${T}Coverage quality gate FAILED.\n`;
  check('FAILED verdict', parseGateLog(failedLog).passed, false);
  check('last verdict wins', parseGateLog('Coverage quality gate FAILED.\nCoverage quality gate PASSED.\n').passed, true);

  check('empty log is unreadable, not a pass', parseGateLog(''), { readable: false, passed: null, packages: {}, aggregate: null });
  check('numbers with no verdict line are unreadable', parseGateLog(`${T}api : line 99% (floor 99%)  branch 97% (floor 97%)`).passed, null);
  check('the step NAME is not a verdict', parseGateLog(`${T}##[section]Starting: Coverage quality gate (per-package floors + aggregate)`).readable, false);

  if (failed) { console.error(`coverage-gate self-test: ${failed} of ${total} FAILED`); process.exit(1); }
  console.log(`coverage-gate self-test: ${total}/${total} passed (real 2585 log, partial run, FAILED, unreadable).`);
}
