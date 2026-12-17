#!/usr/bin/env node

// Prepares a PR for being merged with pr-merge.mjs, by squashing it:
// - reads the commit message from stdin, and checks that its subject starts
//   with a valid prefix;
// - squashes all the commits of the PR into a single one on top of main, with
//   that message and " (#<pr-number>)" appended to its subject;
// - force-pushes the result to the PR branch.
//
// Usage: scripts/pr-prepare-squash.mjs [--dry-run] <pr-number> [<remote>] < message
//
// By default <remote> is "upstream".

import path from "node:path";
import { text } from "node:stream/consumers";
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

const { dryRun, pr, remote } = parseCliArgs("scripts/pr-prepare-squash.mjs");

if (process.stdin.isTTY) {
  console.log("Enter the commit message, then press Ctrl-D:");
}
let message = (await text(process.stdin)).trim();
if (process.stdin.isTTY) console.log();
if (message === "") abort("empty commit message");

const subject = subjectOf(message);
assertValidCommitPrefixes(pr, [subject]);

const suffix = ` (#${pr})`;
if (!subject.endsWith(suffix)) {
  message = subject + suffix + message.slice(subject.length);
}

const { mainTip, prTip, mergeBase, commits } = fetchPr({ pr, remote, cleanup });
const head = fetchPrHead({ pr, remote });

let newTip;
if (
  // Skip if the PR has already been squashed and rebased
  commits.length === 1 &&
  git(["rev-parse", `${prTip}^`]) === mainTip &&
  git(["log", "-1", "--format=%B", prTip]) === message
) {
  newTip = prTip;
} else {
  // Create a worktree from the merge base, then get the changes of the whole
  // PR to it, and commit them as the author of the first commit of the PR.
  // This allows "squashing" before rebasing on main, which can reduce the
  // chances of conflicts.
  const worktree = createWorktree({
    name: `pr-prepare-squash-${pr}`,
    commit: mergeBase,
    cleanup,
  });
  git(["restore", `--source=${prTip}`, "--staged", "--worktree", "."], {
    cwd: worktree,
  });

  const firstCommit = commits.find(
    (commit) =>
      git(["rev-list", "--parents", "-1", commit]).split(" ").length === 2,
  );
  if (!firstCommit) abort(`cannot find a commit that is not a merge commit`);

  const [author, date] = git([
    "log",
    "-1",
    "--format=%an <%ae>%n%ad",
    "--date=raw",
    firstCommit,
  ]).split("\n");
  git(
    [
      "commit",
      "--quiet",
      "--no-verify",
      `--author=${author}`,
      `--date=${date}`,
      "-F",
      "-",
    ],
    { cwd: worktree, input: `${message}\n` },
  );

  const squashed = git(["rev-parse", "HEAD"], { cwd: worktree });
  git(["checkout", "--quiet", "--detach", mainTip], { cwd: worktree });
  git(["cherry-pick", "--ff", squashed], { cwd: worktree });

  newTip = git(["rev-parse", "HEAD"], { cwd: worktree });
}

pushToPr({ pr, remote, dryRun, mainTip, prTip, newTip, head });
