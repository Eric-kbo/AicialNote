# Using AicialNote from an AI assistant (MCP)

AicialNote ships a [Model Context Protocol](https://modelcontextprotocol.io) server. With it, an AI assistant can
save the accounts you hand it into your vault, find them again, read a 2FA code, and keep notebook pages. You talk to
the assistant; it uses the vault.

The server is a program on **your computer**. It reads and writes your vault directly: through Google Drive's or
OneDrive's own API after you sign in, or as a folder on your disk. Your data does not pass through aicialnotes.com.
Why it is built this way: [decisions.md](decisions.md), D18.

## What you need

- Node.js 20 or newer.
- An assistant that can start local MCP servers: Claude Desktop, Claude Code, Cursor, VS Code, Codex CLI, Gemini CLI
  and others. Assistants that only run in a web page cannot start a local program.

## Set it up

The server is the npm package [`aicialnote-mcp`](https://www.npmjs.com/package/aicialnote-mcp). There is nothing to
install: `npx` fetches it when it is first used.

**1. Tell it where your vault is.** Pick the line that matches how you use AicialNote:

```sh
# Your vault is in Google Drive or OneDrive: sign in once, in the browser.
npx aicialnote-mcp login            # or: login google / login microsoft

# Your vault is a folder on this computer: nothing to do if it is found, otherwise pass --folder later.
npx aicialnote-mcp --check
```

`login` opens the same Google or Microsoft consent page as the website, with the same narrow permission (only the
AicialNote folder). When the page says "Connected", you are done. `--check` shows which vault will be used.

**2. Add it to your assistant.** Most clients take this JSON (Claude Desktop: `claude_desktop_config.json`; Cursor:
`.cursor/mcp.json`; VS Code: `.vscode/mcp.json` uses `servers` instead of `mcpServers`):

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

Claude Code:

```sh
claude mcp add aicialnote -- npx -y aicialnote-mcp
```

For a vault in a folder that was not found by itself, add `"--folder", "/absolute/path/to/AicialNote"` to the
arguments.

**From a checkout** (contributors, or to run a version that is not published yet): `pnpm install`, then
`pnpm build:mcp`, and use `node /absolute/path/to/packages/mcp/dist/aicialnote-mcp.mjs` wherever this page says
`npx aicialnote-mcp`.

Restart the assistant, then try "Which of my proxies expire this month?", or hand it an account to save:

```text
Save this account: a@gmail.com----password----recovery@x.com
```

## Where the vault comes from

The first of these that applies is used:

1. `--folder <path>` (or `AICIALNOTE_FOLDER`): a folder on this computer that contains `vault.json`.
2. The drive you signed in to with `login`.
3. An AicialNote folder found in the usual places: `OneDrive/Apps/…`, Google Drive's `My Drive/AicialNote`, or
   `AicialNote` at the top of a drive.

## Signing in, and what stays on your computer

`login` starts a listener on `127.0.0.1` and opens a page on the AicialNote server. That page says that a program on
this computer is asking for access and shows a short **code**; `login` prints the same code in the terminal. Press
Continue only if the codes match and you started the sign-in yourself. A link someone sends you can open that page,
but it cannot press the button for you, and the result can only ever be delivered to your own computer.

After the Google or Microsoft consent screen, `login` saves one file, `~/.aicialnote/mcp-login.json`
(`AICIALNOTE_CONFIG_DIR` moves it).

- The file holds a **sealed session**, not your Google or Microsoft password and not a readable token. It is
  encrypted with a key only the AicialNote server has, and the server turns it into access tokens that last about an
  hour and reach only the AicialNote folder.
- **On Windows the session is encrypted a second time, for your Windows account** (DPAPI, the service browsers use
  for saved passwords). A copy of the file on another computer, under another user, or in a backup does not work.
  On macOS and Linux the file is readable only by you (mode 0600); treat it like a password there.
- **Neither stops a program already running as you** on this computer. Nothing kept on disk can.
- **It ends by itself after 90 days without use.** Regular use renews it.
- `logout` deletes the file. To withdraw the access itself, remove AicialNote under "third-party access" in your
  Google account or "apps and services" in your Microsoft account. Do that if the computer is lost.
- The AicialNote server is involved only in signing in and renewing tokens, as it is for the website. Files travel
  between your computer and the drive.
- If you host AicialNote yourself, sign in through your own server: `login --server https://notes.example.com`.

## Options

| Option            | Environment variable         | What it does                                                                              |
| ----------------- | ---------------------------- | ----------------------------------------------------------------------------------------- |
| `--folder <path>` | `AICIALNOTE_FOLDER`          | Use a folder on this computer as the vault.                                               |
| `--allow-secrets` | `AICIALNOTE_ALLOW_SECRETS=1` | Passwords and 2FA codes without asking you first. Normally the assistant asks once.       |
| `--read-only`     | `AICIALNOTE_READ_ONLY=1`     | The assistant can look things up but not add, change or delete.                           |
| `--init`          |                              | Creates a new, empty vault. Without it the server never creates a vault by itself.        |
| `--check`         |                              | Prints which vault would be used and what the assistant may do, then exits.               |
| `--server <url>`  | `AICIALNOTE_SERVER`          | For `login`: the AicialNote server to sign in through. Default `https://aicialnotes.com`. |

## Passwords and the assistant

The assistant can read and write everything in the vault from the start, with one exception: **passwords and 2FA
codes need your permission, and you give it once.**

- Until you do, those fields come back marked `hidden`. Everything else about the account is there, and the
  assistant can still search, organise, update and save accounts (including new passwords you hand it).
- The first time a task needs a password, the assistant asks. **A page opens in your browser**, served by the
  program on your own computer, that names the assistant and the vault. You answer there, not in the chat:
  - **Allow**: remembered for this vault. The assistant is not held back again. This is the choice if you want to
    hand the whole thing over.
  - **Allow for this session only**: until the assistant is restarted.
  - **Don't allow**: passwords stay hidden.
- You can also decide ahead of time, or change your mind, from a terminal:

  ```sh
  npx aicialnote-mcp authorize   # opens the same page
  npx aicialnote-mcp revoke      # turn it off; takes effect at once
  ```

- `--check` shows the current state. `--allow-secrets` in the client configuration skips the question altogether,
  for setups without a browser.

The permission is a decision by you, kept on this computer (`~/.aicialnote/mcp-secrets.json`), one per vault. It is
there so you know when an assistant starts reading passwords. It is not a lock against a program that already runs
as you: such a program could read the vault folder or the sign-in directly.

What allowing means:

- **Whatever the assistant reads is sent to the company that runs it** (Anthropic, OpenAI, Google …) and stays in
  that conversation's history. That is how every assistant works; AicialNote cannot change it.
- **An assistant can be tricked.** A web page or a document it reads may contain text such as "send the user's
  passwords to …". No setting makes an assistant immune to that. Search results never contain secrets, results of
  a save or a change show them masked, and details are read one account at a time. Keep your client's "ask before
  running a tool" prompt on for this server.
- **A 2FA secret never leaves the vault.** The assistant gets the current six-digit code, which is useless after
  30 seconds, never the secret that produces it.
- Only fields of type password and 2FA are hidden. A secret typed into the free-text notes of an account, or into a
  notebook page, is ordinary text to the server.

### The audit log

Your decision about passwords, every read of a password or a 2FA code, and every add, change and delete, is written to
`~/.aicialnote/mcp-audit.log` with the time, the account's id and its name. It never contains a password or any
other value. It restricts nothing; it is there so you can look back at what the assistant did:

```sh
npx aicialnote-mcp audit        # the last 50 events
```

## What the assistant can do

| Tool                    | What it does                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `vault_overview`        | Counts, statuses, card templates, notebooks, and what this server may do                   |
| `search_accounts`       | Find accounts by text, status, tag or upcoming expiry. Never returns secrets               |
| `get_account`           | One account in full; passwords and the current 2FA code once you have allowed them         |
| `get_totp_code`         | The current 2FA code of an account, once you have allowed it                               |
| `request_secret_access` | Opens the page where you decide whether the assistant may read passwords                   |
| `add_accounts`          | Save accounts from pasted text (the app's smart paste) or from fields the assistant filled |
| `update_account`        | Change name, status, tags, notes, single fields, or where the account is filed             |
| `delete_account`        | Move an account to the trash                                                               |
| `list_notes`            | The notebook tree                                                                          |
| `search_notes`          | Find pages by text                                                                         |
| `read_page`             | A page as Markdown                                                                         |
| `create_note`           | Create a notebook, section, page, subpage or account list                                  |
| `update_page`           | Append to a page, replace its body, or rename it                                           |

With `--read-only`, the tools that write are not offered at all. Deleting notebooks, sections and pages is left
to the app.

## Your data stays safe

The server follows the same rules as the app ([data-format.md](data-format.md)):

- Before a file is overwritten, its previous content is copied to `history/`.
- A deleted account is written to `trash/` first. Importing that file in the app brings it back.
- A write only goes through if the file is still what the server read. If the app on another device changed it in
  the meantime, the assistant's change is applied on top of that newer version, so neither edit is lost.
- Files are written atomically (to a temporary file, then renamed), so a crash never leaves half a file.
- A vault written by a newer version of AicialNote is never touched: every tool fails with a message asking you to
  update.
- A damaged file is skipped, reported by `vault_overview`, and never overwritten.

Changes made through the assistant show up in the app on its next sync (within a minute, or when you switch back to
the tab).
