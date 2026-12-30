# fork-sync

Automatically keeps all of your non-archived GitHub forks synced with their upstream repositories on an hourly schedule, using a Personal Access Token (PAT) so synced pushes trigger each fork's `on: push` workflows (such as CI and release builds).

## How it works

1. Queries all forks owned by the PAT's GitHub account via GraphQL (`viewer.repositories`).
2. Skips archived, disabled, empty, excluded, and already-identical forks in ~2 API calls without cloning.
3. For forks behind upstream:
   - Default strategy (`merge-upstream`): calls GitHub's `POST /repos/{owner}/{repo}/merge-upstream` endpoint (fast-forwards clean forks and creates a clean merge commit on diverged forks without rewriting history). When a fork and its parent use different default branch names (e.g. `master` vs `main`), merges directly via git.
   - Optional per-repo `rebase` strategy: performs a blobless git clone, rebases onto upstream, aborts cleanly on conflict, and pushes with `--force-with-lease`.
   - If an `upstream-<default-branch>` mirror branch already exists on a fork, keeps it updated as well.
4. Writes a summary table of synced, conflicting, and errored forks to the Actions Job Summary.
5. Prepends runs with updates or failure changes to [`SYNC_LOG.md`](SYNC_LOG.md) and commits it as `github-actions[bot]` (`41898282+github-actions[bot]@users.noreply.github.com`) so automated log commits never appear on your personal GitHub contribution graph.
6. Posts a GitHub Commit Status (`Sync Forks`) directly on the latest `main` commit SHA so a live ✓ / ✗ indicator appears on the repository's Code page and links straight to the Actions run. Conflicts fail the run by default (`fail_on_conflict: true`).

Because fork pushes use your `FORK_SYNC_TOKEN` PAT rather than the default `GITHUB_TOKEN`:
- Upstream commits that modify `.github/workflows/*` sync cleanly.
- Synced commits trigger each fork's `on: push` workflows (CI, `.deb`/release builds, etc.).

## Setup

### 1. Create a Personal Access Token (PAT)

#### Option A: Fine-grained PAT (recommended)

1. Open **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. **Token name:** `fork-sync`
3. **Expiration:** choose a duration (e.g. 90 days or 1 year — GitHub will email you before expiry).
4. **Resource owner:** your user account.
5. **Repository access:** select **All repositories** (so new forks you create later are synced automatically).
6. **Repository permissions:**
   - **Contents:** `Read and write`
   - **Workflows:** `Read and write` *(required so upstream `.github/workflows/*` changes can sync)*
   - **Metadata:** `Read-only` *(auto-selected)*
7. Click **Generate token** and copy it.

#### Option B: Classic PAT

1. Open **GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token (classic)**.
2. Select scopes:
   - `repo`
   - `workflow`
3. Click **Generate token** and copy it.

### 2. Add the token as a repository secret

1. Open this repository's **Settings → Secrets and variables → Actions**.
2. Click **New repository secret**.
3. **Name:** `FORK_SYNC_TOKEN`
4. **Secret:** paste the PAT from step 1.
5. Click **Add secret**.

### 3. Test with a manual dry run

Open **Actions → Sync Forks → Run workflow**, check **Preview what would sync without pushing changes** (`dry_run`), and inspect the Job Summary before running a live sync (or target a single fork via `repo`).

## Configuration (`config.json`)

```json
{
  "defaultStrategy": "merge-upstream",
  "syncUpstreamMirrorBranch": true,
  "skipArchivedParents": true,
  "exclude": [],
  "include": [],
  "repos": {
    "example-fork": {
      "strategy": "rebase"
    }
  }
}
```

- `defaultStrategy`: `"merge-upstream"` (default), `"rebase"`, or `"fast-forward-only"`.
- `syncUpstreamMirrorBranch`: if `true`, updates `upstream-<default-branch>` when that branch already exists on a fork.
- `skipArchivedParents`: if `true`, skips forks whose upstream parent repository is archived.
- `exclude`: fork names to skip.
- `include`: optional allowlist of fork names; when empty, all non-archived forks are synced.
- `repos`: per-fork overrides (`strategy`, `syncUpstreamMirrorBranch`).
