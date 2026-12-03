import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import {
  applyAuthSchema,
  getAuthenticatedSession,
  connectClientForSession,
} from "./helpers/authenticated-mcp-client";
import { ensurePersonalOrganization, setActiveOrganizationForSoleMembership } from "../src/auth";
import { resolveTenantContext, tenantKey, tenantObjectName } from "../src/tenant";

// resolveTenantContext reads straight from D1 through Better Auth's own
// adapter — no mocking of its database calls anywhere in this file. Every
// setup step below (signing up users, deleting/updating/creating rows to
// simulate removal, demotion, or an anomalous second membership) uses that
// same real adapter or a real sign-up, never a stub.

beforeAll(async () => {
  await applyAuthSchema(env);
});

// Wires in BOTH production hooks (the personal-organization-on-sign-up hook
// from step 4, and this step's own session.create.before hook), so signing
// up through this instance exercises the exact path a real user takes:
// personal org created, then a session created with activeOrganizationId
// already set by the hook — never by this test calling setActive itself.
//
// autoSignIn: false, exactly matching production's own createAuth() — and
// for the same reason. With it left at its default (true), signUpEmail
// itself would create the user's very first session as part of the same
// request, before user.create.after's queued hook has created the
// personal organization at all, so session.create.before would find zero
// memberships and set nothing. Confirmed live: this exact test failed with
// activeOrganizationId null until this flag was added. autoSignIn: false
// is what makes production's actual sign-up-then-sign-in flow safe from
// this race, and this test must reproduce that flow, not shortcut it.
function createSignUpEnabledAuthWithBothHooks() {
  const authBox: { current?: ReturnType<typeof betterAuth> } = {};
  const auth = betterAuth({
    database: env.DB,
    secret: "tenant-context-test-secret",
    baseURL: "http://localhost:8787",
    emailAndPassword: { enabled: true, autoSignIn: false },
    databaseHooks: {
      user: {
        create: {
          after: (user) => ensurePersonalOrganization(authBox.current!, user),
        },
      },
      session: {
        create: {
          before: (session) => setActiveOrganizationForSoleMembership(authBox.current!, session),
        },
      },
    },
    plugins: [organization({ creatorRole: "admin" })],
  });
  authBox.current = auth;
  return auth;
}

// Deliberately only the personal-organization hook — no session hook at
// all — so a session created through this instance never gets
// activeOrganizationId set, exercising resolveTenantContext's legacy
// fallback path (a session created before this step's hook existed).
function createSignUpEnabledAuthWithOnlyOrgHook() {
  const authBox: { current?: ReturnType<typeof betterAuth> } = {};
  const auth = betterAuth({
    database: env.DB,
    secret: "tenant-context-test-secret-legacy",
    baseURL: "http://localhost:8787",
    emailAndPassword: { enabled: true },
    databaseHooks: {
      user: {
        create: {
          after: (user) => ensurePersonalOrganization(authBox.current!, user),
        },
      },
    },
    plugins: [organization({ creatorRole: "admin" })],
  });
  authBox.current = auth;
  return auth;
}

// No hooks at all — a user who deliberately has zero memberships.
function createSignUpEnabledAuthWithoutOrgHook() {
  return betterAuth({
    database: env.DB,
    secret: "tenant-context-test-secret-none",
    baseURL: "http://localhost:8787",
    emailAndPassword: { enabled: true },
  });
}

async function signUp(auth: ReturnType<typeof betterAuth>, name: string) {
  const result = await auth.api.signUpEmail({
    body: { name, email: `${name.replace(/\s+/g, "-").toLowerCase()}-${crypto.randomUUID()}@example.com`, password: "CorrectHorseBatteryStaple1!" },
  });
  return result.user!.id as string;
}

// For auth instances with autoSignIn: false (createSignUpEnabledAuthWithBothHooks):
// sign-up alone creates no session at all, so this follows it with an
// explicit sign-in — the same two-step flow production's own /signup page
// uses — which is also what actually creates the session
// session.create.before runs against.
async function signUpThenSignIn(auth: ReturnType<typeof betterAuth>, name: string) {
  const email = `${name.replace(/\s+/g, "-").toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const password = "CorrectHorseBatteryStaple1!";
  const signUpResult = await auth.api.signUpEmail({ body: { name, email, password } });
  await auth.api.signInEmail({ body: { email, password } });
  return signUpResult.user!.id as string;
}

describe("resolveTenantContext — primary path (session.activeOrganizationId set)", () => {
  it("resolves orgId/role/tier for a user with exactly one membership, auto-set by the session hook", async () => {
    const auth = createSignUpEnabledAuthWithBothHooks();
    const userId = await signUpThenSignIn(auth, "Single Membership User");

    const context = await auth.$context;
    const membershipRow = await context.adapter.findOne<{ organizationId: string; role: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    expect(membershipRow).not.toBeNull();

    // Confirm the hook actually set it — this test would be meaningless if
    // it silently fell back to the legacy path instead.
    const sessionRow = await context.adapter.findOne<{ activeOrganizationId: string | null }>({
      model: "session",
      where: [{ field: "userId", value: userId }],
    });
    expect(sessionRow!.activeOrganizationId).toBe(membershipRow!.organizationId);

    const resolved = await resolveTenantContext(env, userId);
    expect(resolved).toEqual({ orgId: membershipRow!.organizationId, userId, role: "admin", tier: "shared" });
  });

  it("returns null for a user with no membership at all", async () => {
    const auth = createSignUpEnabledAuthWithoutOrgHook();
    const userId = await signUp(auth, "No Membership User");

    expect(await resolveTenantContext(env, userId)).toBeNull();
  });

  it("reflects membership removal immediately on the next call (removed member loses access)", async () => {
    const auth = createSignUpEnabledAuthWithBothHooks();
    const userId = await signUpThenSignIn(auth, "Removed Membership User");

    expect(await resolveTenantContext(env, userId)).not.toBeNull();

    const context = await auth.$context;
    await context.adapter.delete({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });

    expect(await resolveTenantContext(env, userId)).toBeNull();
  });

  it("reflects a role demotion immediately on the next call (demoted admin loses admin rights)", async () => {
    const auth = createSignUpEnabledAuthWithBothHooks();
    const userId = await signUpThenSignIn(auth, "Demoted User");

    const before = await resolveTenantContext(env, userId);
    expect(before!.role).toBe("admin");

    const context = await auth.$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: userId }],
      update: { role: "member" },
    });

    const after = await resolveTenantContext(env, userId);
    expect(after!.role).toBe("member");
    expect(after!.orgId).toBe(before!.orgId);
  });

  it("fails closed when the session names a company the user is not (or no longer) a member of", async () => {
    const auth = createSignUpEnabledAuthWithBothHooks();
    const userId = await signUpThenSignIn(auth, "Stale Active Org User");
    const resolvedBefore = await resolveTenantContext(env, userId);
    expect(resolvedBefore).not.toBeNull();

    // Simulate exactly the scenario the hook can't produce on its own: the
    // session's activeOrganizationId points at a real organization the
    // user has no membership row for at all. The right answer is "no
    // access" — never silently falling back to some other membership the
    // user might happen to have.
    const context = await auth.$context;
    const otherOrg = await context.adapter.create<{ organizationId?: never }, { id: string }>({
      model: "organization",
      data: { name: "A Different Company", slug: `other-org-${crypto.randomUUID()}`, createdAt: new Date() },
    });
    await context.adapter.update({
      model: "session",
      where: [{ field: "userId", value: userId }],
      update: { activeOrganizationId: otherOrg.id },
    });

    expect(await resolveTenantContext(env, userId)).toBeNull();
  });
});

describe("resolveTenantContext — legacy fallback path (no activeOrganizationId recorded)", () => {
  it("resolves via the sole-membership fallback when no session has an active company set", async () => {
    const auth = createSignUpEnabledAuthWithOnlyOrgHook();
    const userId = await signUp(auth, "Legacy Session User");

    const context = await auth.$context;
    const sessionRow = await context.adapter.findOne<{ activeOrganizationId: string | null }>({
      model: "session",
      where: [{ field: "userId", value: userId }],
    });
    expect(sessionRow!.activeOrganizationId).toBeNull(); // confirms this really exercises the fallback

    const membershipRow = await context.adapter.findOne<{ organizationId: string; role: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    const resolved = await resolveTenantContext(env, userId);
    expect(resolved).toEqual({ orgId: membershipRow!.organizationId, userId, role: membershipRow!.role, tier: "shared" });
  });

  it("fails closed (returns null) when a user has more than one membership and no active company recorded", async () => {
    const auth = createSignUpEnabledAuthWithOnlyOrgHook();
    const userId = await signUp(auth, "Ambiguous Membership User");

    expect(await resolveTenantContext(env, userId)).not.toBeNull();

    // An anomalous second membership — something this app's own flows never
    // produce (ensurePersonalOrganization's idempotency guard prevents it),
    // but the resolver must not silently pick one if it ever happens.
    const context = await auth.$context;
    const secondOrg = await context.adapter.create<{ organizationId?: never }, { id: string }>({
      model: "organization",
      data: { name: "Second Organization", slug: `second-org-${crypto.randomUUID()}`, createdAt: new Date() },
    });
    await context.adapter.create({
      model: "member",
      data: { organizationId: secondOrg.id, userId, role: "admin", createdAt: new Date() },
    });

    expect(await resolveTenantContext(env, userId)).toBeNull();
  });
});

describe("tenantKey / tenantObjectName", () => {
  it("scopes every key to the org, and further parts after it", () => {
    const ctx = { orgId: "org_123", userId: "user_456", role: "admin", tier: "shared" as const };
    expect(tenantKey(ctx, "settings")).toBe("org:org_123:settings");
    expect(tenantKey(ctx, "user", ctx.userId, "note", "abc")).toBe("org:org_123:user:user_456:note:abc");
  });

  it("produces a Durable Object name scoped to both org and user", () => {
    const ctx = { orgId: "org_123", userId: "user_456", role: "member", tier: "shared" as const };
    expect(tenantObjectName(ctx)).toBe("org:org_123:user:user_456");
  });

  it("never produces the same key for two different organizations", () => {
    const ctxA = { orgId: "org_A", userId: "user_1", role: "admin", tier: "shared" as const };
    const ctxB = { orgId: "org_B", userId: "user_1", role: "admin", tier: "shared" as const };
    expect(tenantKey(ctxA, "settings")).not.toBe(tenantKey(ctxB, "settings"));
    expect(tenantObjectName(ctxA)).not.toBe(tenantObjectName(ctxB));
  });
});

describe("no tool accepts a company or user id as input", () => {
  it("ignores an injected org_id/userId argument — list_company_members still returns only the caller's own company", async () => {
    // Two real, independent companies, so an injected id that actually
    // matches a real other company is the meaningful version of this test
    // — not just a made-up string a schema would reject anyway.
    const sessionA = await getAuthenticatedSession(env);
    const sessionB = await getAuthenticatedSession(env);
    const clientA = await connectClientForSession(env, sessionA, { clientName: "injected-id-test-a" });

    try {
      const result = await clientA.callTool({
        name: "list_company_members",
        // list_company_members's own inputSchema is {} — these fields
        // don't exist in it at all. The point of this test is confirming
        // that doesn't matter: whether Zod strips them or the SDK rejects
        // them, there is no path by which supplying another real user's id
        // or another real company's id changes whose members come back.
        arguments: { org_id: sessionB.userId, orgId: sessionB.userId, userId: sessionB.userId } as unknown as Record<string, never>,
      });

      expect(result.isError).toBeFalsy();
      const members = (result.structuredContent as { members: { userId: string }[] }).members;
      // Company A has exactly one member (itself, from ensurePersonalOrganization) —
      // company B's user id must never appear here.
      expect(members.map((m) => m.userId)).toEqual([sessionA.userId]);
      expect(members.map((m) => m.userId)).not.toContain(sessionB.userId);
    } finally {
      await clientA.close();
    }
  });
});
