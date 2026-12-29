# mmmcp

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for Mattermost. It runs over the stdio transport and connects to Mattermost with a Personal Access Token (PAT) or username and password.

## Requirements

- Node.js 24.15.0 or later
- A Mattermost server
- Mattermost credentials: a Personal Access Token, or a username and password

Grant the token only the permissions it needs. To prevent write operations, start the server with `--readonly`; write tools will not be exposed to the MCP client.

## Installation

You can run the server directly with `npx` without installing it first, or install it globally with npm:

```sh
npm install --global @maruta-bis5/mmmcp
```

To run from source, install dependencies and build:

```sh
git clone https://github.com/maruta-bis5/mmmcp.git
cd mmmcp
npm ci
npm run build
```

## Configuration

| Setting | Source | Required | Description |
| --- | --- | --- | --- |
| Mattermost URL | `--url <url>` or `MATTERMOST_URL` | Yes | Mattermost server URL. The CLI option takes precedence over the environment variable. Reverse-proxy paths are supported. |
| Personal Access Token | `MATTERMOST_TOKEN` | One credential option required | Mattermost PAT. It cannot be supplied through a CLI option. |
| Username | `MATTERMOST_USERNAME` | With password | Mattermost username. It cannot be supplied through a CLI option. |
| Password | `MATTERMOST_PASSWORD` | With username | Mattermost password. It cannot be supplied through a CLI option. |
| Read-only mode | `--readonly` | No | Does not register write tools. |
| Log level | `--log-level <level>` | No | One of `debug`, `info`, `warn`, or `error`. Defaults to `info`. |
| Session idle timeout | `--session-idle-timeout <seconds>` | No | Idle timeout in seconds before logging out when using username and password authentication. Non-negative integer (`0` logs out immediately after each tool call, max `2147483`). Defaults to `60`. Ignored for Personal Access Token authentication. |

When authenticating with a username and password:

- At startup, `mmmcp` verifies credentials by logging in and attempting to log out immediately so no idle session is kept open. If startup or runtime logout fails with a non-401 error, the active session is retained for reuse instead of opening extra sessions; when `--session-idle-timeout` is greater than `0`, another logout attempt is scheduled after the idle interval.
- Tool calls log in on demand when no session is active, share the active session across concurrent calls, retry once after re-authenticating on HTTP 401 responses, and log out when the idle timeout expires or on graceful shutdown (signals or stdin EOF).
- Setting `--session-idle-timeout 0` awaits logout before returning each tool result, which avoids leaving idle sessions open but increases login/logout frequency and per-call latency.
- `get_server_info` returns the URL and version captured at startup without opening a session. Personal Access Token authentication does not manage sessions.

Because this is a stdio server, standard output is reserved for the MCP protocol. Logs and errors are written to standard error.

## Use with an MCP Client

The following examples run the server with `npx` for both supported authentication methods. Store credentials using the MCP client's secure environment-variable mechanism.

Using a Personal Access Token:

```json
{
  "mcpServers": {
    "mattermost": {
      "command": "npx",
      "args": [
        "-y",
        "@maruta-bis5/mmmcp@latest",
        "--url",
        "https://mattermost.example.com",
        "--readonly"
      ],
      "env": {
        "MATTERMOST_TOKEN": "replace-with-a-personal-access-token"
      }
    }
  }
}
```

Using a username and password:

```json
{
  "mcpServers": {
    "mattermost": {
      "command": "npx",
      "args": [
        "-y",
        "@maruta-bis5/mmmcp@latest",
        "--url",
        "https://mattermost.example.com"
      ],
      "env": {
        "MATTERMOST_USERNAME": "replace-with-a-username",
        "MATTERMOST_PASSWORD": "replace-with-a-password"
      }
    }
  }
}
```

If you installed `@maruta-bis5/mmmcp` globally, you can use `"command": "mmmcp"` and omit `"-y"` and `"@maruta-bis5/mmmcp@latest"` from `"args"`. If you built from source, use `"command": "node"` and replace `"-y"` and `"@maruta-bis5/mmmcp@latest"` in `"args"` with the path to `dist/index.js`.

Remove `--readonly` to permit write operations.

## Available Tools

### Read-only tools

These tools are always available.

| Tool | Description |
| --- | --- |
| `whoami` | Gets the authenticated user's profile. |
| `get_server_info` | Gets Mattermost server information (URL and version). |
| `get_user_teams` | Gets the authenticated user's team memberships. |
| `get_user_channels` | Gets the available channels in a specified team. |
| `get_channel_info` | Gets channel details. |
| `get_channel_members` | Gets channel members with usernames and pagination. |
| `get_team_info` | Gets team details. |
| `get_team_members` | Gets team members. |
| `read_channel` | Gets recent channel posts. |
| `read_thread` | Gets the thread containing a post. |
| `search_users` | Searches users by name, username, nickname, or email address. |
| `search_posts` | Searches posts in a specified team. |
| `read_file_info` | Gets attachment metadata without downloading its contents. |
| `download_file` | Downloads one attachment to an existing directory or a unique temporary directory. |

`download_file` never overwrites existing files. It adds a numeric suffix and shortens
the name, including the extension if necessary, to fit the 255-byte UTF-8 filename limit.
Shortened names have trailing dots/spaces removed and use the file ID if they become Windows-reserved names.
Successful temporary downloads are retained. Failed downloads remove their partial file
and tool-created empty temporary directory; cleanup failures report the remaining path.
Caller-supplied directories are never removed.

### Write tools

The following tools are exposed only in writable mode, which is the default.

| Tool | Description |
| --- | --- |
| `create_channel` | Creates a public or private channel. |
| `add_user_to_channel` | Adds a user to a channel. |
| `create_post` | Creates a post in a channel or thread. |
| `send_dm` | Sends a direct message to a user. |
| `send_group_message` | Sends a group direct message to multiple users. |

## Identifying resources

Teams, channels, and users can be specified either by ID or by name. `team_name` and `channel_name` are the URL names (slugs), and `username` is the login name, not the display name. When both an ID and a name are given for the same kind of resource, the ID is used.

Team:

```json
{ "team_id": "o3n5xz9u8jgcpyuk1qxwhgpm8y" }
{ "team_name": "engineering" }
```

Channel (a `channel_name` also needs `team_id` or `team_name`, because channel names are unique only within a team):

```json
{ "channel_id": "hd4r1k7s9tdr3byq6ftzymx5ao" }
{ "channel_name": "town-square", "team_name": "engineering" }
{ "channel_name": "town-square", "team_id": "o3n5xz9u8jgcpyuk1qxwhgpm8y" }
```

User (a leading `@` is ignored):

```json
{ "user_id": "w7b1c4m2pfgh8xzq5n9jtkr6ie" }
{ "username": "alice" }
{ "username": "@alice" }
```

`send_group_message` takes `user_ids` and/or `usernames`, which are combined (2 to 7 distinct recipients):

```json
{ "usernames": ["alice", "bob"], "message": "Hello" }
```

`search_users` accepts `team_name`, `not_in_team_name`, and `in_channel_name` in addition to the ID parameters. `in_channel_name` requires `team_id` or `team_name`:

```json
{ "term": "ali", "team_name": "engineering", "in_channel_name": "town-square" }
```

## Development

Install dependencies:

```sh
npm ci
```

Start the server in watch mode (inherits shell environment variables):

```sh
MATTERMOST_URL=https://mattermost.example.com MATTERMOST_USERNAME=your-user MATTERMOST_PASSWORD=your-password npm run dev -- --readonly
```

In PowerShell:

```powershell
$env:MATTERMOST_URL = "https://mattermost.example.com"
$env:MATTERMOST_USERNAME = "your-user"
$env:MATTERMOST_PASSWORD = "your-password"
npm run dev -- --readonly
```

Launch the server with MCP Inspector (`mcp-inspector` does not inherit arbitrary shell environment variables; pass them using `-e`):

```sh
npm run inspect -- -e MATTERMOST_URL=https://mattermost.example.com -e MATTERMOST_TOKEN=your-token
```

To avoid recording real credentials in shell history or process arguments, run `npm run inspect` without `-e MATTERMOST_TOKEN=...` and set `MATTERMOST_TOKEN` in the MCP Inspector Web UI's Environment Variables panel (or in a `--config` file).

Build distributable JavaScript:

```sh
npm run build
```

Build output is written to `dist/`.

## Testing and Validation

| Command | Description |
| --- | --- |
| `npm run typecheck` | Runs TypeScript type checking. |
| `npm run lint` | Runs Biome lint and format checks. |
| `npm test` | Runs unit tests. |
| `npm run test:integration` | Runs Mattermost integration tests. |
| `npm run build` | Creates a production build. |

Integration tests require Docker with Docker Compose. The test setup starts Mattermost and PostgreSQL, creates the test users and access tokens, and tears the containers down when the tests finish:

```sh
npm run test:integration
```

The default Mattermost version is `11.7.8`. Override it with `MATTERMOST_VERSION` when needed:

```sh
MATTERMOST_VERSION=11.9.0 npm run test:integration
```

In PowerShell:

```powershell
$env:MATTERMOST_VERSION = "11.9.0"
npm run test:integration
```

Set `KEEP_TEST_ENVIRONMENT=true` to keep the containers running after the tests. GitHub Actions runs the integration tests against Mattermost `11.9.0`, `11.7.8`, and `10.11.22`.

## License

[MIT](./package.json)
