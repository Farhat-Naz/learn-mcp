import { betterAuth } from "better-auth";
import { jwt, organization, genericOAuth, auth0 } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

// BETTER_AUTH_SECRET and BETTER_AUTH_URL are not declared in wrangler.jsonc
// (neither as `vars` nor via `wrangler secret put`); they only exist in the
// local, gitignored .dev.vars. `wrangler types` reads .dev.vars directly
// and already generates both as plain `string` fields on the global `Env`
// interface in worker-configuration.d.ts — confirmed by actually running
// it, not assumed — so no manual type augmentation is needed here. (A
// fresh clone with no .dev.vars yet simply won't have these on `Env` until
// one is created from .dev.vars.example and `wrangler types` is re-run,
// the same ordinary setup step `npm install` already is.)

// Reads a required string binding, failing clearly and immediately if it's
// missing or empty — never falling back to a hardcoded value. Locally,
// `.dev.vars` supplies both (see `.dev.vars.example` for the template);
// in production, `wrangler secret put BETTER_AUTH_SECRET` and the
// equivalent for BETTER_AUTH_URL must be set before the Worker is ever
// deployed — there is no default that would make a missing one here safe
// to ignore.
function requireEnvVar(env: Env, name: "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL"): string {
  const value = env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `createAuth: missing required "${name}" configuration. Set it in .dev.vars for local ` +
        `development (see .dev.vars.example), or with "wrangler secret put ${name}" before deploying.`,
    );
  }
  return value;
}

// Exported so src/index.ts can pass the exact same value to requireMcpAuth's
// own `resource` option — mcp() binds issued tokens to this audience, and a
// mismatch here (even a trailing-slash difference) would make every
// otherwise-valid token fail audience validation. A function, not a module-
// level constant, for the same reason createAuth() itself is a function:
// env bindings are only available per-request, never at module scope.
export function getMcpResourceUrl(env: Env): string {
  return `${requireEnvVar(env, "BETTER_AUTH_URL")}/mcp`;
}

// Minimal shape ensurePersonalOrganization needs from a Better Auth
// instance — typed structurally so it works for createAuth()'s own instance
// and for any other betterAuth() instance composing the same organization
// plugin and hook (such as a test file's own sign-up-only instance).
type OrgCapableAuth = {
  $context: Promise<{
    adapter: {
      findOne: <T>(data: {
        model: string;
        where: Array<{
          field: string;
          value: string | number | boolean | string[] | number[] | Date | null;
        }>;
      }) => Promise<T | null>;
      findMany: <T>(data: {
        model: string;
        where: Array<{
          field: string;
          value: string | number | boolean | string[] | number[] | Date | null;
        }>;
      }) => Promise<T[]>;
      update: <T>(data: {
        model: string;
        where: Array<{
          field: string;
          value: string | number | boolean | string[] | number[] | Date | null;
        }>;
        update: Record<string, unknown>;
      }) => Promise<T | null>;
    };
  }>;
  api: {
    createOrganization: (data: {
      body: { name: string; slug: string; userId: string };
    }) => Promise<unknown>;
  };
};

// Exported so tests/personal-organization-hook.test.ts can wire this exact
// function into its own sign-up-enabled test instance and trigger it via a
// real signUpEmail call, instead of reimplementing or mocking the hook.
//
// Creates a personal organization and an admin membership for a newly
// created user, via the organization plugin's own createOrganization
// endpoint — confirmed directly from its source
// (better-auth/dist/plugins/organization/routes/crud-org.mjs:46-100):
//
//   - Called with no request/headers (as `auth.api.createOrganization(...)`
//     always is — no `headers` option is passed below), its own guard
//     `if (!session && (ctx.request || ctx.headers)) throw UNAUTHORIZED`
//     (line 48) does not trigger, and it falls back to the `userId` given in
//     the body (lines 50-57: `isSystemAction = !session && ctx.body.userId`)
//     — exactly a trusted server-side call, not a route a client could reach.
//   - It creates the organization AND the creator's membership in one call,
//     with `role: ctx.context.orgOptions.creatorRole || "owner"` (line 83) —
//     i.e. "admin", from this file's own `organization({ creatorRole:
//     "admin" })` config below. No separate "add member" call is needed.
//
// Idempotent: checks for an existing membership first. This is what the
// organization plugin's own slug-uniqueness check alone would NOT give us
// safely — a second call for the same user would throw ORGANIZATION_ALREADY_EXISTS
// (line 62) instead of silently doing nothing, and a thrown error here does
// propagate: `databaseHooks.user.create.after` is run via
// `queueAfterTransactionHook` (@better-auth/core/dist/context/transaction.mjs),
// whose own doc comment says a hook failure "is rethrown once the queue
// ends" when (as here) no `onAfterCommitHookError` option is configured — so
// without this guard, a retried user-creation path would fail the whole
// operation instead of leaving the user as they already were.
export async function ensurePersonalOrganization(
  auth: OrgCapableAuth,
  user: { id: string; name: string },
): Promise<void> {
  const context = await auth.$context;
  const existingMembership = await context.adapter.findOne({
    model: "member",
    where: [{ field: "userId", value: user.id }],
  });
  if (existingMembership) return;

  await auth.api.createOrganization({
    body: {
      name: `${user.name}'s company`,
      // The user's own id is already globally unique, so it doubles as a
      // collision-free slug with no extra lookup or random generation.
      slug: user.id,
      userId: user.id,
    },
  });
}

// Step 7: a token speaks for exactly one company for its whole life (the
// README's own design), and that company is read from the *session's*
// activeOrganizationId (src/tenant.ts's resolveTenantContext), never from a
// JWT claim or tool input — but nothing in Better Auth's organization
// plugin sets that column automatically; it's normally set by an explicit
// client call (`authClient.organization.setActive`) a user makes to switch
// companies. For today's one-company-per-user model (steps 4-6, carried
// into this one), there's nothing to "pick" — a user with exactly one
// membership has an unambiguous answer, so this hook fills it in for them
// automatically, exactly once, at session creation. A user who already has
// more than one membership (a future capability this step's own tenant
// module now supports, even though no tool creates a second membership
// yet) gets no automatic choice made for them — they must set it
// explicitly, and resolveTenantContext fails closed rather than guessing if
// they never do.
//
// Returning `{ data: { activeOrganizationId } }` from a `before` hook sets
// it directly on the row about to be inserted — confirmed from
// databaseHooks.session.create.before's own documented return shape
// (@better-auth/core's init-options types) — rather than a separate
// `after` hook needing a second write.
export async function setActiveOrganizationForSoleMembership(
  auth: OrgCapableAuth,
  session: { userId: string; activeOrganizationId?: string | null },
): Promise<{ data: { activeOrganizationId: string } } | void> {
  if (session.activeOrganizationId) return; // an explicit choice already made — never override it
  const context = await auth.$context;
  const memberships = await context.adapter.findMany<{ organizationId: string }>({
    model: "member",
    where: [{ field: "userId", value: session.userId }],
  });
  if (memberships.length === 1) {
    return { data: { activeOrganizationId: memberships[0]!.organizationId } };
  }
}

// Prompt 5: "support switching companies by reconnecting with the selected
// active organization." A token speaks for one company for its whole life
// (the README's own design — see TENANCY.md), so "switching" never
// happens inside an MCP tool call; it's something a signed-in user does
// through the browser (src/pages.ts's switch-company page calls this),
// and it only takes effect the *next* time they connect an MCP client,
// which mints a fresh token against whatever the session now says.
//
// Membership is re-verified here, never trusted from the caller — the
// same "never trust client input for an authorization decision" rule this
// project applies everywhere else. Updates every session row this user
// currently has, not just one: switching is meant to take effect
// everywhere the user is signed in, not leave other devices pointed at
// the old company.
export async function switchActiveOrganization(
  auth: OrgCapableAuth,
  userId: string,
  organizationId: string,
): Promise<void> {
  const context = await auth.$context;
  const membership = await context.adapter.findOne({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: organizationId },
    ],
  });
  if (!membership) {
    throw new Error(`User ${userId} is not a member of organization ${organizationId}.`);
  }
  await context.adapter.update({
    model: "session",
    where: [{ field: "userId", value: userId }],
    update: { activeOrganizationId: organizationId },
  });
}

// Mirrors createServer() in src/index.ts: called fresh per request, never
// held at module scope. Better Auth's own Cloudflare guide is explicit that
// a Worker cannot keep a pooled DB connection (or anything holding one) at
// module scope, since Workers don't allow I/O across requests — so the whole
// Better Auth instance, not just env.DB, must be built here, per request.
export function createAuth(env: Env) {
  // A mutable box the databaseHooks closure below reads from, so it can
  // call back into the very instance it is part of without TypeScript
  // having to resolve betterAuth()'s generic return type before it has
  // been inferred from the options object. Safe at runtime regardless: the
  // hook only runs later, when a real user-creation request comes in, long
  // after this function has returned and `authBox.current` is set.
  const authBox: { current?: OrgCapableAuth } = {};

  // Local-only Auth0 OIDC prototype (read-only investigation + Stage A/B/C
  // of a separately-approved task): off unless all three vars are present
  // in .dev.vars, so a clone with none of them set is byte-for-byte
  // unchanged from before this prototype existed — no regression for
  // anyone who hasn't opted in, and production (which never sets these)
  // is completely unaffected without touching any Cloudflare resource.
  // Deliberately does NOT add "auth0" to any trustedProviders list and
  // does NOT touch account.accountLinking.requireLocalEmailVerified
  // (default true) — Better Auth's own account-linking guard
  // (better-auth/dist/oauth2/link-account.mjs) already refuses to link a
  // new Auth0 identity to an existing local user by email match alone
  // unless one of those is changed, which is exactly the "do not
  // automatically link by email" policy this prototype is required to
  // keep. A brand-new Auth0 user still goes through the same
  // databaseHooks.user.create.after hook below (ensurePersonalOrganization)
  // as any password sign-up — their own fresh personal company, never an
  // existing one — so no extra code is needed to keep that true either.
  // Read the same loosely-typed way src/tenant-router.ts already reads a
  // dynamic Hyperdrive binding name: these three vars are deliberately
  // NOT declared in wrangler.jsonc, and only placeholders live in
  // .dev.vars.example — so the generated Env type never has them, and
  // this prototype doesn't need to touch wrangler.jsonc, .dev.vars, or
  // the generated worker-configuration.d.ts to read them when a real
  // local .dev.vars does set them.
  const auth0Env = env as unknown as {
    AUTH0_CLIENT_ID?: string;
    AUTH0_CLIENT_SECRET?: string;
    AUTH0_DOMAIN?: string;
  };
  const auth0Configured = Boolean(auth0Env.AUTH0_CLIENT_ID && auth0Env.AUTH0_CLIENT_SECRET && auth0Env.AUTH0_DOMAIN);

  const auth = betterAuth({
    // D1Database is a first-class member of BetterAuthOptions.database's own
    // type union (confirmed directly in @better-auth/core's type
    // declarations) — env.DB is passed as-is, no adapter package needed.
    database: env.DB,

    secret: requireEnvVar(env, "BETTER_AUTH_SECRET"),

    // Without this, Better Auth falls back to checking BETTER_AUTH_URL and
    // similar env vars itself — but reading it explicitly here, through the
    // same requireEnvVar used for the secret, is what actually makes a
    // missing value fail loudly instead of however Better Auth's own
    // internal fallback would behave.
    baseURL: requireEnvVar(env, "BETTER_AUTH_URL"),

    advanced: {
      ipAddress: {
        // Workers don't send X-Forwarded-For (Better Auth's Cloudflare
        // guide); without this, rate limiting and session IP tracking would
        // fall back to one shared bucket for every caller.
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },

    // Task 5P: the only sign-in method this server offers, so the minimal
    // /login and /signup pages (src/pages.ts) have something to call.
    // `autoSignIn: false` is deliberate, not a default left alone: with it
    // on, signUpEmail's own response for an email that's already registered
    // is indistinguishable at the HTTP-status level from a new signup
    // (confirmed directly in better-auth/dist/api/routes/sign-up.mjs —
    // `shouldReturnGenericDuplicateResponse` is true whenever
    // `requireEmailVerification` is set OR `autoSignIn === false`, and in
    // that case a duplicate email gets a synthetic `{token: null, user}`
    // response instead of the enumerable "user already exists" error).
    // `requireEmailVerification` is left at its default (off): there is no
    // email-sending transport configured in this step, so turning it on
    // would lock every new signup out with no way to verify. The tradeoff
    // is accepted here, not worked around with a half-built email flow.
    // Because autoSignIn is off, /signup's own page must always follow a
    // successful signup with an explicit sign-in call before continuing the
    // OAuth flow — see src/pages.ts.
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
    },

    // Explicit, not relying on Better Auth's own default: its "enabled"
    // default is `isProduction`, computed from `process.env.NODE_ENV ===
    // "production"` (@better-auth/core/dist/env/env-impl.mjs:29-30,
    // consumed at better-auth/dist/context/create-context.mjs:173). Workers
    // never set that automatically — not locally, not once deployed — so
    // without this, rate limiting would silently stay off everywhere, in
    // every environment, not just here while this step builds toward
    // dynamic client registration.
    //
    // `storage: "database"` is likewise explicit, not the default: Better
    // Auth's own default ("memory", better-auth/dist/api/rate-limiter/
    // index.mjs:196-233) is a plain in-process Map, which is not shared
    // across the many separate Worker isolates Cloudflare can route
    // requests to, and resets whenever an isolate is evicted — effectively
    // no real limit at all on this runtime. "database" uses the same D1
    // binding as every other auth table, via the generic adapter's atomic
    // increment (createDatabaseStorageWrapper, same file, lines 79-186),
    // genuinely shared and durable across isolates. Its schema
    // (migrations/0002_rate_limit_schema.sql: id, key, count, lastRequest)
    // was generated the same way migrations/0001 was — from Better Auth's
    // own getMigrations().compileMigrations(), not guessed.
    //
    // The custom rule's key is the path with this server's own basePath
    // already stripped (normalizePathname, @better-auth/core/dist/utils/
    // url.mjs:18-30) — "/oauth2/register", not "/api/auth/oauth2/register"
    // or "/register" — confirmed by reading that stripping logic, not
    // assumed. DCR (allowDynamicClientRegistration, below) is now enabled,
    // so this rule is actively protecting that endpoint, not just staged
    // for later.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/oauth2/register": { window: 3600, max: 5 },
        // Keyed by IP + path, same as every Better Auth rate-limit rule —
        // confirmed from createRateLimitKey's own call site
        // (better-auth/dist/api/rate-limiter/index.mjs:248), not
        // configurable per-rule. Covers both the authorization_code
        // exchange and refresh_token grants, since both share this one
        // endpoint. /oauth2/authorize is deliberately left on Better
        // Auth's own global default (Task 5H/5I) — not customized here.
        "/oauth2/token": { window: 60, max: 60 },
      },
    },

    // Recommended by the mcp() plugin's own docs: its own OAuth token
    // endpoint takes over this responsibility, so the core route is
    // redundant once mcp() is active.
    disabledPaths: ["/token"],

    // Gives every newly created user their own company (organization) and
    // an admin membership in it, so no tool ever has to ask which company a
    // user belongs to — see ensurePersonalOrganization above.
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

    plugins: [
      // Required by the mcp() plugin's own docs — mcp() signs tokens as
      // JWTs, and this prevents the jwt plugin from also setting its own
      // response header for them.
      jwt({ disableSettingJwtHeader: true }),

      mcp({
        // Must be a fixed HTTPS URL with no query/fragment/credentials —
        // loopback HTTP is explicitly allowed for local dev only (per the
        // option's own doc comment). Derived from the same env-sourced
        // BETTER_AUTH_URL as `baseURL` above, so the two can never drift
        // apart regardless of which environment this runs in.
        resource: getMcpResourceUrl(env),

        // Implemented in src/pages.ts (Task 5P) — minimal HTML+JS pages
        // that call the sign-in/sign-up/oauth2/continue/oauth2/consent
        // routes below to complete the flow mcp()'s own required fields
        // point at.
        loginPage: "/login",
        consentPage: "/consent",

        // DCR (RFC 7591, POST /oauth2/register) is on, as the README's own
        // sanctioned fallback to CIMD — CIMD is still deliberately not
        // composed here at all; see the module-level note below.
        // allowUnauthenticatedClientRegistration is also required: without
        // it, an anonymous registration request (no session — exactly what
        // Claude.ai/ChatGPT/MCP Inspector send before any user has signed
        // in) is rejected with 401, confirmed directly from
        // registerEndpoint's own source (@better-auth/oauth-provider/dist/
        // authorize-BNRNu0Vn.mjs:5357-5363): registration is authorized by
        // session, by a configured validateInitialAccessToken (not set
        // here), or by this flag — there is no fourth path. Protected by
        // the explicit, D1-backed rate limit above on this same path
        // (Task 5D); redirect-URI and client-metadata validation are
        // Better Auth's own (validateClientRedirectUri, same source file,
        // lines 5323-5349) and are not touched or weakened here.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),

      organization({
        // Better Auth's built-in default roles are owner/admin/member. The
        // README wants exactly member/admin, so the personal-org creator is
        // assigned "admin" instead of the default "owner" — "owner" is never
        // produced by anything we build, even though it still exists as a
        // possible value at the type level. A custom roles/ac override
        // wasn't needed to reach the two-role model this step asks for.
        creatorRole: "admin",
      }),

      // Local-only prototype (see auth0Configured above): genericOAuth and
      // its auth0() helper are both already part of the installed
      // "better-auth" package (confirmed directly from node_modules, not
      // assumed) — no new dependency. Its own account/session-creation
      // path (better-auth/dist/oauth2/link-account.mjs) never calls
      // password.hash/password.verify, confirmed by reading that file: a
      // user who signs in this way never triggers the scrypt cost that
      // causes this Worker's Cloudflare Free-plan CPU-limit errors on
      // ordinary email/password sign-up and sign-in.
      ...(auth0Configured
        ? [
            genericOAuth({
              config: [
                auth0({
                  clientId: auth0Env.AUTH0_CLIENT_ID!,
                  clientSecret: auth0Env.AUTH0_CLIENT_SECRET!,
                  domain: auth0Env.AUTH0_DOMAIN!,
                }),
              ],
            }),
          ]
        : []),
    ],
  });
  authBox.current = auth;
  return auth;
}

// CIMD is intentionally NOT composed here yet (no `cimd()` plugin added).
// Per the mcp() plugin's own docs, composing cimd() requires supplying a
// `fetchClientMetadataResource` transport — and Better Auth's docs state
// plainly that the default Node transport is unsafe on Workers: "Bun, Deno,
// Workers, and other runtimes must inject an equivalent transport that
// resolves each hostname once, rejects RFC 6890 special-use addresses, pins
// the approved address for the connection, and refuses redirects." Writing
// that transport is real security-sensitive implementation work, not a
// config flag, and this step's task explicitly defers it until that
// transport has been designed and reviewed. Until then, with both CIMD and
// DCR off, only pre-registered clients could complete the OAuth flow.

// The personal-organization-on-first-sign-in hook is implemented above
// (ensurePersonalOrganization, wired in via databaseHooks.user.create.after)
// and resolves what was previously unconfirmed here: whether a thrown error
// inside this hook fails the sign-up request. It does — traced directly to
// @better-auth/core/dist/context/transaction.mjs's runWithTransaction/
// queueAfterTransactionHook, which rethrows the first queued hook failure
// once pending hooks finish running, unless an `onAfterCommitHookError`
// option is configured (it isn't here). The idempotency guard inside
// ensurePersonalOrganization exists because of this: without it, a hook
// re-invoked for a user who already has a membership would hit the
// organization plugin's own slug-uniqueness check and fail the request,
// instead of being a safe no-op.
