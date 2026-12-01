// Security-review follow-up (Medium finding): the /consent page now shows
// a registered client's self-asserted client_name, clearly labeled
// "Unverified application name", alongside client_id. This file tests the
// real server-side behavior the page's JS depends on
// (GET /api/auth/oauth2/public-client) — known client, unknown client, a
// failure case (no session), and that the server never sanitizes or
// escapes a crafted client_name, which is exactly why src/pages.ts must
// (and does, checked below via a static source check) render it with
// textContent only, never innerHTML.
import { describe, expect, it, beforeAll } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { renderConsentPage } from "../src/pages";
import { applyAuthSchema } from "./helpers/authenticated-mcp-client";

beforeAll(async () => {
  await applyAuthSchema(env);
});

async function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(`http://local.test${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function cookieHeaderFromSetCookies(setCookies: string[]): string {
  return setCookies.map((c) => c.split(";")[0]!.trim()).join("; ");
}

const TEST_ORIGIN = "http://localhost:8787";

function uniqueIp(): string {
  const n = () => Math.floor(Math.random() * 254) + 1;
  return `10.${n()}.${n()}.${n()}`;
}

function uniqueEmail(): string {
  return `consent-identity-test-${crypto.randomUUID()}@example.com`;
}

// Real session, via the production auth instance's own sign-up/sign-in —
// GET /oauth2/public-client requires one (sessionMiddleware).
async function getSessionCookie(ip: string): Promise<string> {
  const email = uniqueEmail();
  const password = "CorrectHorseBatteryStaple1!";
  await workerFetch("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip, Origin: TEST_ORIGIN },
    body: JSON.stringify({ name: "Consent Identity Test User", email, password }),
  });
  const signInRes = await workerFetch("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip, Origin: TEST_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return cookieHeaderFromSetCookies(signInRes.headers.getSetCookie());
}

async function registerClient(clientName: string): Promise<string> {
  const res = await workerFetch("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: ["https://example.com/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

describe("GET /api/auth/oauth2/public-client (consent page's client-identity lookup)", () => {
  it("known client: returns the registered client_name, with no client_secret", async () => {
    const ip = uniqueIp();
    const clientName = "Known Test Connector";
    const clientId = await registerClient(clientName);
    const cookieHeader = await getSessionCookie(ip);

    const res = await workerFetch(`/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`, {
      headers: { Cookie: cookieHeader },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { client_id: string; client_name?: string; client_secret?: unknown };
    expect(body.client_id).toBe(clientId);
    expect(body.client_name).toBe(clientName);
    // Publicly-safe fields only — confirmed from getClientPublicEndpoint's
    // own source, which never includes clientSecret in what it passes to
    // schemaToOAuth, not merely asserted here.
    expect(body.client_secret).toBeUndefined();
  });

  it("unknown client: returns 404 not_found, which the page treats as a safe fallback to client_id alone", async () => {
    const ip = uniqueIp();
    const cookieHeader = await getSessionCookie(ip);
    const bogusClientId = `does-not-exist-${crypto.randomUUID()}`;

    const res = await workerFetch(`/api/auth/oauth2/public-client?client_id=${encodeURIComponent(bogusClientId)}`, {
      headers: { Cookie: cookieHeader },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("not_found");
  });

  it("metadata failure: without a session, the lookup itself fails (the page's fetch must fall back safely)", async () => {
    const clientId = await registerClient("Unauthenticated Lookup Test Connector");
    // No Cookie header at all — simulates the lookup failing for a reason
    // other than "unknown client", exactly the case renderConsentPage's
    // catch-all fallback (nameEl.textContent = '(application name
    // unavailable)') exists for.
    const res = await workerFetch(`/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`);
    expect(res.status).not.toBe(200);
  });

  it("a crafted client_name is returned by the server exactly as submitted, unsanitized", async () => {
    const ip = uniqueIp();
    const maliciousName = '<img src=x onerror="alert(1)">Evil Connector';
    const clientId = await registerClient(maliciousName);
    const cookieHeader = await getSessionCookie(ip);

    const res = await workerFetch(`/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`, {
      headers: { Cookie: cookieHeader },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { client_name?: string };
    // The server does not escape or strip this — it is returned byte for
    // byte as a plain JSON string value. This is exactly why the consent
    // page's own rendering (checked below) must never treat it as markup.
    expect(body.client_name).toBe(maliciousName);
  });
});

describe("renderConsentPage() renders client identity safely (static output check)", () => {
  it("never assigns the client name or label into innerHTML, only textContent", async () => {
    const html = await renderConsentPage().text();
    expect(html).not.toMatch(/innerHTML/);
    // The two elements the fetched/untrusted values are written into must
    // both use textContent.
    expect(html).toMatch(/nameEl\.textContent = /);
    expect(html).toMatch(/nameLabelEl\.textContent = /);
  });
});
