import type { Member } from "better-auth/plugins";
import { createAuth } from "./auth";

export interface Membership {
  orgId: string;
  role: string;
}

// Resolves the organization and role a user currently belongs to, read
// fresh from D1 on every call — through Better Auth's own generic adapter
// (ctx.adapter.findMany against the "member" model, the same table and
// column names src/auth.ts's ensurePersonalOrganization already reads: id,
// organizationId, userId, role, createdAt — confirmed in
// migrations/0001_better_auth_schema.sql and in better-auth's own exported
// `Member` type, better-auth/dist/plugins/organization/schema.d.mts).
//
// Never cached, and never taken from a JWT claim: this project's
// multi-tenancy rule (AGENTS.md) is that membership and role are re-checked
// against the database on every request, so a removal or demotion takes
// effect on the very next call — a token can stay valid for up to an hour
// after either happens, so trusting a claim baked into it would let a
// removed or demoted user keep acting with stale authority until it
// expires.
//
// This step's model (src/auth.ts's ensurePersonalOrganization) gives every
// user exactly one personal organization, created on sign-up, with no
// switch-company tool and no way to join a second one yet. A user with zero
// memberships (not yet provisioned, or removed) or more than one (a state
// nothing in this app's current design should ever produce) both fail
// closed here — this resolver returns null rather than guessing which
// membership applies, or treating "no usable membership" as access.
export async function resolveMembership(env: Env, userId: string): Promise<Membership | null> {
  const context = await createAuth(env).$context;
  const memberships = await context.adapter.findMany<Member>({
    model: "member",
    where: [{ field: "userId", value: userId }],
  });

  if (memberships.length === 0) {
    return null;
  }

  if (memberships.length > 1) {
    // Not silent: this is an anomalous state worth seeing in logs, even
    // though the safe response is the same as having no membership at all.
    console.error(
      `resolveMembership: user ${userId} has ${memberships.length} organization memberships; ` +
        "this app's model assumes exactly one, so failing closed instead of guessing.",
    );
    return null;
  }

  const membership = memberships[0]!;
  return { orgId: membership.organizationId, role: membership.role };
}
