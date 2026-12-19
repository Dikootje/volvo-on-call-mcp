import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_API_HOST = "https://api.volvocars.com";
export const DEFAULT_AUTH_ISSUER = "https://volvoid.eu.volvocars.com";
export const DEFAULT_REDIRECT_URI = "http://127.0.0.1:1410/callback";
export const DEFAULT_SCOPES = [
  "openid",
  "conve:battery_charge_level",
  "conve:brake_status",
  "conve:climatization_start_stop",
  "conve:command_accessibility",
  "conve:commands",
  "conve:connectivity_status",
  "conve:diagnostics_engine_status",
  "conve:diagnostics_workshop",
  "conve:doors_status",
  "conve:engine_start_stop",
  "conve:engine_status",
  "conve:environment",
  "conve:fuel_status",
  "conve:honk_flash",
  "conve:lock",
  "conve:lock_status",
  "conve:navigation",
  "conve:odometer_status",
  "conve:trip_statistics",
  "conve:tyre_status",
  "conve:unlock",
  "conve:vehicle_relation",
  "conve:warnings",
  "conve:windows_status",
  "energy:capability:read",
  "energy:state:read",
  "location:read"
].join(" ");

export interface Config {
  configDir: string;
  apiHost: string;
  authIssuer: string;
  redirectUri: string;
  scopes: string;
  apiKey?: string;
  clientId?: string;
  clientSecret?: string;
  defaultVin?: string;
  readOnly: boolean;
}

/** Parses KEY=value lines (optionally `export`-prefixed, optionally quoted), the format vc-cli uses. */
export function parseEnvFile(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of contents.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const assignment = trimmed.startsWith("export ") ? trimmed.slice(7) : trimmed;
    const eq = assignment.indexOf("=");
    if (eq < 1) continue;
    const key = assignment.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = assignment.slice(eq + 1).trim();
    if (value.startsWith('"') && value.lastIndexOf('"') > 0) {
      value = value.slice(1, value.lastIndexOf('"')).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    } else if (value.startsWith("'") && value.lastIndexOf("'") > 0) {
      value = value.slice(1, value.lastIndexOf("'")).replace(/'\\''/g, "'");
    } else {
      value = value.split("#")[0].trim();
    }
    values[key] = value;
  }
  return values;
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    return parseEnvFile(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Precedence: process environment, then `<configDir>/config`, then vc-cli's
 * `~/.config/vc-cli/config` (so an existing vc-cli setup supplies the developer credentials).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const configDir = env.VOLVO_MCP_CONFIG_DIR?.trim() || join(homedir(), ".config", "volvo-on-call-mcp");
  const files = {
    ...readEnvFile(join(homedir(), ".config", "vc-cli", "config")),
    ...readEnvFile(join(configDir, "config"))
  };
  const get = (key: string): string | undefined => env[key]?.trim() || files[key]?.trim() || undefined;

  return {
    configDir,
    apiHost: stripTrailingSlash(get("VOLVO_API_HOST") ?? DEFAULT_API_HOST),
    authIssuer: stripTrailingSlash(get("VOLVO_AUTH_ISSUER") ?? DEFAULT_AUTH_ISSUER),
    redirectUri: get("VOLVO_REDIRECT_URI") ?? DEFAULT_REDIRECT_URI,
    scopes: get("VOLVO_SCOPES") ?? DEFAULT_SCOPES,
    apiKey: get("VCC_API_KEY"),
    clientId: get("VOLVO_CLIENT_ID"),
    clientSecret: get("VOLVO_CLIENT_SECRET"),
    defaultVin: get("VOLVO_VIN")?.toUpperCase(),
    readOnly: /^(1|true|yes)$/i.test(get("VOLVO_READ_ONLY") ?? "")
  };
}
