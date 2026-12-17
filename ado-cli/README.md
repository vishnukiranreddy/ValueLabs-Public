# ado-cli — the shared Azure DevOps CLI

`ado.js` talks to the Azure DevOps REST API with a Personal Access Token (PAT), so it works
without a browser sign-in. For agents (Claude Code and others) it is **the only permitted way to
use Azure DevOps** in the projects that adopt it.

There is one copy, here. Each project has only a small **loader** at `scripts/ado.js`. The loader
keeps a per-machine copy of this repo up to date and runs it against that project. A change
merged to `main` here reaches every project on its next run, so nothing is copied between repos.

```
project repo                                 this repo (GitHub)
  scripts/ado.js   (loader, ~150 lines)  -->  ado-cli/ado.js + ado-cli/lib/*.cjs
  ado.config.json  (org, project, ...)        cached per machine in ~/.ado-cli/<ref>
  .env             (AZURE_DEVOPS_PAT)
  .githooks/post-checkout                      (refreshes the cache on every branch checkout)
```

## Using it

```sh
node scripts/ado.js help
node scripts/ado.js me
node scripts/ado.js list
node scripts/ado.js create Task "Title" "Description"
```

The commands are the same in every project. See `node scripts/ado.js help` for the full list.

## Adding it to a project

1. Copy `ado-cli/loader/ado.js` to `scripts/ado.js`.
2. Copy `ado-cli/loader/post-checkout` to `.githooks/post-checkout`, and run
   `git config core.hooksPath .githooks` (the repos' `npm run prepare` already does this).
3. Create `ado.config.json` at the repo root (all keys except `org` and `project` are optional):

   ```json
   { "org": "MyOrganization", "project": "My Project" }
   ```

   See [`ado.config.example.json`](ado.config.example.json) for every key.
4. Put the PAT in the root `.env`, which must be gitignored:

   ```
   AZURE_DEVOPS_PAT=<token>
   ```

   Create it at `https://dev.azure.com/<org>/_usersSettings/tokens` with these scopes: Work Items
   (Read & Write), Code (Read & Write), Build (Read & Execute), Identity (Read), Project and Team (Read).

## Settings (`ado.config.json`)

| Key | Default | What it is |
|---|---|---|
| `org`, `project` | — (required) | The Azure DevOps organization and project. `ADO_ORG` / `ADO_PROJECT` in `.env` win over these. |
| `pipeline` | the project name | The pipeline `build-queue` and the build commands use. `ADO_PIPELINE` wins. |
| `pipelineFile` | `azure-pipelines.yml` | The YAML whose `parameters:`, trigger paths and schedule are read. |
| `cliRef` | `main` | The branch or tag of this repo to run. Pin a tag only to step back from a bad release. |
| `queueParams` | — | Extra pipeline parameters `build-queue` may set, e.g. `{ "runDbTests": { "type": "boolean" } }`. Add `"requiresConfirm": true` to a destructive one: it is then refused unless `confirmSharedDataOverwrite=true` is passed with it. |
| `e2eReleaseHours` | `[2, 8, 14, 20]` | UTC hours of the releases that run E2E. `build-queue` on main adds `runE2E=true` itself when one falls within the next 120 minutes (an explicit `runE2E=false` is kept), because a release cancels itself behind an older run. |
| `deploy` | the shared pipeline's names | Stage and job ids for the Production/Dev deploy and the E2E run (`prodStage`, `prodJobs`, `devStage`, `devJobs`, `e2eStage`, `e2eJobs`). |
| `dashboard` | — | For `dashboard-cicd-status` (and `dashboard-overview`, which reads its data): `site`, `environments`, `mockup`, `mobileAppJson`. |

Work item types and states come from the project's own process (Basic, Scrum, Agile or CMMI), so
they are not configured. `node scripts/ado.js process` shows what was read.

## How updates arrive

- On every run, if more than `ADO_CLI_TTL` seconds (default 300) have passed since the last
  check, the loader fetches `main` and runs the latest commit.
- On every branch checkout (i.e. when you start a new work item), the `post-checkout` hook fetches it at once.
- `node scripts/ado.js --cli-update` fetches it now; `--cli-version` shows the commit in use.
- If GitHub cannot be reached, the cached copy runs and a note says so. With no cached copy at
  all, the command fails with a clear message, never silently.
- `ADO_CLI_TTL=0` checks on every run, and `ADO_CLI_OFFLINE=1` never checks.
- `--cli-sync-loader` copies the newest loader into the project when the loader itself changes.

## Changing the CLI

Because every project runs `main`, a change here goes live everywhere within minutes:

1. Work in a branch. Test it in a real project with
   `ADO_CLI_PATH=<path to your ValueLabs-Public checkout> node scripts/ado.js <command>`.
2. Run `node ado-cli/test/run.js`. CI runs the same checks on every pull request.
3. Keep project-specific values out of the code: they go in `ado.config.json`. The tests fail if a
   known project name is hard-coded.
4. Open a pull request to `main`.
