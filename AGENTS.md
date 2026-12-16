# Working in this repository

This repository is **public**. Anything written into it, or onto GitHub around it, can be read by
anyone and stays in history.

## Never write real details into public places

In files, commit messages, branch names, pull request titles and descriptions, and comments on
GitHub, never name:

- the owner's real websites, domains or organisations, or the sites the workers are used on;
- the Cloudflare account's `workers.dev` subdomain, or any real worker URL;
- usernames, logins, email addresses, or the names of secrets and variables as they are set on
  the live workers;
- anything read from the live Cloudflare account, a connector, or the owner's own data.

Use placeholders instead: `example.org`, `example.com`, `you@example.com`,
`https://mcp-wp.<your subdomain>.workers.dev/`, `MY_SECRET`. When a pull request needs the owner
to do something on their own sites or account, say what to do in general terms ("save a login for
each site you edit") and give the specifics in chat, not on GitHub.

Some older examples in the repository still name a real site. Do not add more.

## Never identify the owner in what the workers send

Every request a worker makes reaches a site the owner does not control, and may be logged there.
Nothing in a request may identify the owner: not in a User-Agent or any other header, a query
string, a body, or an error report sent elsewhere. That rules out their GitHub login, a link to
their account or to this repository, their name, an email address, and their own domains.

- Every request sends `BROWSER_UA` from core/web.ts as its User-Agent, and nothing else. A name
  of our own, even a bare `tool/1.0`, is unique on GitHub, so a search for it leads straight to
  this repository and its owner. Never add the `(+https://…)` contact link that crawler etiquette
  suggests either. If an API's terms require a User-Agent of its own, ask the owner first.
  The owner kept their own for mcp-nc and dav-todoist, and chose one for mcp-righttoknow that
  names the worker and links to its code, so Right to Know can see openly who is reading. Each
  is marked by a comment holding `identity: own UA` on the line before, and only the owner
  decides to add another.
- The same goes for test fixtures and examples: use `example.org`, `you@example.com`.

`npm run lint` (scripts/check-identity.mjs) enforces this. It runs on every commit through
`.githooks/pre-commit` and `.githooks/commit-msg` (switched on by `npm install`), on every pull
request (its title and description too), and on every push to `main` before anything deploys.
In files it checks for the owner's login, real email addresses, and any User-Agent other than
`BROWSER_UA`; in commit messages and pull request text, which already show the owner's login,
it checks for real email addresses and private values only. The owner's private values (full name, personal
addresses, domains) are never written here: they come from the `IDENTITY_DENYLIST` secret in CI,
and locally from a git-ignored `.identity-denylist` file, one value a line. The check reports a
match by its entry number, never its value, and CI masks each value in the logs.

Don't get around a finding with `--no-verify` or by loosening a rule; fix the line. If a rule
is wrong, say so to the owner.

## Write for any agent

Write for any coding agent, not only Claude.
Shared rules and notes go in `AGENTS.md`, which most agents read.
Don't commit a `CLAUDE.md` or any other one-tool instruction file: `.gitignore` blocks `CLAUDE.md`, so Claude Code falls back to `AGENTS.md`.
In instructions, docs, settings and scripts, say "agent" rather than "Claude", and make a rule or guard work for any agent where it can.
Name a specific tool only where something really applies to that tool alone, such as a commit trailer or a tool's own settings file.
Don't make the owner depend on one agent or vendor: keep setup, scripts and guards usable by any agent, or by a person working alone, and explain what you did well enough that they could do it next time.

## Writing on GitHub

Don't hard-wrap sentences in prose in pull request descriptions, issue bodies, issue comments or review comments.
GitHub renders each newline in those fields as a line break, so text wrapped at a column width comes out ragged.
Write one sentence per line instead, however long that line gets, and check the rendered result after posting.
This gives each sentence equal emphasis by starting at the left margin, and balances GitHub's hard-wrap behaviour against long lines being awkward in some text editors.
This applies to bodies passed via `--body`, `--body-file`, or a heredoc just as much as to text typed into the web UI.
Hard-wrapping markdown files committed to a repository is a different matter and stays fine.
