#!/usr/bin/env node

import { execFile } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const API_BASE = "https://api.github.com";
const API_VERSION = "2022-11-28";
const TOKEN = process.env.FORK_SYNC_TOKEN?.trim() ?? "";
const DRY_RUN = process.env.DRY_RUN === "true";
const ONLY_REPO = process.env.ONLY_REPO?.trim() ?? "";
const INCLUDE_ARCHIVED = process.env.INCLUDE_ARCHIVED === "true";
const FAIL_ON_CONFLICT = process.env.FAIL_ON_CONFLICT === "true";
const SUMMARY_PATH = process.env.GITHUB_STEP_SUMMARY?.trim() ?? "";
const CONFIG_PATH = resolve(process.env.CONFIG_PATH?.trim() || "config.json");
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY) || 6);

let gitQueue = Promise.resolve();
function serializeGit(task) {
  const next = gitQueue.then(task, task);
  gitQueue = next.catch(() => {});
  return next;
}

if (!TOKEN) {
  console.error(
    "Missing FORK_SYNC_TOKEN. Create a Personal Access Token and add it under Settings -> Secrets and variables -> Actions -> FORK_SYNC_TOKEN.",
  );
  process.exit(1);
}

const AUTH_HEADER_VALUE = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;

function sanitize(text) {
  if (!text) return "";
  return String(text)
    .replaceAll(TOKEN, "***")
    .replace(/basic\s+[A-Za-z0-9+/=]+/gi, "basic ***");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadConfig() {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      defaultStrategy: parsed.defaultStrategy ?? "merge-upstream",
      syncUpstreamMirrorBranch: parsed.syncUpstreamMirrorBranch !== false,
      skipArchivedParents: parsed.skipArchivedParents !== false,
      exclude: new Set((parsed.exclude ?? []).map((s) => s.toLowerCase())),
      include: new Set((parsed.include ?? []).map((s) => s.toLowerCase())),
      repos: parsed.repos ?? {},
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        defaultStrategy: "merge-upstream",
        syncUpstreamMirrorBranch: true,
        skipArchivedParents: true,
        exclude: new Set(),
        include: new Set(),
        repos: {},
      };
    }
    throw error;
  }
}

async function githubFetch(path, { method = "GET", body, retries = 3 } = {}) {
  const url = path.startsWith("http") ? path : `${API_BASE}${path}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${TOKEN}`,
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": "fork-sync",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      if (attempt < retries) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw error;
    }

    const text = await response.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    const retryable =
      response.status >= 500 ||
      response.status === 429 ||
      (response.status === 403 && response.headers.get("retry-after") !== null);

    if (retryable && attempt < retries) {
      const retryAfterSec = Number(response.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : 1500 * 2 ** attempt;
      await sleep(Math.min(delayMs, 30_000));
      continue;
    }

    return { ok: response.ok, status: response.status, json, text, headers: response.headers };
  }
  throw new Error(`Exhausted retries for ${method} ${url}`);
}

const LIST_FORKS_QUERY = `
  query ListOwnerForks($cursor: String) {
    viewer {
      login
      repositories(
        first: 40
        after: $cursor
        affiliations: [OWNER]
        isFork: true
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          name
          nameWithOwner
          isPrivate
          isArchived
          isDisabled
          isEmpty
          defaultBranchRef {
            name
            target {
              oid
            }
          }
          parent {
            nameWithOwner
            isArchived
            isEmpty
            defaultBranchRef {
              name
              target {
                oid
              }
            }
          }
        }
      }
    }
  }
`;

async function listForksViaGraphQL() {
  const forks = [];
  let cursor = null;
  let owner = null;

  for (let page = 0; page < 50; page++) {
    const res = await githubFetch("/graphql", {
      method: "POST",
      body: { query: LIST_FORKS_QUERY, variables: { cursor } },
      retries: 1,
    });
    if (!res.ok || !res.json?.data?.viewer) {
      const msg = res.json?.errors?.map((e) => e.message).join("; ") || res.text || `HTTP ${res.status}`;
      throw new Error(`GraphQL query failed (${res.status}): ${msg}`);
    }
    const viewer = res.json.data.viewer;
    owner = viewer.login;
    const connection = viewer.repositories;
    for (const node of connection.nodes ?? []) {
      if (!node) continue;
      forks.push({
        owner,
        name: node.name,
        fullName: node.nameWithOwner,
        isPrivate: Boolean(node.isPrivate),
        isArchived: Boolean(node.isArchived),
        isDisabled: Boolean(node.isDisabled),
        isEmpty: Boolean(node.isEmpty),
        branch: node.defaultBranchRef?.name ?? null,
        oid: node.defaultBranchRef?.target?.oid ?? null,
        parent: node.parent
          ? {
              fullName: node.parent.nameWithOwner,
              owner: node.parent.nameWithOwner.split("/")[0],
              isArchived: Boolean(node.parent.isArchived),
              isEmpty: Boolean(node.parent.isEmpty),
              branch: node.parent.defaultBranchRef?.name ?? null,
              oid: node.parent.defaultBranchRef?.target?.oid ?? null,
            }
          : null,
      });
    }
    if (!connection.pageInfo?.hasNextPage) break;
    cursor = connection.pageInfo.endCursor;
  }

  return { owner, forks };
}

function toForkRecord(owner, d) {
  return {
    owner,
    name: d.name,
    fullName: d.full_name,
    isPrivate: Boolean(d.private),
    isArchived: Boolean(d.archived),
    isDisabled: Boolean(d.disabled),
    isEmpty: d.size === 0,
    branch: d.default_branch ?? null,
    oid: null,
    parent: d.parent
      ? {
          fullName: d.parent.full_name,
          owner: d.parent.owner?.login ?? d.parent.full_name.split("/")[0],
          isArchived: Boolean(d.parent.archived),
          isEmpty: d.parent.size === 0,
          branch: d.parent.default_branch ?? null,
          oid: null,
        }
      : null,
  };
}

async function listForksViaRest() {
  const userRes = await githubFetch("/user");
  if (!userRes.ok || !userRes.json?.login) {
    throw new Error(`GET /user failed (${userRes.status}): ${userRes.text}`);
  }
  const owner = userRes.json.login;

  if (ONLY_REPO) {
    const detail = await githubFetch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(ONLY_REPO)}`);
    if (!detail.ok || !detail.json || !detail.json.fork) {
      return { owner, forks: [] };
    }
    return { owner, forks: [toForkRecord(owner, detail.json)] };
  }

  const rawForks = [];
  for (let page = 1; page <= 50; page++) {
    const res = await githubFetch(`/user/repos?affiliation=owner&per_page=100&page=${page}`);
    if (!res.ok || !Array.isArray(res.json)) {
      throw new Error(`GET /user/repos failed (${res.status}): ${res.text}`);
    }
    if (res.json.length === 0) break;
    rawForks.push(...res.json.filter((r) => r.fork && (INCLUDE_ARCHIVED || !r.archived)));
    if (res.json.length < 100) break;
  }

  const forks = new Array(rawForks.length);
  let cursor = 0;
  async function detailWorker() {
    while (cursor < rawForks.length) {
      const idx = cursor++;
      const repo = rawForks[idx];
      const detail = await githubFetch(`/repos/${repo.full_name}`);
      if (detail.ok && detail.json) {
        forks[idx] = toForkRecord(owner, detail.json);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, rawForks.length) }, () => detailWorker()),
  );

  return { owner, forks: forks.filter(Boolean) };
}

async function listForks() {
  if (ONLY_REPO) {
    return await listForksViaRest();
  }
  try {
    return await listForksViaGraphQL();
  } catch (error) {
    console.warn(`GraphQL discovery failed, falling back to REST: ${sanitize(error.message)}`);
    return await listForksViaRest();
  }
}

async function runGit(args, { cwd } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      ["-c", `http.https://github.com/.extraheader=${AUTH_HEADER_VALUE}`, ...args],
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5 * 60 * 1000,
      },
    );
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const wrapped = new Error(sanitize(error.stderr || error.stdout || error.message));
    wrapped.code = error.code;
    throw wrapped;
  }
}

async function syncUpstreamMirrorBranchIfPresent(fork) {
  if (!fork.parent?.oid || !fork.branch) return false;
  const mirrorBranch = `upstream-${fork.branch}`;
  const refPath = `/repos/${fork.fullName}/git/ref/heads/${encodeURIComponent(mirrorBranch)}`;
  const existing = await githubFetch(refPath);
  if (!existing.ok) return false;
  if (existing.json?.object?.sha === fork.parent.oid) return false;
  if (DRY_RUN) return true;

  const updated = await githubFetch(
    `/repos/${fork.fullName}/git/refs/heads/${encodeURIComponent(mirrorBranch)}`,
    {
      method: "PATCH",
      body: { sha: fork.parent.oid, force: true },
    },
  );
  if (!updated.ok) {
    console.warn(
      `  [${fork.name}] Could not update mirror branch ${mirrorBranch} (${updated.status}): ${updated.json?.message ?? updated.text}`,
    );
    return false;
  }
  return true;
}

async function syncWithGit(fork, mode) {
  const workDir = await mkdtemp(join(tmpdir(), `fork-sync-${fork.name}-`));
  try {
    const forkUrl = `https://github.com/${fork.fullName}.git`;
    const upstreamUrl = `https://github.com/${fork.parent.fullName}.git`;

    await runGit([
      "clone",
      "--filter=blob:none",
      "--single-branch",
      "--branch",
      fork.branch,
      forkUrl,
      workDir,
    ]);
    await runGit(["config", "user.name", "fork-sync[bot]"], { cwd: workDir });
    await runGit(["config", "user.email", "fork-sync[bot]@users.noreply.github.com"], {
      cwd: workDir,
    });
    await runGit(["remote", "add", "upstream", upstreamUrl], { cwd: workDir });
    await runGit(["fetch", "--filter=blob:none", "upstream", fork.parent.branch], { cwd: workDir });

    const targetRef = "FETCH_HEAD";
    if (mode === "rebase") {
      try {
        await runGit(["rebase", targetRef], { cwd: workDir });
      } catch (error) {
        await runGit(["rebase", "--abort"], { cwd: workDir }).catch(() => {});
        return {
          status: "conflict",
          detail: `Rebase conflict onto ${fork.parent.fullName}:${fork.parent.branch} (${firstLine(error.message)})`,
        };
      }
      await runGit(["push", "--force-with-lease", "origin", `HEAD:refs/heads/${fork.branch}`], {
        cwd: workDir,
      });
      return {
        status: "synced",
        detail: `Rebased onto ${fork.parent.fullName}:${fork.parent.branch}`,
      };
    }

    try {
      await runGit(
        [
          "merge",
          "--no-edit",
          "-m",
          `Merge branch '${fork.parent.owner}:${fork.parent.branch}' into ${fork.branch}`,
          targetRef,
        ],
        { cwd: workDir },
      );
    } catch (error) {
      await runGit(["merge", "--abort"], { cwd: workDir }).catch(() => {});
      return {
        status: "conflict",
        detail: `Merge conflict with ${fork.parent.fullName}:${fork.parent.branch} (${firstLine(error.message)})`,
      };
    }

    await runGit(["push", "origin", `HEAD:refs/heads/${fork.branch}`], { cwd: workDir });
    return {
      status: "synced",
      detail: `Merged ${fork.parent.fullName}:${fork.parent.branch}`,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function firstLine(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
}

function resolveRepoConfig(fork, config) {
  const direct =
    config.repos[fork.name] ??
    Object.entries(config.repos).find(
      ([key]) => key.toLowerCase() === fork.name.toLowerCase(),
    )?.[1] ??
    {};
  return {
    strategy: direct.strategy ?? config.defaultStrategy,
    syncUpstreamMirrorBranch:
      direct.syncUpstreamMirrorBranch ?? config.syncUpstreamMirrorBranch,
  };
}

async function processFork(fork, config) {
  const repoConfig = resolveRepoConfig(fork, config);

  if (fork.isDisabled || fork.isEmpty || !fork.branch) {
    return { fork, status: "skipped", detail: "Empty or disabled fork" };
  }
  if (fork.isArchived && !INCLUDE_ARCHIVED) {
    return { fork, status: "skipped", detail: "Archived fork" };
  }
  if (!fork.parent || fork.parent.isEmpty || !fork.parent.branch) {
    return { fork, status: "skipped", detail: "Parent repository unavailable" };
  }
  if (fork.parent.isArchived && config.skipArchivedParents) {
    return { fork, status: "skipped", detail: `Parent ${fork.parent.fullName} is archived` };
  }
  if (fork.oid && fork.parent.oid && fork.oid === fork.parent.oid) {
    return { fork, status: "up-to-date", detail: "Identical HEAD" };
  }

  const comparePath = `/repos/${fork.fullName}/compare/${encodeURIComponent(fork.branch)}...${encodeURIComponent(fork.parent.owner)}:${encodeURIComponent(fork.parent.branch)}`;
  const compare = await githubFetch(comparePath);
  let behindUpstream = null;
  let customCommits = null;

  if (compare.ok && compare.json) {
    behindUpstream = compare.json.ahead_by ?? 0;
    customCommits = compare.json.behind_by ?? 0;
  } else {
    const compareMsg = compare.json?.message ?? firstLine(compare.text);
    if (compare.status === 404 && /no common ancestor/i.test(compareMsg)) {
      return {
        fork,
        status: "skipped",
        detail: `Unrelated history (${compareMsg})`,
      };
    }
    if (compare.status === 422 && /taking too long|too large/i.test(compareMsg)) {
      if (repoConfig.strategy !== "merge-upstream") {
        return {
          fork,
          status: "skipped",
          detail: `Diff too large for compare API (${compareMsg})`,
        };
      }
    } else {
      return {
        fork,
        status: "error",
        detail: `Compare failed (${compare.status}): ${compareMsg}`,
      };
    }
  }

  if (behindUpstream === 0) {
    let mirrorNote = "";
    if (repoConfig.syncUpstreamMirrorBranch) {
      const updated = await syncUpstreamMirrorBranchIfPresent(fork);
      if (updated) mirrorNote = DRY_RUN ? " (would update mirror branch)" : " (updated mirror branch)";
    }
    return {
      fork,
      status: "up-to-date",
      detail:
        customCommits > 0
          ? `Up to date (+${customCommits} fork commit${customCommits === 1 ? "" : "s"})${mirrorNote}`
          : `Up to date${mirrorNote}`,
    };
  }

  const diffSummary =
    behindUpstream === null ? "diff too large to compare" : `${behindUpstream} behind, ${customCommits} ahead`;

  if (repoConfig.strategy === "fast-forward-only" && (customCommits === null || customCommits > 0)) {
    return {
      fork,
      status: "skipped",
      detail: `Diverged (${diffSummary}; strategy=fast-forward-only)`,
    };
  }

  if (DRY_RUN) {
    const action =
      customCommits === 0
        ? "fast-forward"
        : repoConfig.strategy === "rebase"
          ? "rebase"
          : "merge-upstream";
    return {
      fork,
      status: "dry-run",
      detail: `Would ${action} (${diffSummary})`,
    };
  }

  if (repoConfig.strategy === "rebase" && customCommits > 0) {
    const result = await serializeGit(() => syncWithGit(fork, "rebase"));
    if (result.status === "synced" && repoConfig.syncUpstreamMirrorBranch) {
      await syncUpstreamMirrorBranchIfPresent(fork);
    }
    return { fork, status: result.status, detail: `${result.detail} (${diffSummary})` };
  }

  const mergeRes = await githubFetch(`/repos/${fork.fullName}/merge-upstream`, {
    method: "POST",
    body: { branch: fork.branch },
  });

  if (mergeRes.ok) {
    const mergeType = mergeRes.json?.merge_type ?? "synced";
    if (repoConfig.syncUpstreamMirrorBranch) {
      await syncUpstreamMirrorBranchIfPresent(fork);
    }
    return {
      fork,
      status: "synced",
      detail: `Synced via ${mergeType} (${diffSummary})`,
    };
  }

  const mergeMsg = mergeRes.json?.message ?? firstLine(mergeRes.text);
  if (mergeRes.status === 409) {
    return {
      fork,
      status: "conflict",
      detail: `Merge conflict (${diffSummary}): ${mergeMsg}`,
    };
  }

  if (mergeRes.status === 422 && fork.branch !== fork.parent.branch) {
    const result = await serializeGit(() => syncWithGit(fork, "merge"));
    if (result.status === "synced" && repoConfig.syncUpstreamMirrorBranch) {
      await syncUpstreamMirrorBranchIfPresent(fork);
    }
    return { fork, status: result.status, detail: `${result.detail} (${diffSummary})` };
  }

  return {
    fork,
    status: "error",
    detail: `merge-upstream failed (${mergeRes.status}): ${mergeMsg}`,
  };
}

function escapeCell(value) {
  return String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
}

async function writeSummary(owner, results) {
  const counts = {
    synced: 0,
    "dry-run": 0,
    "up-to-date": 0,
    conflict: 0,
    skipped: 0,
    error: 0,
  };
  for (const item of results) {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
  }

  const lines = [
    `## Fork Sync Summary (${owner})${DRY_RUN ? " — Dry Run" : ""}`,
    "",
    `- **Synced:** ${counts.synced}`,
    ...(DRY_RUN ? [`- **Would sync:** ${counts["dry-run"]}`] : []),
    `- **Up to date:** ${counts["up-to-date"]}`,
    `- **Conflicts:** ${counts.conflict}`,
    `- **Skipped:** ${counts.skipped}`,
    `- **Errors:** ${counts.error}`,
    "",
  ];

  const notable = results.filter((r) => r.status !== "up-to-date" && r.status !== "skipped");
  if (notable.length > 0) {
    lines.push("| Fork | Upstream | Status | Details |");
    lines.push("| --- | --- | --- | --- |");
    for (const r of notable) {
      const forkLink = `[\`${r.fork.name}\`](https://github.com/${r.fork.fullName})`;
      const upstream = r.fork.parent
        ? `[\`${r.fork.parent.fullName}\`](https://github.com/${r.fork.parent.fullName})`
        : "—";
      lines.push(
        `| ${forkLink} | ${upstream} | **${r.status}** | ${escapeCell(r.detail)} |`,
      );
    }
    lines.push("");
  }

  const markdown = lines.join("\n");
  console.log(`\n${markdown}`);
  if (SUMMARY_PATH) {
    await appendFile(SUMMARY_PATH, `${markdown}\n`, "utf8");
  }
}

async function main() {
  const config = await loadConfig();
  const { owner, forks } = await listForks();

  const selected = forks.filter((fork) => {
    const lower = fork.name.toLowerCase();
    if (ONLY_REPO) return lower === ONLY_REPO.toLowerCase();
    if (config.include.size > 0 && !config.include.has(lower)) return false;
    if (config.exclude.has(lower)) return false;
    return true;
  });

  if (ONLY_REPO && selected.length === 0) {
    console.error(`Fork "${ONLY_REPO}" was not found under ${owner}.`);
    process.exit(1);
  }

  console.log(
    `Discovered ${forks.length} fork(s) under ${owner}; checking ${selected.length}${DRY_RUN ? " (dry run)" : ""}...`,
  );

  const results = new Array(selected.length);
  let cursor = 0;

  async function worker() {
    while (cursor < selected.length) {
      const index = cursor++;
      const fork = selected[index];
      try {
        const result = await processFork(fork, config);
        results[index] = result;
        if (result.status !== "up-to-date") {
          console.log(`[${result.status.toUpperCase()}] ${fork.fullName}: ${result.detail}`);
        }
      } catch (error) {
        const detail = sanitize(error.message || String(error));
        console.error(`[ERROR] ${fork.fullName}: ${detail}`);
        results[index] = { fork, status: "error", detail };
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, selected.length) }, () => worker()),
  );

  await writeSummary(owner, results);

  const hasErrors = results.some((r) => r.status === "error");
  const hasConflicts = results.some((r) => r.status === "conflict");
  if (hasErrors || (FAIL_ON_CONFLICT && hasConflicts)) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(sanitize(error.stack || error.message || String(error)));
  process.exit(1);
});
