# Incident: `main` CI `startup_failure` (2026-12-07)

**Status: resolved — not a code, billing, or permission problem. GitHub Actions platform outage.**

This note records what happened, what was ruled out, and how to tell this class of failure
apart from a real CI failure next time. No code change was needed.

---

## 1. Symptom

PR #42 (`feat(providers)`, round-3 follow-up) passed CI on all three OSes at head `0b892d2`
(`ubuntu-latest` 3m12s, `windows-latest` 4m22s, `macos-latest` 4m3s). It was squash-merged to
`main` as `952013c`. The push-triggered run for that commit then reported:

```
conclusion: startup_failure
jobs:       0
run_number: 236
created_at: 2026-12-07T19:20:44Z
updated_at: 2026-12-07T19:20:44Z   # completed in the same second, having created nothing
```

A follow-up empty commit (`6cf018b`) and a throwaway probe PR (#43) both produced **zero runs**.
`gh run rerun` refused with *"cannot be rerun; its workflow file may be broken"*, and the run log
download returned 404 because no job ever existed to log.

The merged tree is byte-identical to the PR head that passed CI:

```
git diff origin/feat/providers origin/main --stat   # -> empty
git rev-parse 952013c:.github/workflows/ci.yml origin/main:.github/workflows/ci.yml
                                                    # -> same blob d27a8cc
```

So the code under test on `main` is exactly the code CI had already certified on three OSes.

## 2. Root cause

A GitHub Actions outage on github.com, confirmed on the public status page
(<https://stspg.io/cnznxb68y8n8>):

```
Component:  Actions -> major_outage      (Pages -> degraded_performance)
Incident:   "Disruption with GitHub Actions" | impact: critical
19:29:21Z   investigating: reports of degraded availability for Actions
19:32:19Z   "Users may experience failures or delays when queueing and running workflows"
19:33:27Z   Pages degraded performance
19:42:18Z   "applied mitigations ... observing recovery. Users may still see delays
             while we work through the remaining backlog"
19:56:00Z   mitigated, monitoring for stability
19:58:12Z   "returned to normal operation"
```

The affected run started at **19:20:44Z**, i.e. before the incident was published at 19:29Z.
Events reached the GitHub Actions app (a check suite exists for the commit) but no job was
created for it — `latest_check_runs_count: 0`, `rerequestable: false`. That is the outage's
"failures or delays when queueing and running workflows", not a workflow-file error.

After the status page returned to *All Systems Operational*, a re-triggered push
(`92d1c6d`) created run `47907606899` normally: `ubuntu-latest` and `windows-latest`
both passed. The `macos-latest` job was still queued in the post-incident backlog and
failed to be acquired by a host with
*"The job was not acquired by Runner of type hosted even after multiple attempts"* plus
GitHub's own note *"Due to capacity constraints, jobs targeting macOS arm64 runners may
experience longer queue times."* Same outage family, still infrastructure — not the code.

## 3. What was ruled out, and how

Each row is one elimination, with the command that produced it.

| Hypothesis | Evidence | Verdict |
|---|---|---|
| Billing / spending limit | `gh api repos/3ch4j/mte --jq .private` → `false`. Actions on a **public** repo uses free standard runners, so there are no minutes to exhaust and no threshold to hit. The repo is also `disabled: false`, `archived: false` — an account blocked for payment shows `disabled: true`. | ruled out |
| Concurrency / run quota | Whole-history histogram, 236 runs: `138 success / 96 failure / 1 cancelled / 1 startup_failure`. The single `startup_failure` is the incident run. A quota or policy fault fails every run, not the 236th alone. | ruled out |
| Workflow file broken | `git rev-parse` on both refs → same blob `d27a8cc`. `gh api .../actions/workflows` → `state: active`. The same blob had run green 13 minutes earlier (19:07:07Z, `pull_request`, success). | ruled out |
| Repo Actions disabled | `gh api repos/3ch4j/mte/actions/permissions` → `{"enabled":true,"allowed_actions":"all","sha_pinning_required":false}`. | ruled out |
| Action allowlist blocking `actions/checkout@v4` / `oven-sh/setup-bun@v2` | `gh api repos/3ch4j/mte/actions/permissions/selected-actions` → 409 *"All actions and workflows are allowed on this repository"*. | ruled out |
| Missing self-hosted runner | `gh api repos/3ch4j/mte/actions/runners` → `total_count: 0`. The matrix names `ubuntu-latest`, `windows-latest`, `macos-latest`: GitHub-hosted only. | ruled out |
| Token / permissions | `gh auth status` → scopes include `repo` and `workflow`; the push was accepted and the check suite was created. `actions/permissions/workflow` → `default_workflow_permissions: read`, which is the default and does not block run creation. | ruled out |
| Branch protection | `gh api repos/3ch4j/mte/branches/main/protection` → *"Branch not protected"*. | ruled out |
| Platform-wide outage | Status page `Actions: major_outage`, incident *critical*, opening at 19:29:21Z — minutes after the failing run. | **confirmed cause** |

Decisive counter-test: a deliberately empty commit on `main` (`6cf018b`) and a throwaway PR
(#43, `pull_request` event) both produced **`total_count: 0` runs**
(`gh api "repos/3ch4j/mte/actions/runs?head_sha=6cf018b"`). When no run is created for *any*
event, the queueing layer is down — nothing in the repository can cause that.

## 4. How to spot this class of failure next time

`startup_failure` with **no jobs** is categorically different from a red CI run:

| Signal | Infrastructure fault | Real CI failure |
|---|---|---|
| `jobs` count | `0` | ≥1 job, at least one `failure` |
| `updated_at == created_at` | yes (never got scheduled) | no (jobs ran for minutes) |
| Log download | 404, no log exists | log available per job |
| `gh run rerun` | refuses, or re-queues with no progress | re-runs the jobs |
| A new empty push / probe PR | **also produces no run** | produces a run |
| Status page | `Actions` degraded | operational |

Diagnostic sequence (about a minute, no repo changes needed):

```bash
gh run view <id> --json status,conclusion,jobs --jq '{conclusion,jobs:[.jobs[]|{name,conclusion}]}'
gh api "repos/<owner>/<repo>/actions/runs?head_sha=<sha>" --jq '.total_count'
gh api repos/<owner>/<repo>/actions/runners --jq '{total_count, runners}'
gh api repos/<owner>/<repo>/actions/permissions
curl -s https://www.githubstatus.com/api/v2/summary.json \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["status"]["description"]); [print(c["name"], c["status"]) for c in d["components"] if c["status"]!="operational"]'
```

If the status page names a degraded `Actions` component, **wait** — do not revert or rework code.
Re-trigger with an empty commit once the component is operational:

```bash
git commit --allow-empty -m "ci: re-run after the Actions outage cleared" && git push origin main
```

## 5. Timeline

| Time (UTC) | Event |
|---|---|
| 19:07:07 | PR #42 head `0b892d2`: CI green on ubuntu, windows, macos |
| 19:16:43 | PR #42 squash-merged to `main` as `952013c` |
| 19:20:44 | `main` push run → `startup_failure`, 0 jobs. Empty commit `6cf018b` and probe PR #43 → no runs at all |
| 19:29:21 | GitHub opens *"Disruption with GitHub Actions"* (critical) |
| 19:42:18 | Mitigations applied; backlog being worked through |
| 19:56–19:58 | Mitigated, then *"returned to normal operation"*; status page → All Systems Operational |
| 20:07:12 | Re-trigger `92d1c6d`: run `47907606899` is created and queued normally |
| 20:10–20:11 | `ubuntu-latest` and `windows-latest` pass; `macos-latest` stuck in the backlog, then fails with *"job was not acquired by Runner of type hosted"* + GitHub's macOS arm64 capacity note |

## 6. Tenant-side actions taken

- No code, workflow, or configuration change was required. `ci.yml` was never touched
  (`git log --oneline <prev-main>..<merge> -- .github/` → empty).
- The probe PR #43 and its branch `ci-probe` were deleted (diagnostic only).
- Two empty commits exist on `main` as re-trigger attempts: `6cf018b` and `92d1c6d`.
  They carry no file changes; squashing or keeping them is cosmetic.

## 7. Verification standing at the time of writing

Local evidence, run in the repository's own workspace (no network):

```
bun run typecheck                  -> No type errors in 53 files
bun test                           -> 1300 pass, 2 skip (Windows-only), 0 fail
bun test test/providers.test.ts    -> 56 pass, 0 fail, 3 consecutive runs, no flakes
```

The two skips are the pre-existing `Windows: protected paths match case-insensitively` cases,
which only run on `windows-latest`.

The commit merged to `main` (`952013c`) is byte-identical to PR #42's head, whose CI was green
on all three OSes. The `startup_failure` for that commit carries no information about the code.
