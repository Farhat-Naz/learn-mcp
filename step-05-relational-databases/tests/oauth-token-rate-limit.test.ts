import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { createAuth } from "../src/auth";
import { applyAuthSchema } from "./helpers/authenticated-mcp-client";

// /mcp requires auth schema; this test file's own isolated local D1 starts
// out unmigrated — same approach every other test file in this folder
// already uses for its own, separate local D1.
beforeAll(async () => {
  await applyAuthSchema(env);
});

function tokenRequest(ip: string): Request {
  return new Request("http://localhost:8787/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
    // Deliberately a bogus grant (unknown client, invalid code): the
    // rate-limit check runs before any of that is evaluated, so this is
    // enough to prove the limiter itself without needing a full, genuine
    // authorization-code flow for every one of several requests.
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "nonexistent-client-for-rate-limit-test",
      code: "bogus-code",
      code_verifier: "x".repeat(43),
      redirect_uri: "https://example.com/callback",
    }).toString(),
  });
}

describe("rate limiting on POST /oauth2/token", () => {
  it("has the exact production rule configured: 60s window, max 60, D1-backed storage, /oauth2/register unchanged", async () => {
    const context = await createAuth(env).$context;

    expect(context.rateLimit.enabled).toBe(true);
    expect(context.rateLimit.storage).toBe("database");

    const customRules = context.rateLimit.customRules as Record<string, { window: number; max: number }>;
    expect(customRules["/oauth2/token"]).toEqual({ window: 60, max: 60 });
    // Existing DCR rule, unchanged by this task.
    expect(customRules["/oauth2/register"]).toEqual({ window: 3600, max: 5 });
  });

  it("rejects requests past a deterministic test-only threshold with 429, using real D1 storage", async () => {
    // A test-only instance with a tiny max (1, not the real 60) so this
    // test is deterministic without sending 61 real requests — the same
    // approach already used in tests/rate-limit-registration.test.ts for
    // /oauth2/register. Shares the real env.DB, so the counters really
    // are D1-backed, not an in-memory stand-in.
    const auth = betterAuth({
      database: env.DB,
      secret: "oauth-token-rate-limit-test-secret",
      baseURL: "http://localhost:8787",
      advanced: {
        ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      },
      rateLimit: {
        enabled: true,
        storage: "database",
        customRules: {
          "/oauth2/token": { window: 3600, max: 1 },
        },
      },
      plugins: [
        jwt({ disableSettingJwtHeader: true }),
        mcp({
          resource: "http://localhost:8787/mcp",
          loginPage: "/login",
          consentPage: "/consent",
          allowDynamicClientRegistration: false,
        }),
        organization({ creatorRole: "admin" }),
      ],
    });

    const ip = "203.0.113.77";
    const first = await auth.handler(tokenRequest(ip));
    // Not rate-limited yet: whatever Better Auth decides about this bogus
    // grant is an ordinary OAuth error, never 429, on the first attempt.
    expect(first.status).not.toBe(429);

    const second = await auth.handler(tokenRequest(ip));
    expect(second.status).toBe(429);
    const body = (await second.json()) as { message?: string };
    expect(body.message).toContain("Too many requests");
  });
});
