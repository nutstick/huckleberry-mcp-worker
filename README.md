# huckleberry-mcp-worker

A [Model Context Protocol](https://modelcontextprotocol.io) server for the
[Huckleberry](https://huckleberrycare.com) baby-tracking app, running as a
Cloudflare Worker.

This is a TypeScript port of
[`bckenstler/py-huckleberry-mcp`](https://github.com/bckenstler/py-huckleberry-mcp).
The original is a Python stdio server that talks to Firestore through
`google-cloud-firestore`, which speaks gRPC and therefore cannot run on Workers.
This port reaches the same backend over the Firebase REST API using `fetch`, and
serves MCP over Streamable HTTP.

The practical difference: it is always on. No laptop has to be awake for a
client to log a nap.

## Tools

All 23 tools from the Python server are implemented, plus pumping tools
(`get_pump_history`, `log_pump`, `update_pump`) and `delete_record`.

| Area | Tools |
| --- | --- |
| Children | `list_children`, `get_child_name` |
| Sleep | `log_sleep`, `start_sleep`, `pause_sleep`, `resume_sleep`, `complete_sleep`, `cancel_sleep`, `get_sleep_history` |
| Feeding | `log_breastfeeding`, `log_bottle_feeding`, `start_breastfeeding`, `pause_feeding`, `resume_feeding`, `switch_feeding_side`, `complete_feeding`, `cancel_feeding`, `get_feeding_history` |
| Pump | `get_pump_history`, `log_pump`, `update_pump` |
| Diaper | `log_diaper`, `get_diaper_history` |
| Growth | `log_growth`, `get_latest_growth`, `get_growth_history` |
| Records | `delete_record` |

Every history tool reports each record's `interval_id`, which is what
`update_pump` and `delete_record` take.

## Fixes relative to the Python server

Four defects were found while porting and are corrected here.

**Breastfeeding durations were written in the wrong unit.** The backend stores
`leftDuration` / `rightDuration` in seconds — that is what the app's own timer
writes — but `log_breastfeeding` passed the caller's *minutes* straight through.
Logging a 5 minute feed recorded 5 seconds. Callers previously had to pass 300
to mean 5 minutes; here `left_duration_minutes: 5` means five minutes.

**Single-day history queries returned nothing.** Both ends of a date range were
resolved to midnight, so `start_date == end_date` produced an empty window and
the server reported no records for a day that had plenty. Ranges are now
half-open `[start_of_start_date, start_of_end_date + 1 day)`, making both ends
inclusive.

**`end_time` in sleep history was always null.** The code read an `end` field
that the backend never writes. It is now derived from `start + duration`.

**`birth_date` in `list_children` was always null.** The backend field is
`birthdate`; the server read `birthDate`.

`get_feeding_history` also now returns each record's `mode`, plus the details
that go with it: amount and type for bottles, food names and reactions for
solids. Without them a solids record is an empty row, indistinguishable from a
zero-length nursing session — which is exactly how a perfectly good record gets
mistaken for a missing one.

## OAuth setup

This deployment uses Cloudflare's OAuth 2.1 provider and accepts only owner-approved OAuth tokens. Static header tokens and `/mcp/<token>` URLs no longer authenticate requests.

Install dependencies with `npm install`. Production requires the `OAUTH_KV` namespace and `AUTH_RATE_LIMIT` / `LOGIN_RATE_LIMIT` bindings in `wrangler.jsonc`. `OAUTH_ORIGIN` is the canonical HTTPS origin; issuers and audiences are bound to that domain. Workers.dev and preview URLs are disabled.

Set encrypted Worker secrets for `HUCKLEBERRY_EMAIL`, `HUCKLEBERRY_PASSWORD`, and `HUCKLEBERRY_TIMEZONE`. Do not upload old `MCP_AUTH_TOKEN` or `MCP_URL_TOKEN` values for a new deployment.

Run `npm run deploy`.

### Connect ChatGPT

Use ChatGPT on the web → Plugins → plus → Add custom MCP server:

- Server URL: `https://huckleberry-mcp.nutstick.dev/mcp`
- Authentication: **OAuth**
- Use CIMD when offered. Dynamic client registration is also supported. No manually configured client secret is needed for the public-client PKCE flow.

When connecting, sign in on the Huckleberry authorization page with the email/password configured for this private Worker. Review the client identity and redirect destination, then approve access to read and manage records. The Worker verifies the submitted credentials against its configured owner credentials; it does not allow other Huckleberry accounts to sign in. Credentials are never included in redirects, grants, or token responses.

Issued access tokens expire after one hour. Refresh grants expire after 30 days. Changing the configured owner email/password invalidates existing access at the MCP handler. OAuth discovery, PKCE S256, exact registered redirect validation, browser-bound consent, refresh, and revocation are handled by `@cloudflare/workers-oauth-provider`. Tokens are still bearer credentials: keep them private. Rate limits protect sign-in and registration on a per-IP, per-Cloudflare-location basis; they are not a globally exact quota.

The shared `huckleberry` scope grants all 27 tools, including permanent deletion. Check the requested client before granting consent.

### Local development and verification

Copy `.dev.vars.example` to `.dev.vars` and fill in the owner credentials. The file is gitignored; use owner-only permissions. Run:

```sh
npx wrangler dev --local --config wrangler.local.jsonc
node scripts/verify-oauth.mjs http://localhost:8787
```

The verification script registers a temporary OAuth client, exercises sign-in with the local owner credentials, checks invalid redirects, CSRF/cookie binding, incorrect passwords, wrong PKCE, tools, read-only Huckleberry access, refresh and revocation. It never writes or deletes Huckleberry records and revokes its test grant. The registered test client expires automatically.

For live verification, pass the production origin to the same script. This sends the locally saved credentials to your own Worker's HTTPS authorization page, just as browser sign-in does; run it only for a trusted endpoint.

## Design notes

**Stateless.** Each request builds a fresh `McpServer` via `createMcpHandler`
from Cloudflare's `agents` SDK. No Durable Objects and no session storage are
involved, because every tool is a self-contained read or write.

**Token caching.** Firebase ID tokens last an hour and are cached in module
scope, so requests landing on a warm isolate skip re-authentication. A cold
isolate costs one extra round trip. A token rejected mid-flight triggers one
re-authentication and retry.

**Numeric types.** Firestore distinguishes integers from doubles, and the app
writes some fields as one and some as the other. Values that must be stored as
doubles are wrapped in `dbl()` so records written here match records written by
the app.

**Multi-entry documents.** History lives in two shapes: ordinary documents with
a top-level `start`, and batch documents holding many entries under `data`.
Nested starts cannot be filtered server-side, so batch documents are fetched
whole and filtered in the Worker. Records report which shape they came from via
`is_multi_entry`.

## Deleting records

The Python server had no delete, and the received wisdom was that the backend
did not allow one. It does: a `DELETE` on the document path returns 200. What
was actually missing was the record's id, which the history tools never
reported.

So history tools now return `interval_id`, and `delete_record` removes the
record it names. Batched entries — several records packed into one document
under `data` — are addressed as `<documentId>#<entryKey>` and removed as a
field of their parent.

Deleting also repoints `prefs.last*` at the newest surviving record. The app
reads those pointers directly, so a delete without the repoint leaves it showing
a record that no longer exists.

## Known limitations

- **Deletes are permanent.** There is no undo. Confirm with a history query
  before calling `delete_record`.
- **Solids are read-only.** `get_feeding_history` reports solids entries with
  their food names and reactions, but there is no tool to create one.
- **`start_sleep` does not guard against an already-running timer.** The Python
  server documented that it would fail in that case but never checked; the
  behaviour is preserved here rather than silently changed.
- **Notes do not round-trip into sleep records.** The `details` field is a fixed
  structure of checkboxes, not free text.

## License

MIT
