import type { Auth } from "./auth.js";
import type { Config } from "./config.js";
import type { Store } from "./store.js";

const REQUEST_TIMEOUT_MS = 30_000;
const VERSION = "0.1.0";

/** Readable resources: name -> path under the API host, `{vin}` substituted. */
export const RESOURCES = {
  details: "/connected-vehicle/v2/vehicles/{vin}",
  doors: "/connected-vehicle/v2/vehicles/{vin}/doors",
  windows: "/connected-vehicle/v2/vehicles/{vin}/windows",
  odometer: "/connected-vehicle/v2/vehicles/{vin}/odometer",
  fuel: "/connected-vehicle/v2/vehicles/{vin}/fuel",
  statistics: "/connected-vehicle/v2/vehicles/{vin}/statistics",
  tyres: "/connected-vehicle/v2/vehicles/{vin}/tyres",
  warnings: "/connected-vehicle/v2/vehicles/{vin}/warnings",
  diagnostics: "/connected-vehicle/v2/vehicles/{vin}/diagnostics",
  engine_diagnostics: "/connected-vehicle/v2/vehicles/{vin}/engine",
  engine_status: "/connected-vehicle/v2/vehicles/{vin}/engine-status",
  brakes: "/connected-vehicle/v2/vehicles/{vin}/brakes",
  commands: "/connected-vehicle/v2/vehicles/{vin}/commands",
  command_accessibility: "/connected-vehicle/v2/vehicles/{vin}/command-accessibility",
  energy_state: "/energy/v2/vehicles/{vin}/state",
  energy_capabilities: "/energy/v2/vehicles/{vin}/capabilities",
  location: "/location/v1/vehicles/{vin}/location"
} as const;

export type ResourceName = keyof typeof RESOURCES;
export const RESOURCE_NAMES = Object.keys(RESOURCES) as [ResourceName, ...ResourceName[]];

export const COMMANDS = [
  "lock",
  "lock-reduced-guard",
  "unlock",
  "honk",
  "flash",
  "honk-flash",
  "climatization-start",
  "climatization-stop",
  "engine-start",
  "engine-stop"
] as const;

export type CommandName = (typeof COMMANDS)[number];

/** Keeps the HTTP status so callers can tell a 401 from other failures. */
export class VolvoApiError extends Error {
  constructor(
    readonly status: number,
    body: string
  ) {
    super(`${httpErrorMessage(status)}${body ? ` Volvo said: ${body.trim().slice(0, 300)}` : ""}`);
  }
}

function httpErrorMessage(status: number): string {
  switch (status) {
    case 401:
      return "Volvo rejected the access token (HTTP 401). Log in again with volvo_auth_start.";
    case 403:
      return "Forbidden (HTTP 403): the VCC API key is invalid, the token lacks the required scope, or this account has no access to that vehicle.";
    case 404:
      return "Not found (HTTP 404): the VIN is unknown to this account or the vehicle does not support this resource. volvo_list_vehicles returns valid VINs.";
    case 422:
      return "Unprocessable (HTTP 422): the vehicle cannot do this right now. Check the command_accessibility resource.";
    case 429:
      return "Volvo rate limit exceeded (HTTP 429). Wait a minute before making more requests.";
    default:
      return `The Volvo API returned HTTP ${status}.`;
  }
}

export class VolvoClient {
  constructor(
    private readonly config: Config,
    private readonly auth: Auth,
    private readonly store: Store
  ) {}

  private async send(method: "GET" | "POST", path: string, token: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    if (!this.config.apiKey) {
      throw new Error("VCC_API_KEY is not set. Set it in the server's environment (from https://developer.volvocars.com/account/) and restart.");
    }
    try {
      return await fetch(`${this.config.apiHost}${path}`, {
        method,
        headers: {
          accept: "application/json",
          "vcc-api-key": this.config.apiKey,
          authorization: `Bearer ${token}`,
          "user-agent": `volvo-on-call-mcp/${VERSION}`,
          ...(body === undefined ? {} : { "content-type": "application/json" })
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new Error("The Volvo API did not respond within 30 seconds. Try again.");
      }
      throw error;
    }
  }

  private async request(method: "GET" | "POST", path: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
    let response = await this.send(method, path, await this.auth.accessToken(), signal, body);
    if (response.status === 401) {
      // The token may have been revoked before its expiry: refresh once and retry
      response = await this.send(method, path, await this.auth.accessToken(true), signal, body);
    }
    const text = await response.text();
    if (!response.ok) throw new VolvoApiError(response.status, text);
    return text.trim() ? (JSON.parse(text) as unknown) : null;
  }

  async listVehicles(signal: AbortSignal): Promise<{ vins: string[]; raw: unknown }> {
    const raw = await this.request("GET", "/connected-vehicle/v2/vehicles", signal);
    const list = (raw as { data?: unknown } | null)?.data;
    const vins = [
      ...new Set(
        (Array.isArray(list) ? list : [])
          .map(v => (v as { vin?: unknown }).vin)
          .filter((vin): vin is string => typeof vin === "string" && vin.trim() !== "")
          .map(vin => vin.trim().toUpperCase())
      )
    ];
    this.store.update(s => {
      s.vins = vins;
      if (!s.default_vin && vins.length === 1) s.default_vin = vins[0];
    });
    return { vins, raw };
  }

  /** Explicit VIN, then VOLVO_VIN, then the stored default, then discovery (only unambiguous with one vehicle). */
  async resolveVin(explicit: string | undefined, signal: AbortSignal): Promise<string> {
    if (explicit) return explicit.trim().toUpperCase();
    if (this.config.defaultVin) return this.config.defaultVin;
    const stored = this.store.read().default_vin;
    if (stored) return stored;
    const { vins } = await this.listVehicles(signal);
    if (vins.length === 1) return vins[0];
    if (vins.length === 0) throw new Error("This Volvo account has no vehicles.");
    throw new Error(`This account has ${vins.length} vehicles (${vins.join(", ")}). Pass vin, or set a default with volvo_set_default_vin.`);
  }

  getResource(vin: string, resource: ResourceName, signal: AbortSignal): Promise<unknown> {
    return this.request("GET", RESOURCES[resource].replace("{vin}", encodeURIComponent(vin)), signal);
  }

  invokeCommand(vin: string, command: CommandName, signal: AbortSignal, body: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("POST", `/connected-vehicle/v2/vehicles/${encodeURIComponent(vin)}/commands/${command}`, signal, body);
  }
}
