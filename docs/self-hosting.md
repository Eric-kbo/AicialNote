# Self-hosting

AicialNote is a single binary (or Docker image) that serves the web app and a small OAuth broker. It has no database. User
data never passes through it: browsers talk to Google Drive or OneDrive directly.

## 1. Register the OAuth apps

You need your own OAuth clients. Use `https://<your-domain>` below, or `http://localhost:5173` for development.

### Google Drive

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project.
2. **APIs & Services → Library**: enable **Google Drive API**.
3. **APIs & Services → OAuth consent screen**: choose _External_, fill in the app name, support email and the
   links to your home page and privacy policy.
4. Add these scopes: `openid`, `email`, `profile`, `.../auth/drive.file`.
   `drive.file` is a non-sensitive scope: AicialNote can only see files it created itself, and Google doesn't
   require a security assessment for it.
5. **Credentials → Create credentials → OAuth client ID → Web application**
   - Authorised redirect URI: `https://<your-domain>/auth/google/callback`
6. Copy the client ID and secret.
7. **Publish the app.** While it is in _Testing_, Google expires refresh tokens after 7 days and users have to sign in
   again every week.

### OneDrive

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/), go to **App registrations → New
   registration**.
   - Supported account types: _Accounts in any organizational directory and personal Microsoft accounts_.
   - Redirect URI: platform **Web**, `https://<your-domain>/auth/microsoft/callback`
2. **Certificates & secrets → New client secret.** Copy the value right away; it isn't shown again.
3. **API permissions → Microsoft Graph → Delegated**: add `Files.ReadWrite.AppFolder`, `offline_access`,
   `openid`, `email` and `profile`.
4. Copy the _Application (client) ID_.

The registration's display name becomes the folder name under `Apps/` in users' OneDrive. Call it **AicialNote**.

## 2. Configure

| Variable                                          | Required     | Description                                                                         |
| ------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| `AICIALNOTE_PUBLIC_URL`                           | yes          | Origin users open, e.g. `https://notes.example.com`                                 |
| `AICIALNOTE_SESSION_KEY`                          | yes          | 32 random bytes, base64: `openssl rand -base64 32`. Changing it signs everyone out. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`       | for Google   | from step 1                                                                         |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` | for OneDrive | from step 1                                                                         |
| `MICROSOFT_TENANT`                                | no           | `common` (default) or `consumers`                                                   |
| `AICIALNOTE_ADDR`                                 | no           | listen address, default `:8080`                                                     |

These are read when the **web app is built**, not at run time. Set them, or your build shows the official
instance's domain and contact address on the privacy policy and terms pages (which Google's consent screen links to).

| Variable             | Default                                  | Shown as                                            |
| -------------------- | ---------------------------------------- | --------------------------------------------------- |
| `VITE_SITE_HOST`     | `aicialnotes.com`                        | the site name in the privacy policy and terms       |
| `VITE_CONTACT_EMAIL` | `support@aicialnotes.com`                | the contact address in the privacy policy and terms |
| `VITE_REPO_URL`      | `https://github.com/Eric-kbo/AicialNote` | the GitHub link in the header and account menu      |

With Docker, pass them as build args: `docker build --build-arg VITE_SITE_HOST=notes.example.com …`. With
`pnpm build`, set them in the environment or in `web/.env.local`.

## 3. Run

```sh
docker build -t aicialnote .
docker run -p 8080:8080 --env-file server/.env aicialnote
```

Or build the binary yourself: `pnpm install && pnpm build`, then run `server/bin/aicialnote`. To build a Linux
server binary on any OS, run `pnpm build:linux`, which writes `server/bin/aicialnote-linux-amd64` (static, no cgo).
The binary reads the variables above from its environment, and also from a `.env` file in its working directory if
one exists.

Put it behind HTTPS (Caddy, nginx, Cloudflare, Fly.io, Cloud Run …). Cookies are marked `Secure` whenever
`AICIALNOTE_PUBLIC_URL` starts with `https://`.

### Deploying on every push to `main`

The `deploy` job in `.github/workflows/ci.yml` builds the Linux binary after both checks pass and pipes it over SSH
to the server. On the server, a `deploy` user holds a key that can do only one thing: run
[`scripts/deploy/aicialnote-install.sh`](../scripts/deploy/aicialnote-install.sh) through `sudo`. That script backs up
the old binary, restarts the service and rolls back if the new binary doesn't answer. Setup is described in the
script's header. In the GitHub repository, create an environment named `production`, limited to `main`, with:

- secret `DEPLOY_SSH_KEY`: the private key
- secret `DEPLOY_KNOWN_HOSTS`: `<host> ssh-ed25519 AAAA…` from the server's `/etc/ssh/ssh_host_ed25519_key.pub`
- variable `DEPLOY_HOST`: the server's address

To approve each deploy by hand, add a required reviewer to the environment. No code change is needed.

## How sign-in works

```
browser ── /auth/google/login ──▶ AicialNote ── redirect ──▶ Google consent
Google ── code ──▶ /auth/google/callback ── exchanges code (PKCE + client secret)
AicialNote ── Set-Cookie: an_s_google=<AES-GCM encrypted refresh token>; HttpOnly; SameSite=Strict
browser ── POST /auth/google/token (X-AicialNote: 1) ──▶ fresh 1-hour access token, kept in memory
browser ── access token ──▶ googleapis.com (directly)
```

- The refresh token sits only in that encrypted, HttpOnly cookie. JavaScript can't read it and the server doesn't
  store it.
- `/auth/*/token` needs a custom header and a same-origin `Origin`, which blocks CSRF.
- Signing out clears the cookie and the browser's local cache. It doesn't revoke the grant, so the user's other
  devices stay signed in.

### Sign-in for the MCP server

The local MCP server ([mcp.md](mcp.md)) signs in through the same OAuth apps. Nothing extra has to be registered or
configured; users point it at your server with `aicialnote-mcp login --server https://notes.example.com`.

```
program ── listens on 127.0.0.1:<port>, opens the browser at
           /auth/google/login?device_port=<port>&device_challenge=<sha256 of a verifier>&device_state=<random>
AicialNote ── confirmation page with a code; Set-Cookie: an_dev_ask=<sealed request>; SameSite=Strict
browser ── POST /auth/google/device-confirm (the Continue button) ──▶ redirect ──▶ Google consent
Google ── code ──▶ /auth/google/callback ── redirect ──▶
           http://127.0.0.1:<port>/callback?grant=<sealed, 2 minutes>&state=<random>
program ── POST /auth/device/session {grant, verifier} ──▶ sealed session, saved in ~/.aicialnote/mcp-login.json
program ── POST /auth/google/device-token (Authorization: Bearer <session>) ──▶ access token + renewed session
program ── access token ──▶ googleapis.com (directly)
```

- Nothing goes to the provider until the user presses Continue on the confirmation page. The button needs the
  `SameSite=Strict` cookie that page set, so a link or another site cannot press it.
- The grant can only be delivered to the loopback address, and it is useless without the verifier, which never
  passes through the browser.
- The browser gets no session cookie from this flow, and a device session is not accepted as a cookie (or the
  reverse). A device session expires after 90 days without use.
- The confirmation page sends its own `Content-Security-Policy`, which allows the form to continue to the
  provider's sign-in host. If your reverse proxy overwrites that header, Continue is blocked by the browser.
- Your reverse proxy must pass the `Authorization` header on `/auth/` through, which is the default.
