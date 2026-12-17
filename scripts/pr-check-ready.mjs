#!/usr/bin/env node

// Checks whether a PR that has been labeled as ready to be merged can be merged
// automatically by .github/workflows/auto-merge.yml:
// - the label must have been added at least 12 hours ago, by one of the given
//   editors;
// - nothing must have been pushed to the PR since then;
// - CI must be green.
//
// It does not modify anything. It prints the result in the format of
// $GITHUB_OUTPUT: `status=ready`, `status=skipped` (the PR has not been labeled
// for long enough yet, or CI is still running) or `status=rejected`, followed in
// the last two cases by a `reason=...` line that explains why.
//
// Usage: scripts/pr-check-ready.mjs --editors=<login>,<login>,...
//                                   --label=<label> <pr-number>
//
// It needs `gh` to be authenticated.

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { REPO, abort } from "./pr-merge-utils.mjs";

const MIN_LABEL_AGE = 12 * 60 * 60 * 1000;

const { values, positionals } = parseArgs({
  options: {
    editors: { type: "string", default: "" },
    label: { type: "string", default: "" },
  },
  allowPositionals: true,
});
const editors = new Set(
  values.editors
    .split(",")
    .map((login) => login.trim().toLowerCase())
    .filter(Boolean),
);
const label = values.label;
const [pr] = positionals;
if (editors.size === 0 || !label || positionals.length !== 1 || !/^\d+$/.test(pr)) {
  abort(
    "usage: scripts/pr-check-ready.mjs --editors=<login>,... --label=<label> <pr-number>",
  );
}

function gh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: Infinity,
  }).trim();
}

const api = (endpoint) => JSON.parse(gh(["api", endpoint]));

// Returns the values produced by the jq `filter` over all the pages.
const apiAll = (endpoint, filter) =>
  gh(["api", "--paginate", endpoint, "--jq", `${filter} | tojson`])
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const skipped = (reason) => ({ status: "skipped", reason });
const rejected = (reason) => ({ status: "rejected", reason });

function check() {
  /* --- The label must be at least 12 hours old, and added by an editor --- */

  const labeling = apiAll(
    `repos/${REPO}/issues/${pr}/events?per_page=100`,
    `.[] | select(.event == "labeled") | { label: .label.name, actor: .actor.login, at: .created_at }`,
  ).findLast((event) => event.label === label);
  if (!labeling) abort(`PR #${pr} has never been labeled as "${label}"`);
  const labelDate = new Date(labeling.at);

  if (Date.now() - labelDate.getTime() < MIN_LABEL_AGE) {
    return skipped(
      `the "${label}" label was added less than 12 hours ago (${labeling.at}).`,
    );
  }
  if (!editors.has(labeling.actor.toLowerCase())) {
    return rejected(
      `the "${label}" label was added by @${labeling.actor}, who is not an editor.`,
    );
  }

  /* --- Nothing must have been pushed since then --- */

  const head = JSON.parse(
    gh([
      "pr",
      "view",
      pr,
      "--repo",
      REPO,
      "--json",
      "headRefOid,headRefName,headRepository",
    ]),
  );
  if (!head.headRepository) {
    return rejected("its head repository no longer exists.");
  }

  const ref = encodeURIComponent(`refs/heads/${head.headRefName}`);
  const [lastPush] = api(
    `repos/${head.headRepository.nameWithOwner}/activity?ref=${ref}&per_page=1`,
  );
  if (!lastPush || new Date(lastPush.timestamp) > labelDate) {
    return rejected(
      `new commits have been pushed since the "${label}" label was added.`,
    );
  }

  /* --- CI must be green --- */

  const checks = apiAll(
    `repos/${REPO}/commits/${head.headRefOid}/check-runs?per_page=100`,
    `.check_runs[] | { name, done: (.status == "completed"), ok: (.conclusion == "success" or .conclusion == "neutral" or .conclusion == "skipped") }`,
  );
  const failed = checks.filter(({ done, ok }) => done && !ok);
  if (failed.length > 0) {
    const names = failed.map(({ name }) => name).join(", ");
    return rejected(`CI is failing (${names}).`);
  }
  if (checks.length === 0 || checks.some(({ done }) => !done)) {
    return skipped("CI has not completed.");
  }

  return { status: "ready" };
}

const { status, reason } = check();
console.log(`status=${status}`);
if (reason) console.log(`reason=${reason}`);
