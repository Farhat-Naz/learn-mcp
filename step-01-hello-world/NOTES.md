# Step 01: Hello World — Notes

**Live MCP server URL:** https://learn-mcp-step-01.faronaz786.workers.dev/mcp

## What this is

A minimal remote MCP server on Cloudflare Workers, with two tools: `greet` (returns a friendly greeting for a name) and `get_time` (returns the current time, optionally in an IANA timezone like `Asia/Karachi`). Built with Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) and MCP SDK v2 (`@modelcontextprotocol/server`), serving `/mcp` over Streamable HTTP.

## Running it locally

```bash
npm install
npm run dev
```

This starts the Worker at `http://127.0.0.1:8787`, with the MCP endpoint at `http://127.0.0.1:8787/mcp`.

## Testing the tools by hand

With the server running locally, open the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Connect it to `http://127.0.0.1:8787/mcp` (transport: Streamable HTTP). From there:

- Call `greet` with `{"name": "Asif"}` → returns a greeting containing that name.
- Call `get_time` with no arguments → returns the current time in UTC.
- Call `get_time` with `{"timezone": "Asia/Karachi"}` → returns the current time in that zone.

## Running the concurrency test

```bash
npm test
```

This runs `tests/greet.concurrency.test.ts` under Vitest with `@cloudflare/vitest-plugin`, which executes the test inside the real Workers runtime. It fires 20 concurrent `greet` calls, each with a different name, and checks that every response contains only its own name — proving the server keeps no state between requests (a fresh `McpServer` is built per request, never shared).

## Typechecking

```bash
npm run typecheck
```

This runs `wrangler types` (regenerates `worker-configuration.d.ts` from `wrangler.jsonc`) followed by `tsc` (type-check only, no emit, since Wrangler bundles the actual code).

## How deployment works

```bash
npm run deploy
```

This runs `wrangler deploy`, which bundles `src/index.ts` and uploads it to Cloudflare as the Worker `learn-mcp-step-01`. Wrangler prints the live `*.workers.dev` URL on success. No secrets or auth are involved yet at this step — the server is open with no login required.

## Client testing

The deployed server has been connected and tested successfully as a custom MCP connector in both **Claude.ai** and **ChatGPT**, with the model correctly calling the `greet` tool in each (see `claude.png` and `chatgptscreenshot.png` in this folder).
