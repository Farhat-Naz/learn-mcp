import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import {
  McpServer,
  ResourceTemplate,
  ResourceNotFoundError,
  type AuthInfo,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { createAuth, getMcpResourceUrl, switchActiveOrganization } from "./auth";
import { resolveTenantContext, type TenantContext } from "./tenant";
import { renderLoginPage, renderSignupPage, renderConsentPage, renderSwitchCompanyPage } from "./pages";
import { registerSalesTools } from "./sales";
import { registerOrderTools } from "./orders";
import { registerCompanyTools } from "./company";

// createMcpHandler's factory is called with only { era, authInfo?, requestInfo? } —
// it never receives `env` (confirmed by reading agents' own wrapper source, which
// names the fetch() parameter `_env` and never forwards it). A module-level
// mutable variable reassigned per request would race against concurrent requests,
// the same hazard step 01's concurrency test guards against for McpServer itself.
// AsyncLocalStorage scopes a value to one request's whole async call chain with no
// such risk, and it's the same primitive createMcpHandler itself relies on.
const envStorage = new AsyncLocalStorage<Env>();

function currentEnv(): Env {
  const env = envStorage.getStore();
  if (!env) throw new Error("currentEnv() called outside of a request");
  return env;
}

// The caller's verified identity and full tenant context, resolved fresh on
// every call — never cached, and never taken from anything but the
// already-verified AuthInfo built in buildAuthInfo below (extra.userId) and
// a live D1 lookup (resolveTenantContext, src/tenant.ts). Never taken from a
// tool argument, a note ID, a resource URI parameter, or a JWT org claim —
// this project's multi-tenancy rule is that the active company, membership
// and role are all re-checked against the database on every request, so a
// removal or demotion takes effect on the very next call, not after a token
// expires.
async function resolveCallerScope(ctx: ServerContext): Promise<TenantContext | null> {
  const userId = ctx.http?.authInfo?.extra?.userId;
  if (typeof userId !== "string" || userId.length === 0) {
    // Defensive impossibility check, not a normal authorization decision:
    // requireMcpAuth/buildAuthInfo should never let a request through
    // without this. Thrown, not returned, so it can never be confused with
    // the ordinary "no membership yet" denial below.
    throw new Error("Missing authenticated userId in MCP request context.");
  }
  return resolveTenantContext(currentEnv(), userId);
}

const noteFields = {
  id: z.string(),
  text: z.string(),
  createdAt: z.string(),
};
const NoteSchema = z.object(noteFields);
type Note = z.infer<typeof NoteSchema>;

// Scoped to the caller's own organization and user, so one user's notes
// can never collide with, or be reached through, another's — even across
// different companies. No part of this key is ever taken from the URI or
// a tool argument; orgId and userId always come from resolveCallerScope.
function noteKey(orgId: string, userId: string, id: string): string {
  return `org:${orgId}:user:${userId}:note:${id}`;
}

// A stored value is "missing" if the key doesn't exist, "invalid" if KV can't
// even parse it as JSON (get(key, "json") throws on malformed JSON), or
// "shape-mismatch" if it parses but doesn't match NoteSchema (e.g. written by
// something other than create_note). Every caller needs to tell these apart
// to give a useful error, so this returns a tagged result instead of null.
type ReadNoteResult =
  | { status: "ok"; note: Note }
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "shape-mismatch" };

async function readNote(env: Env, key: string): Promise<ReadNoteResult> {
  let raw: unknown;
  try {
    raw = await env.NOTES.get(key, "json");
  } catch {
    return { status: "invalid" };
  }
  if (raw === null) return { status: "missing" };
  const parsed = NoteSchema.safeParse(raw);
  if (!parsed.success) return { status: "shape-mismatch" };
  return { status: "ok", note: parsed.data };
}

// Short, single-line preview so list_notes stays small even with many notes.
function preview(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Shared by the list_notes tool and the note:// resource template's list
// callback, so both enumerate and validate notes the same way. The prefix
// is scoped to exactly one caller's own org+user, so only their own notes
// are ever listed — never another user's or company's.
async function listValidNotes(
  env: Env,
  orgId: string,
  userId: string,
  limit?: number,
): Promise<{ notes: Note[]; skipped: number }> {
  const prefix = `org:${orgId}:user:${userId}:note:`;
  const listed = await env.NOTES.list({ prefix, limit });
  const results = await Promise.all(listed.keys.map((k) => readNote(env, k.name)));
  const notes = results
    .filter((r): r is { status: "ok"; note: Note } => r.status === "ok")
    .map((r) => r.note);
  return { notes, skipped: results.length - notes.length };
}

// Called fresh for every request by createMcpHandler. Nothing created here
// may be kept outside this function, because no session is kept between
// requests on this stateless transport (MCP spec 2026-07-28). Notes themselves
// live in Workers KV (env.NOTES), never in memory here, because Cloudflare may
// run many copies of this Worker and none of them share module-level state.
function createServer() {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for the given name.",
      inputSchema: {
        name: z.string().min(1).describe("The name to greet"),
      },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to Stockroom's MCP server.` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time, optionally in a given IANA timezone " +
        "(for example 'Asia/Karachi'). Defaults to UTC if no timezone is given.",
      inputSchema: {
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone name, e.g. 'Asia/Karachi'. Defaults to UTC."),
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: tz,
        }).format(new Date());
        return { content: [{ type: "text", text: `${formatted} (${tz})` }] };
      } catch {
        return {
          content: [
            { type: "text", text: `Unknown timezone "${tz}". Use an IANA name, e.g. "Asia/Karachi".` },
          ],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "list_notes",
    {
      description:
        "List existing notes, newest first, with a short text preview of each. " +
        "Use get_note afterward for a note's full text.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Max notes to return (1-100). Defaults to 20."),
      },
      outputSchema: {
        notes: z.array(NoteSchema),
        count: z.number().int(),
        skipped: z.number().int(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        // Fails closed, not a successful empty list: an empty list would
        // be indistinguishable from "you really have zero notes," hiding
        // the real reason (no authorized company membership) from the
        // caller.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Your account isn't linked to a company yet, so notes can't be listed.",
            },
          ],
        };
      }
      const env = currentEnv();
      // Each key is read and validated independently, so one corrupted or
      // wrongly-shaped record can only be skipped — it can never throw and
      // take down the whole listing.
      const { notes, skipped } = await listValidNotes(env, scope.orgId, scope.userId, limit);

      let text: string;
      if (notes.length === 0) {
        text =
          skipped === 0
            ? "No notes yet. Use create_note to add one."
            : `No readable notes found. ${skipped} corrupted or invalid note(s) were skipped. ` +
              "You can use delete_note to remove corrupted records.";
      } else {
        text =
          `${notes.length} note(s):\n` +
          notes.map((note) => `- ${note.id}: ${preview(note.text)}`).join("\n");
        if (skipped > 0) {
          text += `\n(${skipped} note(s) could not be read and were skipped.)`;
        }
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, count: notes.length, skipped },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Get a note's full text by its ID. If you don't already have the ID, call " +
        "list_notes first.",
      inputSchema: {
        id: z.string().min(1).describe("The note's ID, as returned by list_notes or create_note."),
      },
      outputSchema: noteFields,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ id }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Your account isn't linked to a company yet, so notes can't be accessed.",
            },
          ],
        };
      }
      const env = currentEnv();
      const result = await readNote(env, noteKey(scope.orgId, scope.userId, id));
      switch (result.status) {
        case "missing":
          return {
            isError: true,
            content: [
              { type: "text", text: `No note found with ID "${id}". Use list_notes to see valid IDs.` },
            ],
          };
        case "invalid":
        case "shape-mismatch":
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Note "${id}" exists but its stored data is corrupted. Delete it with ` +
                  "delete_note and create a fresh one with create_note.",
              },
            ],
          };
        case "ok":
          return {
            content: [{ type: "text", text: result.note.text }],
            structuredContent: result.note,
          };
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Create a new note with the given text. Returns the new note's ID, needed " +
        "for later calls to get_note or delete_note.",
      inputSchema: {
        text: z.string().min(1).max(2000).describe("The note's text, 1-2000 characters."),
      },
      outputSchema: noteFields,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ text }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Your account isn't linked to a company yet, so a note can't be created.",
            },
          ],
        };
      }
      const env = currentEnv();
      const note: Note = { id: crypto.randomUUID(), text, createdAt: new Date().toISOString() };
      await env.NOTES.put(noteKey(scope.orgId, scope.userId, note.id), JSON.stringify(note));
      // See the comment on `handler.notify` near the bottom of this file for
      // what this notification does and does not reach.
      await handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Created note ${note.id}.` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete a note by its ID. This cannot be undone. If you don't " +
        "already have the ID, call list_notes first.",
      inputSchema: {
        id: z.string().min(1).describe("The note's ID to delete."),
      },
      outputSchema: { id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Your account isn't linked to a company yet, so notes can't be accessed.",
            },
          ],
        };
      }
      const env = currentEnv();
      const key = noteKey(scope.orgId, scope.userId, id);
      // Plain text read, not "json": deletion only needs to know the key
      // exists, never its content, so a corrupted note can still be deleted
      // instead of this check itself throwing on invalid JSON.
      const existing = await env.NOTES.get(key);
      if (existing === null) {
        return {
          isError: true,
          content: [
            { type: "text", text: `No note found with ID "${id}". Use list_notes to see valid IDs.` },
          ],
        };
      }
      await env.NOTES.delete(key);
      await handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id },
      };
    },
  );

  // Admin-only: lists the caller's own company's members. No tool argument
  // ever supplies an organization id — scope.orgId always comes from the
  // caller's own fresh D1 membership (resolveCallerScope), exactly like the
  // notes tools above. Deliberately does NOT call auth.api.listMembers: that
  // endpoint requires a Better Auth session (requireHeaders: true,
  // orgSessionMiddleware — better-auth/dist/plugins/organization/routes/
  // crud-members.mjs:448-449), which an MCP call authenticated by a bearer
  // token alone never has. Instead this queries the same generic adapter
  // resolveMembership/ensurePersonalOrganization already use, following the
  // exact two-step shape Better Auth's own org adapter uses internally for
  // this (better-auth/dist/plugins/organization/adapter.mjs:188-246): the
  // "member" rows for the org, then a batched "user" lookup (operator:
  // "in") for just the safe, public fields that adapter's own code
  // exposes — id, name, email, image — never password or any other column.
  server.registerTool(
    "list_company_members",
    {
      description:
        "List the members of your own company, with each member's role. " +
        "Only company admins can use this tool.",
      inputSchema: {},
      outputSchema: {
        members: z.array(
          z.object({
            userId: z.string(),
            role: z.string(),
            name: z.string(),
            email: z.string(),
          }),
        ),
        count: z.number().int(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (_args, ctx) => {
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Your account isn't linked to a company yet, so members can't be listed.",
            },
          ],
        };
      }
      if (scope.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "Only company admins can list members." }],
        };
      }
      const env = currentEnv();
      const context = await createAuth(env).$context;
      const memberRows = await context.adapter.findMany<{ userId: string; role: string }>({
        model: "member",
        where: [{ field: "organizationId", value: scope.orgId }],
      });
      const userIds = memberRows.map((member) => member.userId);
      const userRows = userIds.length
        ? await context.adapter.findMany<{ id: string; name: string; email: string }>({
            model: "user",
            where: [{ field: "id", value: userIds, operator: "in" }],
          })
        : [];
      const members = memberRows.map((member) => {
        const user = userRows.find((u) => u.id === member.userId);
        return {
          userId: member.userId,
          role: member.role,
          name: user?.name ?? "",
          email: user?.email ?? "",
        };
      });
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company.` }],
        structuredContent: { members, count: members.length },
      };
    },
  );

  // --- Sales tools: describe_schema, answer_business_question and
  // compare_designs (src/sales.ts), reading the Neon tables this step adds
  // alongside the KV-backed notes tools above. ---
  registerSalesTools(server, currentEnv, resolveCallerScope);
  registerOrderTools(server, currentEnv, resolveCallerScope);
  registerCompanyTools(server, currentEnv, resolveCallerScope);

  // --- Resources: each note, addressable as note://{id} ---
  //
  // Unlike the tools above, resources are picked by the host app or user,
  // not the model (book lesson 17.1 / this step's README). A note's text is
  // reference data someone might want to attach to a chat, which is exactly
  // what a resource is for.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // Lists every readable note as a resource, scoped to the caller's
      // own org+user exactly like list_notes. Reuses the same
      // validated-read path, so a corrupted record is skipped here too
      // rather than breaking the whole listing.
      list: async (ctx) => {
        const scope = await resolveCallerScope(ctx);
        if (!scope) {
          // A resources/list result has no per-item "error" shape to fail
          // into — returning an empty list here would be indistinguishable
          // from "you really have no notes," hiding the real reason, so
          // this throws a protocol-level error instead.
          throw new Error("Your account isn't linked to a company yet, so notes can't be listed.");
        }
        const env = currentEnv();
        const { notes } = await listValidNotes(env, scope.orgId, scope.userId, 100);
        return {
          resources: notes.map((note) => ({
            uri: `note://${note.id}`,
            name: note.id,
            title: preview(note.text),
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Note",
      description: "A single note's full text, addressable as note://{id}.",
      mimeType: "text/plain",
    },
    async (uri, variables, ctx) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const scope = await resolveCallerScope(ctx);
      if (!scope) {
        // Deliberately the exact same not-found error a genuinely missing
        // note gets below, not a different message: the caller's own org
        // and user always determine what "exists" here, from the URI's
        // `id` alone — the URI itself never carries org/user, so this
        // never reveals whether the ID belongs to someone else.
        throw new ResourceNotFoundError(
          uri.href,
          `No note found with ID "${id}". Use list_notes or the note:// resource list to see valid IDs.`,
        );
      }
      const env = currentEnv();
      const result = await readNote(env, noteKey(scope.orgId, scope.userId, id));
      if (result.status !== "ok") {
        // The MCP spec says servers SHOULD return an error for a resource
        // that doesn't exist — unlike a tool call, this is not an
        // isError-flagged success, it's a real protocol-level error.
        throw new ResourceNotFoundError(
          uri.href,
          `No note found with ID "${id}". Use list_notes or the note:// resource list to see valid IDs.`,
        );
      }
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: result.note.text }],
      };
    },
  );

  // --- Prompts: one ready-made template, picked by the user ---
  //
  // Notes have no structured "tag" field (step 2 never added one), so this
  // prompt doesn't filter anything itself — it just tells the model to use
  // the existing tools and scope its own reading to a tag mentioned in the
  // notes' text. That's intentional: a prompt is a message template, not a
  // place to add new server logic.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Ask the model to summarize your notes, optionally scoped to notes mentioning a tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .optional()
          .describe("Only summarize notes whose text mentions this tag or topic."),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: tag
              ? `Use the list_notes and get_note tools to read all my notes, then write a ` +
                `short summary of only the notes that mention "${tag}".`
              : "Use the list_notes and get_note tools to read all my notes, then write a " +
                "short summary of them.",
          },
        },
      ],
    }),
  );

  return server;
}

// Created once, at module level. createMcpHandler's default route is "/mcp",
// matching this step's required endpoint.
//
// `handler.notify.resourcesChanged()` (called from create_note/delete_note
// above) only reaches a client that currently has an open
// subscriptions/listen stream against THIS SAME handler instance — it is not
// a durable, cross-copy broadcast. Cloudflare can run many copies of this
// Worker, each with its own `handler`, and a notification never crosses
// between them; a client connected to a different copy, or one with no open
// stream at all, never sees it. That is fine for this step: nothing here
// depends on the notification arriving. A client that misses it simply sees
// the current notes the next time it calls resources/list or a notes tool —
// correctness never relies on the push succeeding, only on resources/list
// always reflecting KV, which it does on every call.
const handler = createMcpHandler(createServer);

// Builds the MCP AuthInfo from a token that requireMcpAuth has *already*
// cryptographically verified (signature, issuer, audience, and — because
// requireMcpAuth itself sets `requiredClaims: ["azp"]` — the presence of
// `azp`). Even so, `azp` and `scope` are typed as `unknown` by jose's own
// JWTPayload (an index-signature catch-all, not named fields), and `sub`
// is NOT in requireMcpAuth's required-claims list — so both are checked
// here regardless, rather than cast blindly. Returns a 401 Response instead
// of a half-populated AuthInfo if anything expected is missing or the wrong
// type; never falls back to an empty string.
function buildAuthInfo(request: Request, claims: JWTPayload): AuthInfo | Response {
  const unauthorized = (description: string) =>
    new Response(JSON.stringify({ error: "invalid_token", error_description: description }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });

  const authHeader = request.headers.get("Authorization");
  if (!authHeader) return unauthorized("Missing Authorization header.");

  const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!bearerMatch) return unauthorized("Authorization header is not a Bearer token.");
  const token = bearerMatch[1];

  const clientId = claims.azp;
  if (typeof clientId !== "string" || clientId.length === 0) {
    return unauthorized("Token is missing a valid azp (client id) claim.");
  }

  const userId = claims.sub;
  if (typeof userId !== "string" || userId.length === 0) {
    return unauthorized("Token is missing a valid sub (user id) claim.");
  }

  const scopeClaim = claims.scope;
  const scopes =
    typeof scopeClaim === "string" ? scopeClaim.split(" ").filter((s) => s.length > 0) : [];

  return {
    token,
    clientId,
    scopes,
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    extra: { userId },
  };
}

// Checked only for an already-authenticated /mcp request — called with the
// exact `userId` buildAuthInfo just verified, never with anything from a
// request header, query parameter, or JSON body. Cloudflare's own docs for
// this binding (developers.cloudflare.com/workers/runtime-apis/bindings/
// rate-limit/) explicitly recommend a user/tenant id over an IP address as
// the key, and say enforcement is "approximate" and applies "separately in
// each Cloudflare location" rather than as one strict global quota —
// confirmed directly from that page, not assumed, and accepted here as a
// known characteristic of this mechanism rather than something to work
// around. Returns a 429 Response to send as-is, or null to continue.
async function checkMcpRateLimit(env: Env, userId: string): Promise<Response | null> {
  let success: boolean;
  try {
    ({ success } = await env.MCP_RATE_LIMITER.limit({ key: userId }));
  } catch (error) {
    // Fail closed: a limiter that cannot answer is treated as "no", not
    // silently bypassed, so a transient binding error can never grant
    // unlimited access.
    console.error("MCP_RATE_LIMITER.limit() failed; denying this request (fail closed).", error);
    success = false;
  }
  if (success) return null;
  return new Response(JSON.stringify({ error: "rate_limited" }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": "60" },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const auth = createAuth(env);
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return requireMcpAuth(
        auth,
        async (req, accessTokenClaims) => {
          const authInfoOrRejection = buildAuthInfo(req, accessTokenClaims);
          if (authInfoOrRejection instanceof Response) return authInfoOrRejection;

          // After authentication, before any tool runs: the userId here is
          // the exact one buildAuthInfo just verified and stored in
          // extra.userId — this can only be missing if buildAuthInfo's own
          // guarantee were violated, which is an impossibility check, not
          // a normal denial (mirrors resolveCallerScope's identical
          // pattern in this same file).
          const userId = authInfoOrRejection.extra?.userId;
          if (typeof userId !== "string" || userId.length === 0) {
            throw new Error("Missing authenticated userId after successful token verification.");
          }
          const rateLimitRejection = await checkMcpRateLimit(env, userId);
          if (rateLimitRejection) return rateLimitRejection;

          return envStorage.run(env, () =>
            handler.fetch(req, { authInfo: authInfoOrRejection }),
          );
        },
        { resource: getMcpResourceUrl(env) },
      )(request);
    }

    // The minimal login/signup/consent pages mcp()'s loginPage/consentPage
    // config (src/auth.ts) points at (Task 5P). Plain HTML + inline JS, no
    // auth logic of their own — they only call Better Auth's own
    // sign-in/sign-up/oauth2/continue/oauth2/consent routes below. Checked
    // before the generic auth.handler fallback since these paths are not
    // under /api/auth.
    if (url.pathname === "/login") return renderLoginPage();
    if (url.pathname === "/signup") return renderSignupPage();
    if (url.pathname === "/consent") return renderConsentPage();

    // Step 7, prompt 5: the browser-only page a signed-in user visits to
    // change which company their *next* MCP connection speaks for — never
    // reachable from inside a tool call (see TENANCY.md). Uses the real
    // session cookie (auth.api.getSession), not a bearer token: this is a
    // human in a browser, not an MCP client.
    if (url.pathname === "/switch-company") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.redirect(new URL("/login", request.url).toString(), 302);

      if (request.method === "POST") {
        const body = await request
          .json<{ organizationId?: unknown }>()
          .catch(() => ({ organizationId: undefined }));
        if (typeof body.organizationId !== "string" || body.organizationId.length === 0) {
          return new Response(JSON.stringify({ error: "organizationId is required" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        try {
          // Membership is re-verified inside switchActiveOrganization
          // itself, not trusted from this request body.
          await switchActiveOrganization(auth, session.user.id, body.organizationId);
        } catch (error) {
          return new Response(JSON.stringify({ error: error instanceof Error ? error.message : "switch failed" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
      }

      const context = await auth.$context;
      const memberships = await context.adapter.findMany<{ organizationId: string }>({
        model: "member",
        where: [{ field: "userId", value: session.user.id }],
      });
      const orgIds = memberships.map((m) => m.organizationId);
      const companies = orgIds.length
        ? await context.adapter.findMany<{ id: string; name: string }>({
            model: "organization",
            where: [{ field: "id", value: orgIds, operator: "in" }],
          })
        : [];
      return renderSwitchCompanyPage(companies, session.session.activeOrganizationId ?? null);
    }

    // Everything else — Better Auth's own routes (/api/auth/*) and its
    // root-level .well-known discovery documents (RFC 8414 appends the
    // issuer's path *after* .well-known, so these are served at the site
    // root, not nested under /api/auth — confirmed from the oauth-provider
    // plugin's own endpoint path types).
    return auth.handler(request);
  },
};
