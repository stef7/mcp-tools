<img width="1280" height="640" alt="mcp-tools" src="https://github.com/user-attachments/assets/53e06fac-70a8-4805-b587-2d1c71df8273" />

# mcp-tools

Cloudflare Workers that speak MCP, in one TypeScript repo.

```
core/mcp.ts                  shared plumbing: HTTP MCP endpoint + RPC surface + tool typing
core/web.ts                  what a worker touching the open web needs: stripHtml, a browser UA
core/egress.ts               smart (plain, unblocker-proxy, shelvick) / epctex / unblocker-proxy / tunnel / browser, in the order you pick
core/proxy.ts                fetch through an HTTP proxy over a raw socket (CONNECT + TLS)
core/apify-ca.ts             the key Apify's Unblocker re-signs HTTPS with, for core/proxy.ts
core/vendor/subtls.mjs       TLS 1.3 in JavaScript (jawj/subtls), built by scripts/vendor-subtls.mjs
core/drupal.ts               any Drupal site read from outside: detect, JSON:API, REST, sitemap, Views pages
core/cms.ts                  what kind of site an address is (OpenAPI, or its CMS), and the query string for its worker
core/net.ts                  fetching other people's sites through mcp-fetch's egress, for workers that read them
core/openapi.ts              OpenAPI 3.x / Swagger 2.0 read, searched and checked: mcp-openapi, mcp-printify
core/vendor/js-yaml.mjs      YAML for specs written in it (nodeca/js-yaml 4.1.0, unmodified)
test/                        vitest, run against mocks rather than anyone's live service
workers/mcp-toolkit/         aggregator: its own tools + every worker bound under `services`
workers/mcp-wp/              WordPress REST API -> MCP, read and write
workers/mcp-fetch/           fetch one URL in the format you ask for, cache it, search the cache
workers/mcp-archives/        the Wayback Machine: TimeMap, CDX, Save Page Now
workers/mcp-un-docs/         UNISPAL, the UN Digital Library, ODS symbols, RightDocs
workers/mcp-abc-search/      ABC's Algolia index, transcripts included
workers/mcp-abc-ombudsman/   ABC Ombudsman complaint findings
workers/mcp-ckan/            any CKAN data portal, including raw SQL; data.gov.au unless ?ckan= names another
workers/mcp-ghost/           Ghost publications
workers/mcp-drupal/          any Drupal site, by whichever route it leaves open
workers/mcpify/              any site of a known kind: detects it and serves the tools of the worker that reads it. Own door; detect_site in the toolkit
workers/mcp-apify/           what Apify is costing you, by service and by Actor
workers/mcp-ai-gateway/      what model calls through Cloudflare AI Gateway cost, by model or day
workers/mcp-happyhousesitters/ house sits on happyhousesitters.com.au, ranked around a date
workers/mcp-righttoknow/     FOI requests on Right to Know: JSON only, challenged pages behind `full_` tools
workers/mcp-qon/             Senate questions on notice and estimates questions, from aph.gov.au/qon
workers/mcp-ethicaljobs/     jobs on ethicaljobs.com.au: search with the site's filters, read one job
workers/mcp-helios/          Helios Voting: read, verify and run elections. Its own door, not in the toolkit
workers/mcp-printify/        Printify: search its API, call it, upload artwork. Its own door too
workers/mcp-openapi/         any OpenAPI-described API -> one tool per operation. OpenAI Ads built in
workers/mcp-nc/              Nextcloud calendars over CalDAV, read and write. Its own door too
workers/dav-todoist/         not MCP: Todoist's scheduled tasks as an editable CalDAV calendar
workers/mcp-mail/            a private inbox: mail forwarded to one address, kept in D1. Own door
scripts/mock-wp.mjs          fake WordPress for local testing
scripts/mock-ghost.mjs       fake Ghost, gated posts included
scripts/mock-drupal.mjs      fake Drupal: one open site, one with only a listing page
scripts/cf-tunnel-relay.mjs  runs on the Mac at the far end of the tunnel
scripts/cf-tunnel-relay-menu.swift
                             CF Tunnel Relay.app: menu bar switch that runs the relay and cloudflared
scripts/build-cf-tunnel-relay-app.sh
                             builds that app into ~/Applications and opens it
scripts/mock-proxy.mjs       fake Apify Proxy, for the proxy tests, re-signing HTTPS as Apify does
scripts/mock-helios.mjs      fake Helios, for the election lifecycle tests
scripts/mock-printify.mjs    fake Printify: catalogue, uploads, products, orders, rate limits
scripts/mock-openapi.mjs     serves OpenAI's Ads spec and a Swagger 2.0 petstore, and echoes calls
scripts/mock-nextcloud.mjs   fake Nextcloud: CalDAV discovery, calendars, events, recurrence
scripts/mock-todoist.mjs     fake Todoist: API v1 reads, Sync writes, recurring dates, paging
scripts/seal-nextcloud.mjs   encrypts a Nextcloud login for mcp-nc; prints the seal and its key
scripts/vendor-printify-spec.mjs
                             trims Printify's OpenAPI document into workers/mcp-printify/src/spec.json
scripts/apify-tls-probe.mjs  checks HTTPS through the real Unblocker the way the Worker does it
scripts/apify-trust-anchor.py
                             rebuilds core/apify-ca.ts from certificates Unblocker presented
scripts/check-identity.mjs   `npm run lint`: fails if code or a change would identify the owner
scripts/identity.mjs         its rules; .githooks/pre-commit runs it on every commit
```

## A worker is a tools object

```ts
import cfg from "../wrangler.json";
import pkg from "../package.json";
import { mcpWorker, tool } from "../../../core/mcp";

export default mcpWorker({
  ...cfg, // name + services come straight from wrangler.json
  version: pkg.version,
  tools: {
    hello: tool({
      description: "Say hi",
      input: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
      run: ({ name }) => `Hi ${name}`, // `name` is typed from `input`; nothing declared twice
    }),
  },
});
```

Rules the core enforces so nothing needs a mapping table:

- The object key is the tool name. Exposed as `<worker>_<key>`: worker `mcp-wp` -> `wp_search_posts`.
  A worker can set `prefix: ""` to drop that, as mcp-toolkit does for its own three tools.
- `run` may return a string, any JSON value, or a full MCP result (`{ content, isError }`).
- `tools` may be a function of the request context when tools depend on the connector URL.
- A worker with `services` in its wrangler.json re-exports those workers' tools and routes calls by
  prefix. The connector's query string is forwarded, so each worker reads its own params. A bound
  worker that is down loses its own tools and nothing else; the GET page lists what it could not
  reach.

## Connector URLs

| URL                                                 | You get                                             |
| --------------------------------------------------- | --------------------------------------------------- |
| `mcp-toolkit…/`                                     | everything                                          |
| `mcp-toolkit…/?tools=wp`                            | only the `wp_*` tools                               |
| `mcp-toolkit…/?tools=archives,un_docs`              | two whole toolsets                                  |
| `mcp-toolkit…/?tools=wp_get_content,acast_episodes` | exactly those two                                   |
| `mcp-toolkit…/?wp=apil.au`                          | tools generated from that site (posts, events, …)   |
| `mcp-toolkit…/?wp=apil.au,crikey.com.au`            | one set per site, named `wp_<site slug>_<tool>`     |
| `mcp-wp…/?wp=apil.au&title=APIL`                    | the wp worker alone (`?site=` still works as alias) |
| `mcp-wp…/https://apil.au?title=APIL`                | the same, with the site in the path                 |
| `mcp-toolkit…/?api=openai-ads&tools=openapi`        | OpenAI's Ads API, a tool per operation              |
| `mcp-openapi…/openai-ads`                           | the same, from the openapi worker alone             |
| `mcp-openapi…/https://example.com/openapi.yaml`     | any API, from its OpenAPI document                  |

Tools named `create_*`, `update_*` and `delete_*` change the live site. See **Editing a site**.

### The connector's icon

Claude does not use the icon a server sends. It asks Google's favicon service about the
connector URL's domain, taken as the last two labels of the host: `toolkit.example.org` looks up
`example.org`, and every `*.workers.dev` URL looks up `workers.dev` and gets Cloudflare's icon. It
looks once, when the connector is added.

So to show the toolkit's icon (a gear holding an eye in the colours of the flag, in
`core/icon.ts`):

1. Serve the workers from subdomains of a domain you own, such as `toolkit.example.org`.
2. In the Cloudflare dashboard, give the `site-icon` worker a route for that domain's root,
   `example.org/*`. It serves a one-page site with the icon and nothing else.
3. Remove each connector in Claude and add it again with its new URL.

Every connector under that domain shows the same icon. `serverInfo.icons` carries it too, for
clients that read it.

## Local development

```sh
npm install
npm run check                                   # wrangler types + tsc, every worker
npm test                                        # the suite, against the mock WordPress
npm run format                                  # prettier, 100 columns
node scripts/mock-wp.mjs 8799 &                 # a fake WordPress
cd workers/mcp-toolkit && npx wrangler dev -c wrangler.json -c ../mcp-wp/wrangler.json
curl 'http://localhost:8787/?wp=http://localhost:8799'   # lists the generated tools
```

Two `overrides` in `package.json` hold the test tooling together. The Vitest pool pins a Miniflare
whose runtime stops at an older compatibility date than the workers ask for, so it is pointed at
the Miniflare that the workers' own Wrangler uses; move that pin when Wrangler moves. `sharp` is
lifted to a patched release; only local image simulation uses it, never a deployed worker. npm 10
fails to resolve Vitest 4's optional peers from scratch, so regenerate `package-lock.json` with
`npx npm@11 install`; `npm ci` on npm 10 installs the result fine.

`worker-configuration.d.ts` is generated by `wrangler types` and committed so any editor
type-checks a fresh clone. Re-run `npm run check` after touching a `wrangler.json`.

## Deploying (GitHub Actions)

`.github/workflows/ci.yml` runs everything, from pull request to production:

- **Pull request:** the checks, and each changed worker is compiled. A worker whose
  `wrangler.json` changed is also uploaded to Cloudflare as a version that is not deployed, which
  catches what only Cloudflare can refuse (a setting the plan does not allow, a binding that does
  not resolve, a missing required secret) before anything merges. A code-only change uploads
  nothing, so a PR does not push unmerged versions to the top of a worker's version list. A
  worker that is not on Cloudflare yet is only compiled, because a worker's first upload has to
  be a deploy.
- **Push to `main`:** the checks, then a deploy of each changed worker. The deploys wait for the
  checks, so a red `main` never ships.
- **Run workflow** (Actions tab): the checks, then a deploy of every worker.

**"Changed" means the deployed code changed**, not the files. The `plan` job
(`core/ship.mjs`) builds every worker exactly as `wrangler deploy` would, and fingerprints each
bundle together with its `wrangler.json`. Every deploy stores that fingerprint on the new version
as its tag, so the next plan compares against what Cloudflare is actually serving. A `core/`
change reaches only the workers whose bundle it alters (a change to `core/egress.ts` ships
`mcp-fetch` alone), and a README, a test or a comment ships nothing. Workers import only `version` from their
`package.json` (`import { version } from "../package.json"`), never the whole file: a whole-file
import inlines `devDependencies` into the bundle, so bumping a dev tool would redeploy every worker. Each worker's summary is in
the run's summary page. Reading what is live survives a bad minute at Cloudflare: a 5xx, a 429 or
a dropped connection is tried again after 2, 4 then 8 seconds before the plan fails. Any other
error fails it at once, since guessing "changed" would hide a broken token.

Each changed worker then gets **its own job, in parallel**. Only `check` installs the whole
workspace: no worker has npm dependencies of its own, so `plan` builds with wrangler alone, and
each worker's job restores wrangler from the cache `plan` filled and ships the bundle `plan`
built, byte for byte.

`mcp-toolkit` and `mcp-wp` set `"preview_urls": false`. Without it, every upload from a pull
request would get a live URL running unmerged code against production resources.

It needs two repository secrets: `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit on the **whole
account**, plus Connectivity Directory Bind for `mcp-fetch`'s tunnel) and `CLOUDFLARE_ACCOUNT_ID`.
The token has to cover the account rather than a list of Workers: `plan` asks Cloudflare whether
each worker exists, and a token scoped to particular Workers answers 403 for one it has never
heard of — which is every new worker on its first run — so the plan fails and nothing ships. The Worker name in the dashboard must equal `name` in that folder's
`wrangler.json`. Bindings live in `wrangler.json`; secrets stay in the dashboard (`keep_vars`
keeps plain variables too, so `GHOST_SITES` survives a deploy).

## Adding a worker

1. Copy `workers/mcp-wp` to `workers/mcp-<name>`; set `name` in `wrangler.json` and `package.json`.
2. Replace `tools` in `src/index.ts`.
3. Add `{ "binding": "<NAME>", "service": "mcp-<name>" }` to `workers/mcp-toolkit/wrangler.json`.
   The binding name is yours; the prefix comes from `service`, so `mcp-un-docs` gives `un_docs_`
   and a worker from another repo keeps its own name — `shop` gives `shop_`.

   That derivation is a guess, and a bound worker is free to disagree with it: one that sets its
   own `prefix`, or that is an aggregator re-exporting the prefixes of the workers bound to _it_,
   answers to names this repo cannot derive. Its tools are listed under their real names either
   way, and a call no prefix claims falls back to asking each bound worker which names it lists,
   so nothing is listed-but-uncallable. Add `"prefix"` — a string, or a list — to skip that
   lookup, which costs every bound worker a tool list — worth doing once you have confirmed what
   a worker really answers to, e.g. `"prefix": ["shop_", "stock_"]`. Declare it wrong and the
   fallback cannot save you: the call goes to the worker you named and stops there.

4. `npm run check`, commit, push to `main`; the deploy workflow picks the new folder up. If
   `plan` fails with a 403 for the new worker, the Cloudflare token is scoped to particular
   Workers; widen it to the account (see **Deploying**) and run the workflow again.

## Getting past blocks

`mcp-fetch` downloads through `core/egress.ts`, which tries the routes you name, in the order
you name them. It moves to the next when a route cannot connect, or when the answer is a block:
status 403, 429, 451 or 503, or a challenge header — Cloudflare's `cf-mitigated: challenge`, or
AWS WAF's `x-amzn-waf-action: challenge` (sent as a 202) or `captcha` (a 405). Only headers are
checked; the body is never read to decide. Any other answer, 404 included, is kept.

After the named routes comes the **fallback**: the worker's own `fetch`, from a Cloudflare colo.
It is free and always there, and its answer stands, whatever it is. Only if it cannot connect at
all does the last blocked answer from a named route come back instead. Named as **plain**, the
same fetch is a step of its own, in the order you put it, and is then not run again at the end.

**smart**, the default, stands for **plain**, then **unblocker-proxy**, then **shelvick**: free
when the site lets Cloudflare in, $0.0015 when the Unblocker gets the page, and shelvick only for
pages the Unblocker cannot get past. The Unblocker comes before shelvick because it is the cheaper
of the two once plain is refused (shelvick's browser tier cost $0.0029 for a Right to Know page),
and because it hands over any file, where shelvick's browser tiers cannot open a PDF.

All the routes share one 55-second budget, so the whole fits a 60-second tool call. plain waits
at most 4 seconds for the site to start answering; each route after it waits only as long as is
left; and shelvick is skipped, saying so, when less than 15 seconds would be left for its own
budget once its run has started. `tunnel` and `browser` keep their own timeouts.

When plain has not answered within a second and the next route is `unblocker-proxy` or `epctex`,
that route is asked alongside, and whichever lets the page through first is used (the other's
answer is dropped). So a slow or stalling site costs about a second, not plain's full wait, at the
price of paying the Unblocker or epctex for some pages plain would have got in the end.

A URL that no route got any answer from is remembered, so asking again fails at once instead of
waiting out the budget a second time. `fetch_url` leaves the URL alone for a week, and then asks
the site's front page, after its answer has gone back: if that is silent too, the whole site is
left alone for a day. Both are kept per route list (silence to `plain` does not stop a try through
the Unblocker), the error says what was skipped and since when, and `force: true` asks again now.
A job that retries a silent site on purpose should pass `force: true` on the retry. Other workers'
egress calls with `maxAge` remember a failure for `maxAge` or an hour, whichever is shorter.

Each route tried is timed into the Workers Analytics Engine dataset `egress_timings` (binding
`TIMINGS` on mcp-fetch): route, outcome (`answered`, `blocked`, `no answer`), host and status as
blobs 1–4, milliseconds as double 1. Ask its SQL API how long answers take before changing a wait:

```sql
SELECT blob1 AS route, quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms
FROM egress_timings WHERE blob2 = 'answered' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY route
```

**epctex** — [epctex/web-fetch-api](https://apify.com/epctex/web-fetch-api), a multi-tenant Apify
Server Actor: one `POST` to `epctex--web-fetch-api.apify.actor/api/fetch`, the page in the answer.
It is asked without a browser ($0.00039 a page), and again with one ($0.00079) only when that
first answer is a block. Failed requests are free, and it counts against none of our run limits.
Its own answer is a 200 whatever the site said, so the site's status is read from inside it. Text
only (a PDF goes on to the next route); sends none of the caller's headers. Its browser has taken
seconds on one try and four minutes on the next, past its 30-second limit here, so it is not in
smart.

**shelvick** — [shelvick/smart-page-fetcher](https://apify.com/shelvick/smart-page-fetcher), an
Apify Actor run synchronously in this account: plain HTTP, then a browser, then a stealth browser
on residential IPs, charged only for the tier that got the page ($0.0005, $0.0024, $0.0095 plus
$0.001 per 100 KB residential, and $0.0005 to start). It starts a run, so 5 to 40 seconds. Every
run carries `maxTotalChargeUsd` 0.07, the least Apify will start it with, and a budget of up to
40 seconds (less when the routes before it have used the time); with 35 a browser fetch that takes
28 never got started. It is not asked for a URL that names a document (.pdf, .docx, .xlsx and so
on): a browser downloads those rather than showing them, and the run spent its whole budget
finding that out before reporting the URL as "not attempted". The raw page comes from a signed link to
the run's store. Sends none of the caller's headers: with a pinned User-Agent its browser tiers
were refused where they otherwise got the page.

Both need `APIFY_TOKEN` on `mcp-fetch` (Apify Console -> Settings -> API & Integrations), and both
fetch pages only (GET). The token can be limited: account-level **Actors: Run** (Apify refuses a
run of someone else's Actor on a per-Actor grant alone), access to default run storages, and
full-permission Actors off. epctex, a Server Actor, also needs the permission mode at **Full
access**; both Actors declare limited permissions, which Apify enforces whatever that mode says. Their spend shows in `apify_spend_by_actor`: shelvick as runs, epctex in
the billed total that has no run.

1. **unblocker-proxy** — the one paid route for a method other than GET. Apify Proxy's `UNBLOCKER` group, through `core/proxy.ts`. It routes
   each request to get the page, usually through a proxy, dealing with bot checks and CAPTCHAs
   itself, and picks the country; none is pinned, since Apify says that weakens it. A
   Worker's `fetch` cannot use an HTTP proxy, so this opens a TCP socket to `proxy.apify.com:8000`
   and sends `CONNECT`. Needs `APIFY_PROXY_PASSWORD` on `mcp-fetch` — the password on Apify
   Console -> Proxy, not an API token — and a paid Apify plan. Billed per successful request. Any
   refusal (407, Apify's 590–599) moves on. Each try waits 12 seconds at most. Any error status (400
   and up, 404 and 502 included) or failure code from Apify is tried once more, and the second answer stands; `skipped` says so. A
   407 is not retried, nor is a failure with no status (TLS, a timeout). A retry may be billed as a
   second request.

   Unblocker re-signs HTTPS with its own key ("Apify Proxy CA"), which the runtime's TLS will not
   accept and cannot be told to. So TLS inside the tunnel is done in JavaScript, by a vendored
   build of [subtls](https://github.com/jawj/subtls) (`core/vendor/subtls.mjs`), trusting that key
   alone: certificates are still checked, against Apify instead of the public authorities. Apify
   does not publish the key, so it was recovered from the signatures on two certificates
   Unblocker presented, and `test/apify-ca.test.ts` checks it against them. subtls speaks TLS 1.3
   only, which Unblocker accepts. Its author calls it a proof of concept, not for production use.

   If every https URL starts failing this route on the certificate, Apify has probably changed its
   key. To check, and to rebuild `core/apify-ca.ts`:

   ```sh
   read -rs APIFY_PROXY_PASSWORD; export APIFY_PROXY_PASSWORD
   node scripts/apify-tls-probe.mjs example.com      # last line: subtls OK or FAILED
   node scripts/apify-tls-probe.mjs www.wikipedia.org
   # save each certificate it prints to a .pem file, then:
   python3 scripts/apify-trust-anchor.py a.pem b.pem  # prints the new certificate
   ```

2. **tunnel** — a home connection in Australia, only while the Mac is on. `env.TUNNEL` is a VPC
   Service binding (`vpc_services` in `mcp-fetch/wrangler.json`) to the `wmac` service:
   `localhost:8811` on the Mac behind Cloudflare Tunnel `WMac`. Run
   `node scripts/cf-tunnel-relay.mjs` there; `ALLOW_DOMAINS=a.org,b.gov.au` limits it to those
   domains and their subdomains. Alongside each page the Worker asks the relay's `/health`, which
   answers at once. If it fails first (no answer within 2 seconds, or Cloudflare saying the tunnel
   is down), the page is dropped and the tunnel skipped for a minute; if the page answers first,
   the check is dropped. Either sign of a live Mac is remembered for 30 seconds, and a page that is
   merely slow costs only that request (the relay gives up on a site after 30 seconds).
3. **browser** — the same Mac and relay, with the page loaded in Brave there, always in a window
   you can see: it waits up to 45 seconds on a check page, for one that clears itself or for you
   to pass it in that window, and has whatever sign-ins and passed checks you made with Pass a
   check in Brave… in the app's menu. The browser keeps its own profile in
   `~/.cf-tunnel-relay/profile`. Off unless the relay has `BROWSER_ALLOW_DOMAINS=a.org,b.gov.au`,
   and refused for every other domain, where the page starts and wherever it is redirected. Every
   connection the browser makes goes through a proxy inside the relay with the same private-address
   check as plain mode. Needs
   playwright-core, which `npm install` at the root of the clone brings, and Node 20 or later. Up to
   60 seconds a page.

### Setting up the Mac

The tunnel `WMac` and the VPC Service `wmac` live in Cloudflare, so a wiped Mac only needs one
app back: CF Tunnel Relay, a menu bar switch that runs the relay, which runs `cloudflared` for
`WMac`. There is no LaunchAgent or other background item: the app sits in System Settings ->
General -> Login Items -> Open at Login like any other, and quitting it stops both.

1. Install Node 18 or later (20 for browser mode), `brew install cloudflared` (the program only,
   with no `cloudflared service install`; the app runs it) and the Command Line Tools
   (`xcode-select --install`). Clone this repo.
2. From the clone, `sh scripts/build-cf-tunnel-relay-app.sh`. It builds
   `~/Applications/CF Tunnel Relay.app` and opens it; macOS 13 or later. It also removes the
   LaunchAgent `local.cf-tunnel-relay` that earlier versions installed.
3. The first time, the app asks for the tunnel token: in the dashboard, Networking -> Tunnels ->
   `WMac` -> Add a replica, copy the install command, and paste only its long `eyJ…` part. It goes
   into the login Keychain as the item `cf-tunnel-relay`, and never into a file or a command line.
   The app also puts itself in Open at Login (a notification says so).
4. The cloud in the menu bar: filled when the relay answers `/health` and `cloudflared` reports a
   live connection to Cloudflare (its metrics, on `127.0.0.1:8812`); with a `!` while either is
   starting or failing; slashed when off. Its menu has the on/off switch (which stays as left,
   across logins), Restart, Allowed domains… (`ALLOW_DOMAINS` and `BROWSER_ALLOW_DOMAINS`),
   Pass a check in Brave…, Replace tunnel token…, Open at Login, and the error log,
   `/tmp/cf-tunnel-relay.err`.
   `CHROME_PATH` and `CF_TUNNEL_RELAY_PROFILE` are set with
   `defaults write local.cf-tunnel-relay CHROME_PATH /path/to/browser`.
5. If the relay stops, the app starts it again after 5 seconds, doubling up to a minute while it
   keeps failing; the relay does the same for `cloudflared`. If the app goes without stopping
   them (a crash, a force quit), the relay notices its standard input close and stops both.
6. After a `git pull`, Restart in the menu picks up a new relay; run the build again only if
   `cf-tunnel-relay-menu.swift` changed or the clone moved. To remove it all: Quit, turn off Open
   at Login first if you like, and delete the app.
7. For browser mode, `npm install` at the root of the clone (it brings playwright-core) and Brave in
   `/Applications` (or `CHROME_PATH` as above). Some sites' checks will not clear for a browser
   that is being automated; for those, Pass a check in Brave… pauses the relay and opens the page
   in browser mode's own profile with nothing automating it. Pass the check or sign in, quit that
   Brave (⌘Q), and the relay starts again, with browser mode reusing what you got there until the
   site lets it lapse. `node scripts/cf-tunnel-relay.mjs login <url>` does the same from Terminal,
   with the tunnel switched off, since the profile can only be open in one browser at a time.

A `cloudflared` service installed the usual way (`sudo cloudflared service install <token>`) would
connect the Mac to `WMac` a second time, and keeps the token in plain text in its plist; the
app points it out, and `sudo cloudflared service uninstall` removes it.

Nothing here keeps the Mac awake. The tunnel goes down when the Mac sleeps and comes back when it
wakes: both programs carry on where they were, and `cloudflared` reconnects. While it is down,
`mcp-fetch` finds out from `/health` within 2 seconds and skips it for a minute.

The order is `via`: a list, `["tunnel", "smart"]`, or the same as a string, `"tunnel,smart"`.
The fallback always follows, so `["tunnel"]` with the Mac off gets Cloudflare's own fetch. Unset,
it is `EGRESS_VIA` on `mcp-fetch` (a plain-text variable, same format), and failing that `smart`.
An unknown name is an error, not skipped.

`fetch_url` records which route served each URL, and why earlier ones were skipped, in
`docs.meta_json`.

Any other worker can use the same routes without holding the tunnel or the password: bind
`{ "binding": "FETCH", "service": "mcp-fetch" }` and call
`await env.FETCH.egress(url, { headers, via })`. It returns the site's `Response` with
`x-egress-via` (`fallback` for Cloudflare's own fetch) and `x-egress-skipped` headers.

Binding a VPC Service needs the **Connectivity Directory Bind** role on whoever deploys, so the
`CLOUDFLARE_API_TOKEN` in Actions needs it too, or the `mcp-fetch` deploy fails.

## One public door

Only `mcp-toolkit` has a `workers.dev` URL. Every other worker sets `"workers_dev": false` and is
reachable only through the toolkit's service binding, so Cloudflare Access needs to sit on the
toolkit alone — core resolves the signed-in email there and forwards it over RPC.

`mcp-openapi` keeps its own URL, as `mcp-wp` does (neither sets `"workers_dev": false`), so an
API's connector can point at it directly, and it is bound into the toolkit as well. Put it
behind its own Access policy; a connector that carries its key in `X-Auth-Token` works without
Access, but `OPENAPI_KEYS` needs the signed-in email.

`mcp-helios` is the other exception, on purpose: it is **not** bound into the toolkit and keeps
its own URL. Its admin tools act with a Helios session cookie, which is the administrator
themselves on Helios, so its tools should not appear on the connector everyone else uses. It gets
its own Access policy (the same steps as under **Auth**), listing the people running the
election, and that policy is also what identifies them to its `/login` page. To put it on the toolkit after all, add it to `services` like any other worker — but
then everyone on the toolkit's policy can see those tools, and the warning above about bindings
bypassing Access applies.

A bound worker still uses **its own** secrets: `APIFY_TOKEN` lives on `mcp-apify`, saved WordPress
logins on `mcp-wp`, `GHOST_SITES` on `mcp-ghost`. The toolkit holds none of them and never sees them.

**A service binding bypasses Access**, which matters for a worker bound from outside this repo.
It invokes the bound worker directly, so a worker with its own Access policy gets no second gate
here: whoever is on the **toolkit's** policy can call its tools. The forwarded email still drives
whatever authorisation the bound worker does for itself, but _reading_ is gated by the toolkit's
allowlist alone. Keep the two policies in step, or do not bind the worker.

`workers_dev: false` removes the `*.workers.dev` URL on deploy. A custom domain added in the
dashboard is not managed here and has to be removed there.

Point several connectors at the one worker to keep the grouping you want:

| Connector | URL                                                  |
| --------- | ---------------------------------------------------- |
| APIL      | `mcp-toolkit…/?wp=apil.au&tools=wp`                  |
| Research  | `mcp-toolkit…/?tools=archives,un_docs,fetch`         |
| Media     | `mcp-toolkit…/?tools=abc_search,abc_ombudsman,ghost` |

## Editing a site

Reads are open. Writing needs a login: a WordPress username and an **Application Password**
(Users -> Profile -> Application Passwords), not the account password. There are two places to
put one, and the first wins.

### First: the `/login` page

Open `https://mcp-wp.<your subdomain>.workers.dev/login` in a browser. It sits behind the same
Cloudflare Access policy as the worker. Enter the site, the username and the Application
Password. The worker checks the login against the site, then saves it encrypted in the
`WP_LOGINS` KV namespace against your Access email and the site's hostname. To replace a
password, save again; to stop using one, press Remove (and revoke it in WordPress too). The page
lists what you have saved, never the passwords.

A saved login is used on every connector that reaches `mcp-wp` as you: a single-site connector, a
connector for several sites, generic mode, and the toolkit. It is never typed into a tool call,
so it never reaches the model.

**One-time setup:** the worker needs a `LOGIN_KEY` secret, 32 random bytes in base64url, to
encrypt with. The first time you open `/login` without one, the page shows a fresh value and a
link to where it goes. Changing `LOGIN_KEY` later makes every saved login unreadable, so each has
to be saved again.

### Then: a header on the connector

Claude connectors send only header names Anthropic has approved, and `X-Auth-Token` is one every
connector can use. Put a login in it as `user:application password` and `mcp-wp` uses it when you
have no saved login for that site, or no Access identity at all. Nothing is stored on the worker,
so someone can be given write access without a Cloudflare account. Spaces in the password are
fine. Replacing it means editing the connector, which in Claude means removing and adding it
again, which is why a saved login comes first.

One header is one login, so it is used only on a connector for exactly one site
(`?wp=apil.au`). On a connector for several sites there is no saying whose login it is, and in
generic mode it would go to whatever URL a tool call names, so there it is ignored.

`wp_login_status` says which login was used, and why the other was not. Write tools simply do not
appear when there is no login for a site, and every one of them refuses to run until the caller
passes `user_confirmed: true`.

## Reading Ghost posts

`mcp-ghost` reads a publication through Ghost's Content API. `GHOST_SITES`, set in the dashboard
on `mcp-ghost`, holds each site's Content API key, which Ghost itself calls safe to expose, so it
can be a plain variable:

```json
{ "www.lamestream.com.au": { "key": "79b548ddd5142126203cac8f8f" } }
```

The Content API never serves gated content: a members-only or paid post comes back with an empty
`html` whatever key you present, so `ghost_get_post` returns its excerpt and says why. Nobody
signs in through the worker, and it stores nothing.

An entry may carry `cookie` and `cookie_sig`: the values of the `ghost-members-ssr` and
`ghost-members-ssr.sig` cookies of a browser signed in to that site as a member. With them the
worker reads the page Ghost renders for that member, so gated posts come back in full, for
everybody on the connector, until Ghost lets the session lapse (about six months). They are a
login, so make `GHOST_SITES` a secret rather than a plain variable while it holds any.

## Reading Drupal sites

`mcp-drupal` reads any Drupal site without a login, by whichever route that site leaves open.
Drupal sites differ a lot: one has an open JSON:API, the next only a search index its own pages
call, the next nothing but HTML listing pages. `core/drupal.ts` finds out which, cheaply:

1. the homepage: the Generator tag, the shortlink, asset paths, and the drupalSettings JSON,
   where sites often name their own search or GraphQL endpoints
2. JSON:API, at `/jsonapi`, then `/api/v1` and `/api` (the prefixes JSON:API Extras sites use)
3. core REST on the homepage's node: `?_format=json`, `hal_json`, `xml` (406 means "off")
4. robots.txt and the sitemap
5. the exposed filter forms on listing pages, which every Drupal site with listings has

Like `mcp-wp`, it has two modes:

- `POST /` gives a fixed set of tools that take `site` and discover when called:
  `discover_site`, `search`, `get`, `list_terms`, `search_listing`, `search_index`, `sitemap`.
- `POST /?site=https://example.org` generates tools from that site's discovery: one
  `search_<type>` per JSON:API content type, naming the fields it found, and `search_index` or
  `sitemap` only where the site has them. Add `&listings=/news,/publications` to turn those
  listing pages' filter forms into `search_<view>` tools whose arguments are the form's own
  filters; select options can be given by label or ID.

Discovery is cached for six hours per site. A 403, 429 or 520 from a site usually means a
firewall refused this worker's requests, not that the route is missing; `discover_site` says
which. The toolkit offers its generic tools (each takes `site`); a `?site=` connector to
`mcp-drupal` itself gets the tools generated for one site.

## Any site of a known kind (mcpify)

`mcpify` finds out what kind of site an address is and hands the connector to the worker
that reads any site of that kind, given its address. Sites a worker is built for alone (ABC,
aph.gov.au, …) are not kinds; the toolkit serves those. `core/cms.ts` tries, cheapest first:

1. the address as an OpenAPI or Swagger document;
2. a CKAN data portal, when the homepage hints at one (CKAN markup, or links into a catalogue at
   `…/dataset/…`) and the Action API answers there: the catalogue can sit under a path, as
   data.gov.au's does under `/data` (`core/ckan.ts`);
3. the homepage: core/drupal.ts's fingerprint for Drupal; the REST API link, asset paths and
   generator tag for WordPress; the generator tag and Portal for Ghost; an RFC 8631
   `rel="service-desc"` link to an OpenAPI document;
4. `/wp-json/`, then the paths frameworks publish OpenAPI at (`/openapi.json`, `/swagger.json`,
   `/openapi.yaml`, `/v3/api-docs`, `/api-docs`), then a CKAN Action API at the address itself.

The answer is cached six hours per site.

| URL                           | Tools                                                                      |
| ----------------------------- | -------------------------------------------------------------------------- |
| `mcpify…/`                    | `detect_site` only                                                         |
| `mcpify…/?site=example.org`   | the tools of the worker that reads that kind of site (`wp_…`, `openapi_…`) |
| `mcpify…/https://example.org` | the same, with the site in the path                                        |

The adapters are bound as services, so their tools, logins and confirmations work as they do on
their own doors: mcpify only rewrites the query string (`?site=` becomes `?wp=` for WordPress
and `?ckan=` for a CKAN portal, and gains `?spec=` for an API) and narrows `tools` to that worker. Ghost is detected but has no
adapter here yet, since mcp-ghost needs a Content API key per site; such a site, or one where
nothing was found, gets the fetch and archive tools, which read any page. mcp-wp and
mcp-drupal also accept the site in the path.

The toolkit binds mcpify with `"tools": "mcpify"` on its service entry, so only `detect_site`
comes through there: the toolkit binds the adapters directly already, and switching by
`?site=` only makes sense on mcpify's own door.

## Running an election on Helios

[Helios](https://vote.heliosvoting.org) has no API tokens. Public election data is JSON that
anyone can fetch; every administrative action is a Django form POST protected by the session
cookie of a browser that has logged in (Google or GitHub on heliosvoting.org) and a per-session
`csrf_token`, which `mcp-helios` scrapes from an admin page and submits the way the browser
would. There is no way for a worker to do that login for anyone, so each administrator does it
once in a browser and then opens the worker's own **`/login`** page, which is behind Cloudflare
Access: it names the cookie to copy (`sessionid`, under the browser's developer tools or a
cookie-manager extension), checks the pasted value against Helios, and keeps it in the
`SESSIONS` KV namespace against their Access email. From then on the tools act as that Helios
user for that person alone. The cookie never passes through a tool call, so it never sits in a
model's context; `helios_session_status` says who you are acting as without revealing it, and
`helios_sign_out` (or the page) forgets it. Logging out of Helios in the browser ends the session
everywhere; otherwise it lasts as long as Helios keeps it (two weeks of inactivity).

Access therefore has to be on `mcp-helios` — it is what tells the worker who is calling, as
well as who may. `?helios=https://…` on the connector URL points the worker at a self-hosted
Helios instead of heliosvoting.org (`HELIOS_URL` sets the default); sessions are kept per
server.

The tools follow the election through its life: `helios_create_election` → `helios_set_questions`
→ trustees → `helios_upload_voters` → `helios_freeze_election` → `helios_email_voters` →
`helios_compute_tally` → `helios_combine_decryptions` → `helios_release_result`, with
`helios_election_status` reading Helios's own "Next Step" box to say where things stand and
showing the tally to admins before release. Every change needs `user_confirmed`, and the
irreversible ones (freeze, tally, release, delete) say so in their descriptions.
`helios_freeze_election` runs Helios's readiness check and refuses with the list of issues.

Reading needs no login unless the election is private. `helios_verify_election_fingerprint` and
`helios_verify_ballot` recompute Helios's SHA-256 fingerprints from the published JSON
(`canonical.ts` reproduces Python's `json.dumps(sort_keys=True)` byte for byte) and compare them
with what the server displays, so a voter's tracker can be checked without trusting the server.
Full zero-knowledge verification stays with Helios's own JavaScript verifier, which the tools
link to.

Times on Helios are UTC. The tools take ISO 8601 with an offset (`2026-11-14T17:00+11:00`) and
convert; a value without an offset is taken as UTC.

## Selling on Printify

`mcp-printify` puts one Printify account behind three tools instead of one per endpoint:

- `printify_search` finds operations in Printify's API description by keyword and returns each
  one's method, path, summary, parameters and request-body schema, with an example.
- `printify_call` runs one operation by method and path. Path parameters, query and body are
  checked against the API description before anything is sent.
- `printify_upload_image` adds artwork to the media library from a public URL.

The API description is Printify's own OpenAPI document. `scripts/vendor-printify-spec.mjs` trims
it to operations, parameters and request bodies and writes `workers/mcp-printify/src/spec.json`,
which ships in the bundle; nothing fetches it at runtime. Re-run the script when Printify changes
its API, read the diff and commit it.

What may be sent:

- `GET` runs freely.
- Anything else needs `confirm: true` in the call, and the result restates the method, path and
  body that went out. Without it the call is refused and shows the request it would have made.
- Refused unless the variable `PRINTIFY_ALLOW_DESTRUCTIVE` is exactly `true`: every write to an
  order (creating one, standard or Express; sending it to production; cancelling it or a line
  item; refund and reprint requests; address changes), deleting or unpublishing a product,
  disconnecting a shop, archiving an upload, and any write to webhooks. It is unset by default;
  leave it that way unless you mean it. With it on, those calls still need `confirm: true`.

A `429` from Printify is waited out (for as long as `Retry-After` asks, up to ten seconds, three
times) and then reported with how long to wait. Lists are cut to a readable size: pass `find` to
keep the items containing some text and `fields` to keep only some keys, which is how one
blueprint is found by name in a catalogue of some three thousand.

To set it up:

1. **Create the token.** In Printify, open the account menu -> **Connections** -> **Personal
   access tokens** -> **Generate**. Name it, and choose custom scopes: reading shops, the
   catalogue, print providers, products, uploads and orders, plus writing products and uploads.
   Leave out writing orders and webhooks and managing shops, and Printify itself will refuse what
   this worker already blocks. Copy the token when it is shown; Printify shows it once, and it
   expires after a year.
2. **Store it as a secret**, once the worker exists on Cloudflare (its first deploy is the merge
   to `main`):

   ```sh
   cd workers/mcp-printify
   npx wrangler secret put PRINTIFY_TOKEN      # paste the token when asked
   ```

   The token goes to Printify as a Bearer header and nowhere else: no tool result, error or log
   line carries it.

3. **Put Cloudflare Access in front of it**, as under **Auth** below, on the `mcp-printify`
   worker: an Access policy listing who may use it, and Managed OAuth turned on. Like
   `mcp-helios` it is not bound into `mcp-toolkit`, because it acts on one person's shops.
4. **Add the connector in Claude.** Settings -> Connectors -> **Add custom connector**, and
   paste the worker's URL, `https://mcp-printify.<your-subdomain>.workers.dev/`. The sign-in that
   opens is the Access page.

Opening that URL in a browser shows whether the API description loaded, whether the token is
set, whether Printify accepts it, and whether destructive calls are on.

## Any API with an OpenAPI description

`mcp-openapi` reads an OpenAPI document (3.0 or 3.1, or Swagger 2.0; JSON or YAML) and offers
every operation in it as a tool. The translation is direct: the tool is named after the
operation (`ListCampaignsMethod` -> `openapi_list_campaigns`), its path, query and header
parameters are its arguments, and the request body is its `body` argument, with every `$ref`
written out so a client needs nothing but the tool list. Arguments are checked against the spec
before anything is sent.

| Connector URL                                       | You get                                      |
| --------------------------------------------------- | -------------------------------------------- |
| `mcp-openapi…/openai-ads` or `?api=openai-ads`      | a named API (built in, or `OPENAPI_PRESETS`) |
| `mcp-openapi…/https://x.org/openapi.json`           | any spec, by URL (or `?spec=<url>`)          |
| `mcp-openapi…/?api=openai-ads&spec=https://x.org/…` | several: one set each, `openapi_<name>_…`    |
| `mcp-openapi…/`                                     | `inspect`, `search`, `call`, given a spec    |
| `…&mode=search`                                     | `search` + `call` instead of a tool each     |
| `…&server=https://…`                                | calls go there instead of the spec's server  |
| `…&arrays=brackets` (`repeat`, `comma`)             | how array query parameters are written       |
| `…&readonly`                                        | only `GET` operations, and nothing else runs |

A spec of more than 150 operations gets `search` and `call` by default rather than flooding the
client; `&mode=tools` overrides that. Specs are cached for ten minutes per isolate.

What may be sent: tools for `GET` run freely; every other tool changes data on the API's server
and refuses to run without `user_confirmed: true`, and its result restates what was sent. With
`&readonly` (or `"readOnly": true` in a preset, which the connector cannot undo) only `GET`
operations are offered, and any other method is refused before anything is sent, confirmed or
not. Each result shows the response headers beside the body, such as paging links, rate
limits and deprecation notices, leaving out transport, caching and browser-security boilerplate
and `set-cookie` (the list is `DROPPED` in `src/http.ts`), and the tool
descriptions ask the agent not to repeat personal details, such as names and email addresses,
beyond what the task needs. A
redirect is reported, never followed, so a key cannot be carried to another host, and the key
is scrubbed from anything an API echoes back. A file field in a multipart body takes a URL (or a
`data:` URI), which the worker fetches and uploads.

**The key.** Either of two ways, as with WordPress:

- **`X-Auth-Token` on the connector**, holding the API key. The spec's security schemes decide
  how it travels: `Authorization: Bearer`, Basic (give `user:password`), or an API key in a
  header, the query or a cookie. A value starting `Bearer ` or `Basic ` is sent as written. It is
  used only on a connector naming exactly one API and no WordPress site (`mcp-wp` reads the same
  header, and likewise ignores it on a connector that names an API), and never in generic mode,
  where each call names its own spec.
- **`OPENAPI_KEYS`**, for a named API: `{ "you@example.com": { "openai-ads": "OPENAI_ADS_KEY" } }`
  with the key in a secret `OPENAI_ADS_KEY`. Keyed by Cloudflare Access email, with no shared
  fallback. A stored key goes only to the server the preset pins, so a stored key is never used
  with `?server=` or with a spec given by URL.

**Named APIs** are built in (`src/apis.ts`) or added in the plain variable `OPENAPI_PRESETS`:
`{ "petstore": { "spec": "https://…/openapi.json", "server": "https://…", "arrays": "repeat" } }`.
A preset's `server` pins where calls go, whatever the spec says.

### OpenAI Ads

`openai-ads` is built in: OpenAI's own spec (`https://developers.openai.com/ads/openapi.json`),
calls pinned to `https://api.ads.openai.com/v1`, and arrays written `include[]=…`, which the API
reads although its spec does not say so. Objects in a string-list query parameter (`filters`,
`sort`, `time_ranges` on the insights endpoints) are JSON-encoded, as the API expects.

1. In Ads Manager, **Settings** -> create an Advertiser API key. Each key belongs to one ad
   account.
2. Add a connector in Claude with the URL `https://mcp-openapi.<subdomain>.workers.dev/openai-ads`
   (or the toolkit's, `…/?api=openai-ads&tools=openapi`) and the key in `X-Auth-Token`.
3. Opening the URL in a browser shows whether the spec loaded, the server, and whether a key was
   found and from where. `openapi_get_ad_account` confirms the key works.

Every create, update, activate, pause and archive is a `POST` and needs `user_confirmed`. Money is
in micros (1,000,000 is one unit of the account's currency).

### GitHub, read-only

GitHub publishes its REST API as an OpenAPI document, so no preset is needed: name the spec in
the URL and add `readonly`. Cloud agent sessions reach only the repositories attached to them,
and GitHub's anonymous limit (60 requests an hour) is shared with everyone on Cloudflare's
address, so it is often used up already. With a token it is 5,000 an hour, counted against you
alone.

1. Make a fine-grained token at
   [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new)
   with **Repository access: Public repositories** and no permissions. Every fine-grained token
   can read all public repositories; this one can do nothing else.
2. Add a connector in Claude with the URL
   `https://mcp-openapi.<your subdomain>.workers.dev/https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json?readonly`
   and the token in `X-Auth-Token`.
3. Check it: `openapi_call` with `GET /rate_limit` shows a core limit of 5,000 (60 means the
   token did not arrive).

GitHub's spec declares no security scheme, so the token travels as `Authorization: Bearer`,
which GitHub accepts, and only to the spec's server, `https://api.github.com`. Its 1,307
operations get `search` and `call`; with `readonly` the 675 `GET` ones are all that is listed.
Lists take `per_page` (up to 100) and `page`; follow `headers.link` for the next page. The
spec is some 14 MB, fetched and parsed once per isolate and kept for ten minutes.

## Nextcloud calendars

`mcp-nc` reads and edits the calendars of one Nextcloud account over CalDAV. Calendars only, and
within them events only: no tasks, no contacts, and no inviting attendees.

| Tool                                      | Does                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `nc_status`                               | whether the connector reaches Nextcloud, and why not                      |
| `nc_list_calendars`                       | id, name, colour, writable, shared or subscribed                          |
| `nc_create_calendar` `nc_update_calendar` | add; rename, recolour or redescribe. No deleting one                      |
| `nc_list_events`                          | a span of time, one calendar or all, with search                          |
| `nc_get_event`                            | one event in full                                                         |
| `nc_create_event` `nc_update_event`       | add, change; one occurrence or a series                                   |
| `nc_delete_event` `nc_move_event`         | move to the Bin calendar; move between calendars, and back out of the Bin |

Which Nextcloud and whose login reach the worker one of two ways.

**Sealed.** The address, login name and app password are encrypted together into one value,
`NC_SEALED`, which is all the worker stores. The key is not on the worker: it sits in the Claude
connector as an `X-Secret-Key` header, arrives with each request, opens the seal for that request and
is kept nowhere.

| Held by          | Holds                            | On its own                          |
| ---------------- | -------------------------------- | ----------------------------------- |
| Cloudflare       | `NC_SEALED`, the encrypted login | unreadable                          |
| Claude connector | `X-Secret-Key`, the key          | a key to something it does not have |

It is encryption, not hashing: a hash cannot be turned back into the password that has to be
sent to Nextcloud. The cipher is AES-256-GCM with a random 256-bit key, so there is no passphrase
to guess, and because it authenticates, a wrong key or an altered seal fails outright. The
address is inside the seal, so no request can point the password at another host. Neither the
address nor the login name is repeated in any result, error or status line.

`scripts/seal-nextcloud.mjs` makes both values. It runs on your own machine, asks for the three
things, talks to nothing, writes no file, and prints the seal and the key:

```sh
node scripts/seal-nextcloud.mjs
cd workers/mcp-nc && npx wrangler secret put NC_SEALED     # paste the seal
```

Then put the key in the connector's request headers as `x-secret-key`. Run the script again to rotate;
it makes a new key and a new seal, and both are replaced together.

What this does not do: while a request is being served the worker necessarily holds both halves,
so someone who can deploy code to the worker (a push to `main`, or the Cloudflare account) could
capture the key from the next request. Splitting the secret protects each store at rest. It does
not replace keeping those two accounts and the Access policy tight.

**With the request.** The alternative is to send all three with the request, in which case
nothing is stored on the worker and the seal is left shut:

- the address in the connector URL, or in an `X-Tenant` header;
- the login name in `X-Account-Id` and the app password in `X-App-Key`, or the two together in
  `X-Auth-Token` as `login:app password`.

The two ways are never mixed. An address from the request with a password from the seal would
send that password wherever the request pointed, so a request that brings `X-Secret-Key` and only
part of a login of its own is refused before anything is sent. A complete login in the request
is used as it stands.

| Part                                  | Means                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| `X-Secret-Key: key`                   | opens `NC_SEALED`; sent alone                                                        |
| `mcp-nc…/https://cloud.example.com`   | the address, in the path (a folder install works: `…/https://example.com/nextcloud`) |
| `mcp-nc…/?nc=cloud.example.com`       | the address, as a parameter                                                          |
| `X-Tenant: https://cloud.example.com` | the address, as a header, where it is not on show                                    |
| `X-Account-Id: login`                 | the login name                                                                       |
| `X-App-Key: app password`             | the app password                                                                     |
| `X-Auth-Token: login:app password`    | login name and app password in one header                                            |
| `&tz=Australia/Melbourne`             | what `2026-11-20T10:00` means, and the zone times are shown in                       |
| `&private=hidden`                     | leave private events out altogether, instead of showing bare busy blocks             |
| `&private_calendars=Health,Family`    | more calendar-name words to treat as private                                         |

Every header name is one Claude's connector settings offer; a connector takes up to four. Only an
address in the connector URL is shown back. One from `X-Tenant` or from the seal is never
repeated, and neither is the login name that goes with it.

Set `tz`. Without it a time with no offset is refused rather than guessed at, and listings come
back in UTC.

What may be written:

- Reading runs freely. Every `create_`, `update_` and `delete_` needs `user_confirmed`.
- An event is changed inside the object as stored and saved with `If-Match`, so a change made
  elsewhere since it was read is a refusal, not an overwrite. Whatever the worker was not asked
  about (attendees, alarms, another client's `X-` properties) goes back as it came.
- An event with attendees also needs `notify_attendees: true`, because Nextcloud may email them.
- A repeating event is changed or binned as a whole series unless `occurrence` names one
  occurrence; the server is asked whether the series really has that occurrence first.

Nothing is erased. The worker sends no `DELETE` request for anything:

- `nc_delete_event` moves the event, whole, to a calendar called **Bin**, which it makes the
  first time one is needed. The event notes which calendar it came from (`binned_from`), and
  `nc_move_event` puts it back. Listings of all calendars leave the Bin out, so a binned event
  stops looking like an appointment; name the Bin to see what is in it. Emptying it is done in
  Nextcloud.
- Removing one occurrence of a series cannot be a move, so it is an edit: the series skips that
  date (`EXDATE`), and `nc_get_event` lists it under `removed_occurrences`.
- There is no tool that deletes a calendar. `nc_update_calendar` changes a calendar's name,
  colour or description and nothing else: its events and its id stay as they are.

### Keeping things private

Two things never reach the model, and cannot be changed through it:

- **An event marked private or confidential.** That is `CLASS:PRIVATE` or `CLASS:CONFIDENTIAL`,
  which is what the Calendar app's **When shared show** setting writes ("When shared hide this
  event" or "When shared show only busy"). `private: true` on `nc_create_event` or
  `nc_update_event` sets it too, and is one-way: once private, an event is unmarked in Nextcloud,
  not here.
- **Every event in a private calendar**: one whose name contains `Dating` (`PRIVATE_WORDS` in
  `workers/mcp-nc/src/tools.ts`) or a word from `?private_calendars=`. Case does not matter.

A private calendar is listed only as "Private calendar (colour #e9967a)": its colour, and nothing
else. It has no name and no id, so it cannot be opened, searched or written to, and asking for it
by any name answers as a missing calendar does. A private event's uid answers exactly as a
missing one does. A listing of all calendars does carry each private event as a busy block: its
start and end, and nothing else, not even which calendar, so nothing gets booked over the top of
it. With `?private=hidden` the blocks and the colour-only listing both go, and private calendars
and events do not exist as far as any tool can tell. A search never returns one either way, since
a block that appears for one word and not another would give its text away.

The filtering happens in the worker, before a result is built. Nothing private is in what Claude
receives, so it is in no conversation and no log of one. On Cloudflare's side the worker writes
no log lines of its own and has `observability` off, so no request to it (which would carry the
Nextcloud address in its URL) is recorded in Workers Logs. What this cannot do is hide anything
from Nextcloud itself, or stop the model seeing a title it was given to create an event with.

To set it up:

1. **Create an app password.** In Nextcloud: your avatar -> **Personal settings** -> **Security**
   -> **Devices & sessions** -> name it and **Create new app password**. Keep the login name it
   shows with it.
2. **Seal it.** Run `node scripts/seal-nextcloud.mjs` on your own machine and answer its three
   questions. Store the seal on the worker, once it exists on Cloudflare:

   ```sh
   cd workers/mcp-nc
   npx wrangler secret put NC_SEALED           # paste the NC_SEALED value when asked
   ```

3. **Put Cloudflare Access in front of the worker**, as under **Auth** below.
4. **Add the connector in Claude** with the URL `https://mcp-nc…/?tz=Australia/Melbourne` and
   one request header, `x-secret-key`, set to the key the script printed.

To store nothing on the worker instead, skip step 2 and give the connector three headers:
`x-tenant`, `x-account-id` and `x-app-key`.

`nc_status`, or opening the connector URL in a browser, says which Nextcloud it is for, whether
the login was accepted and which calendars it found. With a sealed login it says so without
naming the address or the login. A browser sends no header, so there it stops at "No login header
was sent".

The tests run against `scripts/mock-nextcloud.mjs`. To run them against a real CalDAV server
instead, serve one under `/remote.php/dav/` that accepts the login in `test/global-setup.ts`
(sabre/dav, the engine inside Nextcloud, does with a dozen lines of PHP) and set
`NC_TEST_BASE=http://127.0.0.1:<port>`; the handful that need the mock's request log are skipped.

## Todoist as a calendar

Todoist's own calendar feed is read-only: an iCal URL that apps poll. `dav-todoist` puts a
CalDAV server in front of Todoist instead, so a calendar app can add Todoist as an ordinary
calendar account and **edit** it. Drag an event and the task's date moves; rename it and the
task is renamed; make an event and a task appears. Nothing is copied or kept in step: every
answer comes from Todoist as it stands.

It is not an MCP server, and is not bound into the toolkit: Claude already has Todoist's own
connector for tasks. It lives here for the deploy pipeline and for the date and iCalendar code
it shares with `mcp-nc`; the `dav-` prefix says it serves calendar apps, not Claude.

| Calendar                       | Todoist                                                            |
| ------------------------------ | ------------------------------------------------------------------ |
| one calendar                   | one project (archived ones left out), in the project's colour      |
| renaming or recolouring it     | renames or recolours the project (see below)                       |
| an event                       | a task with a due date. Undated and completed tasks do not appear  |
| title, description, categories | content, description, labels                                       |
| all-day event                  | a date; a duration in days makes it run longer                     |
| timed event                    | a time; the event's length is the task's duration (30 min if none) |
| moving to another calendar     | moving the task to another project                                 |
| deleting an event              | `DAV_DELETE`: clear the date (default), `complete`, or `delete`    |

A **repeating task** appears once, at its current occurrence: Todoist holds one date per task, so
there is no series for a calendar to expand. Its rule rides along as `X-TODOIST-RECURRENCE`.
Moving the event moves that occurrence and keeps the rule (the write sends the rule back with
the new date, which is how Todoist's API says to do it). Deleting it completes that occurrence,
which moves the task on to its next one, rather than clearing the date and losing the rule. An
event made in a calendar app with its own repeat rule is refused (`403`, `valid-calendar-data`)
rather than saved without it: make repeating tasks in Todoist, where the rule is understood.

Times are written as Todoist writes them: a task that is fixed to a time zone stays fixed, and
anything else (including every new one) is a floating time in the zone set in Todoist. Events go
to the app in that zone (`DTSTART;TZID=…` with a `VTIMEZONE`), not as UTC, so the app shows and
edits them in local time rather than GMT. `DAV_TIMEZONE` (optional, an IANA name such as
`Europe/Paris`) overrides the zone set in Todoist. A change
made in Todoist since the app last synced is a `412`, not an overwrite, because every event's
ETag is a hash of the event as it would be written. Writes go through Todoist's Sync endpoint,
because only there does a due date travel as a whole object (`{date, string, is_recurring}`).

**Renaming or recolouring a calendar** in the app changes the project in Todoist, so every
device and Todoist itself follow. Todoist has 20 colours and no others, so the project gets the
nearest of them, while the exact colour picked is kept in KV (`DAV_MAP`) and is what the calendar
goes on showing. Recolour the project in Todoist and Todoist's colour takes over again. The
Inbox cannot be renamed (Todoist will not have it). A calendar's order, description or time zone
cannot be changed here, and as WebDAV asks, a change that is refused in part is not made at all.

**What it is not.** Only events: a calendar app's task lists (VTODO, as Apple Reminders uses) see
nothing here. Reminders, priorities, sections and alarms are not mapped. Nextcloud's own
Calendar app cannot add an editable external CalDAV account, only read-only subscriptions, so
this is for Apple Calendar (macOS, iOS), Thunderbird, DAVx5 (Android), GNOME Calendar, Evolution
and the like.

### Who may sign in

A calendar app cannot get through Cloudflare Access's browser sign-in, so this worker has no
Access in front of it and keeps its `workers.dev` URL. Basic auth is the gate: any user name, and
a Todoist API token as the password, checked against Todoist on every request and stored nowhere.

**`DAV_ALLOWED_EMAILS` is required**: a plain variable on the worker, comma-separated, naming
the Todoist accounts whose tokens it accepts. Until it is set every sign-in is refused, so a
public URL cannot serve as a pass-through for anyone else's token.

### Setting it up

1. **Merge.** The workflow deploys the worker as `dav-todoist`.
2. **Set `DAV_ALLOWED_EMAILS`** on `dav-todoist` in the dashboard (Settings -> Variables and
   Secrets) to the email you sign in to Todoist with. Optionally `DAV_DELETE` and `DAV_TIMEZONE`.
3. **Add it to a calendar app**:

   | Setting   | Value                                                                 |
   | --------- | --------------------------------------------------------------------- |
   | Server    | `https://dav-todoist…workers.dev/dav/` (or just the host)             |
   | User name | anything                                                              |
   | Password  | a Todoist API token: Todoist -> Settings -> Integrations -> Developer |

   On iOS: Settings -> Calendar -> Accounts -> Add Account -> Other -> Add CalDAV Account. In
   Thunderbird: New Calendar -> On the Network, with the `/dav/` address.

**`DAV_MAP`**, the KV namespace `dav-todoist` bound in `wrangler.json`, keeps the two things
Todoist has no field for: the exact colour picked for a calendar, and the file name and UID an app
gave an event it made. Without it nothing breaks: a colour shows as Todoist's nearest, and an
app's event comes back under the task's id after the next sync.

The tests run against `scripts/mock-todoist.mjs`.

## A private mail inbox

`mcp-mail` keeps the emails sent to one address and lets Claude read them. Cloudflare Email
Routing hands each message to the worker; the worker files it in D1 if the envelope sender is
allowed, and bounces it if not.

| Tool                  | Does                                                                       |
| --------------------- | -------------------------------------------------------------------------- |
| `mail_status`         | how many are kept, how many untriaged, the newest one's date               |
| `mail_list`           | untriaged messages, newest first, with search, a date and paging           |
| `mail_get`            | up to 20 messages in full: original sender, text, attachments, how it came |
| `mail_get_attachment` | one kept file: text as text, an image as an image, anything else embedded  |
| `mail_mark_triaged`   | flag messages dealt with, with a note such as where they were filed        |

**Who it was really from.** A message you forward arrives from you. The worker keeps who sent it
to the worker (`envelope_from`) and works out who originally sent it (`original_from`): from the
headers of a message attached whole (forward as attachment), else from the block a mail client
writes when forwarding inline: a `From:` header block, or an attribution line such as Proton's
`On Wednesday, 11/04/26 at 21:44 Name <a@b> wrote:`. Failing both, the message's own `From`. The
subject (less any `Fw:`) and date are taken the same way, and whatever you wrote above the
forwarded mail comes back as `forwarder_note`. Dates come back readable (`original_date`
`4 Nov 2026`, plus `original_time` and `original_date_iso` for sorting), with the client's own
text in `original_date_text`. Proton on a phone writes `11/04/26`, month first; the weekday it
gives decides month- or day-first, and a header date is shown in Melbourne time. This is worked out again each time a message is
read, so mail filed before the parser knew a format reads correctly once it does.

**What is kept.** The text (the plain part, or the HTML part stripped), every attachment up to
1.9 MB (one D1 row each; a bigger one is listed by name, type and size only), the
`Authentication-Results` header, and the raw message when it is under 1 MB. A message attached
whole is not kept as a file: its text is kept with the mail's. Text past 400,000 characters is cut, and the row says so. A Message-ID seen
before is not filed twice. The table makes itself on first use; there is no migration to run.
Nothing is ever deleted: `mail_mark_triaged` only sets a flag and a note.

**Who may send in** is `MAIL_ALLOWED_FROM`, a plain variable set in the dashboard (it is kept out
of this public repo). Unset or `*`, anyone may send: the routed address is then the only gate,
so make it one nobody would guess (say `jobs-k7q2m9@`). To narrow it, list comma-separated
addresses, or `@domain` for a whole domain, and every other sender bounces. The envelope sender is what is checked, which is your own address when you
forward by hand or with a filter. A bounce names the sender that was refused, so a forwarding
service that rewrites the envelope (SRS) shows you what to allow. An envelope sender can be
forged; the worst that buys anyone is a row in an inbox only you can read, since nothing here acts
on what a message says.

**Who may read** is `MAIL_READERS`, also a dashboard variable: comma-separated Cloudflare Access
emails. Every tool checks the signed-in email against it before touching the database, on top of
the worker's Access policy, so a policy that is loosened, switched off or bypassed by a service
binding still shows nothing. Unset, every tool refuses. Like `mcp-nc` it is not bound into the
toolkit. The worker writes no log lines and has `observability` off.

To set it up:

1. **Create the database**: `npx wrangler d1 create mcp-mail`, and put the `database_id` it
   prints into `workers/mcp-mail/wrangler.json`. Deploying only binds it, which the token's
   Workers permission covers, as it already does for `mcp-fetch`.
2. **Merge**, so the workflow deploys the worker.
3. **Set `MAIL_READERS`** on `mcp-mail` in the dashboard: the email you sign in to Access with.
   `MAIL_ALLOWED_FROM` is optional (see above).
4. **Route an address to it**: the domain -> Email -> Email Routing -> Routing rules -> Create
   address (say `jobs@`) -> action **Send to a Worker** -> `mcp-mail`.
5. **Put Cloudflare Access in front of the worker**, as under **Auth** below.
6. **Add the connector in Claude** with the worker's URL.

## Auth (Cloudflare Access)

Access runs before the Worker, so unauthenticated hits cost nothing. `mcp-toolkit` needs it, and so
do the workers that have a URL of their own rather than a binding in the toolkit (`mcp-helios`,
`mcp-printify`, `mcp-nc`, `mcp-mail`); repeat steps 2 to 4 for each:

1. Zero Trust -> Integrations -> Identity providers -> add **One-time PIN** (email code, no
   account needed).
2. Workers & Pages -> the Worker -> **Access** -> protect it; policy: Include -> Emails -> your list.
3. Zero Trust -> Access controls -> Applications -> edit that application -> Advanced settings ->
   turn on **Managed OAuth**, allow dynamic client registration.
4. In Claude.ai, add the connector URL. The browser login is the Access page.

Adding a person = adding their email to the policy.
