import http from "node:http";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { ConfigurationError } from "./types.js";
import { createPostgresMcpContext, createMcpServerFromContext } from "./mcp-core.js";

export async function startMcpServerHttp(): Promise<void> {
  const ctx = createPostgresMcpContext("http");
  try {
    await ctx.db.testConnection();

    // Stateful Streamable HTTP (official MCP SDK pattern):
    // a session (Server+Transport pair) is created on `initialize` and looked up
    // by the `mcp-session-id` header afterwards. The db pool/logger/validator
    // in `ctx` are shared across sessions.
    const transports: Record<string, StreamableHTTPServerTransport> = {};

    const readBody = (req: http.IncomingMessage): Promise<unknown> =>
      new Promise((resolve) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c as Buffer));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            resolve(raw ? JSON.parse(raw) : undefined);
          } catch {
            resolve(undefined); // transport validates
          }
        });
      });

    const nodeServer = http.createServer(async (req, res) => {
      if (!req.url) {
        res.statusCode = 400;
        res.end("Bad Request");
        return;
      }
      if (!req.url.startsWith("/mcp")) {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }

      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      try {
        if (req.method === "POST") {
          const parsed = await readBody(req);

          let transport: StreamableHTTPServerTransport;
          if (sessionId && transports[sessionId]) {
            transport = transports[sessionId];
          } else if (!sessionId && isInitializeRequest(parsed)) {
            transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (id) => {
                transports[id] = transport;
                ctx.logger.info(`MCP session initialized: ${id}`);
              },
            });
            transport.onclose = () => {
              if (transport.sessionId) delete transports[transport.sessionId];
            };
            const server = createMcpServerFromContext(ctx);
            await server.connect(transport);
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32000, message: "Bad Request: no valid session ID provided" },
                id: null,
              }),
            );
            return;
          }

          await transport.handleRequest(req, res, parsed);
          return;
        }

        if (req.method === "GET") {
          if (sessionId && transports[sessionId]) {
            // Session-bound SSE stream — handled by the SDK transport.
            await transports[sessionId].handleRequest(req, res);
            return;
          }
          // Tolerant fallback for clients probing GET without a session:
          // a compliant, empty keepalive SSE stream (405 breaks Yandex MCP Hub).
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          });
          res.write(": keepalive\n\n");
          const keepalive = setInterval(() => res.write(": keepalive\n\n"), 15000);
          req.on("close", () => clearInterval(keepalive));
          return;
        }

        if (req.method === "DELETE") {
          if (sessionId && transports[sessionId]) {
            await transports[sessionId].handleRequest(req, res);
            return;
          }
          res.statusCode = 204;
          res.end();
          return;
        }

        res.statusCode = 405;
        res.end("Method Not Allowed");
      } catch (error) {
        ctx.logger.error("Error handling MCP request", error);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end();
        }
      }
    });

    const port = Number(process.env.PORT ?? 3000);
    nodeServer.listen(port, () => {
      ctx.logger.info(`PostgreSQL MCP HTTP Server listening on http://localhost:${port}/mcp`);
    });

    const shutdown = async (signal: string) => {
      ctx.logger.info(`Received ${signal}, shutting down gracefully...`);
      try {
        for (const t of Object.values(transports)) {
          await t.close().catch(() => {});
        }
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
