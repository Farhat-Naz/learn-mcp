import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { applyAuthSchema } from "./helpers/authenticated-mcp-client";
import { ensurePersonalOrganization } from "../src/auth";
import { resolveMembership } from "../src/tenant";

// resolveMembership reads straight from D1 through Better Auth's own
// adapter — no mocking of its database calls anywhere in this file. Every
// setup step below (creating users, deleting/updating/creating rows to
// simulate removal, demotion, or an anomalous second membership) uses that
// same real adapter or a real sign-up, never a stub.

beforeAll(async () => {
  await applyAuthSchema(env);
});

// Same pattern as tests/personal-organization-hook.test.ts: production's
// createAuth() never enables email/password sign-up, so a separate
// sign-up-enabled instance is used to create real users. This one wires in
// the real exported ensurePersonalOrganization hook, so users it creates
// get a real personal organization + admin membership, exactly as
// production's own hook would give them.
function createSignUpEnabledAuthWithPersonalOrgHook() {
  const authBox: { current?: ReturnType<typeof betterAuth> } = {};
  const auth = betterAuth({
    database: env.DB,
    secret: "tenant-resolver-test-secret",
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

// A second sign-up-enabled instance with no organization hook at all, for
// creating a user who deliberately has zero memberships.
function createSignUpEnabledAuthWithoutOrgHook() {
  return betterAuth({
    database: env.DB,
    secret: "tenant-resolver-test-secret-no-hook",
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

describe("resolveMembership", () => {
  it("resolves the correct orgId and role for a user with exactly one membership", async () => {
    const auth = createSignUpEnabledAuthWithPersonalOrgHook();
    const userId = await signUp(auth, "Single Membership User");

    const context = await auth.$context;
    const membershipRow = await context.adapter.findOne<{ organizationId: string; role: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    expect(membershipRow).not.toBeNull();

    const resolved = await resolveMembership(env, userId);
    expect(resolved).toEqual({ orgId: membershipRow!.organizationId, role: membershipRow!.role });
    expect(resolved!.role).toBe("admin");
  });

  it("returns null for a user with no membership at all", async () => {
    const auth = createSignUpEnabledAuthWithoutOrgHook();
    const userId = await signUp(auth, "No Membership User");

    const resolved = await resolveMembership(env, userId);
    expect(resolved).toBeNull();
  });

  it("reflects membership removal immediately on the next call", async () => {
    const auth = createSignUpEnabledAuthWithPersonalOrgHook();
    const userId = await signUp(auth, "Removed Membership User");

    expect(await resolveMembership(env, userId)).not.toBeNull();

    const context = await auth.$context;
    await context.adapter.delete({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });

    expect(await resolveMembership(env, userId)).toBeNull();
  });

  it("reflects a role demotion immediately on the next call", async () => {
    const auth = createSignUpEnabledAuthWithPersonalOrgHook();
    const userId = await signUp(auth, "Demoted User");

    const before = await resolveMembership(env, userId);
    expect(before!.role).toBe("admin");

    const context = await auth.$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: userId }],
      update: { role: "member" },
    });

    const after = await resolveMembership(env, userId);
    expect(after!.role).toBe("member");
    expect(after!.orgId).toBe(before!.orgId);
  });

  it("fails closed (returns null) when a user has more than one membership", async () => {
    const auth = createSignUpEnabledAuthWithPersonalOrgHook();
    const userId = await signUp(auth, "Ambiguous Membership User");

    expect(await resolveMembership(env, userId)).not.toBeNull();

    // Simulate an anomalous second membership — something this app's own
    // flows never produce (ensurePersonalOrganization's idempotency guard
    // prevents it), but the resolver must not silently pick one if it ever
    // happens some other way.
    const context = await auth.$context;
    const secondOrg = await context.adapter.create<{ organizationId?: never }, { id: string }>({
      model: "organization",
      data: {
        name: "Second Organization",
        slug: `second-org-${crypto.randomUUID()}`,
        createdAt: new Date(),
      },
    });
    await context.adapter.create({
      model: "member",
      data: {
        organizationId: secondOrg.id,
        userId,
        role: "admin",
        createdAt: new Date(),
      },
    });

    expect(await resolveMembership(env, userId)).toBeNull();
  });
});
