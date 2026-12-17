// Helpers shared by pr-prepare-rebase.mjs, pr-prepare-squash.mjs and pr-merge.mjs.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, styleText } from "node:util";

export const REPO = "tc39/ecma262";
const PREFIXES = ["Normative", "Editorial", "Meta", "Layering"];

const PREFIX_RE = new RegExp(`^(?:${PREFIXES.map(RegExp.escape).join("|")}): `);
const TMP_REF_PREFIX = `refs/pr-merge/${process.pid}`;

class AbortError extends Error {}

export function abort(message) {
  throw new AbortError(message);
}

// Otherwise Node.js prints the stack trace and it's ugly
process.on("uncaughtException", (error) => {
  if (error instanceof AbortError) {
    console.error(
      `${styleText("red", "error:", { stream: process.stderr })} ${error.message}`,
    );
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});

export function git(args, { input, cwd, inherit = false } = {}) {
  const stdout = execFileSync("git", args, {
    input,
    cwd,
    encoding: "utf8",
    stdio: [
      input === undefined ? "ignore" : "pipe",
      inherit ? "inherit" : "pipe",
      "inherit",
    ],
    maxBuffer: Infinity,
  });
  return inherit ? "" : stdout.replace(/\n+$/, "");
}

export const subjectOf = (message) => message.split("\n", 1)[0];

export function assertValidCommitPrefixes(pr, subjects) {
  const invalid = subjects.filter((subject) => !PREFIX_RE.test(subject));
  if (invalid.length === 0) return;

  const prefixes = PREFIXES.map((prefix) => `"${prefix}: "`).join(", ");
  abort(
    [
      `PR #${pr} has commits not starting with a valid prefix (${prefixes}):`,
      ...invalid.map((subject) => `  ${subject}`),
    ].join("\n"),
  );
}

export function parseCliArgs(scriptName) {
  const usage = `usage: ${scriptName} [--dry-run] <pr-number> [<remote>]`;

  try {
    var { values, positionals } = parseArgs({
      options: { "dry-run": { type: "boolean", default: false } },
      allowPositionals: true,
    });
  } catch (error) {
    abort(`${error.message}\n${usage}`);
  }

  const [prArg = "", remote = "upstream", ...extra] = positionals;
  const pr = prArg.replace(/^#/, "");
  if (extra.length > 0 || !/^\d+$/.test(pr) || remote === "") abort(usage);

  return { dryRun: values["dry-run"], pr, remote };
}

export function fetchPr({ pr, remote, cleanup }) {
  let remoteUrl;
  try {
    remoteUrl = git(["remote", "get-url", "--push", remote]);
  } catch {
    abort(
      `no '${remote}' remote; pass the name of the ${REPO} remote as the second argument`,
    );
  }
  if (!remoteUrl.includes(REPO)) {
    abort(`remote '${remote}' (${remoteUrl}) does not point to ${REPO}`);
  }

  console.log(`Fetching main and PR #${pr} from ${remote}...`);
  const mainRef = `${TMP_REF_PREFIX}/main`;
  const prRef = `${TMP_REF_PREFIX}/head`;
  cleanup.defer(() => {
    git(["update-ref", "-d", mainRef]);
    git(["update-ref", "-d", prRef]);
  });
  git([
    "fetch",
    "--quiet",
    remote,
    `+refs/heads/main:${mainRef}`,
    `+refs/pull/${pr}/head:${prRef}`,
  ]);

  const mainTip = git(["rev-parse", mainRef]);
  const prTip = git(["rev-parse", prRef]);

  const mergeBase = git(["merge-base", mainTip, prTip]);
  const range = `${mainTip}..${prTip}`;

  const commits = git(["rev-list", "--reverse", range])
    .split("\n")
    .filter(Boolean);
  if (commits.length === 0) abort(`PR #${pr} has no commits on top of main`);

  return { mainTip, prTip, mergeBase, commits };
}

export function fetchPrHead({ pr, remote }) {
  const head = JSON.parse(
    execFileSync(
      "gh",
      [
        "pr",
        "view",
        pr,
        "--repo",
        REPO,
        "--json",
        "headRepositoryOwner,headRepository,headRefName",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ),
  );
  if (!head.headRepositoryOwner || !head.headRepository) {
    abort(`the head repository of PR #${pr} no longer exists`);
  }

  const repo = `${head.headRepositoryOwner.login}/${head.headRepository.name}`;
  const url = git(["remote", "get-url", "--push", remote]).startsWith("https://")
    ? `https://github.com/${repo}.git`
    : `git@github.com:${repo}.git`;

  return { repo, branch: head.headRefName, url };
}

export function createWorktree({ name, commit, cleanup }) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  cleanup.defer(() => fs.rmSync(worktree, { recursive: true, force: true }));

  git(["worktree", "add", "--quiet", "--detach", worktree, commit]);
  cleanup.defer(() => git(["worktree", "remove", "--force", worktree]));

  return worktree;
}

export function pushToPr({ pr, remote, dryRun, mainTip, prTip, newTip, head }) {
  console.log("\nCommits to be pushed:");
  git(
    [
      "--no-pager",
      "log",
      "--reverse",
      "--format=  %h %s",
      `${mainTip}..${newTip}`,
    ],
    { inherit: true },
  );
  console.log();

  const alreadyPrepared = newTip === prTip;
  if (alreadyPrepared) {
    console.log(`PR #${pr} is already prepared; nothing to push.`);
  } else if (dryRun) {
    console.log(
      `Dry run: would force-push ${newTip} to ${head.url} ${head.branch}.`,
    );
  } else {
    console.log(`Force-pushing to ${head.repo} ${head.branch}...`);
    git(
      [
        "push",
        `--force-with-lease=refs/heads/${head.branch}:${prTip}`,
        head.url,
        `${newTip}:refs/heads/${head.branch}`,
      ],
      { inherit: true },
    );
  }

  if (alreadyPrepared || !dryRun) {
    console.log(
      `\nPR #${pr} is ready: once CI passes, merge it with scripts/pr-merge.mjs ${pr}${remote === "upstream" ? "" : ` ${remote}`}`,
    );
  }

  // for the gh workflow
  if (!dryRun && process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `head=${newTip}\n`);
  }
}
