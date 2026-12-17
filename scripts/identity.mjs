/**
 * The rules behind scripts/check-identity.mjs, kept free of Node APIs so tests can run them.
 *
 * What this guards against: a worker announcing who runs it to every site it reads. A tool name
 * followed by a contact link to the owner's repository tells each site the owner's account, and
 * that is enough to tie every request back to a person. The same goes for an email, a login, or
 * one of the owner's own domains in any header, query or body, and for those details written into
 * this public repository at all.
 *
 * Rules, each reported as `path:line: rule: what to do`:
 *   private-detail   a value from the private deny list (never printed; reported by its number)
 *   owner-login      the repository owner's GitHub login, or a link to their account or repo
 *   email            a real email address (only example.com, example.org and example.net pass)
 *   user-agent       a User-Agent of the code's own. Every request sends BROWSER_UA from
 *                    core/web.ts: a name of our own, even a bare `tool/1.0`, is unique on GitHub
 *                    and so leads back to this repository and its owner as surely as a link would.
 *                    Only the owner keeps one, marked `identity: own UA` on the line before.
 *                    A kept one may link to its own code, so owner-login lets that line through
 */

/** Files the user-agent rule reads: code that runs or ships, not tests or docs. */
export const UA_SCOPE = /^(core|workers\/[^/]+\/src|scripts)\/.+\.(m?[jt]s|cjs)$/;

/** Files no rule reads: generated, vendored or binary. */
export const SKIP =
  /(^|\/)(package-lock\.json|worker-configuration\.d\.ts|spec\.json|node_modules\/.*)$|\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip)$/i;

/** A line that sets or names a User-Agent. */
const UA_LINE = /user-agent|\b[A-Z_]*UA\b\s*[=:]/i;

/**
 * A User-Agent given as a string written in place, rather than as BROWSER_UA: as the value of
 * the header in an object, as the second argument to a Headers set or append, or as what a
 * constant named for one is assigned (also on the line after).
 */
const UA_OWN =
  /(?:user-agent["']?\s*:\s*|(?:set|append)\(\s*["']user-agent["']\s*,\s*|\b[A-Z_]*(?:UA|USER_AGENT)\s*=\s*)["'`]/i;

/** The one place a User-Agent string is written: the browser one every request sends. */
const UA_HOME = "core/web.ts";

/**
 * Written on the line before, or on the line itself: a User-Agent of its own that the owner chose
 * to keep, for one of their own services that should know the caller by name.
 */
const UA_KEPT = /identity: own UA\b/;

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/**
 * Addresses that are clearly not anyone's: the reserved example domains and test TLDs (RFC 2606),
 * a package or tool version (`wrangler@4.1.0`), and the commit trailer's own address.
 */
const PLACEHOLDER_EMAIL =
  /@((?:[\w-]+\.)*example(?:\.(?:com|org|net))?|(?:[\w-]+\.)+(?:test|invalid|localhost|example)|noreply\.anthropic\.com|anthropic\.com|[\d.]+)$/i;

/**
 * GitHub's own shared addresses, which name no person: Dependabot signs its commits off as
 * `support@github.com`, and commits made on github.com have `noreply@github.com` as committer.
 */
const GITHUB_SHARED = new Set(["support@github.com", "noreply@github.com"]);

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Findings for one file. `lines` is the file's lines, or only those to check (a diff's added
 * lines), as `{ n, text }`. `owner` is the GitHub login that owns the repository, `denylist` the
 * private values, `email` the committer's own address when known. With `whole` (a full run over
 * files already in the repository), test fixtures' addresses are let through; any line a change
 * adds is held to placeholders, tests included. With `prose` (a commit message, a pull request's
 * title or description) only private values and addresses count: the owner's login is already on
 * their own commits and pull requests, and prose sends no request. The login is checked by its own
 * rule in files, so a deny-list entry equal to it is folded into that rule and not used for prose.
 */
export const check = ({
  path,
  lines,
  owner = "",
  denylist = [],
  email = "",
  whole = false,
  prose = false,
}) => {
  if (SKIP.test(path)) return [];
  const out = [];
  const add = (n, rule, message) => out.push({ path, line: n, rule, message });
  const ownerWord = owner ? new RegExp(`(^|[^\\w-])${escape(owner)}([^\\w-]|$)`, "i") : null;
  // Whole values only: a short value (initials, a first name) must not match inside other words.
  const private_ = denylist
    .map((v) => v.trim())
    .filter((v) => v && v.toLowerCase() !== owner.toLowerCase())
    .map((v) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(v)}(?![\\p{L}\\p{N}])`, "iu"));
  const own = email.trim().toLowerCase();
  const uaScope = !prose && UA_SCOPE.test(path);
  const fixtures = whole && /^(test\/|vitest\.config\.)/.test(path);

  for (let i = 0; i < lines.length; i++) {
    const { n, text } = lines[i];

    private_.forEach((v, k) => {
      if (v.test(text))
        add(n, "private-detail", `matches private entry #${k + 1}; use a placeholder.`);
    });

    // A User-Agent the owner chose to keep may link to its own code, and so name their account.
    const kept = UA_KEPT.test(text) || UA_KEPT.test(lines[i - 1]?.text ?? "");
    if (!prose && ownerWord?.test(text) && !(uaScope && kept && UA_LINE.test(text)))
      add(n, "owner-login", "names the repository owner's account; leave it out.");

    for (const [addr] of text.matchAll(EMAIL)) {
      const a = addr.toLowerCase();
      // Package scopes and decorators (`@cloudflare/x`) have no dot-domain after the @, so the
      // pattern skips them; what is left is an address.
      // `git@github.com` and the like are a host's shared login, not a person.
      if (PLACEHOLDER_EMAIL.test(a) || a.startsWith("git@") || GITHUB_SHARED.has(a)) continue;
      if (a === own || !fixtures) add(n, "email", "an email address; use you@example.com.");
    }

    if (uaScope && path !== UA_HOME && UA_LINE.test(text)) {
      // A User-Agent written over several lines: read the next one too.
      const span = [text, lines[i + 1]?.text ?? ""].join("\n");
      if (!kept && UA_OWN.test(span))
        add(
          n,
          "user-agent",
          "a User-Agent of its own, which leads back here; send BROWSER_UA from core/web.ts.",
        );
    }
  }
  return out;
};

/** Text as numbered lines, for `check`. */
export const numbered = (text) => text.split("\n").map((t, i) => ({ n: i + 1, text: t }));

/** Private values from a deny list's text: one a line or comma-separated, `#` for comments. */
export const parseDenylist = (text = "") =>
  text
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter((v) => v && !v.startsWith("#"));

/** The lines a unified diff with `-U0` adds, by file: `{ path: [{ n, text }] }`. */
export const addedLines = (diff) => {
  const files = {};
  let path = null;
  let n = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      path = line.slice(4).replace(/^b\//, "");
      if (path === "/dev/null") path = null;
      else files[path] ??= [];
    } else if (line.startsWith("@@")) {
      n = Number(line.match(/\+(\d+)/)?.[1] ?? 0);
    } else if (path && line.startsWith("+")) {
      files[path].push({ n, text: line.slice(1) });
      n++;
    }
  }
  return files;
};

/** The owner from a GitHub remote URL (https or ssh), or "" when it is not GitHub. */
export const ownerOf = (remote) => remote.match(/github\.com[:/]([\w-]+)\//i)?.[1] ?? "";
