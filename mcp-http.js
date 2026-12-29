// HTTP routes for the MCP transports. Kept separate from index.js so they can
// be tested over real HTTP without starting the server.
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { logValue } from "./security.js";
import { formatError } from "./http-headers.js";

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

// DNS rebinding protection: with a non-empty list, only those hostnames (any
// port) are accepted. With an empty list every request passes.
function restrictHosts(allowedHosts) {
  if (allowedHosts.length === 0) return (req, res, next) => next();
  const validate = hostHeaderValidation(allowedHosts);
  return (req, res, next) => {
    let allowed = false;
    validate(req, res, () => { allowed = true; });
    if (allowed) return next();
    console.warn(`${req.method} ${req.path} rejected: host ${logValue(req.headers.host)} is not in MCP_ALLOWED_HOSTS`);
  };
}

export function mountMcpRoutes(app, { authenticate, createServer, allowedHosts = [] }) {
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

  app.get("/sse", refuseMethod);

  // Runs before the body parser, so a request without a valid token is refused
  // without its body being read. There is deliberately no rate limit on those
  // refusals: the check is a hash lookup, and a limit keyed on a shared proxy
  // address could block legitimate clients.
  function requireToken(req, res, next) {
    const userId = authenticate(req, res);
    if (!userId) return;
    res.locals.userId = userId;
    next();
  }

  // Streamable HTTP transport (MCP protocol 2025-03-26+), mounted at both /sse
  // and / because clients use either. It is stateless: every request gets its
  // own server and transport bound to the authenticated user, and any
  // Mcp-Session-Id sent by a client is ignored, so a restart loses nothing.
  app.post(["/sse", "/"], restrictHosts(allowedHosts), requireToken, express.json(), async (req, res) => {
    try {
      const server = createServer(res.locals.userId);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      // Closing the server also closes its transport.
      res.on("close", () => server.close());
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error(`Failed to handle MCP request: ${formatError(error)}`);
      if (!res.headersSent) res.status(500).send("MCP Request Error");
    }
  });

  app.delete(["/sse", "/"], refuseMethod);
}
