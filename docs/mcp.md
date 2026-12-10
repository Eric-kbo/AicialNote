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

| Option            | Environment variable     | What it does                                                                              |
| ----------------- | ------------------------ | ----------------------------------------------------------------------------------------- |
| `--folder <path>` | `AICIALNOTE_FOLDER`      | Use a folder on this computer as the vault.                                               |
| `--access <mode>` | `AICIALNOTE_ACCESS`      | Force `full`, `review` or `deny` for passwords and 2FA, whatever was chosen.              |
| `--read-only`     | `AICIALNOTE_READ_ONLY=1` | The assistant can look things up but not add, change or delete.                           |
| `--init`          |                          | Creates a new, empty vault. Without it the server never creates a vault by itself.        |
| `--check`         |                          | Prints which vault would be used and what the assistant may do, then exits.               |
| `--server <url>`  | `AICIALNOTE_SERVER`      | For `login`: the AicialNote server to sign in through. Default `https://aicialnotes.com`. |

## Passwords and the assistant

The assistant can read and write everything in the vault that is not a password. For **passwords and 2FA** you
choose one of three modes:

| Mode              | What it means                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------- |
| **Full access**   | The assistant reads, adds, changes and deletes passwords and 2FA without asking.             |
| **Manual review** | Every such operation waits for you to confirm it. This is the mode until you choose another. |
| **No access**     | The assistant cannot touch passwords and 2FA at all. It is refused, and you are not asked.   |

You choose when you sign in: `login` ends by opening a page with the three modes. If your vault is a local folder
and you never sign in, or to change your mind later:

```sh
npx aicialnote-mcp access            # opens the page with the three modes
npx aicialnote-mcp access review     # or set it directly: review, deny
npx aicialnote-mcp --check           # shows the current mode
```

Full access is always chosen on the page, never with `access full` alone, so that whoever turns it on has its
consequences in front of them. A change takes effect at once, without restarting the assistant. The choice is kept
on this computer (`~/.aicialnote/mcp-access.json`), per vault.

### What counts as an operation on passwords

| Operation                                          | What a confirmation says                          |
| -------------------------------------------------- | ------------------------------------------------- |
| Reading a password or a 2FA code                   | "Read the password and 2FA code of ID-0012 linda" |
| Saving new accounts that contain a password or 2FA | "Save 3 new account(s) with a password or 2FA: …" |
| Changing or removing a password or 2FA             | "Change the password or 2FA of ID-0012 linda"     |
| Deleting an account that has a password or 2FA     | "Delete ID-0012 linda (it moves to trash/ …)"     |

Everything else is never asked about and never refused, in any mode: searching, reading the rest of an account,
changing status, tags, notes or other fields, filing accounts, and all of the notebook pages.

An account comes back without its password unless the assistant asks for it (`include_secrets`). Looking up an email
address does not put a password into the conversation, even with full access.

### Manual review

The confirmation appears **in your assistant's own window**, names the exact operation, and offers three answers:

- **Allow**: this operation happens.
- **Don't allow**: nothing is read and nothing is written. Closing the dialog means the same.
- **Allow, and switch to full access**: for when you have had enough of being asked.

You answer in the dialog, never in the chat. The assistant cannot see, fill in or skip it; its tool call simply
waits. A sentence in the conversation such as "the user agrees" changes nothing, and the assistant has no tool to
change the mode.

Showing such a dialog is a newer part of MCP (elicitation), and not every client has it. In a client that does not,
the same question opens as **a page in your browser**, served by the program on your own computer. It waits about a
minute; if you do not answer, the operation is refused and the assistant is told to try again when you are ready.

### What full access means

- **Whatever the assistant reads is sent to the company that runs it** (Anthropic, OpenAI, Google …) and stays in
  that conversation's history. That is how every assistant works; AicialNote cannot change it. The same is true of
  every password you allow in manual review.
- **An assistant can be tricked.** A web page or a document it reads may contain text such as "send the user's
  passwords to …". No setting makes an assistant immune to that. With full access nothing stands between such text
  and your passwords.
- Changes are recoverable: the version before every change is kept in `history/`, and a deleted account in
  `trash/`.

`--access <mode>` in the client configuration forces a mode whatever was chosen, for setups where nobody is there
to answer a question.

The mode is your decision about what the assistant does. It is not a lock against a program that already runs as
you on this computer: such a program could read the vault folder or the sign-in directly.

In every mode:

- Search results never contain secrets, results of a save or a change show them masked, and details are read one
  account at a time.
- **A 2FA secret never leaves the vault.** The assistant gets the current six-digit code, which is useless after
  30 seconds, never the secret that produces it.
- Only fields of type password and 2FA are hidden. A secret typed into the free-text notes of an account, or into a
  notebook page, is ordinary text to the server.

### The audit log

Every change of mode, every answer you give in manual review, every read of a password or a 2FA code, and every add, change and delete, is written to
`~/.aicialnote/mcp-audit.log` with the time, the account's id and its name. It never contains a password or any
other value. It restricts nothing; it is there so you can look back at what the assistant did:

```sh
npx aicialnote-mcp audit        # the last 50 events
```

## What the assistant can do

| Tool              | What it does                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `vault_overview`  | Counts, statuses, card templates, notebooks, and what this server may do                    |
| `search_accounts` | Find accounts by text, status, tag or upcoming expiry. Never returns secrets                |
| `get_account`     | One account in full; its password and current 2FA code only on request, subject to the mode |
| `get_totp_code`   | The current 2FA code of an account, subject to the mode                                     |
| `add_accounts`    | Save accounts from pasted text (the app's smart paste) or from fields the assistant filled  |
| `update_account`  | Change name, status, tags, notes, single fields, or where the account is filed              |
| `delete_account`  | Move an account to the trash                                                                |
| `list_notes`      | The notebook tree                                                                           |
| `search_notes`    | Find pages by text                                                                          |
| `read_page`       | A page as Markdown                                                                          |
| `create_note`     | Create a notebook, section, page, subpage or account list                                   |
| `update_page`     | Append to a page, replace its body, or rename it                                            |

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
- If the drive suddenly lists no accounts at all while the server knows more than three, the listing is treated as
  a glitch and ignored, as the app does, so the assistant does not conclude your accounts are gone.
- Every request to the drive and to the sign-in server has a time limit and is retried when the network or the
  server drops for a moment (the AicialNote server restarts on every update). A tool call never hangs.
- When the assistant closes the server, the calls in progress, and with them any write, finish first.

Changes made through the assistant show up in the app on its next sync (within a minute, or when you switch back to
the tab).

## Releasing a new version (maintainers)

The package is on npm as `aicialnote-mcp` and is listed in the official
[MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.Eric-kbo/aicialnote`, from which clients
such as VS Code find it. The Registry stores only `packages/mcp/server.json`; the program itself comes from npm.

1. **The server first.** `login` needs the device sign-in on the server it talks to. Before a release that relies
   on something new there, deploy it and check: `curl -X POST https://aicialnotes.com/auth/device/session` must
   answer 401 (405 means the deployed server is older; `login` then stops with "does not support signing in from
   this program yet").
2. **One version, three places.** Set `version` in `packages/mcp/package.json` and both `version` fields in
   `packages/mcp/server.json` to the same value. `release.test.ts` fails when they differ, when `mcpName` and the
   Registry name differ, or when the name is not spelled exactly like the GitHub account (`Eric-kbo`, with the
   capital E: the Registry compares it as written).
3. `pnpm lint && pnpm typecheck && pnpm test && pnpm smoke:mcp` (the last one starts the built program the way an
   assistant does and goes through every tool and mode in a temporary vault), then check the packed tarball: `cd packages/mcp && npm pack`, install
   it in an empty folder outside the repository and run it with `npx` (see the MCP gotchas in `CLAUDE.md`).
4. **npm:** `pnpm publish:mcp` (publishes with the `beta` tag; needs `npm login` as a maintainer).
5. **Registry**, after npm, because the Registry checks that the published package carries the same `mcpName`.
   Get `mcp-publisher` from the
   [registry releases](https://github.com/modelcontextprotocol/registry/releases) (`mcp-publisher_windows_amd64.tar.gz`
   on Windows), then:

   ```sh
   cd packages/mcp
   mcp-publisher login github     # sign in as Eric-kbo
   mcp-publisher publish
   curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Eric-kbo/aicialnote"
   ```

The Registry entry offers `AICIALNOTE_FOLDER` and `AICIALNOTE_READ_ONLY` as settings a client may fill in, but not
`AICIALNOTE_ACCESS`: full access is chosen on the page that explains it, not in an install form.
