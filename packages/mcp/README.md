# aicialnote-mcp

Lets an AI assistant work with your [AicialNote](https://aicialnotes.com) vault: save the accounts you hand it, find
them again, read a 2FA code, keep notebook pages. It is a [Model Context Protocol](https://modelcontextprotocol.io)
server that runs **on your own computer** and talks to your own Google Drive, OneDrive or local folder. Your data does
not pass through any AicialNote server.

Needs Node.js 20 or newer and an assistant that can start local MCP servers (Claude Desktop, Claude Code, Cursor,
VS Code, Codex CLI, Gemini CLI …).

## Set up

**1. Tell it where your vault is.** If you use AicialNote with Google Drive or OneDrive, sign in once:

```sh
npx aicialnote-mcp login
```

Your browser opens a page that shows a code; continue only if it matches the code in the terminal. If your vault is
a folder on this computer, skip this step and add `"--folder", "/path/to/AicialNote"` to the arguments below.

**2. Add it to your assistant.** Most clients take this JSON:

```json
{
  "mcpServers": {
    "aicialnote": {
      "command": "npx",
      "args": ["-y", "aicialnote-mcp"]
    }
  }
}
```

Claude Code: `claude mcp add aicialnote -- npx -y aicialnote-mcp`

**3. Restart the assistant** and talk to it: "Save this account: …", "Which of my proxies expire this month?"

## Passwords

The assistant can read and write everything in the vault, with one exception: **passwords and 2FA codes need your
permission, given once.** The first time a task needs one, a page opens in your browser and you choose: allow, allow
for this session only, or don't allow. Until then those fields show as hidden.

```sh
npx aicialnote-mcp authorize   # decide ahead of time
npx aicialnote-mcp revoke      # turn it off again, at once
npx aicialnote-mcp audit       # what the assistant read and changed lately
npx aicialnote-mcp --check     # which vault is used, and what is allowed
```

Whatever an assistant reads is sent to the company that runs it. Allow passwords only for an assistant you would
hand them to.

## Your data stays safe

Every overwritten version is kept in `history/`, every deleted account in `trash/`, and a change is applied on top
of whatever another device wrote in the meantime. A vault written by a newer AicialNote is never touched.

Full documentation, options and the security model:
[docs/mcp.md](https://github.com/Eric-kbo/AicialNote/blob/main/docs/mcp.md). Licence: AGPL-3.0-only.
