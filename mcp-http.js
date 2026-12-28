// HTTP routes for the MCP transports. Kept separate from index.js so they can
// be tested over real HTTP without starting the server.
import crypto from "crypto";
import express from "express";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { logValue } from "./security.js";

export function getBaseUrl(req) {
  return `${req.protocol}://${req.get("host")}`;
}

// Returns authenticate(req, res): the user id for a valid bearer token, or
// null after answering 401. One auth path for the whole MCP surface.
export function createAuthenticator(tokens, clients) {
  return function authenticate(req, res) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
    const tokenEntry = token ? tokens.lookupAccess(token) : null;
    const client = tokenEntry ? clients.get(tokenEntry.clientId) : null;
    const userId = client ? client.userId : null;

    if (!userId) {
      console.warn(`${req.method} ${req.path} rejected: ${token ? "invalid or expired token" : "no bearer token"}`);
      res.set("WWW-Authenticate", `Bearer resource_metadata="${getBaseUrl(req)}/.well-known/oauth-protected-resource"`);
      res.status(401).send("Unauthorized");
      return null;
    }
    return userId;
  };
}

function wantsEventStream(req) {
  return (req.headers.accept || "").toLowerCase().includes("text/event-stream");
}

export function mountMcpRoutes(app, { authenticate, createServer }) {
  // The server offers no standalone stream and has no session to terminate,
  // which the streamable HTTP spec answers with 405.
  function refuseMethod(req, res) {
    if (!authenticate(req, res)) return;
    res.set("Allow", "POST").status(405).send("Method Not Allowed");
  }

  // Health check, unless a streamable HTTP client asks for a stream.
  app.get("/", (req, res) => {
    if (wantsEventStream(req)) return refuseMethod(req, res);
    res.status(200).send("Onyx MCP Connector is online");
  });

  // Legacy HTTP+SSE transport (MCP protocol 2024-11-05): GET opens a
  // long-lived stream, subsequent messages arrive via POST /messages/:sessionId.
  const activeTransports = new Map();

  app.get("/sse", async (req, res) => {
    // Only streamable HTTP clients send these headers on a GET.
    if (wantsEventStream(req) && (req.headers["mcp-protocol-version"] || req.headers["mcp-session-id"])) {
      return refuseMethod(req, res);
    }

    const userId = authenticate(req, res);
    if (!userId) return;

    const sessionId = crypto.randomUUID();

    const transport = new SSEServerTransport(`/messages/${sessionId}`, res);
    activeTransports.set(sessionId, transport);

    transport.onclose = () => {
      console.log(`Transport closed for session ${sessionId}`);
      activeTransports.delete(sessionId);
    };

    const server = createServer(userId);

    try {
      await server.connect(transport);
      console.log(`New MCP connection established for user ${userId} (Session: ${sessionId})`);
    } catch (error) {
      console.error("Failed to connect to MCP transport:", error);
      res.status(500).send("MCP Connection Error");
    }
  });

  app.post("/messages/:sessionId", async (req, res) => {
    const sessionId = req.params.sessionId;
    const transport = activeTransports.get(sessionId);

    if (transport) {
      await transport.handlePostMessage(req, res);
    } else {
      console.warn(`404 Warning: Message received for unknown session: ${logValue(sessionId)}`);
      res.status(404).send("Session not found or expired.");
    }
  });

  // Streamable HTTP transport (MCP protocol 2025-03-26+), mounted at both /sse
  // and / because clients use either. It is stateless: every request gets its
  // own server and transport bound to the authenticated user, and any
  // Mcp-Session-Id sent by a client is ignored, so a restart loses nothing.
  app.post(["/sse", "/"], express.json(), async (req, res) => {
    const userId = authenticate(req, res);
    if (!userId) return;

    try {
      const server = createServer(userId);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      // Closing the server also closes its transport.
      res.on("close", () => server.close());
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("Failed to handle MCP request:", error);
      if (!res.headersSent) res.status(500).send("MCP Request Error");
    }
  });

  app.delete(["/sse", "/"], refuseMethod);
}
