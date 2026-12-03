import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { createAuth } from "../src/auth";
import { resolveTenantContext } from "../src/tenant";
import {
  applyAuthSchema,
  getAuthenticatedSession,
  connectClientForSession,
  type AuthenticatedSession,
} from "./helpers/authenticated-mcp-client";

// /mcp requires a real, signed-in OAuth session (Step 04). This test file's
// own isolated local D1 starts out unmigrated — same approach every other
// test file in this folder already uses for its own, separate local D1.
beforeAll(async () => {
  await applyAuthSchema(env);
});

interface UserRow {
  id: string;
  name: string;
  email: string;
}

async function findUserRow(userId: string): Promise<UserRow> {
  const context = await createAuth(env).$context;
  const user = await context.adapter.findOne<UserRow>({
    model: "user",
    where: [{ field: "id", value: userId }],
  });
  if (!user) throw new Error(`Test setup failed: no user row for ${userId}.`);
  return user;
}

// Signs up a real user (real sign-up, real personal organization via the
// real production hook, real OAuth token) and resolves its real membership
// — fails the test setup clearly if that membership can't be resolved,
// since every scenario below depends on it.
async function authenticatedAdmin(): Promise<{ session: AuthenticatedSession; orgId: string }> {
  const session = await getAuthenticatedSession(env);
  const membership = await resolveTenantContext(env, session.userId);
  if (!membership) {
    throw new Error(`Test setup failed: user ${session.userId} has no resolvable membership.`);
  }
  expect(membership.role).toBe("admin");
  return { session, orgId: membership.orgId };
}

function structuredMembers(result: { structuredContent?: unknown }) {
  return (result.structuredContent as {
    members: Array<{ userId: string; role: string; name: string; email: string }>;
    count: number;
  });
}

describe("list_company_members", () => {
  it("lets an admin list the members of their own company", async () => {
    const { session } = await authenticatedAdmin();
    const userRow = await findUserRow(session.userId);
    const client = await connectClientForSession(env, session, {
      clientName: "list-company-members-admin",
    });

    try {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });

      expect(result.isError).toBeFalsy();
      const { members, count } = structuredMembers(result);
      expect(count).toBe(1);
      expect(members).toEqual([
        { userId: session.userId, role: "admin", name: userRow.name, email: userRow.email },
      ]);
    } finally {
      await client.close();
    }
  });

  it("denies a member (non-admin) of the same company", async () => {
    const { orgId } = await authenticatedAdmin();

    // A second real signed-up user, whose own (separate, hook-created)
    // membership is then repointed — via the real adapter, not a mock —
    // into the admin's organization with role "member". This keeps them at
    // exactly one membership (what resolveTenantContext's legacy-fallback path assumes),
    // just now belonging to the admin's company instead of their own.
    const memberSession = await getAuthenticatedSession(env);
    const context = await createAuth(env).$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: memberSession.userId }],
      update: { organizationId: orgId, role: "member" },
    });
    const confirmedMembership = await resolveTenantContext(env, memberSession.userId);
    expect(confirmedMembership).toEqual({ orgId, userId: memberSession.userId, role: "member", tier: "shared" });

    const client = await connectClientForSession(env, memberSession, {
      clientName: "list-company-members-member",
    });

    try {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("denies a caller with no resolvable membership", async () => {
    const session = await getAuthenticatedSession(env);
    const context = await createAuth(env).$context;
    // Removes the membership the sign-up hook just created, leaving this
    // already-issued token's user with none — proving denial on missing
    // membership, not just on an unauthenticated request.
    await context.adapter.delete({
      model: "member",
      where: [{ field: "userId", value: session.userId }],
    });
    expect(await resolveTenantContext(env, session.userId)).toBeNull();

    const client = await connectClientForSession(env, session, {
      clientName: "list-company-members-no-membership",
    });

    try {
      const result = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("never returns another organization's members", async () => {
    const adminA = await authenticatedAdmin();
    const adminB = await authenticatedAdmin();
    expect(adminA.orgId).not.toBe(adminB.orgId);

    const clientA = await connectClientForSession(env, adminA.session, {
      clientName: "list-company-members-org-a",
    });
    const clientB = await connectClientForSession(env, adminB.session, {
      clientName: "list-company-members-org-b",
    });

    try {
      const resultA = await clientA.callTool({ name: "list_company_members", arguments: {} });
      const resultB = await clientB.callTool({ name: "list_company_members", arguments: {} });

      expect(resultA.isError).toBeFalsy();
      expect(resultB.isError).toBeFalsy();
      const membersA = structuredMembers(resultA).members;
      const membersB = structuredMembers(resultB).members;

      expect(membersA.some((m) => m.userId === adminB.session.userId)).toBe(false);
      expect(membersB.some((m) => m.userId === adminA.session.userId)).toBe(false);
      expect(membersA.every((m) => m.userId !== adminB.session.userId)).toBe(true);
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it("denies the same access token on the very next call after the admin is demoted in D1", async () => {
    const { session } = await authenticatedAdmin();
    const client = await connectClientForSession(env, session, {
      clientName: "list-company-members-demoted",
    });

    try {
      const before = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(before.isError).toBeFalsy();

      // Same membership row, same org, role only: this is a demotion, not a
      // removal — proving the role check itself is fresh per call, not just
      // the membership-existence check.
      const context = await createAuth(env).$context;
      await context.adapter.update({
        model: "member",
        where: [{ field: "userId", value: session.userId }],
        update: { role: "member" },
      });

      const after = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(after.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
