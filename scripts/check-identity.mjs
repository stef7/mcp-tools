#!/usr/bin/env node
/**
 * Fails when this repository's code would identify its owner to the sites its workers read, or
 * when a change writes the owner's private details into this public repository. Rules are in
 * scripts/identity.mjs.
 *
 *   node scripts/check-identity.mjs                every tracked file
 *   node scripts/check-identity.mjs --staged       lines staged for commit (the pre-commit hook)
 *   node scripts/check-identity.mjs --base=<sha>   every tracked file for the general rules, and
 *                                                  the lines and commit messages added since <sha>
 *   node scripts/check-identity.mjs --message=<file>  a commit message (the commit-msg hook)
 *
 * Private values (domains, names, addresses) are never written into the repository. They come
 * from the IDENTITY_DENYLIST environment variable (a repository secret in CI) and from a
 * `.identity-denylist` file at the root, which git ignores: one value per line, or comma-separated.
 * A value matches in any case, as a whole: `J K` is found in "by J K" but not in "major key".
 * Lines added since a base are checked against them, so an older mention elsewhere in the
 * repository does not fail every run; a full run with no base checks every line.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { addedLines, check, numbered, ownerOf, parseDenylist } from "./identity.mjs";

const git = (...args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return "";
  }
};

const arg = (name) =>
  process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))?.split("=")[1] ?? null;
const staged = process.argv.includes("--staged");
const message = arg("message");
const base = arg("base");
const ci = process.env.GITHUB_ACTIONS === "true";

const denylist = [
  ...parseDenylist(process.env.IDENTITY_DENYLIST),
  ...parseDenylist(
    existsSync(".identity-denylist") ? readFileSync(".identity-denylist", "utf8") : "",
  ),
];
const owner = process.env.GITHUB_REPOSITORY_OWNER || ownerOf(git("remote", "get-url", "origin"));
const email = ci ? "" : git("config", "user.email").trim();

const fileLines = (path) => {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  if (text.includes("\0")) return [];
  return numbered(text);
};

const findings = [];
const seen = new Set();
const report = (list) => {
  for (const f of list) {
    const key = `${f.path}:${f.line}:${f.rule}:${f.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push(f);
  }
};

if (message) {
  // Git's own comment lines (the status it lists) are not part of the message.
  const text = readFileSync(message, "utf8")
    .split("\n")
    .map((l) => (l.startsWith("#") ? "" : l))
    .join("\n");
  report(
    check({ path: "commit message", lines: numbered(text), owner, denylist, email, prose: true }),
  );
} else if (staged) {
  const diff = git("diff", "--cached", "-U0", "--no-color", "--no-ext-diff");
  for (const [path, lines] of Object.entries(addedLines(diff)))
    report(check({ path, lines, owner, denylist, email }));
} else {
  const files = git("ls-files", "-z").split("\0").filter(Boolean);
  for (const path of files)
    report(
      check({
        path,
        lines: fileLines(path),
        owner,
        denylist: base ? [] : denylist,
        email,
        whole: true,
      }),
    );
  if (base && !/^0+$/.test(base)) {
    const diff = git("diff", "-U0", "--no-color", "--no-ext-diff", `${base}...HEAD`);
    for (const [path, lines] of Object.entries(addedLines(diff)))
      report(check({ path, lines, owner, denylist, email }));
    for (const sha of git("rev-list", `${base}..HEAD`).split("\n").filter(Boolean)) {
      const text = git("log", "-1", "--format=%B", sha);
      report(
        check({
          path: `commit ${sha.slice(0, 7)} message`,
          lines: numbered(text),
          owner,
          denylist,
          prose: true,
        }),
      );
    }
  }
}

const scope = message
  ? "commit message"
  : staged
    ? "staged lines"
    : base
      ? `tracked files, and lines added since ${base.slice(0, 7)}`
      : "tracked files";
if (!denylist.length) {
  const note =
    "No private deny list was given, so only the general rules ran (owner login, email, User-Agent).";
  console.log(ci ? `::warning::${note}` : note);
}
for (const f of findings) {
  console.log(
    ci
      ? `::error file=${f.path},line=${f.line},title=${f.rule}::${f.message}`
      : `${f.path}:${f.line}: ${f.rule}: ${f.message}`,
  );
}
if (findings.length) {
  console.log(
    `\n${findings.length} place(s) would identify the owner (${scope}). ` +
      "See 'Never identify the owner' in AGENTS.md.",
  );
  process.exit(1);
}
console.log(
  `Nothing identifies the owner (${scope}; ${denylist.length} private value(s) checked).`,
);
