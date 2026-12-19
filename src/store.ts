import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Session {
  access_token: string;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  /** Unix seconds */
  expires_at?: number;
  token_endpoint: string;
}

export interface PendingLogin {
  state: string;
  code_verifier: string;
  redirect_uri: string;
  token_endpoint: string;
  /** Unix seconds */
  created_at: number;
}

export interface State {
  session?: Session;
  pending_login?: PendingLogin;
  default_vin?: string;
  vins?: string[];
}

/** Tokens and VIN state in one JSON file, readable only by the owner. */
export class Store {
  private readonly file: string;

  constructor(private readonly dir: string) {
    this.file = join(dir, "state.json");
  }

  read(): State {
    if (!existsSync(this.file)) return {};
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as State;
    } catch {
      return {};
    }
  }

  update(change: (state: State) => void): State {
    const state = this.read();
    change(state);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    return state;
  }
}

export function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}
