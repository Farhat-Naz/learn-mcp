// Minimal, framework-free login/signup/consent pages (Task 5P). This Worker
// has no templating/UI framework, so these are plain HTML with inline JS —
// consistent with the project's existing style of raw Request/Response
// handling in src/index.ts. Each page's only job is to call Better Auth's
// own already-secured API routes (sign-in/sign-up, then oauth2/continue or
// oauth2/consent) and follow the `url` they return; none of the actual
// authentication, session, signature, or consent logic is reimplemented
// here — see the long comment in getOAuthQueryHandoff below for exactly
// which query string these pages must pass through unmodified and why.
//
// Every user-controlled value shown on these pages (client_id, scope, any
// query parameter) is rendered with `textContent`, never `innerHTML` or
// string-interpolated into markup, so a crafted query value can never
// execute as HTML/script in the browser.

function htmlResponse(body: string): Response {
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// Shared by all three pages: the oauth-provider plugin redirects here with
// the *original* authorize request's query parameters, re-signed (`sig`,
// `exp`, plus Better Auth's own bookkeeping params) so a later POST back to
// /api/auth/oauth2/continue or /api/auth/oauth2/consent can prove this is
// genuinely the same request, not something a client forged client-side.
// Confirmed directly from @better-auth/oauth-provider's own source
// (dist/authorize-*.mjs): a `before` hook on every request carrying a body
// field named `oauth_query` re-verifies that signature itself
// (verifyOAuthQueryParams) before oauth2/continue or oauth2/consent ever
// run — so this file does no verification of its own, and must forward the
// exact, untouched query string (including `sig`) it was given. Visiting
// one of these pages directly (no oauth flow in progress) just yields an
// empty query string, which both pages treat as "finish without an OAuth
// continuation" rather than an error.
const OAUTH_QUERY_SCRIPT = `
  const rawQuery = location.search.startsWith('?') ? location.search.slice(1) : location.search;
  async function continueOAuthIfPresent() {
    if (!rawQuery) return { ok: true, url: null };
    const res = await fetch('/api/auth/oauth2/continue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ selected: true, oauth_query: rawQuery }),
    });
    if (!res.ok) return { ok: false, url: null };
    const data = await res.json().catch(() => null);
    return { ok: true, url: data && typeof data.url === 'string' ? data.url : null };
  }
`;

export function renderLoginPage(): Response {
  return htmlResponse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Sign in</title>
</head>
<body>
<h1>Sign in</h1>
<form id="login-form">
  <p><input name="email" type="email" required autocomplete="email" placeholder="Email"></p>
  <p><input name="password" type="password" required autocomplete="current-password" placeholder="Password"></p>
  <p><button type="submit">Sign in</button></p>
</form>
<p id="login-error" role="alert"></p>
<p>No account? <a id="signup-link" href="/signup">Sign up</a></p>
<p>
  <button type="button" id="auth0-signin">Sign in with Auth0</button>
</p>
<script>
${OAUTH_QUERY_SCRIPT}
  document.getElementById('signup-link').href = '/signup' + location.search;
  // Local-only Auth0 OIDC prototype: always rendered — this page has no
  // access to the auth0Configured check in src/auth.ts (renderLoginPage()
  // takes no env/request, by design, so this file's boundary with
  // src/index.ts stays unchanged). If the provider isn't configured
  // server-side, /api/auth/sign-in/social answers PROVIDER_NOT_FOUND and
  // this just shows that as a normal error, same as a wrong password
  // does above — never a crash.
  document.getElementById('auth0-signin').addEventListener('click', async () => {
    errorEl.textContent = '';
    const res = await fetch('/api/auth/sign-in/social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      // location.search (not stripped of its leading '?', unlike rawQuery
      // above) carries the MCP client's own pending oauth_query straight
      // through Auth0's external round trip: Better Auth signs callbackURL
      // into its own state parameter and redirects back to exactly this
      // string once Auth0 finishes, landing back on /login with the same
      // query string, where continueOAuthIfPresent() above picks the MCP
      // flow back up exactly as it already does after a password sign-in.
      body: JSON.stringify({ provider: 'auth0', callbackURL: location.pathname + location.search }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data.url !== 'string') {
      errorEl.textContent = (data && data.message) || 'Could not start Auth0 sign-in.';
      return;
    }
    location.href = data.url;
  });
  const form = document.getElementById('login-form');
  const errorEl = document.getElementById('login-error');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorEl.textContent = '';
    const email = form.email.value;
    const password = form.password.value;
    const signInRes = await fetch('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email, password }),
    });
    if (!signInRes.ok) {
      // Deliberately generic: never reveals whether the email itself is
      // registered, only that this combination didn't work.
      errorEl.textContent = 'Invalid email or password.';
      return;
    }
    const continuation = await continueOAuthIfPresent();
    if (!continuation.ok) {
      errorEl.textContent = 'Signed in, but could not continue authorization. Please try again.';
      return;
    }
    if (continuation.url) {
      location.href = continuation.url;
    } else {
      document.body.textContent = 'Signed in.';
    }
  });
</script>
</body>
</html>`);
}

export function renderSignupPage(): Response {
  return htmlResponse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Sign up</title>
</head>
<body>
<h1>Sign up</h1>
<form id="signup-form">
  <p><input name="name" type="text" required autocomplete="name" placeholder="Name"></p>
  <p><input name="email" type="email" required autocomplete="email" placeholder="Email"></p>
  <p><input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="Password (min 8 characters)"></p>
  <p><button type="submit">Sign up</button></p>
</form>
<p id="signup-error" role="alert"></p>
<p>Already have an account? <a id="login-link" href="/login">Sign in</a></p>
<script>
${OAUTH_QUERY_SCRIPT}
  document.getElementById('login-link').href = '/login' + location.search;
  const form = document.getElementById('signup-form');
  const errorEl = document.getElementById('signup-error');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorEl.textContent = '';
    const name = form.name.value;
    const email = form.email.value;
    const password = form.password.value;
    const signUpRes = await fetch('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ name, email, password }),
    });
    if (!signUpRes.ok) {
      const data = await signUpRes.json().catch(() => null);
      errorEl.textContent = (data && data.message) || 'Could not create account.';
      return;
    }
    // Sign-up never establishes a session itself here (autoSignIn is off,
    // on purpose — see src/auth.ts), including for an email that already
    // has an account, so this always needs an explicit sign-in next. If the
    // email was already registered, this fails the same generic way a
    // wrong password would, never revealing which case it was.
    const signInRes = await fetch('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email, password }),
    });
    if (!signInRes.ok) {
      errorEl.textContent = 'Could not sign in. If you already have an account, try signing in instead.';
      return;
    }
    const continuation = await continueOAuthIfPresent();
    if (!continuation.ok) {
      errorEl.textContent = 'Signed in, but could not continue authorization. Please try again.';
      return;
    }
    if (continuation.url) {
      location.href = continuation.url;
    } else {
      document.body.textContent = 'Account created and signed in.';
    }
  });
</script>
</body>
</html>`);
}

export function renderConsentPage(): Response {
  return htmlResponse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Authorize access</title>
</head>
<body>
<h1>Authorize access</h1>
<p>
  <strong id="consent-client-name"></strong>
  <em id="consent-client-name-label"></em>
</p>
<p>Client ID: <code id="consent-client-id"></code></p>
<p>
  Requesting access to:
  <span id="consent-scope"></span>
</p>
<p>
  <button id="consent-allow">Allow</button>
  <button id="consent-deny">Deny</button>
</p>
<p id="consent-error" role="alert"></p>
<script>
  const rawQuery = location.search.startsWith('?') ? location.search.slice(1) : location.search;
  const params = new URLSearchParams(rawQuery);
  const clientId = params.get('client_id') || '';
  // textContent only, everywhere on this page — client_id, scope, and the
  // fetched client_name all come from data a self-registering caller
  // supplied (query string or Dynamic Client Registration), so none of it
  // is ever interpreted as markup, and the "Unverified application name"
  // label always lives in its own element/text node, never concatenated
  // into the same string as the untrusted name — so a crafted client_name
  // can't visually merge with or spoof that label.
  document.getElementById('consent-client-id').textContent = clientId || '(unknown)';
  document.getElementById('consent-scope').textContent = params.get('scope') || '(no scopes requested)';

  const nameEl = document.getElementById('consent-client-name');
  const nameLabelEl = document.getElementById('consent-client-name-label');

  // GET /api/auth/oauth2/public-client?client_id=... (Better Auth's own
  // oauth-provider plugin) returns only publicly-safe client fields, never
  // a secret — confirmed directly from its source (getClientPublicEndpoint
  // in @better-auth/oauth-provider): { client_id, client_name, client_uri,
  // logo_uri, contacts, tos_uri, policy_uri, ... }, or 404 "not_found" for
  // an unknown or disabled client. client_name is whatever the registering
  // caller self-asserted at DCR time (RFC 7591) — Better Auth performs no
  // identity verification of it, which is exactly why this page labels it
  // "Unverified" rather than presenting it as trustworthy.
  async function loadClientName() {
    if (!clientId) {
      nameEl.textContent = '(unknown client)';
      return;
    }
    nameEl.textContent = 'Loading…';
    try {
      const res = await fetch('/api/auth/oauth2/public-client?client_id=' + encodeURIComponent(clientId), {
        credentials: 'same-origin',
      });
      if (!res.ok) {
        // 404 (unknown/disabled client), 401 (no session yet), or any
        // other failure: fall back to showing just the client ID above,
        // which is already rendered regardless of this fetch's outcome.
        nameEl.textContent = '(application name unavailable)';
        return;
      }
      const data = await res.json().catch(() => null);
      const name = data && typeof data.client_name === 'string' ? data.client_name.trim() : '';
      if (name) {
        nameEl.textContent = name;
        nameLabelEl.textContent = '(Unverified application name — self-reported by the client, not checked by this server)';
      } else {
        nameEl.textContent = '(application name not provided)';
        nameLabelEl.textContent = '';
      }
    } catch {
      // Network error or similar — same safe fallback as a non-OK response.
      nameEl.textContent = '(application name unavailable)';
    }
  }
  loadClientName();

  const errorEl = document.getElementById('consent-error');
  async function respond(accept) {
    errorEl.textContent = '';
    const res = await fetch('/api/auth/oauth2/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ accept, oauth_query: rawQuery }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data && typeof data.url === 'string') {
      location.href = data.url;
    } else {
      errorEl.textContent = 'Could not record your response. Please try again.';
    }
  }
  document.getElementById('consent-allow').addEventListener('click', () => respond(true));
  document.getElementById('consent-deny').addEventListener('click', () => respond(false));
</script>
</body>
</html>`);
}

// Step 7, prompt 5: lets a signed-in user switch which company a *future*
// MCP connection speaks for. Requires the browser session cookie (checked
// by src/index.ts before calling this — this function only renders), not
// a bearer token: switching happens through the browser, between MCP
// connections, never inside a tool call (see TENANCY.md and
// switchActiveOrganization in src/auth.ts for why). Every company name is
// rendered with `textContent`, same XSS discipline as the other pages
// here, even though these particular names only ever come from this
// signed-in user's own memberships.
export function renderSwitchCompanyPage(companies: { id: string; name: string }[], activeOrgId: string | null): Response {
  return htmlResponse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Switch company</title>
</head>
<body>
<h1>Switch company</h1>
<p>Choose which company your <strong>next</strong> MCP connection will speak for. This does not change your current connection — reconnect your MCP client afterward to use the new company.</p>
<form id="switch-form">
  <div id="company-list"></div>
  <p><button type="submit">Set active company</button></p>
</form>
<p id="switch-result" role="status"></p>
<script>
  const companies = __COMPANIES_JSON__;
  const activeOrgId = __ACTIVE_ORG_JSON__;
  const listEl = document.getElementById("company-list");
  for (const company of companies) {
    const label = document.createElement("label");
    label.style.display = "block";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "organizationId";
    radio.value = company.id;
    if (company.id === activeOrgId) radio.checked = true;
    label.appendChild(radio);
    const text = document.createTextNode(" ");
    label.appendChild(text);
    const nameSpan = document.createElement("span");
    nameSpan.textContent = company.name + (company.id === activeOrgId ? " (current)" : "");
    label.appendChild(nameSpan);
    listEl.appendChild(label);
  }
  const form = document.getElementById("switch-form");
  const resultEl = document.getElementById("switch-result");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    resultEl.textContent = "";
    const organizationId = form.organizationId.value;
    if (!organizationId) return;
    const res = await fetch("/switch-company", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ organizationId }),
    });
    resultEl.textContent = res.ok
      ? "Active company updated. Reconnect your MCP client to use it."
      : "Could not switch companies. Please try again.";
  });
</script>
</body>
</html>`
    // Escaping "</" (not just "</script") is the standard-library-free way
    // to embed JSON inside an inline <script> block safely: it defeats a
    // company name containing a literal "</script>" (or any other closing
    // tag) from ever breaking out of this element, without changing the
    // JSON's meaning once JS parses it back.
    .replace("__COMPANIES_JSON__", JSON.stringify(companies).replace(/<\//g, "<\\/"))
    .replace("__ACTIVE_ORG_JSON__", JSON.stringify(activeOrgId).replace(/<\//g, "<\\/")));
}

