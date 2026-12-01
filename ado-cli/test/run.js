#!/usr/bin/env node
// Offline checks for ado-cli: every file parses, the process self-test passes, settings are read
// from ado.config.json, and a missing org/project is a clear error. No PAT or network needed.
// Run: node ado-cli/test/run.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'ado.js');
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`); if (!ok) failed++; };
const node = (args, env = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, AZURE_DEVOPS_PAT: '', ADO_ORG: '', ADO_PROJECT: '', ADO_PIPELINE: '', ...env } });

for (const f of [CLI, path.join(ROOT, 'loader', 'ado.js'), ...fs.readdirSync(path.join(ROOT, 'lib')).map((f) => path.join(ROOT, 'lib', f))]) {
  const r = node(['--check', f]);
  check(`parses: ${path.relative(ROOT, f)}`, r.status === 0, r.stderr);
}

const st = node([CLI, '--self-test-process']);
check('process self-test', st.status === 0, st.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('; ') || st.stderr);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ado-cli-test-'));
const none = node([CLI, 'me'], { ADO_PROJECT_ROOT: tmp });
check('no org/project: exits 1 with a hint', none.status === 1 && /ado\.config\.json/.test(none.stderr), none.stderr);

fs.writeFileSync(path.join(tmp, 'ado.config.json'), JSON.stringify({ org: 'TestOrg', project: 'TestProj', queueParams: { runDbTests: { type: 'boolean' } } }));
const cfg = node([CLI, 'me'], { ADO_PROJECT_ROOT: tmp });
check('config read: gets as far as the PAT check', cfg.status === 1 && /AZURE_DEVOPS_PAT/.test(cfg.stderr) && /dev\.azure\.com\/TestOrg/.test(cfg.stderr), cfg.stderr);

fs.writeFileSync(path.join(tmp, 'ado.config.json'), '{ not json');
const bad = node([CLI, 'me'], { ADO_PROJECT_ROOT: tmp });
check('invalid ado.config.json: exits 1 naming the file', bad.status === 1 && /not valid JSON/.test(bad.stderr), bad.stderr);

fs.rmSync(path.join(tmp, 'ado.config.json'));
const help = node([CLI, 'help'], { ADO_PROJECT_ROOT: tmp });
check('help works without settings', help.status === 0 && /Commands:/.test(help.stdout), help.stderr);

const src = fs.readFileSync(CLI, 'utf8');
// Project values belong in ado.config.json: no literal org/project/pipeline default, no literal
// organization in a dev.azure.com link, and no literal server host.
const literal = [
  [/process\.env\['ADO_(ORG|PROJECT|PIPELINE)'\]\s*\|\|\s*['"`]/, 'a literal ADO_ORG/ADO_PROJECT/ADO_PIPELINE default'],
  [/dev\.azure\.com\/(?!\$\{|<|_|[a-z]\/)[A-Za-z0-9]/, 'a literal organization in a dev.azure.com link'], // `o/` = a test fixture
  [/https:\/\/[a-z0-9-]+\.(cloudapp\.azure\.com|azurewebsites\.net)/, 'a literal server host'],
];
for (const [re, what] of literal) {
  const m = src.split('\n').findIndex((l) => re.test(l));
  check(`no ${what}`, m < 0, m < 0 ? '' : `ado.js:${m + 1}`);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
