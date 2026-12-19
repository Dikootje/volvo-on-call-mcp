#!/usr/bin/env node
/**
 * MCP server for the Volvo Cars Connected Vehicle, Energy and Location APIs.
 *
 *   volvo-on-call-mcp          serve over stdio (default), or Streamable HTTP when TRANSPORT=http
 *   volvo-on-call-mcp login    interactive Volvo ID login with a local callback listener
 */
import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { NextFunction, Request, Response } from "express";
import { Auth } from "./auth.js";
import { loadConfig } from "./config.js";
import { Store } from "./store.js";
import { registerTools } from "./tools.js";
import { VolvoClient } from "./volvo.js";

// Shared by every server instance
const config = loadConfig();
const store = new Store(config.configDir);
const auth = new Auth(config, store);
const volvo = new VolvoClient(config, auth, store);

function createServer(): McpServer {
  const server = new McpServer({ name: "volvo-on-call-mcp", version: "0.1.0" });
  registerTools(server, { config, store, auth, volvo });
  return server;
}

/** Opens a listener on the redirect URI, prints the authorization URL, and waits for the browser to come back. */
async function login(): Promise<void> {
  const redirect = new URL(config.redirectUri);
  const authorizationUrl = await auth.startLogin();

  const callback = new Promise<string>((resolve, reject) => {
    const listener = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", redirect.origin);
      if (url.pathname !== redirect.pathname) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("Volvo login received. You can close this tab and return to the terminal.");
      listener.close();
      resolve(url.toString());
    });
    listener.on("error", reject);
    listener.listen(Number(redirect.port), redirect.hostname === "localhost" ? "127.0.0.1" : redirect.hostname);
    setTimeout(() => {
      listener.close();
      reject(new Error("Timed out after 5 minutes waiting for the Volvo login callback."));
    }, 5 * 60_000).unref();
  });

  console.error(`Open this URL in a browser on this machine and sign in:\n\n${authorizationUrl}\n\nWaiting for the callback on ${config.redirectUri} ...`);
  const session = await auth.completeLogin(await callback);
  console.error(`Logged in. Tokens saved in ${config.configDir}. Scopes: ${session.scope ?? "(not reported)"}`);
}

function serveHttp(): void {
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT ?? 3000);
  const token = process.env.MCP_BEARER_TOKEN?.trim();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const allowedHosts = process.env.MCP_ALLOWED_HOSTS?.split(",").map(h => h.trim()).filter(Boolean);

  if (!loopback && !token) {
    console.error("Refusing to listen beyond localhost without MCP_BEARER_TOKEN: this server can unlock a car.");
    process.exit(1);
  }

  const app = createMcpExpressApp(loopback ? { host } : { host, allowedHosts });
  const nodeHandler = toNodeHandler(createMcpHandler(createServer));

  const requireToken = (req: Request, res: Response, next: NextFunction): void => {
    if (!token) return next();
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(token);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "invalid_token" });
  };

  app.all("/mcp", requireToken, (req, res) => void nodeHandler(req, res, req.body));
  app.listen(port, host, () => {
    console.error(`volvo-on-call-mcp listening on http://${host}:${port}/mcp${token ? " (bearer token required)" : ""}`);
  });
}

if (process.argv[2] === "login") {
  login().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
} else if (process.env.TRANSPORT === "http") {
  serveHttp();
} else {
  serveStdio(createServer);
  console.error("volvo-on-call-mcp running on stdio"); // stderr: stdout carries the protocol
}
