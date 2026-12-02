import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// Miniflare needs WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE as
// a real process env var to proxy the hyperdrive binding locally — it
// won't leave a declared binding unconfigured, it errors ("no local
// hyperdrive connection string") without this. `--env-file=.dev.vars`
// (used by the npm scripts that run plain Node) never reaches vitest's own
// process, so this file loads .dev.vars itself, before cloudflareTest()
// configures the pool.
try {
  for (const line of readFileSync(".dev.vars", "utf8").split("\n")) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match && !(match[1] in process.env)) process.env[match[1]] = match[2];
  }
} catch {
  // .dev.vars is gitignored and may not exist in every environment that
  // imports this config (e.g. a fresh checkout before local setup); the
  // tests that need these vars already fail with a clear message of their
  // own when they're missing, so this silently does nothing instead of
  // blocking config loading entirely.
}

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // Step 6's sales/order tests open real pg connections straight to Neon
  // (no Hyperdrive pooling exists locally) — some open two sequentially
  // (compare_designs reads flat and normalized data separately), and each
  // real TCP+TLS+Postgres handshake over the network is slow enough that
  // the 5s default occasionally times out. 20s gives real round trips
  // headroom without masking an actually-hanging test.
  test: { testTimeout: 20000 },
});
