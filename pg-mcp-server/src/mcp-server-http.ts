import http from "node:http";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { ConfigurationError } from "./types.js";
import { createPostgresMcpContext, createMcpServerFromContext } from "./mcp-core.js";

/**
 * Dual-transport MCP HTTP server (official SDK backwards-compatibility pattern):
 *
 * 1. Streamable HTTP (2025-03-26): POST initialize -> session via `mcp-session-id`
 *    header; subsequent POST/GET/DELETE routed by that header.
 * 2. Legacy HTTP+SSE (2024-11-05): GET /mcp (no session header) -> SSE stream that
 *    immediately emits an `endpoint` event; client POSTs messages to
 *    /mcp?sessionId=..., responses flow back over the SSE stream.
 *    (Yandex AI Studio MCP Hub uses this flow: it only ever opens GET first.)
 */
export async function startMcpServerHttp(): Promise<void> {
  const ctx = createPostgresMcpContext("http");
  try {
    await ctx.db.testConnection();

    const streamableTransports: Record<string, StreamableHTTPServerTransport> = {};
    const sseTransports: Record<string, SSEServerTransport> = {};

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
      const url = new URL(req.url, "http://localhost");
      if (!url.pathname.startsWith("/mcp")) {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }

      const streamableSessionId = req.headers["mcp-session-id"] as string | undefined;
      const sseSessionId = url.searchParams.get("sessionId");

      try {
        if (req.method === "POST") {
          // Legacy HTTP+SSE: message for an existing GET stream.
          if (sseSessionId) {
            const sse = sseTransports[sseSessionId];
            if (!sse) {
              res.statusCode = 404;
              res.end("Unknown SSE session");
              return;
            }
            const parsed = await readBody(req);
            await sse.handlePostMessage(req, res, parsed);
            return;
          }

          // Streamable HTTP.
          const parsed = await readBody(req);
          let transport: StreamableHTTPServerTransport;
          if (streamableSessionId && streamableTransports[streamableSessionId]) {
            transport = streamableTransports[streamableSessionId];
          } else if (!streamableSessionId && isInitializeRequest(parsed)) {
            transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (id) => {
                streamableTransports[id] = transport;
                ctx.logger.info(`Streamable HTTP session initialized: ${id}`);
              },
            });
            transport.onclose = () => {
              if (transport.sessionId) delete streamableTransports[transport.sessionId];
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
          // Streamable HTTP: session-bound standalone stream.
          if (streamableSessionId && streamableTransports[streamableSessionId]) {
            await streamableTransports[streamableSessionId].handleRequest(req, res);
            return;
          }
          // Legacy HTTP+SSE: open stream, SDK emits the `endpoint` event itself.
          const sse = new SSEServerTransport("/mcp", res);
          sseTransports[sse.sessionId] = sse;
          ctx.logger.info(`Legacy SSE session opened: ${sse.sessionId}`);
          res.on("close", () => {
            delete sseTransports[sse.sessionId];
            ctx.logger.info(`Legacy SSE session closed: ${sse.sessionId}`);
          });
          const server = createMcpServerFromContext(ctx);
          await server.connect(sse); // connect() starts the transport and sends `endpoint`
          return;
        }

        if (req.method === "DELETE") {
          if (streamableSessionId && streamableTransports[streamableSessionId]) {
            await streamableTransports[streamableSessionId].handleRequest(req, res);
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
        for (const t of Object.values(streamableTransports)) {
          await t.close().catch(() => {});
        }
        for (const t of Object.values(sseTransports)) {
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
