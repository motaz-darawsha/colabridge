# Connect an MCP client

Colabridge speaks **Streamable HTTP** MCP at `POST /mcp` and requires a static
bearer token. Anything that supports a remote MCP server with an
`Authorization` header works.

```
URL:     https://colab.example.com/mcp
Header:  Authorization: Bearer <AUTH_BEARER_TOKENS>
```

Have the `AUTH_BEARER_TOKENS` value handy — `npm run init` printed it, or read
it from your env file.

---

## Mistral

Custom MCP connectors in Mistral support static tool lists and bearer auth,
which is why this gateway exists.

1. Open Mistral → **Connectors** (or **Settings → Connectors**).
2. **Add a custom MCP connector**.
3. Fill in:

   | Field | Value |
   | --- | --- |
   | Name | Google Colab |
   | Server URL | `https://colab.example.com/mcp` |
   | Transport | HTTP / Streamable HTTP |
   | Authentication | Bearer token |

4. If the UI asks for a raw header instead of a token field:

   ```
   Authorization: Bearer <token>
   ```

5. Save and enable the connector for the assistant or agent you use.
6. Ask it to call `colab_status`.

Do not use the OAuth callback URL as the MCP URL and do not add a trailing
slash.

Mistral caches `tools/list`. After changing the exposed tool set, remove and
re-add the connector.

## Claude (web / Desktop with remote MCP)

Settings → **Connectors** → **Add custom connector**, URL as above, and paste
the token when prompted. If your plan only supports OAuth connectors, put the
gateway behind an OAuth-bridging proxy or use a desktop client. Claude's local
`claude_desktop_config.json` is for stdio servers; this endpoint is HTTP.

## Cursor

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "colabridge": {
      "url": "https://colab.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

## VS Code (GitHub Copilot)

`.vscode/mcp.json`:

```json
{
  "servers": {
    "colabridge": {
      "type": "http",
      "url": "https://colab.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

## Generic HTTP client

```bash
curl -s https://colab.example.com/mcp \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

The response may be `application/json` or an SSE stream; parse the `data:`
lines in the latter case. `scripts/smoke-mcp.js` does both.

## Recommended first prompts

> Call `colab_status` with refresh=true and tell me my Colab tier, whether a GPU
> is available, and which runtimes are running.

> Ensure a GPU runtime, then run `import torch; print(torch.cuda.is_available())`
> and show me the output.

> Run this training script. If it returns `status=running`, call
> `colab_reattach_execution` with the returned `executionId` until it finishes.

> Upload `data.csv` from the transfer root and print its byte count and chunk count.

## What clients should know

- **Tool list is static.** `tools/list` always returns the same tools. That is
  deliberate; several clients cache it.
- **Results can be resumable.** A long execution returns
  `{"status":"running","reattach_with":{...}}` instead of blocking. Reattach
  rather than re-running code.
- **Errors are structured.** Tool failures set `isError: true` and include a
  stable `code` such as `GPU_UNAVAILABLE`, `SESSION_BUSY`,
  `GOOGLE_REAUTH_REQUIRED`. Surface the code, not just the message.
- **No resources or prompts.** Some clients expect them; this server exposes
  tools only.
- **Bearer tokens are secrets.** Never put one in a URL or commit it to a repo.
