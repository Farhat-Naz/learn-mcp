import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { applyAuthSchema } from "./helpers/authenticated-mcp-client";
import { createAuth, ensurePersonalOrganization } from "../src/auth";

// /mcp requires auth, so this file's own isolated local D1 starts out
// unmigrated — same approach every other test file in this folder already
// uses for its own, separate local D1 instance.
beforeAll(async () => {
  await applyAuthSchema(env);
});

// Production's own createAuth() never enables email/password sign-up (by
// design — see src/auth.ts). To trigger the real databaseHooks.user.create.after
// hook via a real signUpEmail call, this test builds its own sign-up-enabled
// Better Auth instance, composing the exact same exported hook function
// (ensurePersonalOrganization) and the same organization({ creatorRole:
// "admin" }) config production uses — so what runs here is the real
// production hook logic, not a reimplementation or a mock of it.
function createSignUpEnabledTestAuth() {
  const authBox: { current?: ReturnType<typeof betterAuth> } = {};
  const auth = betterAuth({
    database: env.DB,
    secret: "personal-org-hook-test-secret",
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

interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
}

interface OrganizationRow {
  id: string;
  name: string;
  slug: string;
}

describe("personal organization created on sign-up", () => {
  it("builds without error alongside production's own createAuth() config", async () => {
    // Sanity check that the hook wiring in src/auth.ts itself compiles and
    // initializes cleanly — createAuth() never signs anyone up (email/password
    // stays disabled there), so this cannot and does not trigger the hook.
    const productionAuth = createAuth(env);
    await expect(productionAuth.$context).resolves.toBeDefined();
  });

  it("gives a newly signed-up user exactly one organization and an admin membership, and is safe to re-run for the same user", async () => {
    const auth = createSignUpEnabledTestAuth();
    const context = await auth.$context;

    const userName = "Org Hook Test User";
    const testEmail = `personal-org-${crypto.randomUUID()}@example.com`;
    const signUpResult = await auth.api.signUpEmail({
      body: { name: userName, email: testEmail, password: "CorrectHorseBatteryStaple1!" },
    });
    expect(signUpResult.user).toBeDefined();
    // Existing auth behavior (real session issuance) still works with the
    // hook in place.
    expect(typeof signUpResult.token).toBe("string");
    const userId = signUpResult.user!.id;

    // 1 & 2 & 3: an organization exists, with a valid unique id and name,
    // and the user has an admin membership in it.
    const memberships = await context.adapter.findMany<MemberRow>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    expect(memberships).toHaveLength(1);
    expect(memberships[0]!.role).toBe("admin");

    const organizationRow = await context.adapter.findOne<OrganizationRow>({
      model: "organization",
      where: [{ field: "id", value: memberships[0]!.organizationId }],
    });
    expect(organizationRow).not.toBeNull();
    expect(typeof organizationRow!.id).toBe("string");
    expect(organizationRow!.id.length).toBeGreaterThan(0);
    expect(organizationRow!.name).toBe(`${userName}'s company`);
    expect(organizationRow!.slug).toBe(userId);

    // 4: re-running the real hook function for the same, already-provisioned
    // user must not create a second organization or membership. This is the
    // actual production function (ensurePersonalOrganization), not a mock
    // and not a hand-written duplicate of its logic.
    await ensurePersonalOrganization(auth, { id: userId, name: userName });
    await ensurePersonalOrganization(auth, { id: userId, name: userName });

    const membershipsAfterRetries = await context.adapter.findMany<MemberRow>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    expect(membershipsAfterRetries).toHaveLength(1);
    expect(membershipsAfterRetries[0]!.id).toBe(memberships[0]!.id);

    const organizationsForSlug = await context.adapter.findMany<OrganizationRow>({
      model: "organization",
      where: [{ field: "slug", value: userId }],
    });
    expect(organizationsForSlug).toHaveLength(1);
  });

  it("gives two different users two separate organizations (no cross-user sharing)", async () => {
    const auth = createSignUpEnabledTestAuth();
    const context = await auth.$context;

    const signUpA = await auth.api.signUpEmail({
      body: {
        name: "First Org Hook User",
        email: `personal-org-a-${crypto.randomUUID()}@example.com`,
        password: "CorrectHorseBatteryStaple1!",
      },
    });
    const signUpB = await auth.api.signUpEmail({
      body: {
        name: "Second Org Hook User",
        email: `personal-org-b-${crypto.randomUUID()}@example.com`,
        password: "CorrectHorseBatteryStaple1!",
      },
    });

    const membershipA = await context.adapter.findOne<MemberRow>({
      model: "member",
      where: [{ field: "userId", value: signUpA.user!.id }],
    });
    const membershipB = await context.adapter.findOne<MemberRow>({
      model: "member",
      where: [{ field: "userId", value: signUpB.user!.id }],
    });

    expect(membershipA).not.toBeNull();
    expect(membershipB).not.toBeNull();
    expect(membershipA!.organizationId).not.toBe(membershipB!.organizationId);
    expect(membershipA!.role).toBe("admin");
    expect(membershipB!.role).toBe("admin");
  });
});
