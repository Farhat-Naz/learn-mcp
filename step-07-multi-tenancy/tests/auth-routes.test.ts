import { describe, it, expect, beforeAll } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext, applyD1Migrations } from "cloudflare:test";
import worker from "../src/index";

// @cloudflare/vitest-plugin gives this test file its OWN local D1 instance,
// entirely separate from the .wrangler/state one `wrangler d1 migrations
// apply --local` already applied the real migration to (confirmed by
// actually running this test first without this step: Better Auth refused
// with "Database schema mismatch", listing every table as missing).
//
// The sanctioned fix (readD1Migrations + globalSetup) needs a
// vitest.config.ts change, which this task's constraints rule out. This
// applies the exact same statements from migrations/0001_better_auth_schema.sql
// (plus 0002_rate_limit_schema.sql's one table, appended below once
// rateLimit.storage: "database" started requiring it) — copied here, not
// altering either file — to THIS test file's own local D1 only, via
// applyD1Migrations, scoped to this one file.
const BETTER_AUTH_SCHEMA_QUERIES = [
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
  // through it, including every request this file makes via auth.handler.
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

beforeAll(async () => {
  await applyD1Migrations(env.DB, [
    { name: "0001_better_auth_schema", queries: BETTER_AUTH_SCHEMA_QUERIES },
  ]);
});

// Calls the real Worker fetch handler directly — no MCP Client/transport
// layer, no bearer plugin, no OAuth client. This exercises the routing
// split in src/index.ts itself: everything except exactly "/mcp" falls
// through to auth.handler(request), unmocked.
async function fetchPath(path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(`http://local.test${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe("Better Auth route delegation (everything except /mcp)", () => {
  // The RFC 8414 doc comment on this endpoint's own type says it's "Provided
  // at /.well-known/oauth-authorization-server/[issuer-path]" — confirmed
  // empirically: the bare path 404s, but appending our basePath
  // ("/api/auth") after the well-known segment returns 200. Unlike
  // oauth-protected-resource below, this one is NOT at the bare root.
  it("serves /.well-known/oauth-authorization-server/api/auth (issuer-suffixed, not the bare root)", async () => {
    const bare = await fetchPath("/.well-known/oauth-authorization-server");
    expect(bare.status).toBe(404);

    const suffixed = await fetchPath("/.well-known/oauth-authorization-server/api/auth");
    expect(suffixed.status).toBe(200);
    const body = await suffixed.json();
    expect(body).toHaveProperty("issuer");
    expect(body).toHaveProperty("token_endpoint");
  });

  // Unlike the two endpoints above, this one IS at the bare root — it's
  // served directly by the mcp() plugin as the fixed RFC 9728 path
  // (PROTECTED_RESOURCE_METADATA_PATH in @better-auth/mcp's own source),
  // not through the oauth-provider's issuer-suffixed routing.
  it("serves /.well-known/oauth-protected-resource at the bare site root", async () => {
    const res = await fetchPath("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("resource");
  });

  // Confirmed empirically (not assumed): neither the bare path nor the
  // issuer-suffixed form (which worked for oauth-authorization-server
  // above) is served at all in this installed configuration. Our plugin
  // list (jwt, mcp, organization) apparently doesn't register an
  // OpenID Connect discovery document — only the plain OAuth 2.1
  // authorization-server metadata. This documents that gap rather than
  // asserting a 200 that doesn't actually exist here.
  it("does NOT serve /.well-known/openid-configuration in this configuration", async () => {
    const bare = await fetchPath("/.well-known/openid-configuration");
    const suffixed = await fetchPath("/.well-known/openid-configuration/api/auth");
    expect(bare.status).toBe(404);
    expect(suffixed.status).toBe(404);
  });

  it("reaches auth.handler for a real /api/auth endpoint (get-session)", async () => {
    const res = await fetchPath("/api/auth/get-session");
    expect(res.status).toBe(200);
  });

  it("does not invoke the MCP handler for an unsupported path", async () => {
    const res = await fetchPath("/this-path-does-not-exist");
    expect(res.status).not.toBe(200);
    const text = await res.text();
    // The MCP handler's responses are always a JSON-RPC envelope; Better
    // Auth's own 404 for an unmatched route is not.
    expect(text).not.toContain("jsonrpc");
  });
});
