#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const API_BASE = process.env.GITHUB_API_URL?.trim() || "https://api.github.com";
const SERVER_URL = process.env.GITHUB_SERVER_URL?.trim() || "https://github.com";
const TOKEN = process.env.GITHUB_TOKEN?.trim() ?? "";
const REPOSITORY = process.env.GITHUB_REPOSITORY?.trim() ?? "";
const RUN_ID = process.env.GITHUB_RUN_ID?.trim() ?? "";
const ONLY_REPO = process.env.ONLY_REPO?.trim() ?? "";
const VERIFY_OUTCOME = process.env.VERIFY_OUTCOME?.trim() ?? "success";
const SYNC_OUTCOME = process.env.SYNC_OUTCOME?.trim() ?? "failure";
const COMMIT_OUTCOME = process.env.COMMIT_OUTCOME?.trim() ?? "success";
const SYNC_RESULT_PATH = process.env.SYNC_RESULT_PATH?.trim()
  ? resolve(process.env.SYNC_RESULT_PATH.trim())
  : "";
const STATUS_CONTEXT = process.env.STATUS_CONTEXT?.trim() || "Sync Forks";

if (!TOKEN || !REPOSITORY) {
  console.error("Missing GITHUB_TOKEN or GITHUB_REPOSITORY; skipping commit status.");
  process.exit(1);
}

function truncate(text, maxLength) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

async function readResult() {
  if (!SYNC_RESULT_PATH) return null;
  try {
    return JSON.parse(await readFile(SYNC_RESULT_PATH, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const result = await readResult();
  const targetSha =
    process.env.TARGET_SHA?.trim() ||
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  // For single-repo manual runs that did not push a new commit, preserve the full-run status on HEAD.
  if (ONLY_REPO && !result?.logUpdated) {
    console.log(`Single-repo run (${ONLY_REPO}) made no commit; keeping existing commit status on ${targetSha}.`);
    return;
  }

  let state = result?.state === "success" ? "success" : "failure";
  let description = result?.description || "Sync Forks completed";

  if (VERIFY_OUTCOME !== "success") {
    state = "failure";
    description = "FORK_SYNC_TOKEN secret is not configured";
  } else if (COMMIT_OUTCOME !== "success" && COMMIT_OUTCOME !== "skipped") {
    state = "failure";
    description = "Failed to commit or push SYNC_LOG.md";
  } else if (SYNC_OUTCOME !== "success") {
    state = "failure";
    if (!result?.description) {
      description = "Sync Forks workflow failed";
    }
  }

  const targetUrl = RUN_ID ? `${SERVER_URL}/${REPOSITORY}/actions/runs/${RUN_ID}` : undefined;
  const body = {
    state,
    context: STATUS_CONTEXT,
    description: truncate(description, 140),
    ...(targetUrl ? { target_url: targetUrl } : {}),
  };

  const response = await fetch(`${API_BASE}/repos/${REPOSITORY}/statuses/${targetSha}`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "fork-sync",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`POST commit status failed (${response.status}): ${text}`);
  }

  console.log(`Posted commit status "${state}" on ${targetSha.slice(0, 7)}: ${body.description}`);
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exit(1);
});
