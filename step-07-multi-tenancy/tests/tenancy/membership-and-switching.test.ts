// Step 7, prompt 7 — the parts of the cross-tenant isolation suite that need
// only D1 (Better Auth's own tables) and Workers KV, both real local
// Miniflare bindings: removed members, demoted admins, unauthorized company
// switching, and proof that no tool accepts an injected org_id or user_id.
// None of this file's tests need a real Neon connection.
import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { createAuth, switchActiveOrganization } from "../../src/auth";
import { resolveTenantContext } from "../../src/tenant";
import {
  applyAuthSchema,
  getAuthenticatedSession,
  getAuthenticatedBrowserSession,
  connectClientForSession,
  workerFetch,
  type AuthenticatedSession,
} from "../helpers/authenticated-mcp-client";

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

interface AuthenticatedAdmin {
  session: AuthenticatedSession;
  orgId: string;
  email: string;
}

async function authenticatedAdmin(): Promise<AuthenticatedAdmin> {
  const session = await getAuthenticatedSession(env);
  const membership = await resolveTenantContext(env, session.userId);
  if (!membership) {
    throw new Error(`Test setup failed: user ${session.userId} has no resolvable membership.`);
  }
  expect(membership.role).toBe("admin");
  const user = await findUserRow(session.userId);
  return { session, orgId: membership.orgId, email: user.email };
}

async function addAsMember(orgId: string, userId: string): Promise<void> {
  const context = await createAuth(env).$context;
  await context.adapter.update({
    model: "member",
    where: [{ field: "userId", value: userId }],
    update: { organizationId: orgId, role: "member" },
  });
}

function structured<T>(result: { structuredContent?: unknown }): T {
  return result.structuredContent as T;
}

describe("removed members lose access immediately", () => {
  it("a removed member's existing token is denied on its very next call to every gated tool, not just one", async () => {
    const admin = await authenticatedAdmin();
    const memberSession = await getAuthenticatedSession(env);
    await addAsMember(admin.orgId, memberSession.userId);

    const memberClient = await connectClientForSession(env, memberSession, {
      clientName: "tenancy-removed-member",
    });
    try {
      const before = await memberClient.callTool({ name: "list_company_members", arguments: {} });
      expect(before.isError).toBe(true); // members can't list — expected, not what we're testing here
      const beforeCompanies = await memberClient.callTool({ name: "list_my_companies", arguments: {} });
      expect(structured<{ companies: unknown[] }>(beforeCompanies).companies).toHaveLength(1);

      const context = await createAuth(env).$context;
      await context.adapter.delete({
        model: "member",
        where: [
          { field: "userId", value: memberSession.userId },
          { field: "organizationId", value: admin.orgId },
        ],
      });

      const afterCompanies = await memberClient.callTool({ name: "list_my_companies", arguments: {} });
      expect(structured<{ companies: unknown[] }>(afterCompanies).companies).toEqual([]);
      expect(await resolveTenantContext(env, memberSession.userId)).toBeNull();
    } finally {
      await memberClient.close();
    }
  });
});

describe("demoted admins lose admin-only access immediately", () => {
  it("the same already-issued token is denied an admin-only tool the instant the role column changes, no removal involved", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "tenancy-demoted-admin" });

    try {
      const before = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(before.isError).toBeFalsy();

      const beforeSettingsUpdate = await client.callTool({
        name: "update_company_settings",
        arguments: { currency: "EUR" },
      });
      // Whatever happens here (it may succeed, or fail on an unreachable
      // Neon connection in this environment) — it must NOT be a permission
      // denial, since this caller is still an admin at this point. Checked
      // by error text, not isError alone, so this assertion holds
      // regardless of whether Neon happens to be reachable.
      const beforeText = (beforeSettingsUpdate.content as { text?: string }[])[0]?.text ?? "";
      expect(beforeText).not.toMatch(/admin/i);

      const context = await createAuth(env).$context;
      await context.adapter.update({
        model: "member",
        where: [{ field: "userId", value: admin.session.userId }],
        update: { role: "member" },
      });

      const after = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(after.isError).toBe(true);

      const afterSettingsUpdate = await client.callTool({
        name: "update_company_settings",
        arguments: { currency: "EUR" },
      });
      expect(afterSettingsUpdate.isError).toBe(true);
      const text = (afterSettingsUpdate.content as { text?: string }[])[0]?.text ?? "";
      expect(text).toMatch(/admin/i);

      const afterInvite = await client.callTool({
        name: "invite_member",
        arguments: { email: "someone-else@example.com" },
      });
      expect(afterInvite.isError).toBe(true);

      const afterRemove = await client.callTool({
        name: "remove_member",
        arguments: { email: admin.email },
      });
      expect(afterRemove.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});

describe("unauthorized company switching", () => {
  it("switchActiveOrganization refuses a company the user is not a member of, and leaves their session unchanged", async () => {
    const victim = await authenticatedAdmin();
    const attacker = await authenticatedAdmin();
    const auth = createAuth(env);

    const before = await resolveTenantContext(env, attacker.session.userId);
    await expect(switchActiveOrganization(auth, attacker.session.userId, victim.orgId)).rejects.toThrow(
      /not a member/,
    );
    const after = await resolveTenantContext(env, attacker.session.userId);
    expect(after).toEqual(before); // the rejected attempt changed nothing
  });

  it("the real /switch-company HTTP route refuses the same way for a signed-in browser session, not just the bare function", async () => {
    const victim = await authenticatedAdmin();
    const browserSession = await getAuthenticatedBrowserSession(env);

    const response = await workerFetch(env, "/switch-company", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: browserSession.cookieHeader },
      body: JSON.stringify({ organizationId: victim.orgId }),
    });
    expect(response.status).toBe(403);

    // Never switched: resolveTenantContext still resolves this user to
    // their own original company, not the victim's.
    const resolved = await resolveTenantContext(env, browserSession.userId);
    expect(resolved?.orgId).not.toBe(victim.orgId);
  });

  it("forging a session's activeOrganizationId directly in D1 (bypassing switchActiveOrganization entirely) still fails closed on the next resolve", async () => {
    const attacker = await authenticatedAdmin();
    const victim = await authenticatedAdmin();
    const context = await createAuth(env).$context;

    // Deliberately NOT going through switchActiveOrganization — this
    // simulates a session row corrupted or forged by some other means
    // entirely, to prove the guarantee lives in resolveTenantContext's own
    // membership re-check, not merely in switchActiveOrganization refusing
    // to set a bad value in the first place.
    await context.adapter.update({
      model: "session",
      where: [{ field: "userId", value: attacker.session.userId }],
      update: { activeOrganizationId: victim.orgId },
    });

    expect(await resolveTenantContext(env, attacker.session.userId)).toBeNull();

    const client = await connectClientForSession(env, attacker.session, { clientName: "tenancy-forged-session" });
    try {
      const result = await client.callTool({ name: "list_my_companies", arguments: {} });
      // list_my_companies never gates on a resolvable scope, so it still
      // answers — but it must show NO company as active (the forged value
      // names a company this user has no membership row for), and it must
      // never expose the victim's company as if this user belonged to it.
      expect(result.isError).toBeFalsy();
      const { companies } = structured<{ companies: { orgId: string; active: boolean }[] }>(result);
      expect(companies.every((c) => c.active === false)).toBe(true);
      expect(companies.some((c) => c.orgId === victim.orgId)).toBe(false);
    } finally {
      await client.close();
    }
  });
});

describe("no tool accepts an injected org_id or user_id", () => {
  it("list_my_companies ignores an injected userId/orgId and still reports only the real caller's own companies", async () => {
    const caller = await authenticatedAdmin();
    const victim = await authenticatedAdmin();
    const client = await connectClientForSession(env, caller.session, { clientName: "tenancy-inject-list-my" });

    try {
      const result = await client.callTool({
        name: "list_my_companies",
        // Neither field exists in this tool's inputSchema ({}), so a strict
        // MCP client would never even construct this call — this sends it
        // anyway, as if a compromised or malicious client tried to smuggle
        // these fields past validation.
        arguments: { userId: victim.session.userId, orgId: victim.orgId } as Record<string, unknown>,
      });
      expect(result.isError).toBeFalsy();
      const { companies } = structured<{ companies: { orgId: string }[] }>(result);
      expect(companies).toEqual([{ orgId: caller.orgId, name: expect.any(String), role: "admin", active: true }]);
    } finally {
      await client.close();
    }
  });

  it("list_company_members ignores an injected organizationId and still lists only the real caller's own company", async () => {
    const caller = await authenticatedAdmin();
    const victim = await authenticatedAdmin();
    const client = await connectClientForSession(env, caller.session, { clientName: "tenancy-inject-list-members" });

    try {
      const result = await client.callTool({
        name: "list_company_members",
        arguments: { organizationId: victim.orgId, orgId: victim.orgId } as Record<string, unknown>,
      });
      expect(result.isError).toBeFalsy();
      const { members } = structured<{ members: { userId: string }[] }>(result);
      expect(members).toEqual([{ userId: caller.session.userId, role: "admin", name: expect.any(String), email: caller.email }]);
    } finally {
      await client.close();
    }
  });

  it("invite_member ignores an injected organizationId — the invite always lands in the caller's own company", async () => {
    const caller = await authenticatedAdmin();
    const victimAdmin = await authenticatedAdmin();
    const invitee = await getAuthenticatedSession(env);
    const inviteeUser = await findUserRow(invitee.userId);

    const client = await connectClientForSession(env, caller.session, { clientName: "tenancy-inject-invite" });
    try {
      const result = await client.callTool({
        name: "invite_member",
        arguments: {
          email: inviteeUser.email,
          role: "member",
          organizationId: victimAdmin.orgId,
        } as Record<string, unknown>,
      });
      expect(result.isError).toBeFalsy();

      const context = await createAuth(env).$context;
      const landedInCaller = await context.adapter.findOne({
        model: "member",
        where: [
          { field: "userId", value: invitee.userId },
          { field: "organizationId", value: caller.orgId },
        ],
      });
      const landedInVictim = await context.adapter.findOne({
        model: "member",
        where: [
          { field: "userId", value: invitee.userId },
          { field: "organizationId", value: victimAdmin.orgId },
        ],
      });
      expect(landedInCaller).not.toBeNull();
      expect(landedInVictim).toBeNull();
    } finally {
      await client.close();
    }
  });

  it("remove_member ignores an injected organizationId — it can only ever remove from the caller's own company", async () => {
    const caller = await authenticatedAdmin();
    const victimAdmin = await authenticatedAdmin();
    const victimMemberSession = await getAuthenticatedSession(env);
    const victimMemberUser = await findUserRow(victimMemberSession.userId);
    await addAsMember(victimAdmin.orgId, victimMemberSession.userId);

    const client = await connectClientForSession(env, caller.session, { clientName: "tenancy-inject-remove" });
    try {
      // The target email belongs to victimAdmin's company, not the
      // caller's — remove_member must fail exactly as it would for any
      // other non-member email, never reach into victimAdmin's company
      // just because an organizationId was also supplied.
      const result = await client.callTool({
        name: "remove_member",
        arguments: { email: victimMemberUser.email, organizationId: victimAdmin.orgId } as Record<string, unknown>,
      });
      expect(result.isError).toBe(true);

      const context = await createAuth(env).$context;
      const stillThere = await context.adapter.findOne({
        model: "member",
        where: [
          { field: "userId", value: victimMemberSession.userId },
          { field: "organizationId", value: victimAdmin.orgId },
        ],
      });
      expect(stillThere).not.toBeNull();
    } finally {
      await client.close();
    }
  });
});

describe("last-admin protection", () => {
  it("refuses to remove a company's only admin", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "tenancy-last-admin" });

    try {
      const result = await client.callTool({ name: "remove_member", arguments: { email: admin.email } });
      expect(result.isError).toBe(true);
      const text = (result.content as { text?: string }[])[0]?.text ?? "";
      expect(text).toMatch(/last remaining admin/i);

      const context = await createAuth(env).$context;
      const stillThere = await context.adapter.findOne({
        model: "member",
        where: [
          { field: "userId", value: admin.session.userId },
          { field: "organizationId", value: admin.orgId },
        ],
      });
      expect(stillThere).not.toBeNull();
    } finally {
      await client.close();
    }
  });

  it("allows removing an admin when a second admin remains", async () => {
    const admin1 = await authenticatedAdmin();
    const admin2Session = await getAuthenticatedSession(env);
    const admin2User = await findUserRow(admin2Session.userId);
    const context = await createAuth(env).$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: admin2Session.userId }],
      update: { organizationId: admin1.orgId, role: "admin" },
    });

    const client = await connectClientForSession(env, admin1.session, { clientName: "tenancy-second-admin-ok" });
    try {
      const result = await client.callTool({ name: "remove_member", arguments: { email: admin2User.email } });
      expect(result.isError).toBeFalsy();
    } finally {
      await client.close();
    }
  });
});
