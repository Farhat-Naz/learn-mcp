import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyAuthSchema, connectedAuthenticatedClient } from "./helpers/authenticated-mcp-client";

// 20 distinct words with no shared prefixes, so a substring check below can
// never pass by accident (unlike "Name-1" being a substring of "Name-10").
const NAMES = [
  "Amber", "Birch", "Falcon", "Indigo", "Marble",
  "Nectar", "Opal", "Pumpkin", "Quartz", "Quokka",
  "Raven", "Saffron", "Tundra", "Umbrella", "Velvet",
  "Walrus", "Xenon", "Yonder", "Zebra", "Zinnia",
];

// /mcp now requires a real, signed-in OAuth session (Step 04). This test
// file's own isolated local D1 starts out unmigrated, so the Better Auth
// schema is applied once before any test runs — same approach the other
// migrated test files already use for their own, separate local D1
// instances.
beforeAll(async () => {
  await applyAuthSchema(env);
});

describe("greet statelessness", () => {
  it("keeps 20 concurrent calls isolated, proving no state is shared between requests", async () => {
    // One genuinely authenticated client (one real signed-in user, one real
    // OAuth token, one real requireMcpAuth check per call below) — the same
    // single client the original test used, so the 20 calls below still
    // race against each other exactly as before; only how the client itself
    // got connected has changed.
    const client = await connectedAuthenticatedClient(env, { clientName: "step-01-test-client" });

    const results = await Promise.all(
      NAMES.map((name) => client.callTool({ name: "greet", arguments: { name } })),
    );

    results.forEach((result, i) => {
      expect(result.isError).toBeFalsy();
      const text = (result.content as Array<{ type: string; text?: string }>)
        .map((block) => block.text ?? "")
        .join("");

      // The response must contain its own name...
      expect(text).toContain(NAMES[i]);

      // ...and no other concurrent call's name. If McpServer were created
      // once at module level instead of per request, a race here could leak
      // one call's input/output into another's response.
      NAMES.forEach((otherName, j) => {
        if (j !== i) expect(text).not.toContain(otherName);
      });
    });

    await client.close();
  });
});
