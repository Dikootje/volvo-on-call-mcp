import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Auth } from "./auth.js";
import type { Config } from "./config.js";
import { type Store, unixNow } from "./store.js";
import { COMMANDS, RESOURCE_NAMES, type ResourceName, type VolvoClient } from "./volvo.js";

export interface Deps {
  config: Config;
  store: Store;
  auth: Auth;
  volvo: VolvoClient;
}

const vinField = z
  .string()
  .regex(/^[A-Za-z0-9]{17}$/, "A VIN is 17 letters and digits")
  .optional()
  .describe("17-character VIN. Omit to use the default vehicle (the only vehicle, or the one set with volvo_set_default_vin).");

function json(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

export function registerTools(server: McpServer, { config, store, auth, volvo }: Deps): void {
  // ---- Authentication ----

  server.registerTool(
    "volvo_auth_status",
    {
      title: "Volvo login status",
      description:
        "Report whether the server is logged in to Volvo, when the access token expires, which scopes it has, which developer credentials are configured, and the known/default VINs. Makes no network request. Call this first when another tool reports an authentication problem.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async () => {
      const state = store.read();
      const session = state.session;
      return json({
        authenticated: Boolean(session),
        expires_at: session?.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
        access_token_expired: session?.expires_at !== undefined ? session.expires_at <= unixNow() : null,
        refresh_token_present: Boolean(session?.refresh_token),
        scope: session?.scope ?? null,
        credentials_configured: {
          VCC_API_KEY: Boolean(config.apiKey),
          VOLVO_CLIENT_ID: Boolean(config.clientId),
          VOLVO_CLIENT_SECRET: Boolean(config.clientSecret)
        },
        redirect_uri: config.redirectUri,
        default_vin: config.defaultVin ?? state.default_vin ?? null,
        known_vins: state.vins ?? [],
        commands_enabled: !config.readOnly
      });
    }
  );

  server.registerTool(
    "volvo_auth_start",
    {
      title: "Start Volvo login",
      description: `Start a Volvo ID login (OAuth authorization code + PKCE) and return the authorization URL.

Give the URL to the user: they open it in a browser and sign in. The browser then redirects to ${config.redirectUri}?code=...&state=..., which normally shows a connection error because nothing listens there. The user copies that full redirected URL from the address bar; pass it to volvo_auth_complete. The login expires after 15 minutes. Starting a new login invalidates an unfinished one.`,
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async () => {
      const authorizationUrl = await auth.startLogin();
      return json({
        authorization_url: authorizationUrl,
        redirect_uri: config.redirectUri,
        next_step:
          "Ask the user to open authorization_url, sign in, and paste back the full URL their browser was redirected to. Then call volvo_auth_complete with it."
      });
    }
  );

  server.registerTool(
    "volvo_auth_complete",
    {
      title: "Complete Volvo login",
      description:
        "Finish the login begun with volvo_auth_start by exchanging the authorization code for tokens, which are stored on the server's disk. Never guess the callback URL: it must come from the user's browser.",
      inputSchema: z.strictObject({
        callback_url: z
          .string()
          .min(1)
          .describe("The full URL the browser was redirected to after sign-in, e.g. 'http://127.0.0.1:1410/callback?code=abc&state=xyz'")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async ({ callback_url }) => {
      const session = await auth.completeLogin(callback_url);
      return json({
        authenticated: true,
        expires_at: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
        refresh_token_present: Boolean(session.refresh_token),
        scope: session.scope ?? null
      });
    }
  );

  server.registerTool(
    "volvo_auth_logout",
    {
      title: "Log out of Volvo",
      description: "Delete the stored Volvo tokens from the server's disk. The default VIN is kept. A new login is needed afterwards.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async () => {
      auth.logout();
      return json({ authenticated: false });
    }
  );

  // ---- Vehicles ----

  server.registerTool(
    "volvo_list_vehicles",
    {
      title: "List Volvo vehicles",
      description:
        "List the VINs of the vehicles linked to the logged-in Volvo ID. Returns only VINs; for model, year and colour call volvo_get_vehicle_data with resources=['details']. If the account has exactly one vehicle it becomes the default.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (_args, ctx) => {
      const { vins } = await volvo.listVehicles(ctx.mcpReq.signal);
      return json({ vins, default_vin: config.defaultVin ?? store.read().default_vin ?? null });
    }
  );

  server.registerTool(
    "volvo_set_default_vin",
    {
      title: "Set default Volvo vehicle",
      description:
        "Choose which vehicle the other tools use when vin is omitted. The VIN must belong to the logged-in account (checked against the Volvo API). The VOLVO_VIN environment variable, when set, still takes precedence.",
      inputSchema: z.strictObject({
        vin: z.string().regex(/^[A-Za-z0-9]{17}$/, "A VIN is 17 letters and digits").describe("VIN from volvo_list_vehicles")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ vin }, ctx) => {
      const wanted = vin.toUpperCase();
      const { vins } = await volvo.listVehicles(ctx.mcpReq.signal);
      if (!vins.includes(wanted)) {
        throw new Error(`VIN ${wanted} is not linked to this account. Available: ${vins.join(", ") || "none"}.`);
      }
      store.update(s => {
        s.default_vin = wanted;
      });
      return json({ default_vin: wanted, overridden_by_VOLVO_VIN: config.defaultVin ?? null });
    }
  );

  server.registerTool(
    "volvo_get_vehicle_data",
    {
      title: "Get Volvo vehicle data",
      description: `Read one or more kinds of data for a vehicle in a single call. Values come from Volvo's cloud and carry their own timestamps: they are the car's last report, not a live reading.

Resources:
  - details: model, model year, colour, gearbox, fuel type, images
  - doors: central lock state and each door, hood, tailgate, tank lid (open/closed)
  - windows: each window and the sunroof (open/closed/ajar)
  - odometer: total distance in km
  - fuel: fuel amount in litres, battery charge level
  - statistics: average fuel/energy consumption, average speed, trip meters, distance to empty
  - tyres: pressure warning per tyre
  - warnings: exterior light bulb failures
  - diagnostics: service warnings, distance/time to service, washer fluid
  - engine_diagnostics: oil level, coolant level warnings
  - engine_status: whether the engine is running
  - brakes: brake fluid level warning
  - energy_state: battery level, charging status, electric range, charger connection (EV/PHEV)
  - energy_capabilities: which energy_state fields this vehicle supports
  - location: last known GPS position and heading
  - commands: which remote commands this vehicle supports
  - command_accessibility: whether the car can currently receive commands

Examples:
  - "Is my car locked?" -> resources=["doors"]
  - "How much range do I have?" -> resources=["energy_state","statistics","fuel"]
  - "Where is my car?" -> resources=["location"]

Results are keyed by resource. A resource that fails (unsupported by the vehicle, missing scope) is reported under errors without failing the others.`,
      inputSchema: z.strictObject({
        resources: z.array(z.enum(RESOURCE_NAMES)).min(1).max(RESOURCE_NAMES.length).describe("Which kinds of data to fetch, e.g. ['doors','windows']"),
        vin: vinField
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ resources, vin }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const resolved = await volvo.resolveVin(vin, signal);
      // Warm the token once so parallel requests do not each discover it is expired
      await auth.accessToken();
      const names = [...new Set<ResourceName>(resources)];
      const settled = await Promise.allSettled(names.map(name => volvo.getResource(resolved, name, signal)));
      const results: Record<string, unknown> = {};
      const errors: Record<string, string> = {};
      settled.forEach((outcome, index) => {
        if (outcome.status === "fulfilled") {
          const body = outcome.value as { data?: unknown } | null;
          results[names[index]] = body?.data ?? body;
        } else {
          errors[names[index]] = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        }
      });
      const payload = { vin: resolved, results, ...(Object.keys(errors).length > 0 ? { errors } : {}) };
      if (Object.keys(results).length === 0) {
        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], isError: true };
      }
      return json(payload);
    }
  );

  // ---- Remote commands ----

  if (config.readOnly) return;

  server.registerTool(
    "volvo_invoke_command",
    {
      title: "Send Volvo remote command",
      description: `Send a remote command to the physical vehicle. This acts on a real car: only call it when the user has explicitly asked for this exact action, never as a side effect or a guess.

Commands:
  - lock: lock the car
  - lock-reduced-guard: lock with the interior motion/tilt alarm sensors off (e.g. a pet stays inside)
  - unlock: unlock the car (it re-locks by itself if no door is opened, typically within 2 minutes)
  - honk, flash, honk-flash: sound the horn and/or flash the indicators
  - climatization-start / climatization-stop: start or stop pre-conditioning of the cabin
  - engine-start: start the engine for runtime_minutes (not available in all markets/models)
  - engine-stop: stop a remotely started engine

Not every vehicle supports every command: the 'commands' resource of volvo_get_vehicle_data lists the supported ones and 'command_accessibility' says whether the car is reachable. The result's invokeStatus says how it went: COMPLETED, RUNNING or WAITING mean accepted; anything else (e.g. REJECTED, TIMEOUT, CAR_IN_SLEEP_MODE, UNLOCK_TIME_FRAME_PASSED) means it did not happen. Commands can take up to a minute.`,
      inputSchema: z.strictObject({
        command: z.enum(COMMANDS).describe("The command to send"),
        runtime_minutes: z.number().int().min(0).max(15).optional().describe("Required for engine-start only: how long the engine runs, 0-15 minutes"),
        vin: vinField
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    async ({ command, runtime_minutes, vin }, ctx) => {
      if (command === "engine-start" && runtime_minutes === undefined) {
        throw new Error("engine-start needs runtime_minutes (0-15).");
      }
      if (command !== "engine-start" && runtime_minutes !== undefined) {
        throw new Error("runtime_minutes only applies to engine-start.");
      }
      const signal = ctx.mcpReq.signal;
      const resolved = await volvo.resolveVin(vin, signal);
      const body = command === "engine-start" ? { runtimeMinutes: runtime_minutes } : {};
      const response = (await volvo.invokeCommand(resolved, command, signal, body)) as { data?: unknown } | null;
      return json({ vin: resolved, command, result: response?.data ?? response });
    }
  );
}
