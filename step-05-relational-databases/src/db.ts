import { neon } from "@neondatabase/serverless";

// @neondatabase/serverless's neon() sends each query as its own HTTPS
// request (https://neon.tech/docs/serverless/serverless-driver), so it
// needs no persistent TCP socket. Workers can't open raw TCP sockets at
// all without Hyperdrive, which this step doesn't add until step 6 — so
// this, not node-postgres or plain pg, is what makes Neon reachable from
// the Worker today.
//
// Called fresh per request, never cached at module level: Cloudflare may
// run many copies of this Worker, and each must read DATABASE_URL from
// its own request's env, not a stale closure built from a different one
// (the same reasoning as currentEnv()/envStorage in src/index.ts).
export function getDb(env: Env) {
  return neon(env.DATABASE_URL);
}
