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
