// Reusable test helper — not a test file itself (no describe/it here), so
// Vitest does not pick it up as a suite.
//
// Obtains a genuine OAuth access token through the real local authentication
// chain that tests/_temp-session-cookie-authorize.test.ts proved works end
// to end: session-cookie sign-up -> real /authorize -> real /oauth2/token
// -> a verified JWT bound to the MCP resource. Nothing here is mocked or
// fabricated: every step is a real call into the production auth.handler /
// oauth-provider code, exactly as a real signed-in MCP client would make it,
// and the resulting token is accepted by the real requireMcpAuth gate in
// src/index.ts.
import { createExecutionContext, waitOnExecutionContext, applyD1Migrations } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../../src/index";
import { createAuth, ensurePersonalOrganization, getMcpResourceUrl } from "../../src/auth";

// Identical to migrations/0001_better_auth_schema.sql (that file is never
// edited here) — the same statements tests/auth-routes.test.ts and
// tests/_temp-session-cookie-authorize.test.ts already apply to their own,
// separate, @cloudflare/vitest-plugin-provided local D1 instance, since each
// test FILE gets one that starts out unmigrated.
export const BETTER_AUTH_SCHEMA_QUERIES = [
  `create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null)`,
  `create table "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "activeOrganizationId" text)`,
  `create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null)`,
  `create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null)`,
  `create table "jwks" ("id" text not null primary key, "publicKey" text not null, "privateKey" text not null, "createdAt" date not null, "expiresAt" date, "alg" text, "crv" text)`,
  `create table "oauthClient" ("id" text not null primary key, "clientId" text not null unique, "clientSecret" text, "clientDiscoveryId" text, "disabled" integer, "skipConsent" integer, "enableEndSession" integer, "subjectType" text, "scopes" text, "clientCredentialsScopes" text, "userId" text references "user" ("id") on delete cascade, "createdAt" date, "updatedAt" date, "name" text, "uri" text, "icon" text, "contacts" text, "tos" text, "policy" text, "softwareId" text, "softwareVersion" text, "softwareStatement" text, "redirectUris" text not null, "postLogoutRedirectUris" text, "backchannelLogoutUri" text, "backchannelLogoutSessionRequired" integer, "tokenEndpointAuthMethod" text, "applicationType" text, "jwks" text, "jwksUri" text, "grantTypes" text, "responseTypes" text, "requirePKCE" integer, "dpopBoundAccessTokens" integer, "referenceId" text, "metadata" text)`,
  `create table "oauthResource" ("id" text not null primary key, "identifier" text not null unique, "name" text not null, "accessTokenTtl" integer, "refreshTokenTtl" integer, "signingAlgorithm" text, "signingKeyId" text, "allowedScopes" text, "customClaims" text, "dpopBoundAccessTokensRequired" integer, "disabled" integer, "createdAt" date, "updatedAt" date, "policyVersion" integer, "metadata" text)`,
  `create table "oauthClientResource" ("id" text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "resourceId" text not null references "oauthResource" ("identifier") on delete cascade, "metadata" text, "createdAt" date)`,
  `create table "oauthRefreshToken" ("id" text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text not null references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "expiresAt" date not null, "createdAt" date not null, "revoked" date, "rotatedAt" date, "rotationReplayResponse" text, "rotationReplayExpiresAt" date, "authTime" date, "confirmation" text, "scopes" text not null)`,
  `create table "oauthAccessToken" ("id" text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "refreshId" text references "oauthRefreshToken" ("id") on delete cascade, "expiresAt" date not null, "createdAt" date not null, "revoked" date, "confirmation" text, "scopes" text not null)`,
  `create table "oauthConsent" ("id" text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "resources" text, "requestedUserInfoClaims" text, "scopes" text not null, "createdAt" date not null, "updatedAt" date not null)`,
  `create table "oauthClientAssertion" ("id" text not null primary key, "expiresAt" date not null)`,
  `create table "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text)`,
  `create table "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null)`,
  `create table "invitation" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "email" text not null, "role" text, "status" text not null, "expiresAt" date not null, "createdAt" date not null, "inviterId" text not null references "user" ("id") on delete cascade)`,
  // From migrations/0002_rate_limit_schema.sql (that file is never edited
  // here either) — createAuth()'s own rateLimit.storage: "database" now
  // makes Better Auth validate this table exists on every real request
  // through it, including every test that signs in through the helper.
  `create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null)`,
  `create index "session_userId_idx" on "session" ("userId")`,
  `create index "account_userId_idx" on "account" ("userId")`,
  `create index "verification_identifier_idx" on "verification" ("identifier")`,
  `create index "oauthClient_userId_idx" on "oauthClient" ("userId")`,
  `create index "oauthClientResource_clientId_idx" on "oauthClientResource" ("clientId")`,
  `create index "oauthClientResource_resourceId_idx" on "oauthClientResource" ("resourceId")`,
  `create index "oauthRefreshToken_clientId_idx" on "oauthRefreshToken" ("clientId")`,
  `create index "oauthRefreshToken_sessionId_idx" on "oauthRefreshToken" ("sessionId")`,
  `create index "oauthRefreshToken_userId_idx" on "oauthRefreshToken" ("userId")`,
  `create index "oauthRefreshToken_authorizationCodeId_idx" on "oauthRefreshToken" ("authorizationCodeId")`,
  `create index "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId")`,
  `create index "oauthAccessToken_sessionId_idx" on "oauthAccessToken" ("sessionId")`,
  `create index "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId")`,
  `create index "oauthAccessToken_authorizationCodeId_idx" on "oauthAccessToken" ("authorizationCodeId")`,
  `create index "oauthAccessToken_refreshId_idx" on "oauthAccessToken" ("refreshId")`,
  `create index "oauthConsent_clientId_idx" on "oauthConsent" ("clientId")`,
  `create index "oauthConsent_userId_idx" on "oauthConsent" ("userId")`,
  `create index "member_organizationId_idx" on "member" ("organizationId")`,
  `create index "member_userId_idx" on "member" ("userId")`,
  `create index "invitation_organizationId_idx" on "invitation" ("organizationId")`,
  `create index "invitation_email_idx" on "invitation" ("email")`,
  `create unique index "oauthClientResource_clientId_resourceId_uidx" on "oauthClientResource" ("clientId", "resourceId")`,
];

/**
 * Applies the Better Auth schema to this test file's own isolated local D1.
 * Safe to call more than once (and from more than one helper call in the
 * same file): applyD1Migrations tracks applied migration names in its own
 * `d1_migrations` table and skips a name it has already applied.
 */
export async function applyAuthSchema(env: Env): Promise<void> {
  await applyD1Migrations(env.DB, [
    { name: "0001_better_auth_schema", queries: BETTER_AUTH_SCHEMA_QUERIES },
  ]);
}

function cookieHeaderFromSetCookies(setCookies: string[]): string {
  return setCookies.map((setCookie) => setCookie.split(";")[0]!.trim()).join("; ");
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

export async function workerFetch(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(`http://local.test${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export interface AuthenticatedSession {
  /** A genuine OAuth access token, issued by the real token endpoint. */
  accessToken: string;
  /** The id of the user created (via the real signUpEmail API) for this session. */
  userId: string;
  /** The id of the temporary OAuth client provisioned for this session. */
  clientId: string;
}

export interface GetAuthenticatedSessionOptions {
  /** Space-separated OAuth scopes to request. Defaults to "openid profile". */
  scope?: string;
}

/**
 * Runs the full, real local OAuth flow and returns a genuine access token:
 *
 *  1. Applies the Better Auth schema to this test file's local D1 (safe to
 *     repeat).
 *  2. Signs up a unique test user via a separate, test-only Better Auth
 *     instance with emailAndPassword.enabled: true (production's own
 *     createAuth() in src/auth.ts is never touched or reconfigured), and
 *     shares its `secret` with the production instance so the signed
 *     session cookie production will later check validates correctly. This
 *     instance also composes the real organization plugin and wires in the
 *     exact same exported `ensurePersonalOrganization` hook production's
 *     own createAuth() uses — so the signed-up user gets a real personal
 *     organization and admin membership in D1, the same way a real sign-up
 *     would, not a reimplementation or a mock of that behavior.
 *  3. Provisions a temporary public OAuth client (PKCE required, no
 *     secret), and links it to the MCP resource, directly against the real
 *     installed schema in local D1.
 *  4. Sends a real GET /authorize with the real session cookie, PKCE
 *     challenge and the resource parameter, and reads the real
 *     authorization code out of the redirect.
 *  5. Exchanges that code for a token at the real /oauth2/token endpoint.
 *
 * Every request goes through the actual Worker's fetch handler
 * (src/index.ts) and the real auth.handler / oauth-provider code — nothing
 * here is mocked, decoded-only, or bypassed.
 */
export async function getAuthenticatedSession(
  env: Env,
  options: GetAuthenticatedSessionOptions = {},
): Promise<AuthenticatedSession> {
  const scope = options.scope ?? "openid profile";

  await applyAuthSchema(env);

  const productionAuth = createAuth(env);
  const productionContext = await productionAuth.$context;
  const sessionCookieName = productionContext.authCookies.sessionToken.name;
  const mcpResourceUrl = getMcpResourceUrl(env);

  // Test-only instance, differing from production only by
  // emailAndPassword.enabled: true, sharing production's real secret so the
  // cookie it signs validates when the production instance checks it. The
  // organization plugin and databaseHooks wiring mirror createAuth()
  // exactly (same creatorRole, same exported hook function), via a mutable
  // box so the hook can call back into this very instance — the same
  // pattern src/auth.ts itself uses, for the same reason (TypeScript can't
  // resolve betterAuth()'s generic return type before the options object
  // assigning it has finished being inferred).
  const testOnlyAuthBox: { current?: Parameters<typeof ensurePersonalOrganization>[0] } = {};
  const testOnlyAuth = betterAuth({
    database: env.DB,
    secret: productionContext.secret,
    baseURL: "http://localhost:8787",
    emailAndPassword: { enabled: true },
    databaseHooks: {
      user: {
        create: {
          after: (user) => ensurePersonalOrganization(testOnlyAuthBox.current!, user),
        },
      },
    },
    plugins: [organization({ creatorRole: "admin" })],
  });
  testOnlyAuthBox.current = testOnlyAuth;

  const uniqueSuffix = crypto.randomUUID();
  const testEmail = `test-helper-${uniqueSuffix}@example.com`;
  const testPassword = "CorrectHorseBatteryStaple1!";

  const { headers: signUpHeaders, response: signUpResponse } = await testOnlyAuth.api.signUpEmail({
    body: { name: "Test Helper User", email: testEmail, password: testPassword },
    returnHeaders: true,
  });
  if (!signUpResponse.user) {
    throw new Error("getAuthenticatedSession: signUpEmail did not return a user.");
  }
  const userId = signUpResponse.user.id;

  const setCookies = signUpHeaders.getSetCookie();
  const sessionCookie = setCookies.find((c) => c.startsWith(`${sessionCookieName}=`));
  if (!sessionCookie) {
    throw new Error(
      `getAuthenticatedSession: signUpEmail's response did not include a "${sessionCookieName}" cookie.`,
    );
  }
  const cookieHeader = cookieHeaderFromSetCookies([sessionCookie]);

  const testClientId = `test-helper-client-${uniqueSuffix}`;
  const redirectUri = "http://localhost:3000/callback";
  await env.DB.prepare(
    `insert into "oauthClient" (id, clientId, redirectUris, skipConsent, disabled, name, grantTypes, responseTypes, tokenEndpointAuthMethod, applicationType, requirePKCE, createdAt, updatedAt) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      testClientId,
      JSON.stringify([redirectUri]),
      1, // skipConsent — this helper isolates auth, not the consent screen
      0,
      "Test Helper OAuth Client",
      JSON.stringify(["authorization_code"]),
      JSON.stringify(["code"]),
      "none",
      "native",
      1,
      new Date().toISOString(),
      new Date().toISOString(),
    )
    .run();

  // The "oauthResource" row for mcpResourceUrl needs no insert here: it is
  // seeded automatically from mcp()'s own `resource` option the first time
  // the oauth-provider plugin runs against this D1 (confirmed empirically
  // while building this helper — inserting it again fails with a UNIQUE
  // constraint violation because it already exists). Only the per-client
  // link is specific to this client and must be provisioned directly.
  await env.DB.prepare(
    `insert into "oauthClientResource" (id, clientId, resourceId, createdAt) values (?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), testClientId, mcpResourceUrl, new Date().toISOString())
    .run();

  const { codeVerifier, codeChallenge } = await generatePkce();

  const authorizeParams = new URLSearchParams({
    response_type: "code",
    client_id: testClientId,
    redirect_uri: redirectUri,
    scope,
    state: "authenticated-test-helper",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    resource: mcpResourceUrl,
  });

  const authorizeResponse = await workerFetch(env, `/api/auth/oauth2/authorize?${authorizeParams.toString()}`, {
    headers: { Cookie: cookieHeader },
    redirect: "manual",
  });
  if (authorizeResponse.status !== 302) {
    const body = await authorizeResponse.text();
    throw new Error(`getAuthenticatedSession: /authorize did not redirect (status ${authorizeResponse.status}): ${body}`);
  }
  const location = authorizeResponse.headers.get("location");
  const authorizationCode = location ? new URL(location).searchParams.get("code") : null;
  if (!authorizationCode) {
    throw new Error(`getAuthenticatedSession: no authorization code in /authorize redirect (location: ${location}).`);
  }

  const tokenRequestBody = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: testClientId,
    code: authorizationCode,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    resource: mcpResourceUrl,
  });

  const tokenResponse = await workerFetch(env, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenRequestBody.toString(),
  });
  const tokenBodyText = await tokenResponse.text();
  if (tokenResponse.status !== 200) {
    throw new Error(`getAuthenticatedSession: token exchange failed (status ${tokenResponse.status}): ${tokenBodyText}`);
  }
  const tokenJson = JSON.parse(tokenBodyText) as { access_token?: string };
  if (typeof tokenJson.access_token !== "string") {
    throw new Error(`getAuthenticatedSession: token response had no access_token: ${tokenBodyText}`);
  }

  return { accessToken: tokenJson.access_token, userId, clientId: testClientId };
}

export interface BrowserSession {
  /** The id of the user created (via the real signUpEmail API) for this session. */
  userId: string;
  /** A real `Cookie:` header value carrying this user's signed session cookie. */
  cookieHeader: string;
}

/**
 * Like getAuthenticatedSession, but stops after sign-up — no OAuth dance, no
 * bearer token — and returns a real browser session cookie instead. For
 * exercising src/index.ts's cookie-authenticated, non-MCP routes directly
 * (today, only /switch-company), the same way a signed-in human's browser
 * would reach them, never a bearer token. Shares getAuthenticatedSession's
 * same test-only auth instance shape (separate instance, production's real
 * secret, the real ensurePersonalOrganization hook) for the same reasons
 * documented on that function.
 */
export async function getAuthenticatedBrowserSession(env: Env): Promise<BrowserSession> {
  await applyAuthSchema(env);

  const productionContext = await createAuth(env).$context;
  const sessionCookieName = productionContext.authCookies.sessionToken.name;

  const testOnlyAuthBox: { current?: Parameters<typeof ensurePersonalOrganization>[0] } = {};
  const testOnlyAuth = betterAuth({
    database: env.DB,
    secret: productionContext.secret,
    baseURL: "http://localhost:8787",
    emailAndPassword: { enabled: true },
    databaseHooks: {
      user: {
        create: {
          after: (user) => ensurePersonalOrganization(testOnlyAuthBox.current!, user),
        },
      },
    },
    plugins: [organization({ creatorRole: "admin" })],
  });
  testOnlyAuthBox.current = testOnlyAuth;

  const uniqueSuffix = crypto.randomUUID();
  const { headers: signUpHeaders, response: signUpResponse } = await testOnlyAuth.api.signUpEmail({
    body: {
      name: "Test Browser User",
      email: `test-browser-${uniqueSuffix}@example.com`,
      password: "CorrectHorseBatteryStaple1!",
    },
    returnHeaders: true,
  });
  if (!signUpResponse.user) {
    throw new Error("getAuthenticatedBrowserSession: signUpEmail did not return a user.");
  }

  const setCookies = signUpHeaders.getSetCookie();
  const sessionCookie = setCookies.find((c) => c.startsWith(`${sessionCookieName}=`));
  if (!sessionCookie) {
    throw new Error(
      `getAuthenticatedBrowserSession: signUpEmail's response did not include a "${sessionCookieName}" cookie.`,
    );
  }

  return { userId: signUpResponse.user.id, cookieHeader: cookieHeaderFromSetCookies([sessionCookie]) };
}

export interface ConnectedAuthenticatedClientOptions extends GetAuthenticatedSessionOptions {
  /** Name reported to the MCP server for this client. */
  clientName?: string;
}

export interface ConnectClientForSessionOptions {
  /** Name reported to the MCP server for this client. */
  clientName?: string;
}

/**
 * Connects an MCP `Client` for an *already-obtained* AuthenticatedSession —
 * it signs up no one and requests no token of its own; it only carries the
 * given `session.accessToken` through the real requireMcpAuth gate. This is
 * what lets a test learn its session's `userId` (and, via resolveTenantContext
 * in src/tenant.ts, its `orgId`) before ever connecting, so it can scope a
 * raw KV fixture to match the exact identity the MCP calls below will carry.
 * The MCP calls are routed in-process into the real worker.fetch, exactly
 * as tests/greet.concurrency.test.ts already does.
 */
export async function connectClientForSession(
  env: Env,
  session: AuthenticatedSession,
  options: ConnectClientForSessionOptions = {},
): Promise<Client> {
  const inProcessFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  };

  const client = new Client({ name: options.clientName ?? "authenticated-test-helper-client", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), {
    fetch: inProcessFetch,
    authProvider: { token: async () => session.accessToken },
  });
  await client.connect(transport);
  return client;
}

/**
 * Convenience wrapper matching the `connectedClient()` helper each existing
 * test file already defines for its unauthenticated case: returns an
 * already-connected MCP `Client`, but carrying a genuine bearer token
 * through the real requireMcpAuth gate instead of no token at all.
 *
 * Unchanged behavior from before this file's session/connect split: still
 * signs up exactly one new user via getAuthenticatedSession, then connects
 * a client for that same session.
 */
export async function connectedAuthenticatedClient(
  env: Env,
  options: ConnectedAuthenticatedClientOptions = {},
): Promise<Client> {
  const session = await getAuthenticatedSession(env, options);
  return connectClientForSession(env, session, { clientName: options.clientName });
}
