import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { createAuth } from "../src/auth";
import { applyAuthSchema } from "./helpers/authenticated-mcp-client";

// /mcp requires auth schema; this test file's own isolated local D1 starts
// out unmigrated — same approach every other test file in this folder
// already uses for its own, separate local D1 instance. applyAuthSchema
// already includes the "rateLimit" table (Task 5D), which this file's
// rate-limit assertions depend on.
beforeAll(async () => {
  await applyAuthSchema(env);
});

async function wellKnown(auth: ReturnType<typeof createAuth>, path: string): Promise<Response> {
  // A trusted IP header, same as every other request in this file — not
  // required for this particular check, but avoids the harmless "no
  // trusted IP" warning Better Auth logs otherwise.
  return auth.handler(new Request(`http://localhost:8787${path}`, { headers: { "cf-connecting-ip": "198.51.100.1" } }));
}

function registerRequest(ip: string, body: Record<string, unknown>): Request {
  return new Request("http://localhost:8787/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  });
}

const NATIVE_CLIENT_BODY = {
  client_name: "DCR Test Native Client",
  redirect_uris: ["http://localhost:51820/callback"],
  application_type: "native",
  token_endpoint_auth_method: "none",
};

describe("Dynamic Client Registration (DCR)", () => {
  it("advertises the registration endpoint and dynamic registration support in discovery metadata", async () => {
    const auth = createAuth(env);
    const response = await wellKnown(auth, "/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(typeof metadata.registration_endpoint).toBe("string");
    expect(metadata.registration_endpoint as string).toMatch(/\/oauth2\/register$/);
  });

  it("accepts an anonymous registration for a valid native/loopback client, issuing a public client_id", async () => {
    const auth = createAuth(env);
    const response = await auth.handler(registerRequest("198.51.100.10", NATIVE_CLIENT_BODY));

    expect(response.status).toBe(201);
    const client = (await response.json()) as {
      client_id?: string;
      token_endpoint_auth_method?: string;
      client_secret?: string;
    };
    expect(typeof client.client_id).toBe("string");
    expect(client.client_id!.length).toBeGreaterThan(0);
    // Public client (token_endpoint_auth_method: "none"): no secret issued.
    expect(client.token_endpoint_auth_method).toBe("none");
    expect(client.client_secret).toBeUndefined();
  });

  it("rejects an insecure (non-loopback http) redirect URI for a web client", async () => {
    const auth = createAuth(env);
    const response = await auth.handler(
      registerRequest("198.51.100.20", {
        client_name: "DCR Test Insecure Web Client",
        redirect_uris: ["http://evil.example.com/callback"],
        application_type: "web",
      }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string; error_description?: string };
    expect(body.error).toBe("invalid_redirect_uri");
    expect(body.error_description).toContain("https");
  });

  it("keeps the explicit, D1-backed registration rate limit active at the real 5-per-hour threshold", async () => {
    const auth = createAuth(env);
    const ip = "198.51.100.30";

    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await auth.handler(registerRequest(ip, NATIVE_CLIENT_BODY));
      statuses.push(response.status);
    }

    // Real configured limit is 5 per 3600s (src/auth.ts) — the first 5
    // registrations from this IP succeed, the 6th is rejected.
    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(statuses[5]).toBe(429);

    // Confirms the D1-backed counter actually persisted this IP's count:
    // a fresh createAuth(env) instance (a new betterAuth() object, same
    // underlying D1) still enforces the same limit for the same IP,
    // proving the state lived in the database, not in that first
    // instance's own in-memory state.
    const freshAuthInstance = createAuth(env);
    const stillBlocked = await freshAuthInstance.handler(registerRequest(ip, NATIVE_CLIENT_BODY));
    expect(stillBlocked.status).toBe(429);
  });
});
