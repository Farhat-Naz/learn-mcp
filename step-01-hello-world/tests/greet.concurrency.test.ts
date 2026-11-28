import { describe, expect, it } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index";

// 20 distinct words with no shared prefixes, so a substring check below can
// never pass by accident (unlike "Name-1" being a substring of "Name-10").
const NAMES = [
  "Amber", "Birch", "Falcon", "Indigo", "Marble",
  "Nectar", "Opal", "Pumpkin", "Quartz", "Quokka",
  "Raven", "Saffron", "Tundra", "Umbrella", "Velvet",
  "Walrus", "Xenon", "Yonder", "Zebra", "Zinnia",
];

// Routes the MCP client's HTTP calls straight into our own Worker's fetch
// handler, in-process, instead of a real network socket. Each call gets a
// fresh ExecutionContext, matching how a real Worker invocation behaves.
const inProcessFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
};

describe("greet statelessness", () => {
  it("keeps 20 concurrent calls isolated, proving no state is shared between requests", async () => {
    const client = new Client({ name: "step-01-test-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), {
      fetch: inProcessFetch,
    });
    await client.connect(transport);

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
