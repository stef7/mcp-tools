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

Existing examples in the repository that name a real site are being replaced; do not add more.
