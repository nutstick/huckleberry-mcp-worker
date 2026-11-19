# Huckleberry OAuth deployment

Canonical origin: `https://huckleberry-mcp.nutstick.dev`.

MCP URL: `https://huckleberry-mcp.nutstick.dev/mcp`.

Connect ChatGPT using **OAuth**, with CIMD or dynamic client registration. Sign in using the configured Huckleberry owner's credentials and approve the requesting client. All 27 tools are available after consent. Legacy static tokens and URL tokens are disabled.

The existing Huckleberry encrypted secrets remain in Cloudflare. OAuth uses a separate `OAUTH_KV` namespace and rate-limit bindings. No new provider secret is required.

Validate with `npm run typecheck`, `npx wrangler deploy --dry-run`, and `node scripts/verify-oauth.mjs http://localhost:8787` while the local Worker is running with `wrangler.local.jsonc`.

Deploy with `npm run deploy`. Run `node scripts/verify-oauth.mjs https://huckleberry-mcp.nutstick.dev` for the live OAuth checks. See README.md for authentication behavior and token lifetimes.
