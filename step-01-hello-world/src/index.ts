import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Called fresh for every request by createMcpHandler. Nothing created here
// may be kept outside this function, because no session is kept between
// requests on this stateless transport (MCP spec 2026-07-28).
function createServer() {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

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

  return server;
}

// Created once, at module level. createMcpHandler's default route is "/mcp",
// matching this step's required endpoint.
const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handler(request, env, ctx);
  },
};
