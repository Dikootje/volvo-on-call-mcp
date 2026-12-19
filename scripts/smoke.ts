/**
 * Self-check: starts a mock Volvo (OIDC + API) on localhost, runs the built server over stdio against it,
 * and exercises login, token refresh, reads and commands. Exits non-zero on any failure.
 * Run with: npm test
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const VIN = "YV1XZK5V0R2000001";
const seen: { method: string; path: string; auth?: string; apiKey?: string; body: string }[] = [];
let tokenCounter = 0;
const vehicles = [{ vin: VIN }];
let revokeNext = false;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    let data = "";
    req.on("data", chunk => (data += chunk));
    req.on("end", () => resolve(data));
  });
}

const mock = createServer(async (req, res) => {
  const body = await readBody(req);
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const base = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  const send = (status: number, payload: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  seen.push({ method: req.method ?? "", path: url.pathname, auth: req.headers.authorization, apiKey: req.headers["vcc-api-key"] as string, body });

  if (url.pathname === "/.well-known/openid-configuration") {
    return send(200, { authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` });
  }
  if (url.pathname === "/token") {
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== "cid" || form.get("client_secret") !== "csecret") return send(401, { error: "invalid_client" });
    if (form.get("grant_type") === "authorization_code" && (form.get("code") !== "good-code" || !form.get("code_verifier"))) {
      return send(400, { error: "invalid_grant" });
    }
    if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") !== `refresh-${tokenCounter}`) {
      return send(400, { error: "invalid_grant" });
    }
    tokenCounter += 1;
    // The first token is already inside the 30 s refresh margin, so the next API call must refresh
    return send(200, {
      access_token: `access-${tokenCounter}`,
      refresh_token: `refresh-${tokenCounter}`,
      token_type: "Bearer",
      expires_in: tokenCounter === 1 ? 5 : 3600,
      scope: "openid conve:lock"
    });
  }

  if (req.headers.authorization !== `Bearer access-${tokenCounter}` || req.headers["vcc-api-key"] !== "apikey") {
    return send(401, { error: { message: "unauthorized" } });
  }
  if (revokeNext) {
    revokeNext = false;
    return send(401, { error: { message: "revoked" } });
  }
  const p = url.pathname;
  if (p === "/connected-vehicle/v2/vehicles") return send(200, { data: vehicles });
  if (p === `/connected-vehicle/v2/vehicles/${VIN}/doors`) return send(200, { data: { centralLock: { value: "LOCKED" } } });
  if (p === `/connected-vehicle/v2/vehicles/${VIN}/engine-status`) return send(200, { data: { engineStatus: { value: "STOPPED" } } });
  if (p === `/energy/v2/vehicles/${VIN}/state`) return send(200, { batteryChargeLevel: { value: 80 } });
  if (p === `/location/v1/vehicles/${VIN}/location`) return send(200, { data: { type: "Feature" } });
  if (p === `/connected-vehicle/v2/vehicles/${VIN}/commands/lock` && req.method === "POST") {
    return send(200, { data: { vin: VIN, invokeStatus: "COMPLETED", message: "" } });
  }
  if (p === `/connected-vehicle/v2/vehicles/${VIN}/commands/engine-start` && req.method === "POST") {
    return send(200, { data: { vin: VIN, invokeStatus: "RUNNING", echo: JSON.parse(body) } });
  }
  return send(404, { error: { message: "not found" } });
});

await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
const configDir = mkdtempSync(join(tmpdir(), "volvo-mcp-smoke-"));

async function connect(extraEnv: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "smoke-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: ["dist/index.js"],
      env: {
        ...getDefaultEnvironment(),
        VOLVO_MCP_CONFIG_DIR: configDir,
        VOLVO_API_HOST: base,
        VOLVO_AUTH_ISSUER: base,
        VCC_API_KEY: "apikey",
        VOLVO_CLIENT_ID: "cid",
        VOLVO_CLIENT_SECRET: "csecret",
        ...extraEnv
      }
    })
  );
  return client;
}

type Result = { isError?: boolean; content: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> };
const text = (r: Result) => r.content.map(c => c.text ?? "").join("\n");

try {
  const client = await connect();
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Result;

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), [
    "volvo_auth_complete",
    "volvo_auth_logout",
    "volvo_auth_start",
    "volvo_auth_status",
    "volvo_get_vehicle_data",
    "volvo_invoke_command",
    "volvo_list_vehicles",
    "volvo_set_default_vin"
  ]);

  // Not logged in: status says so, and API tools explain how to log in
  assert.equal((await call("volvo_auth_status")).structuredContent?.authenticated, false);
  const unauth = await call("volvo_list_vehicles");
  assert.equal(unauth.isError, true);
  assert.match(text(unauth), /volvo_auth_start/);

  // Login: PKCE parameters in the URL, wrong state rejected, right callback accepted
  const start = await call("volvo_auth_start");
  const authUrl = new URL(start.structuredContent?.authorization_url as string);
  assert.equal(authUrl.searchParams.get("client_id"), "cid");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok(authUrl.searchParams.get("code_challenge"));
  assert.match(authUrl.searchParams.get("scope") ?? "", /conve:lock/);
  const state = authUrl.searchParams.get("state");

  const forged = await call("volvo_auth_complete", { callback_url: "http://127.0.0.1:1410/callback?code=good-code&state=forged" });
  assert.equal(forged.isError, true);
  const done = await call("volvo_auth_complete", { callback_url: `http://127.0.0.1:1410/callback?code=good-code&state=${state}` });
  assert.ok(!done.isError, text(done));
  assert.ok(!text(done).includes("access-1"), "tokens must not be returned to the model");

  // Token file is private
  assert.equal(statSync(join(configDir, "state.json")).mode & 0o777, 0o600);

  // First API call refreshes (token 1 is inside the margin) and auto-selects the only vehicle
  const list = await call("volvo_list_vehicles");
  assert.ok(!list.isError, text(list));
  assert.deepEqual(list.structuredContent, { vins: [VIN], default_vin: VIN });
  assert.equal(tokenCounter, 2, "expiring token should have been refreshed exactly once");

  // Several resources in one call across the three APIs; an unsupported one is reported, not fatal
  const data = await call("volvo_get_vehicle_data", { resources: ["doors", "energy_state", "location", "fuel"] });
  assert.ok(!data.isError, text(data));
  const payload = data.structuredContent as { vin: string; results: Record<string, unknown>; errors: Record<string, string> };
  assert.equal(payload.vin, VIN);
  assert.deepEqual(payload.results.doors, { centralLock: { value: "LOCKED" } });
  assert.deepEqual(payload.results.energy_state, { batteryChargeLevel: { value: 80 } });
  assert.deepEqual(Object.keys(payload.errors), ["fuel"]);
  assert.match(payload.errors.fuel, /404/);

  // A 401 on a token that is not yet due triggers one refresh and a retry
  revokeNext = true;
  const retried = await call("volvo_get_vehicle_data", { resources: ["engine_status"] });
  assert.ok(!retried.isError, text(retried));
  assert.equal(tokenCounter, 3);

  // Commands
  const lock = await call("volvo_invoke_command", { command: "lock" });
  assert.equal((lock.structuredContent?.result as { invokeStatus: string }).invokeStatus, "COMPLETED");
  const engine = await call("volvo_invoke_command", { command: "engine-start", runtime_minutes: 5 });
  assert.deepEqual((engine.structuredContent?.result as { echo: unknown }).echo, { runtimeMinutes: 5 });
  assert.equal((await call("volvo_invoke_command", { command: "engine-start" })).isError, true);
  assert.equal((await call("volvo_invoke_command", { command: "lock", runtime_minutes: 5 })).isError, true);
  assert.equal((await call("volvo_invoke_command", { command: "open-sunroof" })).isError, true);
  assert.equal((await call("volvo_get_vehicle_data", { resources: ["doors"], vin: "short" })).isError, true);

  // Default VIN must belong to the account
  assert.equal((await call("volvo_set_default_vin", { vin: "YV1XZK5V0R2999999" })).isError, true);

  await call("volvo_auth_logout");
  assert.equal(JSON.parse(readFileSync(join(configDir, "state.json"), "utf8")).session, undefined);
  await client.close();

  // Read-only mode hides the command tool
  const readOnly = await connect({ VOLVO_READ_ONLY: "true" });
  const names = (await readOnly.listTools()).tools.map(t => t.name);
  assert.ok(!names.includes("volvo_invoke_command"));
  assert.equal(names.length, 7);
  await readOnly.close();

  // Every API request carried the API key
  const apiCalls = seen.filter(r => r.path.includes("/vehicles"));
  assert.ok(apiCalls.length > 0 && apiCalls.every(r => r.apiKey === "apikey"));

  console.error("Smoke test passed");
} finally {
  mock.close();
  rmSync(configDir, { recursive: true, force: true });
}
