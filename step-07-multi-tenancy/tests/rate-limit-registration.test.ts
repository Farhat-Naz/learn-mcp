import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { applyAuthSchema } from "./helpers/authenticated-mcp-client";

// applyAuthSchema already includes the "rateLimit" table (migrations/
// 0002_rate_limit_schema.sql's one statement, appended to the helper's own
// schema array) — no separate migration call is needed here.
beforeAll(async () => {
  await applyAuthSchema(env);
});

// A test-only instance, not production's createAuth(). It shares env.DB (so
// "database" rate-limit storage really is the same D1 everything else
// uses) and the same advanced.ipAddress.ipAddressHeaders config production
// uses (requirement: IP identification continues via cf-connecting-ip).
// It differs from production ONLY in what this one test needs to exercise
// the rate limiter itself in isolation:
//   - allowDynamicClientRegistration/allowUnauthenticatedClientRegistration
//     are true HERE ONLY, so a real registration can actually succeed once
//     (proving the "first request succeeds" half of the test) — src/auth.ts
//     itself still has allowDynamicClientRegistration: false, unchanged.
//   - the registration rate-limit rule uses max: 1 instead of the real
//     max: 5, so two requests are enough to prove enforcement
//     deterministically, with no sleeps and no dependency on timing.
function createRateLimitTestAuth() {
  return betterAuth({
    database: env.DB,
    secret: "rate-limit-test-secret-not-used-for-sessions-here",
    baseURL: "http://localhost:8787",
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/oauth2/register": { window: 3600, max: 1 },
      },
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: "http://localhost:8787/mcp",
        loginPage: "/login",
        consentPage: "/consent",
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),
      organization({ creatorRole: "admin" }),
    ],
  });
}

function registrationRequest(ip: string): Request {
  return new Request("http://localhost:8787/api/auth/oauth2/register", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "cf-connecting-ip": ip,
    },
    body: JSON.stringify({
      client_name: "Rate Limit Test Client",
      redirect_uris: ["https://example.com/callback"],
      application_type: "native",
      token_endpoint_auth_method: "none",
    }),
  });
}

describe("rate limiting on POST /oauth2/register", () => {
  it("allows the first registration from an IP, then rejects a second with 429 and retry info", async () => {
    const auth = createRateLimitTestAuth();
    const ip = "203.0.113.42";

    const first = await auth.handler(registrationRequest(ip));
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { client_id?: string };
    expect(typeof firstBody.client_id).toBe("string");

    const second = await auth.handler(registrationRequest(ip));
    expect(second.status).toBe(429);
    const retryAfterHeader = second.headers.get("X-Retry-After");
    expect(retryAfterHeader).not.toBeNull();
    expect(Number(retryAfterHeader)).toBeGreaterThan(0);
    const secondBody = (await second.json()) as { message?: string };
    expect(secondBody.message).toContain("Too many requests");
  });

  it("tracks a different IP separately, so it is not blocked by the first IP's limit", async () => {
    const auth = createRateLimitTestAuth();

    const blockedIp = "203.0.113.50";
    await auth.handler(registrationRequest(blockedIp)); // consume that IP's one allowed request
    const blockedAgain = await auth.handler(registrationRequest(blockedIp));
    expect(blockedAgain.status).toBe(429);

    const otherIp = "203.0.113.99";
    const otherResponse = await auth.handler(registrationRequest(otherIp));
    expect(otherResponse.status).toBe(201);
  });
});
