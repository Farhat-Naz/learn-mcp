import { describe, expect, it, beforeAll } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index";
import { applyAuthSchema, getAuthenticatedSession } from "./helpers/authenticated-mcp-client";

// /mcp requires auth schema; this test file's own isolated local D1 starts
// out unmigrated — same approach every other test file in this folder
// already uses for its own, separate local D1.
beforeAll(async () => {
  await applyAuthSchema(env);
});

// A deterministic stand-in for the real Cloudflare RateLimit binding — only
// the binding's own `limit()` API is replaced here, per this task's own
// instructions. Nothing about authentication, token validation, or tenant
// authorization is touched: every request below still goes through the
// real sign-up, real OAuth token issuance, real requireMcpAuth gate, and
// real D1. The real binding's own enforcement (approximate, per Cloudflare
// location) was already verified against Cloudflare's official docs in
// Task 5H — this is not re-testing that; it is testing that THIS server's
// own code calls it correctly, keys it correctly, and fails closed
// correctly.
interface FakeLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

// Empirically confirmed while building this test (not assumed): the MCP
// SDK's Client.connect() issues more than one HTTP request to /mcp on its
// own (an initialize-style handshake plus notifications) before a single
// callTool() ever runs, and every one of those requests passes through the
// real rate-limit check just like a tool call does. A fixed-count
// "threshold" limiter is therefore brittle here — it would depend on SDK
// internals this test shouldn't need to know. A switchable limiter avoids
// that: connect and one successful call happen while it allows everything,
// then it is flipped to deny, isolating exactly one thing — does the very
// next request get rejected — without caring how many requests connecting
// itself took.
function createSwitchableLimiter() {
  const state = { allow: true };
  const counts = new Map<string, number>();
  const limiter: FakeLimiter = {
    async limit({ key }) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { success: state.allow };
    },
  };
  return { limiter, state, countFor: (key: string) => counts.get(key) ?? 0 };
}

function createThrowingLimiter(): FakeLimiter {
  return {
    async limit() {
      throw new Error("simulated MCP_RATE_LIMITER failure");
    },
  };
}

function createTrackingLimiter() {
  const state = { callCount: 0 };
  const limiter: FakeLimiter = {
    async limit() {
      state.callCount += 1;
      return { success: true };
    },
  };
  return { limiter, state };
}

// Builds an MCP client against the real worker.fetch, but with
// env.MCP_RATE_LIMITER swapped for the given fake — every other binding
// (DB, NOTES, BETTER_AUTH_SECRET, BETTER_AUTH_URL) is the real one from
// cloudflare:test. Also exposes the raw HTTP Response for the most recent
// request (captured via clone, so the SDK's own consumption of the body is
// unaffected), since the MCP Client surfaces a transport-level 429 as a
// thrown error, not a normal CallToolResult — the raw response is what
// actually proves status, body, and headers.
function connectedClientWithFakeLimiter(limiter: FakeLimiter, accessToken: string, clientName: string) {
  const testEnv = { ...env, MCP_RATE_LIMITER: limiter } as Env;
  let lastResponse: Response | undefined;

  const inProcessFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, testEnv, ctx);
    await waitOnExecutionContext(ctx);
    lastResponse = response.clone();
    return response;
  };

  const client = new Client({ name: clientName, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), {
    fetch: inProcessFetch,
    authProvider: { token: async () => accessToken },
  });

  return {
    client,
    transport,
    getLastResponse: () => lastResponse,
  };
}

describe("/mcp rate limiting", () => {
  it("reaches the limiter keyed by the verified userId for a valid authenticated request", async () => {
    const session = await getAuthenticatedSession(env);
    const { limiter, countFor } = createSwitchableLimiter();
    const { client, transport } = connectedClientWithFakeLimiter(limiter, session.accessToken, "rl-happy-path");
    await client.connect(transport);

    const result = await client.callTool({ name: "greet", arguments: { name: "RL Test" } });

    expect(result.isError).toBeFalsy();
    // Keyed by the real, verified userId — not an IP, not anything from
    // the request itself. The exact count includes the SDK's own
    // connection handshake requests, so only presence is asserted here,
    // not an exact number.
    expect(countFor(session.userId)).toBeGreaterThan(0);

    await client.close();
  });

  it("rejects the next request with 429, the expected body and Retry-After, and never runs the tool, once the limiter denies", async () => {
    const session = await getAuthenticatedSession(env);
    const { limiter, state } = createSwitchableLimiter();
    const { client, transport, getLastResponse } = connectedClientWithFakeLimiter(
      limiter,
      session.accessToken,
      "rl-threshold",
    );
    await client.connect(transport);

    const first = await client.callTool({ name: "greet", arguments: { name: "First" } });
    expect(first.isError).toBeFalsy();

    // Simulates the threshold having been reached — the next request must
    // be rejected before the tool ever runs.
    state.allow = false;

    await expect(
      client.callTool({ name: "greet", arguments: { name: "Second" } }),
    ).rejects.toThrow();

    const rejected = getLastResponse();
    expect(rejected).toBeDefined();
    expect(rejected!.status).toBe(429);
    expect(rejected!.headers.get("Retry-After")).toBe("60");
    const body = (await rejected!.json()) as { error?: string };
    expect(body).toEqual({ error: "rate_limited" });

    await client.close();
  });

  it("fails closed (429, no tool execution) when the rate-limit binding itself throws", async () => {
    const session = await getAuthenticatedSession(env);
    const { limiter } = createSwitchableLimiter();
    const { client, transport, getLastResponse } = connectedClientWithFakeLimiter(
      limiter,
      session.accessToken,
      "rl-binding-error",
    );
    // Connect while the limiter behaves normally, so the handshake itself
    // isn't what's under test here.
    await client.connect(transport);

    // Swap in throwing behavior for the next request only — the transport
    // already holds a reference to this same `limiter` object, so
    // replacing its `limit` method changes what the very next call to
    // env.MCP_RATE_LIMITER.limit() does, without needing a new client.
    limiter.limit = createThrowingLimiter().limit;

    await expect(
      client.callTool({ name: "greet", arguments: { name: "Should Not Run" } }),
    ).rejects.toThrow();

    const rejected = getLastResponse();
    expect(rejected).toBeDefined();
    expect(rejected!.status).toBe(429);
    const body = (await rejected!.json()) as { error?: string };
    expect(body).toEqual({ error: "rate_limited" });
  });

  it("never calls the limiter, and never reaches a tool, for an unauthenticated request", async () => {
    const { limiter, state } = createTrackingLimiter();
    const testEnv = { ...env, MCP_RATE_LIMITER: limiter } as Env;

    const request = new Request("http://local.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "greet", arguments: { name: "No Auth" } },
      }),
      // No Authorization header at all.
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, testEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(401);
    expect(state.callCount).toBe(0);
  });
});
