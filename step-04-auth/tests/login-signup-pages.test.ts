// Task 5P: focused tests for the new /login, /signup, /consent pages and
// the production emailAndPassword config they depend on (src/auth.ts,
// src/pages.ts). Every request below goes through the real worker.fetch —
// nothing here mocks sign-in, sign-up, session cookies, or the
// oauth-provider's signed oauth_query handoff. This file does NOT use
// tests/helpers/authenticated-mcp-client.ts's existing session helper,
// because that helper deliberately provisions a `skipConsent: 1` client to
// isolate *other* tests from the consent step entirely — the whole point
// here is to exercise sign-up, sign-in, and the real consent round trip the
// login/signup/consent pages' own JS performs.
import { describe, expect, it, beforeAll } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { getMcpResourceUrl } from "../src/auth";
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

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function generatePkce() {
  const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
  const codeVerifier = base64url(verifierBytes);
  const challengeBytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier)),
  );
  const codeChallenge = base64url(challengeBytes);
  return { codeVerifier, codeChallenge };
}

function uniqueEmail(): string {
  return `login-page-test-${crypto.randomUUID()}@example.com`;
}

// Better Auth's own default rate-limit rule for /sign-in* and /sign-up*
// (better-auth/dist/api/rate-limiter/index.mjs: getDefaultSpecialRules) is
// 3 requests per 10s, keyed by IP+path. Every real browser has its own IP,
// so each independent test scenario below gets its own synthetic IP —
// otherwise every request in this whole file would share one bucket (no
// cf-connecting-ip header -> one fallback key) and the later tests would
// see real 429s that have nothing to do with what they're testing.
function uniqueIp(): string {
  const n = () => Math.floor(Math.random() * 254) + 1;
  return `10.${n()}.${n()}.${n()}`;
}

// A real browser always sends an `Origin` header on a same-origin POST —
// it's a forbidden header name JS cannot omit or override — and Better
// Auth's own origin-check middleware (better-auth/dist/api/middlewares/
// origin-check.mjs) only *requires* one once a Cookie header is present
// (useCookies), throwing 403 MISSING_OR_NULL_ORIGIN otherwise. A raw test
// Request has no such built-in behavior, so this reproduces exactly what a
// browser running src/pages.ts's fetch() calls would actually send.
const TEST_ORIGIN = "http://localhost:8787";

function jsonHeaders(ip: string, extra?: Record<string, string>): Record<string, string> {
  return { "Content-Type": "application/json", "cf-connecting-ip": ip, Origin: TEST_ORIGIN, ...extra };
}

// Creates a real, non-skipConsent OAuth client directly in D1 — deliberately
// NOT using the shared test helper's client (that one sets skipConsent: 1
// specifically to bypass this). Mirrors exactly the columns that helper
// inserts, differing only in skipConsent.
async function createConsentRequiredClient(redirectUri: string): Promise<string> {
  const clientId = `login-page-test-client-${crypto.randomUUID()}`;
  await env.DB.prepare(
    `insert into "oauthClient" (id, clientId, redirectUris, skipConsent, disabled, name, grantTypes, responseTypes, tokenEndpointAuthMethod, applicationType, requirePKCE, createdAt, updatedAt) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      clientId,
      JSON.stringify([redirectUri]),
      0, // skipConsent: false — the whole point of this test file
      0,
      "Login Page Test Client",
      JSON.stringify(["authorization_code"]),
      JSON.stringify(["code"]),
      "none",
      "native",
      1,
      new Date().toISOString(),
      new Date().toISOString(),
    )
    .run();
  const mcpResourceUrl = getMcpResourceUrl(env);
  await env.DB.prepare(
    `insert into "oauthClientResource" (id, clientId, resourceId, createdAt) values (?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), clientId, mcpResourceUrl, new Date().toISOString())
    .run();
  return clientId;
}

describe("GET /login, /signup, /consent", () => {
  it("serve an HTML page for each", async () => {
    for (const path of ["/login", "/signup", "/consent"]) {
      const res = await workerFetch(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const body = await res.text();
      expect(body).toContain("<!doctype html>");
    }
  });
});

describe("sign-up and sign-in via the production auth instance", () => {
  it("signs up a new user (no session yet, autoSignIn is off) and can then sign in", async () => {
    const ip = uniqueIp();
    const email = uniqueEmail();
    const password = "CorrectHorseBatteryStaple1!";

    const signUpRes = await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ name: "Login Page Test User", email, password }),
    });
    expect(signUpRes.status).toBe(200);
    const signUpBody = (await signUpRes.json()) as { token: unknown; user?: { email?: string } };
    // autoSignIn: false — confirmed directly from src/auth.ts's own
    // reasoning: sign-up alone never establishes a session.
    expect(signUpBody.token).toBeNull();
    expect(signUpBody.user?.email).toBe(email);
    // No session cookie should have been set by sign-up itself.
    expect(signUpRes.headers.getSetCookie().length).toBe(0);

    const signInRes = await workerFetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ email, password }),
    });
    expect(signInRes.status).toBe(200);
    expect(signInRes.headers.getSetCookie().length).toBeGreaterThan(0);
  });

  it("rejects sign-in with a wrong password, with the exact same error as a nonexistent email (no account enumeration)", async () => {
    const ip = uniqueIp();
    const email = uniqueEmail();
    const password = "CorrectHorseBatteryStaple1!";
    const signUpRes = await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ name: "Login Page Test User", email, password }),
    });
    expect(signUpRes.status).toBe(200);

    const wrongPasswordRes = await workerFetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ email, password: "totally-wrong-password" }),
    });
    const nonexistentEmailRes = await workerFetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ email: uniqueEmail(), password: "whatever-password" }),
    });

    expect(wrongPasswordRes.status).toBe(nonexistentEmailRes.status);
    const [wrongPasswordBody, nonexistentEmailBody] = await Promise.all([
      wrongPasswordRes.json(),
      nonexistentEmailRes.json(),
    ]);
    // Identical error shape for "wrong password" and "email never existed" —
    // this is what makes the /login page's generic "Invalid email or
    // password." message non-enumerable, not something the page adds on
    // top of a more specific underlying error.
    expect(wrongPasswordBody).toEqual(nonexistentEmailBody);
  });

  it("returns a generic, non-enumerable response for sign-up of an already-registered email", async () => {
    const ip = uniqueIp();
    const email = uniqueEmail();
    const password = "CorrectHorseBatteryStaple1!";
    const firstSignUp = await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ name: "First", email, password }),
    });
    expect(firstSignUp.status).toBe(200);

    const secondSignUp = await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ name: "Second", email, password: "a-completely-different-password1!" }),
    });
    // Not a 422/"already exists" error — a normal 200 with a synthetic
    // user, indistinguishable at the HTTP level from a brand-new signup.
    // Confirmed directly from better-auth's own sign-up route source
    // (shouldReturnGenericDuplicateResponse), not assumed.
    expect(secondSignUp.status).toBe(200);
    const secondBody = (await secondSignUp.json()) as { token: unknown; user?: { email?: string } };
    expect(secondBody.token).toBeNull();
    expect(secondBody.user?.email).toBe(email);
  });
});

describe("authentication protection is unchanged", () => {
  it("still rejects an unauthenticated /mcp request with 401", async () => {
    const res = await workerFetch("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "greet", arguments: { name: "x" } } }),
    });
    expect(res.status).toBe(401);
  });
});

describe("the full login -> consent -> token -> authenticated tool call flow", () => {
  it("completes end to end, using exactly the APIs /login, /signup and /consent call", async () => {
    const ip = uniqueIp();
    const redirectUri = "http://localhost:3000/callback";
    const clientId = await createConsentRequiredClient(redirectUri);
    const mcpResourceUrl = getMcpResourceUrl(env);
    const { codeVerifier, codeChallenge } = await generatePkce();

    const authorizeParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid profile",
      state: "full-flow-test",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      resource: mcpResourceUrl,
    });

    // Step 1 — exactly what happens when an unauthenticated browser hits
    // /authorize: redirected to /login with the signed query string.
    const authorizeRes = await workerFetch(`/api/auth/oauth2/authorize?${authorizeParams.toString()}`, {
      headers: { "cf-connecting-ip": ip },
      redirect: "manual",
    });
    expect(authorizeRes.status).toBe(302);
    const loginLocation = authorizeRes.headers.get("location")!;
    expect(loginLocation.startsWith("/login?")).toBe(true);
    const loginOauthQuery = loginLocation.slice("/login?".length);

    // Step 2 — the /signup page's flow for a brand-new user: sign up, then
    // explicitly sign in (autoSignIn is off), exactly as src/pages.ts does.
    const email = uniqueEmail();
    const password = "CorrectHorseBatteryStaple1!";
    const signUpRes = await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ name: "Full Flow Test User", email, password }),
    });
    expect(signUpRes.status).toBe(200);

    const signInRes = await workerFetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ email, password }),
    });
    expect(signInRes.status).toBe(200);
    const cookieHeader = cookieHeaderFromSetCookies(signInRes.headers.getSetCookie());

    // Step 3 — exactly what the /login page's JS does next: POST
    // oauth2/continue with the untouched, signed oauth_query from step 1.
    const continueRes = await workerFetch("/api/auth/oauth2/continue", {
      method: "POST",
      headers: jsonHeaders(ip, { Cookie: cookieHeader }),
      body: JSON.stringify({ selected: true, oauth_query: loginOauthQuery }),
    });
    expect(continueRes.status).toBe(200);
    const continueBody = (await continueRes.json()) as { redirect: boolean; url: string };
    expect(continueBody.redirect).toBe(true);
    // skipConsent is false for this client, so continuing must land on the
    // consent page next, not a final authorization code.
    expect(continueBody.url.startsWith("/consent?")).toBe(true);
    const consentOauthQuery = continueBody.url.slice("/consent?".length);

    // Step 4 — exactly what the /consent page's "Allow" button does.
    const consentRes = await workerFetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: jsonHeaders(ip, { Cookie: cookieHeader }),
      body: JSON.stringify({ accept: true, oauth_query: consentOauthQuery }),
    });
    expect(consentRes.status).toBe(200);
    const consentBody = (await consentRes.json()) as { redirect: boolean; url: string };
    expect(consentBody.redirect).toBe(true);
    const finalUrl = new URL(consentBody.url);
    const code = finalUrl.searchParams.get("code");
    expect(code).toBeTruthy();

    // Step 5 — the normal token exchange, same as every other test file's
    // helper already does.
    const tokenRes = await workerFetch("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code: code!,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        resource: mcpResourceUrl,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as { access_token?: string };
    expect(typeof tokenBody.access_token).toBe("string");

    // Step 6 — the resulting token actually works against the real,
    // authenticated /mcp endpoint.
    const mcpRes = await workerFetch("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenBody.access_token}`,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "greet", arguments: { name: "Full Flow" } },
      }),
    });
    expect(mcpRes.status).toBe(200);
  });

  it("denying consent redirects with access_denied and issues no code", async () => {
    const ip = uniqueIp();
    const redirectUri = "http://localhost:3000/callback";
    const clientId = await createConsentRequiredClient(redirectUri);
    const mcpResourceUrl = getMcpResourceUrl(env);
    const { codeChallenge } = await generatePkce();

    const authorizeParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid profile",
      state: "deny-test",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      resource: mcpResourceUrl,
    });

    const authorizeRes = await workerFetch(`/api/auth/oauth2/authorize?${authorizeParams.toString()}`, {
      headers: { "cf-connecting-ip": ip },
      redirect: "manual",
    });
    const loginOauthQuery = authorizeRes.headers.get("location")!.slice("/login?".length);

    const email = uniqueEmail();
    const password = "CorrectHorseBatteryStaple1!";
    await workerFetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ name: "Deny Test User", email, password }),
    });
    const signInRes = await workerFetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: jsonHeaders(ip),
      body: JSON.stringify({ email, password }),
    });
    const cookieHeader = cookieHeaderFromSetCookies(signInRes.headers.getSetCookie());

    const continueRes = await workerFetch("/api/auth/oauth2/continue", {
      method: "POST",
      headers: jsonHeaders(ip, { Cookie: cookieHeader }),
      body: JSON.stringify({ selected: true, oauth_query: loginOauthQuery }),
    });
    const continueBody = (await continueRes.json()) as { url: string };
    const consentOauthQuery = continueBody.url.slice("/consent?".length);

    // The /consent page's "Deny" button: accept: false.
    const consentRes = await workerFetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: jsonHeaders(ip, { Cookie: cookieHeader }),
      body: JSON.stringify({ accept: false, oauth_query: consentOauthQuery }),
    });
    expect(consentRes.status).toBe(200);
    const consentBody = (await consentRes.json()) as { url: string };
    const finalUrl = new URL(consentBody.url);
    expect(finalUrl.searchParams.get("error")).toBe("access_denied");
    expect(finalUrl.searchParams.get("code")).toBeNull();
  });
});
