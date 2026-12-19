# volvo-on-call-mcp

MCP server for the Volvo Cars Connected Vehicle, Energy and Location APIs. It lets an MCP client (Claude Desktop, Claude Code, ...) read a Volvo's status and send it remote commands.

The endpoints, OAuth flow and scopes follow [stefanosala/vc-cli](https://github.com/stefanosala/vc-cli). The server is a standalone TypeScript implementation: it calls the Volvo APIs directly and does not need `vc-cli` installed.

## Tools

| Tool | What it does |
|---|---|
| `volvo_auth_status` | Login state, token expiry, scopes, configured credentials, known VINs |
| `volvo_auth_start` | Starts a Volvo ID login and returns the authorization URL |
| `volvo_auth_complete` | Finishes the login from the redirected callback URL |
| `volvo_auth_logout` | Deletes the stored tokens |
| `volvo_list_vehicles` | VINs linked to the account |
| `volvo_set_default_vin` | Chooses the vehicle used when `vin` is omitted |
| `volvo_get_vehicle_data` | Reads one or more of: `details`, `doors`, `windows`, `odometer`, `fuel`, `statistics`, `tyres`, `warnings`, `diagnostics`, `engine_diagnostics`, `engine_status`, `brakes`, `commands`, `command_accessibility`, `energy_state`, `energy_capabilities`, `location` |
| `volvo_invoke_command` | Sends `lock`, `lock-reduced-guard`, `unlock`, `honk`, `flash`, `honk-flash`, `climatization-start`, `climatization-stop`, `engine-start`, `engine-stop` |

`volvo_invoke_command` acts on a real car. Set `VOLVO_READ_ONLY=true` to not expose it at all.

## Prerequisites

1. Node.js 20.3 or later.
2. A published app at <https://developer.volvocars.com/account/> with redirect URI `http://127.0.0.1:1410/callback`. It gives you a VCC API key, a client ID and a client secret.

## Install

```bash
npm install
```

```bash
npm run build
```

## Configuration

Settings are read from the process environment, then from `~/.config/volvo-on-call-mcp/config`, then from vc-cli's `~/.config/vc-cli/config` (both files use `KEY='value'` lines). An existing vc-cli setup therefore supplies the three credentials without further configuration; its login session is not reused.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `VCC_API_KEY` | yes | | Volvo developer API key |
| `VOLVO_CLIENT_ID` | yes | | OAuth client ID |
| `VOLVO_CLIENT_SECRET` | yes | | OAuth client secret |
| `VOLVO_REDIRECT_URI` | no | `http://127.0.0.1:1410/callback` | Must match the app's registered redirect URI |
| `VOLVO_SCOPES` | no | all Connected Vehicle, Energy and Location scopes | Scopes requested at login |
| `VOLVO_VIN` | no | | Default vehicle; overrides `volvo_set_default_vin` |
| `VOLVO_READ_ONLY` | no | `false` | `true` hides `volvo_invoke_command` |
| `VOLVO_API_HOST` | no | `https://api.volvocars.com` | API host |
| `VOLVO_AUTH_ISSUER` | no | `https://volvoid.eu.volvocars.com` | OIDC issuer |
| `VOLVO_MCP_CONFIG_DIR` | no | `~/.config/volvo-on-call-mcp` | Where `state.json` (tokens, default VIN) is stored |

Tokens are stored in `state.json` with mode `0600`. The client secret is never written there.

## Logging in

Either way, tokens are refreshed automatically afterwards.

**From a terminal on the machine that runs the server** (opens a listener on the redirect URI):

```bash
npm run login
```

**From the MCP client** (works when the server is remote or headless): ask the assistant to log in to Volvo. It calls `volvo_auth_start`, you open the URL and sign in, your browser is redirected to `http://127.0.0.1:1410/callback?code=...` (which shows a connection error), and you paste that full URL back so the assistant can call `volvo_auth_complete`.

## Use with an MCP client

stdio (Claude Desktop, Claude Code):

```json
{
  "mcpServers": {
    "volvo": {
      "command": "node",
      "args": ["/absolute/path/to/volvo-on-call-mcp/dist/index.js"],
      "env": {
        "VCC_API_KEY": "...",
        "VOLVO_CLIENT_ID": "...",
        "VOLVO_CLIENT_SECRET": "..."
      }
    }
  }
}
```

Streamable HTTP (stateless, endpoint `/mcp`):

```bash
TRANSPORT=http PORT=3000 MCP_BEARER_TOKEN="$(openssl rand -hex 32)" npm start
```

| Variable | Default | Purpose |
|---|---|---|
| `TRANSPORT` | `stdio` | `http` for Streamable HTTP |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `3000` | Port |
| `MCP_BEARER_TOKEN` | | Static token clients must send as `Authorization: Bearer ...`. Mandatory when `HOST` is not loopback |
| `MCP_ALLOWED_HOSTS` | | Comma-separated `Host` header values to accept when `HOST` is not loopback |

The HTTP mode has no TLS and a single shared token: put it behind a TLS-terminating reverse proxy if it leaves the machine. One server instance serves one Volvo account.

## Testing

```bash
npm test
```

This builds the server and runs `scripts/smoke.ts`, which starts a mock Volvo (OIDC + API) on localhost and exercises login, token refresh, reads and commands over stdio. It makes no request to Volvo.

## License

MIT
