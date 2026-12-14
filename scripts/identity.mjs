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
 *   user-agent       a User-Agent that carries a link, an address or a contact: a tool name and
 *                    version, or a browser's string, is all a User-Agent should say
 */

/** Files the user-agent rule reads: code that runs or ships, not tests or docs. */
export const UA_SCOPE = /^(core|workers\/[^/]+\/src|scripts)\/.+\.(m?[jt]s|cjs)$/;

/** Files no rule reads: generated, vendored or binary. */
export const SKIP =
  /(^|\/)(package-lock\.json|worker-configuration\.d\.ts|spec\.json|node_modules\/.*)$|\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip)$/i;

/** A line that sets or names a User-Agent. */
const UA_LINE = /user-agent|\b[A-Z_]*UA\b\s*[=:]/i;

/** What a User-Agent must not hold: a link, an address, a contact marker, an account. */
const UA_BAD =
  /https?:|\/\/|@|\+\s*https?|github|gitlab|\(\+|\b[\w-]+\.(com|org|net|dev|app|io|au|uk)\b/i;

const LITERAL = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/**
 * Addresses that are clearly not anyone's: the reserved example domains and test TLDs (RFC 2606),
 * a package or tool version (`wrangler@4.1.0`), and the commit trailer's own address.
 */
const PLACEHOLDER_EMAIL =
  /@((?:[\w-]+\.)*example(?:\.(?:com|org|net))?|(?:[\w-]+\.)+(?:test|invalid|localhost|example)|noreply\.anthropic\.com|anthropic\.com|[\d.]+)$/i;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Findings for one file. `lines` is the file's lines, or only those to check (a diff's added
 * lines), as `{ n, text }`. `owner` is the GitHub login that owns the repository, `denylist` the
 * private values, `email` the committer's own address when known. With `whole` (a full run over
 * files already in the repository), test fixtures' addresses are let through; any line a change
 * adds is held to placeholders, tests included. With `prose` (a commit message, a pull request's
 * title or description) the User-Agent rule is off, since prose sends no request. With
 * `allowOwner` (a pull request's description only, which carries the agent attribution marker and
 * sits on a page that shows its author anyway) the owner's login may appear. The login is always
 * checked by its own rule, so a deny-list entry equal to it is folded into that rule.
 */
export const check = ({
  path,
  lines,
  owner = "",
  denylist = [],
  email = "",
  whole = false,
  prose = false,
  allowOwner = false,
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

    if (!allowOwner && ownerWord?.test(text))
      add(n, "owner-login", "names the repository owner's account; leave it out.");

    for (const [addr] of text.matchAll(EMAIL)) {
      const a = addr.toLowerCase();
      // Package scopes and decorators (`@cloudflare/x`) have no dot-domain after the @, so the
      // pattern skips them; what is left is an address.
      // `git@github.com` and the like are a host's shared login, not a person.
      if (PLACEHOLDER_EMAIL.test(a) || a.startsWith("git@")) continue;
      if (a === own || !fixtures) add(n, "email", "an email address; use you@example.com.");
    }

    if (uaScope && UA_LINE.test(text)) {
      // A User-Agent built over several lines: read the next few too.
      const span = [text, ...lines.slice(i + 1, i + 4).map((l) => l.text)].join("\n");
      const until = span.search(/;\s*$|\n\s*\n/m);
      for (const m of (until > 0 ? span.slice(0, until + 1) : span).matchAll(LITERAL)) {
        const value = m[1] ?? m[2] ?? m[3] ?? "";
        if (UA_BAD.test(value))
          add(
            n,
            "user-agent",
            "a User-Agent with a link, address or contact; send a name and version only.",
          );
      }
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
