import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ConfigurationError } from "./types.js";
import { createPostgresMcpContext, createMcpServerFromContext } from "./mcp-core.js";

export async function startMcpServerHttp(): Promise<void> {
  const ctx = createPostgresMcpContext("http");
  try {
    await ctx.db.testConnection();

    const nodeServer = http.createServer(async (req, res) => {
      if (!req.url) {
        res.statusCode = 400;
        res.end("Bad Request");
        return;
      }

      if (req.method === "POST" && req.url.startsWith("/mcp")) {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c as Buffer));
        req.on("end", async () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = undefined;
          try {
            parsed = raw ? JSON.parse(raw) : undefined;
          } catch {
            // ignore parse error; transport validates
          }

          // Stateless mode: a fresh Server+Transport pair per request, as the
          // MCP SDK requires when sessionIdGenerator is undefined. Reusing one
          // pair makes every request after the first fail with 500.
          const server = createMcpServerFromContext(ctx);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          res.on("close", () => {
            transport.close().catch(() => {});
            server.close().catch(() => {});
          });

          try {
            await server.connect(transport);
            await transport.handleRequest(req, res, parsed);
          } catch (error) {
            ctx.logger.error("Error handling MCP request", error);
            if (!res.headersSent) {
              res.statusCode = 500;
              res.end();
            }
          }
        });
        return;
      }

      if (req.method === "GET" && req.url.startsWith("/mcp")) {
        // Spec allows 405 here, but Yandex AI Studio MCP Hub treats it as fatal
        // ("unexpected status code: 405"). Serve a compliant, empty SSE stream
        // with periodic keepalive comments instead (no server-initiated events
        // in stateless mode anyway).
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(": keepalive\n\n");
        const keepalive = setInterval(() => {
          res.write(": keepalive\n\n");
        }, 15000);
        req.on("close", () => clearInterval(keepalive));
        return;
      }

      if (req.method === "DELETE" && req.url.startsWith("/mcp")) {
        // Session termination: nothing to clean up in stateless mode.
        res.statusCode = 204;
        res.end();
        return;
      }

      res.statusCode = 404;
      res.end("Not Found");
    });

    const port = Number(process.env.PORT ?? 3000);
    nodeServer.listen(port, () => {
      ctx.logger.info(`PostgreSQL MCP HTTP Server listening on http://localhost:${port}/mcp`);
    });

    const shutdown = async (signal: string) => {
      ctx.logger.info(`Received ${signal}, shutting down gracefully...`);
      try {
        nodeServer.close();
        await ctx.db.close();
        ctx.logger.info("Shutdown complete");
        process.exit(0);
      } catch (error) {
        ctx.logger.error("Error during shutdown", error);
        process.exit(1);
      }
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (error) {
    ctx.logger.error("Failed to start http server", error);
    if (error instanceof ConfigurationError) {
      console.error(`Configuration Error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}
