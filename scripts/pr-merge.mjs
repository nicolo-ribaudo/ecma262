#!/usr/bin/env node

// Merges a PR by pushing its commits to main, after checking that it is ready:
// it must be rebased on top of main, and the subject of each of its commits
// must start with a valid prefix and end with " (#<pr-number>)".
//
// Use pr-prepare-rebase.mjs or pr-prepare-squash.mjs to get a PR into that
// state.
//
// Usage: scripts/pr-merge.mjs [--dry-run] <pr-number> [<remote>]
//
// <remote> is the name of the git remote for tc39/ecma262 (default: "upstream").

import path from "node:path";
import {
  abort,
  assertValidCommitPrefixes,
  REPO,
  fetchPr,
  git,
  parseCliArgs,
  subjectOf,
} from "./pr-merge-utils.mjs";

// Run from the repo root
process.chdir(path.join(import.meta.dirname, ".."));

using cleanup = new DisposableStack();

const { dryRun, pr, remote } = parseCliArgs("scripts/pr-merge.mjs");
const { mainTip, prTip, mergeBase, commits } = fetchPr({ pr, remote, cleanup });

const prepareHint = `Run "scripts/pr-prepare-rebase.mjs ${pr}" first.`;

if (mergeBase !== mainTip) {
  abort(
    `PR #${pr} is not rebased on top of main: its merge-base is ${mergeBase}, but main is at ${mainTip}. ${prepareHint}`,
  );
}

if (git(["rev-list", "--merges", `${mainTip}..${prTip}`]) !== "") {
  abort(`PR #${pr} contains merge commits. ${prepareHint}`);
}

/* =================================================================== *
 * Check that all the commit messages have the right format            *
 * =================================================================== */

const subjects = commits.map((commit) =>
  subjectOf(git(["log", "-1", "--format=%B", commit])),
);
const list = (items) => items.map((item) => `  ${item}`).join("\n");

assertValidCommitPrefixes(pr, subjects);

const suffix = ` (#${pr})`;
const badSuffix = subjects.filter((subject) => !subject.endsWith(suffix));
if (badSuffix.length > 0) {
  abort(
    `PR #${pr} has commits not ending with "${suffix}":\n${list(badSuffix)}\n${prepareHint}`,
  );
}

/* =================================================================== *
 * Push to main! GitHub will automatically mark the PR as merged       *
 * =================================================================== */

console.log("\nCommits to be pushed to main:");
git(
  [
    "--no-pager",
    "log",
    "--reverse",
    "--format=  %h %s",
    `${mainTip}..${prTip}`,
  ],
  { inherit: true },
);
console.log();

if (dryRun) {
  console.log(`Dry run: would push ${prTip} to ${remote} main.`);
} else {
  console.log(`Pushing to ${remote} main...`);
  git(["push", remote, `${prTip}:refs/heads/main`], { inherit: true });

  console.log(`Merged PR #${pr}: https://github.com/${REPO}/pull/${pr}`);
}
