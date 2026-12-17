#!/usr/bin/env node

// Prepares a PR for being merged with pr-merge.mjs:
// - rebases its commits on top of main, squashing the "fixup!" ones (with
//   `git rebase --autosquash`); "squash!" commits are rejected;
// - checks that the subject of each commit starts with a valid prefix;
// - appends " (#<pr-number>)" to the subject of each commit;
// - force-pushes the result to the PR branch.
//
// Usage: scripts/pr-prepare-rebase.mjs [--dry-run] <pr-number> [<remote>]
//
// By default <remote> is "upstream".

import path from "node:path";
import {
  abort,
  assertValidCommitPrefixes,
  createWorktree,
  fetchPr,
  fetchPrHead,
  git,
  parseCliArgs,
  pushToPr,
  subjectOf,
} from "./pr-merge-utils.mjs";

// Run from the repo root
process.chdir(path.join(import.meta.dirname, ".."));

using cleanup = new DisposableStack();

const { dryRun, pr, remote } = parseCliArgs("scripts/pr-prepare-rebase.mjs");
const { mainTip, prTip } = fetchPr({ pr, remote, cleanup });

const head = fetchPrHead({ pr, remote });

const worktree = createWorktree({
  name: `pr-prepare-rebase-${pr}`,
  commit: prTip,
  cleanup,
});

/* =================================================================== *
 * Squash fixup! commits, and reject squash! ones because somebody     *
 * needs to manually edit their messages                               *
 * =================================================================== */

const squashes = git([
  "log",
  "--reverse",
  "--format=%s",
  `${mainTip}..${prTip}`,
])
  .split("\n")
  .filter((subject) => subject.startsWith("squash! "));
if (squashes.length > 0) {
  abort(`squash! commits need to be squashed manually`);
}
git(["rebase", "--quiet", "--autosquash", mainTip], { cwd: worktree });

const rebasedTip = git(["rev-parse", "HEAD"], { cwd: worktree });

/* =================================================================== *
 *       Verify that the commit messages have the right format         *
 * =================================================================== */

const commits = git(["rev-list", "--reverse", `${mainTip}..${rebasedTip}`])
  .split("\n")
  .filter(Boolean)
  .map((commit) => {
    const message = git(["log", "-1", "--format=%B", commit]);
    return { commit, message, subject: subjectOf(message) };
  });
if (commits.length === 0) abort(`PR #${pr} has no changes on top of main`);
assertValidCommitPrefixes(
  pr,
  commits.map(({ subject }) => subject),
);

/* =================================================================== *
 * Add the PR number to commit messages, while re-applying them on top *
 * of `main`.                                                          *
 * =================================================================== */

const suffix = ` (#${pr})`;
for (const commit of commits) {
  if (!commit.subject.endsWith(suffix)) {
    commit.message =
      commit.subject + suffix + commit.message.slice(commit.subject.length);
  }
}

git(["checkout", "--quiet", "--detach", mainTip], { cwd: worktree });
for (const { commit, message, subject } of commits) {
  git(["cherry-pick", "--ff", "--allow-empty", commit], { cwd: worktree });
  if (subject.endsWith(suffix)) continue;
  git(
    ["commit", "--amend", "--quiet", "--allow-empty", "--no-verify", "-F", "-"],
    {
      cwd: worktree,
      input: `${message}\n`,
    },
  );
}

const newTip = git(["rev-parse", "HEAD"], { cwd: worktree });

pushToPr({ pr, remote, dryRun, mainTip, prTip, newTip, head });
