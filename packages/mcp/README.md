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

Your browser opens a page that shows a code; continue only if it matches the code in the terminal. Signing in ends
with one choice: what the assistant may do with passwords (full access, manual review, or no access). If your
vault is a folder on this computer, skip this step and add `"--folder", "/path/to/AicialNote"` to the arguments below.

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

The assistant can read and write everything in the vault that is not a password. For passwords and 2FA you choose
one of three modes, when you sign in or with `npx aicialnote-mcp access`:

| Mode              | What it means                                                                           |
| ----------------- | --------------------------------------------------------------------------------------- |
| **Full access**   | The assistant reads, adds, changes and deletes passwords and 2FA without asking.        |
| **Manual review** | Every such operation waits for you to confirm it, in a dialog your assistant shows you. |
| **No access**     | The assistant cannot touch passwords and 2FA, and does not ask.                         |

Manual review is the mode until you choose. You confirm in the dialog, never in the chat; clients that cannot show
one open a page in your browser instead.

```sh
npx aicialnote-mcp access      # choose the mode (opens a page in your browser)
npx aicialnote-mcp audit       # what the assistant read and changed lately
npx aicialnote-mcp --check     # which vault is used, and the current mode
```

Whatever an assistant reads is sent to the company that runs it. Choose full access only for an assistant you would
hand your passwords to.

## Your data stays safe

Every overwritten version is kept in `history/`, every deleted account in `trash/`, and a change is applied on top
of whatever another device wrote in the meantime. A vault written by a newer AicialNote is never touched.

Full documentation, options and the security model:
[docs/mcp.md](https://github.com/Eric-kbo/AicialNote/blob/main/docs/mcp.md). Licence: AGPL-3.0-only.
