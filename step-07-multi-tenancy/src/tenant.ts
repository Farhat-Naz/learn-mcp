import type { Member } from "better-auth/plugins";
import type { ServerContext } from "@modelcontextprotocol/server";
import { createAuth } from "./auth";

// The caller's verified identity, current company, role in it, and that
// company's isolation tier — resolved fresh on every request, never cached,
// never taken from a tool argument or any other model-controllable input
// (book lesson 18.10: the company comes from the verified token, never from
// what the model sends). `tier` is hardcoded "shared" for every company
// until a later prompt in this step adds the real `tenants` table and a
// router that reads it — no tool may rely on it ever being anything else
// yet.
export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: "shared";
}

// Resolves { orgId, userId, role, tier } for one user, fresh from the
// database on every call. Two paths, in order:
//
// 1. The user's own most-recently-touched session row has an
//    activeOrganizationId (set automatically for today's one-company model
//    by setActiveOrganizationForSoleMembership in src/auth.ts, or set
//    explicitly by a future reconnect-to-switch-company flow this step
//    doesn't build yet). Membership and role are verified fresh against
//    *that exact* company — if the user isn't (or is no longer) a member of
//    it, this fails closed rather than falling back to guessing a different
//    company: a session that names a company the user has been removed
//    from is exactly the removal case, not an error to route around.
// 2. No session has an active company recorded at all (a session created
//    before the hook above existed, or — defensively — any other gap):
//    falls back to this resolver's original behavior, usable only when
//    exactly one membership exists.
//
// A live database read, not a JWT claim: TENANCY.md records why — in short,
// this keeps the "re-checked against the database on every request"
// guarantee this project already applies to membership and role (AGENTS.md)
// uniform across every part of the tenant context, including which company
// it names, with no extra token-issuance plumbing.
export async function resolveTenantContext(env: Env, userId: string): Promise<TenantContext | null> {
  const context = await createAuth(env).$context;

  const sessions = await context.adapter.findMany<{ activeOrganizationId: string | null }>({
    model: "session",
    where: [{ field: "userId", value: userId }],
    sortBy: { field: "updatedAt", direction: "desc" },
    limit: 1,
  });
  const activeOrgId = sessions[0]?.activeOrganizationId ?? null;

  if (activeOrgId) {
    const membership = await context.adapter.findOne<Member>({
      model: "member",
      where: [
        { field: "userId", value: userId },
        { field: "organizationId", value: activeOrgId },
      ],
    });
    if (!membership) return null;
    return { orgId: activeOrgId, userId, role: membership.role, tier: "shared" };
  }

  const memberships = await context.adapter.findMany<Member>({
    model: "member",
    where: [{ field: "userId", value: userId }],
  });
  if (memberships.length !== 1) {
    if (memberships.length > 1) {
      // Not silent: an anomalous state worth seeing in logs, even though
      // the safe response is identical to having no membership at all.
      console.error(
        `resolveTenantContext: user ${userId} has ${memberships.length} memberships and no ` +
          "active company recorded on any session; failing closed instead of guessing.",
      );
    }
    return null;
  }
  const membership = memberships[0]!;
  return { orgId: membership.organizationId, userId, role: membership.role, tier: "shared" };
}

// The caller's verified user id alone, straight from the already-verified
// AuthInfo src/index.ts's buildAuthInfo built — never from a tool argument.
// Exported for list_my_companies (src/company.ts), which must work even for
// a user whose current session doesn't resolve to any one company (the
// exact ambiguous-membership case this tool exists to let them escape from
// by showing every company they belong to, so they can pick one to switch
// to). Every other tool in this project resolves a full TenantContext via
// resolveCallerScope/resolveTenantContext instead, because it needs one
// specific, already-authorized company to scope its data access to.
export function resolveCallerUserId(ctx: ServerContext): string | null {
  const userId = ctx.http?.authInfo?.extra?.userId;
  return typeof userId === "string" && userId.length > 0 ? userId : null;
}

// A name scoped to one company (and, with further parts, to anything more
// specific within it — a user, a setting, a cache entry), for any store
// this server keeps: Workers KV today, and whatever steps 11+ add. Every
// name starts with the fixed "org:<orgId>" prefix, so two companies can
// never share an entry even if the rest of the key happens to collide.
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  return ["org", ctx.orgId, ...parts].join(":");
}

// A Durable Object name scoped to one company and user (step 11+) — the
// same shape src/index.ts's own noteKey() already uses for KV, generalized
// so later steps don't invent their own variant.
export function tenantObjectName(ctx: TenantContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

// Carried with every future queue message, Workflow run, task and event
// (steps 12-15), so a handler running long after the request that started
// it can re-check this exact org and user's current membership and role
// before doing anything consequential — never trusting whatever authority
// was captured when the work began (book lesson 20.14; AGENTS.md's
// "Authority at run time" rule). `requestId` ties a background action back
// to the request that caused it, for logs and idempotency — never a row's
// own content.
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}
