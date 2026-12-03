// Step 7, prompt 5: company management. Every write here goes through the
// same two guards every other tool in this project uses — resolveCallerScope
// for "does this caller belong to a company at all" and an explicit
// scope.role === "admin" check for the admin-only tools — never a tool
// argument naming which company or user is acting. invite_member and
// remove_member go straight at the generic adapter the organization plugin
// itself uses, the same choice already made for list_company_members
// (src/index.ts) and ensurePersonalOrganization/switchActiveOrganization
// (src/auth.ts): addMember's own HTTP route works without a session, but
// removeMember's requires one (orgSessionMiddleware), which an MCP call
// authenticated by a bearer token alone never has — so both go through the
// adapter directly, for the same reason, not two different reasons.
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { createAuth } from "./auth";
import { forTenantRouted } from "./tenant-router";
import { resolveCallerUserId, resolveTenantContext, tenantKey, type TenantContext } from "./tenant";

const NOT_LINKED_ERROR = {
  isError: true as const,
  content: [{ type: "text" as const, text: "Your account isn't linked to a company yet." }],
};

function adminOnlyError(action: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: `Only company admins can ${action}.` }] };
}

const CompanySettingsSchema = z.object({
  currency: z.string(),
  fiscalYearStart: z.string(),
  salesThreshold: z.number(),
});
type CompanySettings = z.infer<typeof CompanySettingsSchema>;

// A cache entry that fails to parse as JSON, or parses but doesn't match
// CompanySettingsSchema (written by something else, or from a stale schema
// version), is treated as a miss and silently falls through to Neon —
// exactly listValidNotes's/readNote's existing discipline in src/index.ts,
// applied here to a single cached value instead of a list of them.
async function readCachedSettings(env: Env, key: string): Promise<CompanySettings | null> {
  let raw: unknown;
  try {
    raw = await env.NOTES.get(key, "json");
  } catch {
    return null;
  }
  if (raw === null) return null;
  const parsed = CompanySettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// Reads this company's settings row, creating it with the schema's own
// defaults on first read (no tool ever provisions this row ahead of time).
// `ON CONFLICT ... DO NOTHING` plus a re-select covers the race where two
// concurrent first-reads for the same brand-new company both try to insert:
// exactly one insert wins, and the loser's RETURNING comes back empty, not
// an error, so it re-selects the winner's row instead of failing.
async function loadOrCreateCompanySettings(env: Env, orgId: string): Promise<CompanySettings> {
  const row = await forTenantRouted(env, orgId, async (client) => {
    const { rows } = await client.query<{ currency: string; fiscal_year_start: string; sales_threshold: string }>(
      "SELECT currency, fiscal_year_start, sales_threshold FROM app.company_settings WHERE org_id = $1",
      [orgId],
    );
    if (rows[0]) return rows[0];

    const { rows: inserted } = await client.query<{ currency: string; fiscal_year_start: string; sales_threshold: string }>(
      `INSERT INTO app.company_settings (org_id) VALUES ($1)
       ON CONFLICT (org_id) DO NOTHING
       RETURNING currency, fiscal_year_start, sales_threshold`,
      [orgId],
    );
    if (inserted[0]) return inserted[0];

    const { rows: reselected } = await client.query<{ currency: string; fiscal_year_start: string; sales_threshold: string }>(
      "SELECT currency, fiscal_year_start, sales_threshold FROM app.company_settings WHERE org_id = $1",
      [orgId],
    );
    return reselected[0]!;
  });
  return {
    currency: row.currency,
    fiscalYearStart: row.fiscal_year_start,
    salesThreshold: Number(row.sales_threshold),
  };
}

function summarizeSettings(s: CompanySettings): string {
  return `Currency ${s.currency}, fiscal year starts ${s.fiscalYearStart}, sales threshold ${s.salesThreshold}.`;
}

export function registerCompanyTools(
  server: McpServer,
  currentEnv: () => Env,
  resolveCallerScope: (ctx: ServerContext) => Promise<TenantContext | null>,
) {
  server.registerTool(
    "list_my_companies",
    {
      description:
        "List every company your account belongs to, with your role in each and which one is " +
        "currently active for new connections. No tool can change which company a connection " +
        "speaks for — to work in a different company, sign in at /switch-company in your " +
        "browser, then reconnect your MCP client.",
      inputSchema: {},
      outputSchema: {
        companies: z.array(
          z.object({ orgId: z.string(), name: z.string(), role: z.string(), active: z.boolean() }),
        ),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (_args, ctx) => {
      // Deliberately NOT resolveCallerScope: a user with more than one
      // membership and no (or a stale) active company recorded resolves to
      // null there, by design (src/tenant.ts) — but that's exactly the
      // caller this tool most needs to serve, so it only needs the verified
      // userId, not one already-resolved company.
      const userId = resolveCallerUserId(ctx);
      if (!userId) {
        throw new Error("Missing authenticated userId in MCP request context.");
      }
      const env = currentEnv();
      const auth = createAuth(env);
      const context = await auth.$context;
      const memberships = await context.adapter.findMany<{ organizationId: string; role: string }>({
        model: "member",
        where: [{ field: "userId", value: userId }],
      });
      const orgIds = memberships.map((m) => m.organizationId);
      const organizations = orgIds.length
        ? await context.adapter.findMany<{ id: string; name: string }>({
            model: "organization",
            where: [{ field: "id", value: orgIds, operator: "in" }],
          })
        : [];
      // Deliberately the *resolved* company (what a reconnect would
      // actually use right now), not a raw session column: for a
      // sole-membership user with no active company recorded yet (the
      // legacy-fallback path, src/tenant.ts), the resolved company is still
      // that one unambiguous membership — reporting "no active company"
      // here would be misleading. For a genuinely ambiguous user (more
      // than one membership, no active company recorded),
      // resolveTenantContext returns null and nothing below is marked
      // active — correctly telling them to pick one via /switch-company.
      const resolvedScope = await resolveTenantContext(env, userId);
      const activeOrgId = resolvedScope?.orgId ?? null;

      const companies = memberships.map((m) => ({
        orgId: m.organizationId,
        name: organizations.find((o) => o.id === m.organizationId)?.name ?? "(unknown company)",
        role: m.role,
        active: m.organizationId === activeOrgId,
      }));

      const text = companies.length
        ? companies.map((c) => `${c.active ? "* " : "  "}${c.name} (${c.role})`).join("\n") +
          "\n\nTo switch, visit /switch-company in your browser, then reconnect your MCP client."
        : "You don't belong to any company yet.";

      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      description:
        "Get your company's settings: currency, fiscal year start date, and the sales " +
        "threshold used elsewhere in reporting.",
      inputSchema: {},
      outputSchema: { currency: z.string(), fiscalYearStart: z.string(), salesThreshold: z.number() },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (_args, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) return NOT_LINKED_ERROR;

      const env = currentEnv();
      const cacheKey = tenantKey(scope, "settings");
      const cached = await readCachedSettings(env, cacheKey);
      const settings = cached ?? (await loadOrCreateCompanySettings(env, scope.orgId));
      if (!cached) {
        await env.NOTES.put(cacheKey, JSON.stringify(settings));
      }
      return { content: [{ type: "text", text: summarizeSettings(settings) }], structuredContent: settings };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      description:
        "Update your company's settings (currency, fiscal year start, sales threshold). " +
        "Only company admins can do this. Provide at least one field to change.",
      inputSchema: {
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional()
          .describe("3-letter ISO 4217 currency code, e.g. USD."),
        fiscalYearStart: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("YYYY-MM-DD, the date your company's fiscal year starts."),
        salesThreshold: z.number().nonnegative().optional().describe("Non-negative sales threshold."),
      },
      outputSchema: { currency: z.string(), fiscalYearStart: z.string(), salesThreshold: z.number() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ currency, fiscalYearStart, salesThreshold }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) return NOT_LINKED_ERROR;
      if (scope.role !== "admin") return adminOnlyError("update company settings");
      if (currency === undefined && fiscalYearStart === undefined && salesThreshold === undefined) {
        return {
          isError: true,
          content: [
            { type: "text", text: "Provide at least one of currency, fiscalYearStart or salesThreshold." },
          ],
        };
      }

      const env = currentEnv();
      const updated = await forTenantRouted(env, scope.orgId, async (client) => {
        const { rows: existingRows } = await client.query<{
          currency: string;
          fiscal_year_start: string;
          sales_threshold: string;
        }>("SELECT currency, fiscal_year_start, sales_threshold FROM app.company_settings WHERE org_id = $1", [
          scope.orgId,
        ]);
        const existing = existingRows[0];
        const nextCurrency = currency ?? existing?.currency ?? "USD";
        const nextFiscalYearStart = fiscalYearStart ?? existing?.fiscal_year_start ?? "2026-01-01";
        const nextSalesThreshold = salesThreshold ?? (existing ? Number(existing.sales_threshold) : 0);

        const { rows } = await client.query<{
          currency: string;
          fiscal_year_start: string;
          sales_threshold: string;
        }>(
          `INSERT INTO app.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (org_id) DO UPDATE SET
             currency = EXCLUDED.currency,
             fiscal_year_start = EXCLUDED.fiscal_year_start,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = EXCLUDED.updated_at
           RETURNING currency, fiscal_year_start, sales_threshold`,
          [scope.orgId, nextCurrency, nextFiscalYearStart, nextSalesThreshold],
        );
        return rows[0]!;
      });

      // Cleared only after the write has committed — never before, and
      // never on a failed write (a thrown error above skips this entirely,
      // leaving whatever was cached before untouched and still correct).
      await env.NOTES.delete(tenantKey(scope, "settings"));

      const settings: CompanySettings = {
        currency: updated.currency,
        fiscalYearStart: updated.fiscal_year_start,
        salesThreshold: Number(updated.sales_threshold),
      };
      return {
        content: [{ type: "text", text: `Updated. ${summarizeSettings(settings)}` }],
        structuredContent: settings,
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      description:
        "Invite an existing Stockroom account into your company by email, as a member or " +
        "admin. Only company admins can do this. The person must already have an account " +
        "(have them sign up at /signup first) — this does not send an email invitation.",
      inputSchema: {
        email: z.string().email().describe("The email address of the existing account to invite."),
        role: z.enum(["member", "admin"]).default("member").describe("The role to grant them."),
      },
      outputSchema: { userId: z.string(), email: z.string(), role: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ email, role }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) return NOT_LINKED_ERROR;
      if (scope.role !== "admin") return adminOnlyError("invite members");

      const context = await createAuth(currentEnv()).$context;
      const user = await context.adapter.findOne<{ id: string; email: string }>({
        model: "user",
        where: [{ field: "email", value: email }],
      });
      if (!user) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No account found for ${email}. They need to sign up at /signup first, then you can invite them.`,
            },
          ],
        };
      }

      const existingMembership = await context.adapter.findOne({
        model: "member",
        where: [
          { field: "userId", value: user.id },
          { field: "organizationId", value: scope.orgId },
        ],
      });
      if (existingMembership) {
        return {
          isError: true,
          content: [{ type: "text", text: `${email} is already a member of your company.` }],
        };
      }

      await context.adapter.create({
        model: "member",
        data: { organizationId: scope.orgId, userId: user.id, role, createdAt: new Date() },
      });

      return {
        content: [{ type: "text", text: `Added ${email} to your company as ${role}.` }],
        structuredContent: { userId: user.id, email: user.email, role },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      description:
        "Remove a member from your company by email. Only company admins can do this. The " +
        "removed member loses access on their very next request, not just their next sign-in.",
      inputSchema: {
        email: z.string().email().describe("The email address of the member to remove."),
      },
      outputSchema: { userId: z.string(), email: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ email }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) return NOT_LINKED_ERROR;
      if (scope.role !== "admin") return adminOnlyError("remove members");

      const context = await createAuth(currentEnv()).$context;
      const user = await context.adapter.findOne<{ id: string; email: string }>({
        model: "user",
        where: [{ field: "email", value: email }],
      });
      if (!user) {
        return { isError: true, content: [{ type: "text", text: `No account found for ${email}.` }] };
      }

      const membership = await context.adapter.findOne<{ role: string }>({
        model: "member",
        where: [
          { field: "userId", value: user.id },
          { field: "organizationId", value: scope.orgId },
        ],
      });
      if (!membership) {
        return {
          isError: true,
          content: [{ type: "text", text: `${email} is not a member of your company.` }],
        };
      }

      // A company with zero admins can never get one back — nothing in this
      // project lets a plain member promote themselves or anyone else. So
      // removing the last admin would permanently lock everyone out of
      // every admin-only tool here (update_company_settings, invite_member,
      // remove_member itself), not just inconvenience the admin being
      // removed. Checked by count, not by `user.id === scope.userId`: this
      // also stops one admin from removing a DIFFERENT admin who happens to
      // be the last one, not just themselves.
      if (membership.role === "admin") {
        const admins = await context.adapter.findMany({
          model: "member",
          where: [
            { field: "organizationId", value: scope.orgId },
            { field: "role", value: "admin" },
          ],
        });
        if (admins.length <= 1) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Cannot remove ${email} — they are your company's last remaining admin.`,
              },
            ],
          };
        }
      }

      // No separate session cleanup needed: resolveTenantContext
      // (src/tenant.ts) already fails closed the instant a session's
      // activeOrganizationId names a company the user has no membership
      // row for — exactly the state this delete just created — so their
      // very next request is denied regardless of what their session still
      // says.
      await context.adapter.delete({
        model: "member",
        where: [
          { field: "userId", value: user.id },
          { field: "organizationId", value: scope.orgId },
        ],
      });

      return {
        content: [{ type: "text", text: `Removed ${email} from your company.` }],
        structuredContent: { userId: user.id, email: user.email },
      };
    },
  );
}
