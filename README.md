# Trust

Agent memory that knows where every memory came from.

Every memory Trust stores records its **origin** (which agent, session and step produced it, and who supervised) and its **sources** (the files, logs, documents or other memories it was drawn from, with content hashes). That makes memory explainable, scoped and reversible:

- **Why** does the agent believe this? Walk back to its sources.
- **What did it affect?** Recall receipts trace it forward to sessions and merged changes.
- **A source was wrong?** Remove it, and everything it taught, plus everything built on that, is quarantined.
- **Separate matters stay separate.** Each scope has its own store, every read is checked against walls on every call, and knowledge crosses only through a reviewed, de-identified promotion.
- **One fact, many witnesses.** A judge compares each write with its nearest neighbours. Duplicates become corroboration on the existing memory, contradictions go to review, and a sourced change retires the memory it replaces.

This repo is Trust v1 plus a public demo page, on Cloudflare Workers and Durable Objects (SQLite).

## Run it

```sh
npm install
npm run dev          # http://localhost:8787, with Clef-Flash as the judge (needs `wrangler login`)
npm run dev:offline  # same, without the Workers AI binding: heuristic judge, no login
npm test             # end-to-end checks against the dev server (BASE_URL to override)
npm run test:unit    # judge adapters against a mock /v1/systemone server
npm run eval         # score the running Worker's judge against the gold set (see eval/)
npm run deploy       # your own workers.dev URL, shareable as-is
```

## Architecture

| Part | Role |
| --- | --- |
| Worker (`src/index.ts`) | API and MCP router. Static files come from `public/`: the landing page at `/`, a four-step walk-through at `/try/`, the full interactive demo at `/demo/` |
| Registry DO (`src/registry.ts`) | One per demo: scopes, sessions, walls, merged changes, audit trail. Authorizes every read and write |
| Scope DO (`src/scope.ts`) | One per scope: SQLite tables for entries, append-only versions, sources, derivation links, recall receipts, promotion reviews, judge relations, corroborations |
| Observability (`src/observe.ts`) | One JSON log line per `/api` and `/mcp` request (`type: "trust.request"`: space, route shape, action, status, ms, level, request id; never a body, token or cookie), and an optional Analytics Engine data point per request (`TRUST_METRICS`, bound in `wrangler.jsonc` to the dataset `trust_requests`; see Metrics below) for error and latency charts per space. Responses carry `X-Request-Id`; a caller's own plain id is kept, and an MCP tool call's inner `/api` line logs under its `/mcp` request's id. `TRUST_REQUEST_LOGS=0` turns the log lines off |
| Placement (`src/place.ts`) | Which Durable Object namespace a space's Registry and scopes live in: the jurisdiction named by the space id's prefix (`eu-...`), or the unrestricted one |
| Schema (`src/schema.ts`) | Versioned migrations for both DOs. Each object stores `schema_version` in its `meta` table and, on first use after a deploy, runs every newer migration in order, each in one transaction. To change a table, append a migration to `REGISTRY_MIGRATIONS` or `SCOPE_MIGRATIONS`; never edit or reorder one that has shipped. An object whose stored version is newer than the code refuses to start, so a rollback can't write to data a newer deploy migrated |
| Judge (`src/judge.ts`) | Decides how a new memory relates to existing ones. Speaks the System One API, so Clef, Clef-Flash, Kev and Jev are interchangeable |

Origin is attached by the server from the session. Agents can add sources but can't claim an origin. An entry with no sources is stored as `unverified`, the lowest trust tier.

### Metrics

Every `/api` and `/mcp` request writes one data point to the Analytics Engine dataset `trust_requests` (binding `TRUST_METRICS` in `wrangler.jsonc`; the dataset is created on the first write). A self-hosted deploy that doesn't want it can delete that binding: nothing else depends on it.

| Column | Holds |
|---|---|
| `index1` | space id |
| `blob1` | route shape, e.g. `/api/spaces/:space/recall` |
| `blob2` | method |
| `blob3` | status, as text |
| `blob4` | `public` or `operator` |
| `blob5` | action, e.g. `recall` |
| `double1` | milliseconds |
| `double2` | status |

Error rate and latency per space over the last day, with the [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/) (`_sample_interval` weights for sampling):

```sql
SELECT
  index1 AS space,
  SUM(_sample_interval) AS requests,
  sumIf(_sample_interval, double2 >= 500) / SUM(_sample_interval) AS error_rate,
  quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms
FROM trust_requests
WHERE timestamp > NOW() - INTERVAL '1' DAY
GROUP BY space
ORDER BY requests DESC
```

## Identity

Every call carries a bearer token, and the token alone decides who is calling.

- **Admin token.** Returned once, when a space is created (`POST /api/demo`). It belongs to the person or service running the space: starting agent sessions, rollback, remove-by-source, walls, reviews, conflict resolution, the graph and exports. People create persistent spaces by signing in with GitHub on `/new`, and own what they create (below).
- **Agent tokens.** Returned once, when the admin starts a session (`POST sessions`). The session fixes the agent's name, supervisor and scope, and every memory it writes carries them, so an agent can't claim to be someone else. Agents can remember, recall, relate and retract, and read provenance in their own scope (plus advisory precedent). Tokens expire after 12 hours, unless the session was started with `durable: true` (for a long-lived MCP client config): a durable token works until its session is ended.
- **Revocation.** `POST sessions/:id/end` (the admin, the operator's own Worker on a persistent space, or the session itself) ends a session and revokes its token. A wall pauses the supervisor's sessions on their next call.
- **Storage.** Only a SHA-256 hash of each token is stored, so a copy of the database can't be replayed as credentials. Tokens are prefixed `trust_adm_` / `trust_agt_` so secret scanners can spot them.

A session id in a request body is accepted only as a cross-check: if it doesn't match the token, the call is refused.

## Spaces

A space is one Registry Durable Object (sessions, tokens, walls, audit) plus one Scope Durable Object per scope (memories, sources, receipts, judgments), each with its own SQLite store. There are two kinds:

- **Demo spaces** (`POST /api/demo`): the Northwind, Contoso and precedent scopes, deleted after an hour, with an operation cap.
- **Persistent spaces** (`POST /api/spaces`, signed in with GitHub, or from the operator's own Worker): your own scopes, kept until an admin deletes the space. Scope kinds are `project` (a codebase, say), `matter` (client work, with names stripped on promotion) and `precedent` (at most one; reviewed, de-identified knowledge every scope can read as advisory).

```js
// From the operator's own Worker, bound to Trust's Operator entrypoint (no person signed in);
// people use /new instead. In that Worker's wrangler.jsonc:
//   "services": [{ "binding": "TRUST", "service": "trust", "entrypoint": "Operator" }]
await env.TRUST.fetch("https://trust/api/spaces", { method: "POST",
  body: JSON.stringify({ name: "Mergery", scopes: [{ id: "mergery", label: "mergery.dev repo", kind: "project" }] }) });
// -> { "space": "a1b2c3d4e5f6", "adminToken": "trust_adm_...", ... }
```

Every route below works on both, as `/api/demo/:id/...` or `/api/spaces/:id/...`.

**Making one as a person.** Open `/new` and sign in with GitHub. Name the space and it shows the space URL and admin key (once), ready to paste into Mergery's **Settings › Trust** or anything else that talks to Trust. The page lists your spaces, and **New key** issues a fresh admin key for one of them and revokes the old one, so a lost key doesn't lose the space. Trust keeps your GitHub id and login in a signed cookie, and nothing else from GitHub.

**Who can create spaces.** A visitor from the internet needs to be signed in to create a persistent space. The operator's own Workers may create spaces for their users without a person signed in (Mergery's one-click Trust works this way), but only through the named `Operator` entrypoint: a service binding with `"entrypoint": "Operator"`. That entrypoint is also the only way to `admin-key`, `erase`, start and end sessions without a token, and the internal reads below. The public Worker never grants any of it, whatever a request's headers say (`CF-Connecting-IP` or its absence included), so a self-hosted workerd, `wrangler dev --ip 0.0.0.0` or a proxy that strips headers opens nothing. Locally, `test/operator` is a stand-in operator Worker: run `npx wrangler dev --port 8789` in it next to Trust. Demo spaces stay open to anyone.

**Turning the open site off.** An operator who runs their own front end over a service binding can set `TRUST_DISABLE_DEMO=1` and `TRUST_DISABLE_NEW=1`: `POST /api/demo` and the `/new` page then answer 404, while persistent spaces and every other route keep working. Unset (or any other value), both behave as above.

**Limits.** 20 persistent spaces per person a day, 10 demo spaces per visitor IP a day, and 1,000 new spaces on the server a day: `TRUST_SPACES_PER_USER`, `TRUST_SPACES_PER_IP`, `TRUST_SPACES_PER_DAY` (`0` is no limit). Past a limit, creation returns 429 with `Retry-After`.

**Looking inside.** `/space/?id=<id>` shows a space to its signed-in owner (or anyone who pastes its admin key into the page). **Memory** threads each source file to the memories that cite it, so you can see what depends on a file and which threads went stale or contested when it changed; click a memory for where it came from, who agreed, who recalled it, and its history. **Activity** is the space's log with a lane per agent session, merges drawn across every lane. A signed-in owner can read, not change: changes still take the admin key. `node scripts/seed-space.mjs` fills a local space with a sample session to try it.

**Setting up sign-in.** Create a GitHub OAuth app (GitHub › Settings › Developer settings › OAuth Apps) with the callback URL `https://<your Trust>/auth/callback`, then:

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put TRUST_SESSION_KEY   # any long random string; signs the sign-in cookie
```

For local development, run with `--var TRUST_DEV_LOGIN:1 --var TRUST_SESSION_KEY:<anything>` and sign in at `/auth/dev?login=<name>`.

**Setting up signing.** Every memory is signed (HMAC-SHA256) over its content, origin, sources, lineage, kind, status and trust, and `verify` checks it. Each space signs with its own key: a random key made when the space is created, kept in the space's own storage only wrapped (AES-256-GCM) under a master key, `TRUST_KEK`. The master key is the one secret to set, and to back up outside Cloudflare: losing it makes every space's key unreadable. Keep it in Cloudflare Secrets Store and bind it to the Worker by name, or set it as a plain Worker secret:

```jsonc
// wrangler.jsonc: a Secrets Store secret, created first with `npx wrangler secrets-store secret create`
"secrets_store_secrets": [{ "binding": "TRUST_KEK", "store_id": "<store id>", "secret_name": "trust-kek-prod" }]
```

```sh
npx wrangler secret put TRUST_KEK   # or a plain Worker secret: a long random string, e.g. `openssl rand -hex 32`
```

No route ever returns a space's key, and a leaked key forges memories in its own space only. Without a keyring, a space signs with the older server-wide key, `TRUST_SIGNING_KEY`, if one is set; there is no built-in key, and with neither, nothing is signed and `verify` answers `valid: false` with the reason. A space made before keyrings gets its own key on its first write once `TRUST_KEK` is set, and `TRUST_SIGNING_KEY` (and `TRUST_SIGNING_KEY_PREVIOUS`) join its keyring as previous keys, so what they signed keeps verifying; the operator's re-sign (below) then moves it onto the space's key, and once every space is moved the server keys can be removed. A space that has a keyring is never signed with the server key, even when `TRUST_KEK` is missing. A signature reads `<key id>:<hmac>`, where the key id is a short hash of the key. To rotate the server key, move the old key to `TRUST_SIGNING_KEY_PREVIOUS` and put the new one in `TRUST_SIGNING_KEY`: old signatures keep verifying, and each memory is re-signed with the new key the next time it changes. Memories signed before key ids existed report `valid: false` until they next change. For local development, add `--var TRUST_KEK:<anything>` (or `--var TRUST_SIGNING_KEY:<anything>`).

**Rotating a space's key.** `POST /api/spaces/:id/signing-key` changes one space's key and returns the new key id, never the key; `GET` lists the space's keys (id, state, algorithm, never their material). With the space's admin token, `{ "reason": "routine" }` (the default) makes a new key: the old one becomes previous and keeps verifying until a re-sign moves its memories over. The operator's own Worker can also send `"compromised"`, which revokes the old key at once (verify then answers `revoked_key`, and only vouching re-signs its memories), `"migrate"`, which gives a space from before keyrings its keyring now, and `"rewrap"`, which re-wraps every key under the current master key after `TRUST_KEK` moved to `TRUST_KEK_PREVIOUS`, re-signing nothing. Every reason re-wraps. To rotate the master key: put the old one in `TRUST_KEK_PREVIOUS` and the new one in `TRUST_KEK`, call `rewrap` (or any rotation) for every space, then remove `TRUST_KEK_PREVIOUS`.

**Recovering after a rotation or a lost key.** `verify` gives a `code` whenever a signature isn't valid: `no_key`, `unsigned`, `legacy`, `unknown_key` (signed with a key this server doesn't hold) `revoked_key` (signed with a key the space revoked) or `tampered` (the key is held, but the memory changed after it was signed). The operator's own Worker can re-sign a space with `POST /api/spaces/:id/resign` and `{ "scope": "<id>" }` or `{ "all": true }`, plus an `actor`. Memories signed with a previous key (the space's, or the server key before keyrings) are re-signed with the current key; after a run with `{ "all": true }` the space's previous keys are deleted (`droppedKeys`), unless a memory was found tampered. Memories whose signature can't be checked (`unknown_key`, `revoked_key`, `legacy`, `unsigned`) are re-signed only with `"acceptUnverified": true`, and each gets a history entry naming who vouched for it. `tampered` memories are never re-signed, only listed. Public requests to this route get a plain 404.

## API (per space)

**Who** is the token the call needs: admin, agent, or either (an agent only within its own scope). Every call that changes something is a POST (DELETE for the space itself); a GET to one answers 405, so a link from another site can't change a space. A signed-in owner's cookie reads only what the space page shows (the space, `graph`, `activity`, `scopes`, `why`, `impact`, `history`, `conflicts`, `stats`, `export`).

| Method | Path | Who | Does |
| --- | --- | --- | --- |
| POST | `/api/demo` | anyone | Create a space (expires after an hour on the demo). Returns the admin token |
| POST | `/api/spaces` | signed in, or own Worker | Create a persistent space with its own scopes. Returns the admin token. `jurisdiction: "eu"` (or `"us"`, `"fedramp"`) keeps the space in that Cloudflare jurisdiction: see Data residency |
| GET | `/api/me`, `/api/me/spaces` | signed in | Who's signed in; their spaces (no keys) |
| POST | `/api/me/spaces/:id/admin-key` | the space's owner | A new admin token; earlier ones stop working |
| POST | `/api/spaces/:id/admin-key` | the operator's own Worker | A new admin token for a space; earlier ones stop working. Not reachable from the internet |
| POST | `/api/spaces/:id/retention` | the operator's own Worker | Set the space's retention policy: `audit_days`, `receipts_days`, `relations_days`, `versions_days` (days, fractions allowed), or `0` / `null` to keep that kind forever; keys left out stay. No policy, the default, means nothing is ever pruned. Not reachable from the internet |
| POST | `/api/spaces/:id/prune` | the operator's own Worker | Prune the space by its policy now (otherwise it runs at most once a day, on a write). Each kind is pruned up to 5000 rows a run; `more` says whether a scope has more to go. Not reachable from the internet |
| POST | `/api/spaces/:id/judge` | the operator's own Worker | Choose the space's memory judge: `{ profile }`, one of `TRUST_JUDGE_PROFILES`, `heuristic`, `workers-ai`, or `default` (the server's own settings). Every scope switches at once. Answers with `judge-config`. Not reachable from the internet |
| POST | `/api/spaces/:id/quotas` | the operator's own Worker | Set the space's quotas: `requests_per_minute`, `requests_per_month`, `writes_per_month`, `recalls_per_month`, each a whole number, or `0` / `null` for no limit; keys left out stay. Answers with `usage`. Not reachable from the internet |
| POST | `/api/spaces/:id/erase` | the operator's own Worker | Erase memories: `{ scope, actor }` for one scope, `{ all: true, actor }` for every scope. Content, versions, sources, receipts and pending promotion reviews go; the space, scopes, sessions and id counters stay. Each erased scope keeps a tombstone (actor, time, count, no content) that `activity` shows as `erased` and `why` / `history` / `impact` report for an erased id. Not reachable from the internet |
| GET | `activity?limit=&before=` | admin, or the signed-in owner | One newest-first stream: writes, recalls, judge decisions, status changes, conflicts, sessions, merges, refusals. `limit` defaults to 1500, at most 5000. A full page has `next`: pass it as `before` for older events. Events from one millisecond stay on one page, so a page can run slightly over `limit` |
| GET / DELETE | `/api/spaces/:id` | admin | The space and its scopes; or delete it and all its memory (`?confirm=<id>`) |
| GET / POST | `scopes` | admin | List scopes, or add one `{ id, label, kind, client? }` |
| POST | `sessions` | admin, or the operator's own Worker (persistent spaces) | Start an agent session bound to one scope. Returns the agent token. `durable: true` gives a token with no expiry |
| POST | `sessions/:id/end` | admin, the operator's own Worker (persistent spaces), or that agent | End a session and revoke its token |
| POST | `remember` | agent | Write a memory with sources and parents |
| POST | `recall` | agent | Search the session's scope, plus advisory precedent. Writes recall receipts |
| GET | `why/:scope/:id` | either | Chain back through parents to sources |
| GET | `impact/:scope/:id` | either | Derived memories, recalling sessions, changes merged after the recall |
| GET | `history/:scope/:id` | either | Every version of a memory |
| POST | `remove-source` | admin | Quarantine everything a source taught, transitively. A memory that only drew trust from one of those, through a corroboration, stays active and has its trust worked out again (`retrusted`) |
| POST | `rollback` | admin | Quarantine everything a session wrote, and withdraw its corroborations of other memories (their sources unlinked, trust worked out again, re-signed) |
| POST | `promote` | admin | De-identify a memory and open a review |
| GET | `reviews?after=&limit=` | admin | Promotion reviews, oldest first, a page at a time (paged list, below) |
| POST | `reviews/:id` | admin | Approve or reject a promotion |
| POST | `walls` | admin | Wall a supervisor off a scope. Pauses their live sessions |
| POST | `changes` | admin | Record a merged change for a session |
| POST | `retract` | agent | Retract a memory its own session wrote, with a reason (stays in history). Asking to retract another session's memory opens a conflict on it instead (`flagged`): it goes to contested until an admin decides with `keep_a` or `retract_both` |
| POST | `source-changed` | admin | A cited source moved to a new version: flag what it taught as stale, transitively |
| POST | `reverify` | admin | Clear a stale flag after checking the memory against the new source version. Only a `stale` memory: any other status is 409, an unknown entry 404 |
| GET / POST | `conflicts/:scope` / `conflicts/:id` | admin | List conflicts (paged list, `?after=&limit=`), or resolve one: `keep_a`, `keep_b`, `keep_both`, `retract_both` |
| GET | `verify/:scope/:id` | either | Check a memory's signature over its content, origin, sources, kind, status and trust (`valid`, `kid`, and a `reason` when not valid) |
| GET | `export/:scope?after=&limit=` | admin | The scope as an OKF-style bundle, up to 500 memories a page (default 500), oldest first: one Markdown file per memory, plus `log.md` and `index.md` for that page. `next` is the cursor for `after`, `null` on the last page |
| GET | `export?format=json` | admin | The space part of the JSON provenance export: scopes, agent sessions and recorded changes |
| GET | `export/:scope?format=json&after=&limit=` | admin | One page (up to 500, default 200) of a scope's memories, oldest first: each with every version, sources, parents and every recall of it. `next` is the cursor for `after`, `null` on the last page |
| POST | `relate` | agent | The agent's decision on two memories: `{ session, scope, entry, other, relation, note }`. `duplicate` (which retracts `entry`) and `supersedes` (which retires `other`) apply directly only when that memory is the agent's own session's; otherwise it is flagged for review (`action: "flagged"`, a conflict on that memory) |
| GET | `judge-config` | admin | The judge in use and the bars it must clear, the space's judge `profile` and the ones available, and `egress`: where memory text goes when the judge (and second opinion) runs: `none` (stays in the Worker), `cloudflare` (Workers AI) or `external` with the host |
| GET | `relations/:scope?after=&limit=` | admin | Every judgment made on writes: relation, confidence, judge, and what Trust did (paged list, below) |
| POST | `judge` | admin | Judge `{ newer, older[] }` without storing anything (used by `eval/`) |
| GET | `graph?limit=` / `graph?scope=&after=&limit=` | admin | The space page's graph: per scope, a page of up to 500 memories (default 500) with their sources, parents, receipts, judgments and conflicts, and the scope's promotion reviews on its first page. Each scope's `next` goes in `after`, with `scope`, for that scope's next page |
| GET | `usage` | admin, or the signed-in owner | This month's metered requests, writes (`remember`) and recalls, the last twelve months (UTC calendar months), and the quotas in force. Never refused for being over quota |
| GET | `retention` | admin, or the signed-in owner | The retention policy (empty: nothing is pruned) and when the space was last pruned |
| GET | `stats` | admin, or the signed-in owner | Stored memory count per scope, and the space total. One `COUNT(*)` per scope, cheap to poll |

**Data residency.** A space created with `jurisdiction` gets an id that starts with it (`eu-3f9a0c1d2e4b`), and its Registry and every scope are Durable Objects in that [Cloudflare jurisdiction](https://developers.cloudflare.com/durable-objects/reference/data-location/), so they run and store data only there. The region is read from the id, so requests need no extra lookup; spaces created before, and demos, are unrestricted and unchanged. A jurisdiction can't be changed after creation. `GET` on the space reports `jurisdiction` and `enforced` (whether the runtime confirms it; always `false` in local dev, where workerd can't run jurisdictions and `TRUST_DEV_NO_JURISDICTION=1` routes such spaces to the plain namespace; never set it in a deployment). What stays outside: Cloudflare logs Durable Object ids outside the jurisdiction for billing, the Worker that routes a request can run anywhere (pair with Regional Services on the custom domain), the owner's list of spaces keeps only the id, and the memory judge is separate: Workers AI makes no residency promise, so choose the space's judge to match.

**Quotas.** Every request to a space made with a token, or by its signed-in owner, is counted for that space; `remember` also counts as a write and `recall` as a recall. With no quotas set (the default) nothing is limited. Once the operator sets one and the space reaches it, requests get `429` with `Retry-After` (seconds to the next minute or the next month) and `{ error, quota, limit, used }`; refused requests aren't counted. The operator's internal reads aren't metered.

**Retention.** Off unless the operator sets a policy for a space. A policy prunes, past its age: recall receipts, judgment records (`relations`), the audit, and a memory's in-between versions. A memory's first version (who wrote it, from what) and its current version always stay, as do the memories, their sources and parents, conflicts and erase tombstones, so `why`, `verify` and the export still hold. Pruned receipts no longer show in `impact`, and `history` skips pruned versions. Each prune is written to the audit.

**Paged lists.** `relations/:scope`, `conflicts/:scope` and `reviews` still answer with a plain array, now at most 500 rows (`?limit=`, default 500), oldest first. When more remain, the `X-Next-Cursor` response header holds the value to pass as `?after=` for the next page; it is absent on the last page.

**Reads for the operator's own Worker.** A `GET` through the `Operator` entrypoint (as for space creation and `admin-key`) that sends `X-Trust-Internal-Read: 1` counts as admin for these reads only: the space itself, `scopes`, `activity`, `graph`, `history`, `why`, `impact`, `conflicts`, `stats`, `usage`, `retention` and `export`. Every write still needs a real token, and a request to the public Worker is unchanged, header or not.

## The judge

On every write, the Scope finds up to five similar memories of the same kind and asks the judge how the new one relates to each: `duplicate`, `refines`, `supersedes`, `contradicts` or `unrelated`. All candidates go in one System One request.

| Relation | What Trust does |
| --- | --- |
| duplicate | No new entry. The write's origin, sources and parents are added to the existing memory as a corroboration, the version bumps, and the memory is re-signed. Its parents lend `sourced` trust only while one of them stands (not quarantined or retracted). If the session had already recalled the memory, the corroboration is marked `echo`: it isn't a witness and its parents lend nothing, though a new source it cites still counts |
| contradicts (other session) | Both memories become `contested` and a conflict opens for review |
| supersedes | The older memory becomes `superseded` and ranks last in recall. A write with lower trust than the memory it would replace opens a review instead |
| refines, unrelated | Logged only |

**Judge per space.** By default every space uses the server's judge (`TRUST_JUDGE*`). The operator can define named judges in `TRUST_JUDGE_PROFILES`, a JSON object such as `{"kev-eu":{"judge":"systemone","url":"https://kev.example.eu","model":"kev-4b","key_secret":"KEV_EU_KEY","second":"workers-ai"}}`, and give a space one with `POST /api/spaces/:id/judge`. `key_secret` names a Worker secret; keys are never stored in a space. A profile replaces the whole setup, second opinion included, so a space set to `heuristic` or `workers-ai` never sends memory text to the server's outside URL. `heuristic` and `workers-ai` are always available. `judge-config` reports the space's profile and its `egress`.

A judgment acts only when its confidence clears the bar for its relation. Each model has its own bars, set from its eval run, because models report confidence very differently: Jev acts at duplicate 0.75, supersedes 0.7, contradicts 0.5; Clef-Flash at 0.45, 0.45 and 0.2. Unscored models get Jev's bars. The heuristic merges only identical text. Override with `TRUST_JUDGE_THRESHOLDS`, flat or per judge (see `eval/README.md`); `GET judge-config` shows what's in force. Every judgment is stored with the judge's name, its confidence, and the action taken (`relations/:scope`).

Pick the judge with `TRUST_JUDGE`:

| Setting | Judge |
| --- | --- |
| `auto` (default) | Clef-Flash through the Workers AI binding if present; else `TRUST_JUDGE_URL` if set; else the heuristic |
| `workers-ai` | `TRUST_JUDGE_MODEL`, default `@cf/cloudflare/clef-flash`; use `@cf/cloudflare/clef` for the larger model |
| `systemone` | Any `/v1/systemone` endpoint at `TRUST_JUDGE_URL`: a local Kev on Ollama or llama.cpp, hosted Jev, OpenRouter, LiteLLM. Model name in `TRUST_JUDGE_MODEL`; key, if needed, via `wrangler secret put TRUST_JUDGE_KEY` |
| `heuristic` | Word overlap, negation, figures and change words. No network |

**Unsure judgments go to the agent.** A judgment under the model's unsure cutoff (0.55 for Jev, 0.25 for Clef-Flash; `TRUST_JUDGE_UNSURE_BELOW` overrides), or one that would act but doesn't clear its bar, changes nothing. Instead, `memory_remember` returns an `unsure` note naming the other memory and the judge's reading. If a second model is configured (`TRUST_JUDGE_SECOND`, `TRUST_JUDGE_SECOND_MODEL`, and `TRUST_JUDGE_SECOND_URL`/`_KEY` for an endpoint), its reading is included too. The second opinion never acts on its own, because it can be as confidently wrong as the first. The agent checks the evidence and records its decision with `memory_relate`, which applies the same rules as a confident judge. Open notes show on the memory for every agent that recalls it until someone decides. On the eval runs, Jev sent 8 of 160 writes back to the agent and Clef-Flash 19; between them those notes covered every miss that mattered but two.

A model call that fails or takes longer than `TRUST_JUDGE_TIMEOUT_MS` (1,500 ms for Workers AI, 5,000 ms for a URL) falls back to the heuristic, and the judgment records why. A slow model never blocks a write. With Jev, memory text leaves Cloudflare; with Clef on Workers AI or a local Kev, it doesn't.

`eval/` has 160 hand-labeled pairs (a core set and a hard set) and 12 scenario tasks for comparing judges and setting bars. So far: Jev, Clef and Clef-Flash all pick the right relation 90-98% of the time; with their own bars none made a wrong merge, retirement or conflict. Recommended setup: Clef-Flash as the judge, Jev as the second opinion.

## MCP

Agents connect to `/mcp/:space` (MCP over streamable HTTP, JSON responses) with their session token as `Authorization: Bearer trust_agt_...`. Tools: `memory_recall`, `memory_remember`, `memory_relate`, `memory_retract`, `memory_why`, `memory_impact`. Calls go through the same HTTP API with the same token, so an agent can't reach another matter over MCP either. The old `/mcp/:demo/:session` form is refused, as is the admin token.

## Guarantees the tests check (`npm test`, 42 checks)

- Origin comes from the session; entries without sources are capped at `unverified`.
- No cross-matter reads or writes, over HTTP or MCP, and refusals leak nothing.
- Why and impact chains; impact only counts changes merged after the recall.
- Remove-by-source and session rollback quarantine transitively.
- Promotion strips client names and figures and needs review before anything crosses.
- Secrets are rejected; every memory is signed and re-signed on re-verification.
- Contradicting memories from different sessions are marked contested until resolved.
- A changed source flags what it taught as stale, transitively.
- Walls pause live sessions on their next call.
- A duplicate write becomes corroboration (origin and sources kept, entry re-signed); a write that adds a figure is never merged.
- Trust a corroboration's parents lent goes when they are quarantined or retracted; a recalled memory saved back is an echo and lends none.
- A sourced change supersedes the old memory and recall ranks the new one first; an unsourced write can't retire a sourced memory.
- Every judgment is logged with the judge that made it.
- An unsure judgment takes no action and returns a note to the agent; the agent's `relate` decision is applied with the same rules and closes the note.
- No token, a made-up token, another space's token, or an agent token claiming a different session is refused; agents can't start sessions, roll back, wall, or see the graph; an agent can't read another matter's provenance.
- Ending a session revokes its token over HTTP and MCP; tokens never appear in any response after issue.
- A visitor must sign in to create a persistent space and owns it: only they can get it a new admin key, which revokes the old one; forged sign-in cookies are refused. Demo creation is limited per visitor. A persistent space gets their own scope ids and entry prefixes, work without a precedent scope, and are deleted only by their admin with confirmation. The operator's own Worker can also get a persistent space a fresh admin key — the old one stops working, live agent sessions keep their tokens, and requests from the internet can't reach that route even with the old key.

## Demo limits

The public demo lets anyone create a space, and the page holds that space's admin token and its agents' tokens (in memory only) so visitors can try every operation. Each space deletes itself after an hour, with an operation cap. Still to do for production: more than one admin per space, token rotation, and the git export described in the design doc.

MIT licensed.
