# Antigravity AGY provider (`antigravity-agy`)

`antigravity-agy` routes OpenAI- and Anthropic-compatible requests through Antigravity's official local `language_server` binary over Connect-RPC, while rotating and storing credentials using the `cc-switch` vault model (`agy-accounts.json` + `agy-login-stash.json`) without spoofing Google's OAuth client or calling Google inference endpoints directly.

## Quick path

1. Connect an account via the dashboard (**Add account -> Antigravity AGY**) or CLI (`tuxevil-rotator login --provider antigravity-agy ...`) — `ensureAgyBinaries` automatically verifies `language_server` and `agy` on demand and installs/extracts whichever binary is missing on Linux, macOS, or Windows.
2. *(Optional manual install)* Use `scripts/install-agy-binaries.sh` (Linux/macOS) or `scripts/install-agy-binaries.ps1` (Windows), or see [Extracting only `language_server`](#extracting-only-language_server-without-full-ideelectron-install) below.
3. Verify quota discovery and models on `/dashboard` or `GET /v1/models` (`owned_by: "antigravity-agy"`).

## On-demand automatic installation (`scripts/install-agy-binaries.*`)

Whenever you associate an Antigravity AGY account — through CLI (`tuxevil-rotator login --provider antigravity-agy`, `--import-keychain`, or `--import-cc-switch`) or the WebUI (`/dashboard` **Add account** / `/login-cli`: `start`, `import-current`, `import-cc-switch`, `import-json`) — `ensureAgyBinaries` checks whether both `language_server` and `agy` already exist locally:

- **Both present:** returns immediately without running any script.
- **Either missing:** runs the OS-native script once (single-flight lock; passes `--ls-only`/`--agy-only` or `-LsOnly`/`-AgyOnly` when only one binary is missing):
  - **Linux & macOS:** [`scripts/install-agy-binaries.sh`](../../scripts/install-agy-binaries.sh) installs `agy` to `~/.local/bin/agy` and extracts only `language_server` from the official `.tar.gz` (Linux `x64`/`arm64`) or `.dmg` via `hdiutil` (macOS `arm64`/`x64`) into `~/.local/share/antigravity/resources/bin/language_server`.
  - **Windows:** [`scripts/install-agy-binaries.ps1`](../../scripts/install-agy-binaries.ps1) installs `agy.exe` to `%LOCALAPPDATA%\agy\bin\agy.exe` and extracts `language_server.exe` via `7z` to `%LOCALAPPDATA%\antigravity-ls\resources\bin\language_server.exe` (or runs the silent NSIS `/S` installer when `7z` is unavailable).
- **Opt-out:** set `TUXEVIL_ROTATOR_AGY_AUTO_INSTALL=false` (or `ANTIGRAVITY_AGY_AUTO_INSTALL=0`) in air-gapped environments.

## Architecture overview

| Layer | Implementation | Notes |
|-------|----------------|-------|
| Credential vault | `<configDir>/agy-accounts.json` (`0600`) | Stores full native credential JSON keyed by `sub` (`id_token` JWT `sub` or `email:<lowercase>`) |
| Unmanaged backup | `<configDir>/agy-login-stash.json` (`0600`) | Fail-closed stash before any OS keychain overwrite in `keychain` mode |
| Login & import | `agy acp --login`, Keychain (`gemini`/`antigravity`), or `cc-switch` | Refreshes remain delegated to `language_server` and are absorbed back into the vault |
| Auth modes | `file` (default, concurrent) or `keychain` (serialized) | `file` mode isolates `HOME` + `--gemini_dir` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` |
| Transport | HTTPS Connect-RPC on `127.0.0.1` (`x-codeium-csrf-token`) | Self-signed loopback cert allowed only on loopback; `ANTIGRAVITY_SERVER_CSRF_TOKEN` passed via env |
| Inference RPCs | `StreamModelResponse` / `GetModelResponse` | Requests with `tools` or tool history route to unary `GetModelResponse` |
| Discovery & quota | `GetAuthStatus`, `GetUserStatus`, `GetAvailableModels`, `RetrieveUserQuotaSummary` | Standalone `ListAvailableModels` returns `unimplemented`; pools track `agy:gemini` and `agy:claude` |

## Installing `language_server` & `agy` CLI

### Desktop workstations (auto-detected paths)

`tuxevil-rotator` auto-detects `language_server` when the full Antigravity app is installed in standard paths:

- **macOS:** `/Applications/Antigravity.app/Contents/Resources/bin/language_server` (or `~/Applications/...`)
- **Windows:** `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe`
- **Linux:** `/usr/share/antigravity/resources/bin/language_server`, `/opt/Antigravity/resources/bin/language_server`, `~/.local/share/antigravity/resources/bin/language_server`

> **Note:** The standalone CLI installers (`https://antigravity.google/cli/install.sh` on macOS/Linux and `https://antigravity.google/cli/install.ps1` on Windows) only install `agy` (used for `agy acp --login`, `agy models`, `agy usage`). `agy` does not support `--standalone`, so `language_server` must come from the Antigravity bundle for your OS (`https://antigravity.google/download`).

### Extracting only `language_server` (without full IDE/Electron install)

#### macOS (`.dmg`)

`language_server` only links standard macOS system frameworks, so you can mount the official `Antigravity.dmg` via CLI and copy just the binary:

```bash
hdiutil attach Antigravity.dmg -nobrowse -mountpoint /tmp/agy-dmg
mkdir -p ~/.local/share/antigravity/bin
cp "/tmp/agy-dmg/Antigravity.app/Contents/Resources/bin/language_server" ~/.local/share/antigravity/bin/language_server
chmod 755 ~/.local/share/antigravity/bin/language_server
hdiutil detach /tmp/agy-dmg

export TUXEVIL_ROTATOR_AGY_LS_BIN="$HOME/.local/share/antigravity/bin/language_server"
```

*(Optional `agy` CLI on macOS: `curl -fsSL https://antigravity.google/cli/install.sh | bash`.)*

#### Windows (`.exe` NSIS installer)

The official Windows installer (`Antigravity-x64.exe` / `Antigravity-arm64.exe`) is a Nullsoft NSIS package:

- **Silent install (auto-detected path):** run `.\Antigravity-x64.exe /S` to install into `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe`.
- **Extract only `language_server.exe` with 7-Zip (`7z`):** extract the installer into a staging folder and pull `resources\bin\language_server.exe` (directly or from the nested `app-*.7z` inside `$PLUGINSDIR`):

  ```powershell
  7z x .\Antigravity-x64.exe -o"$env:TEMP\agy-nsis"
  # If nested inside $PLUGINSDIR\app-64.7z (or app-arm64.7z):
  7z x "$env:TEMP\agy-nsis\`$PLUGINSDIR\app-64.7z" "resources\bin\language_server.exe" -o"$env:LOCALAPPDATA\antigravity-ls"
  # Otherwise copy language_server.exe directly from $env:TEMP\agy-nsis\resources\bin\

  $env:TUXEVIL_ROTATOR_AGY_LS_BIN = "$env:LOCALAPPDATA\antigravity-ls\resources\bin\language_server.exe"
  ```

*(Optional `agy` CLI on Windows PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`, installs to `%LOCALAPPDATA%\agy\bin`.)*

#### Linux (`.tar.gz` / `.deb`, headless without monitor or X11)

`language_server` is a native Go binary inside the Antigravity bundle. It does **not** require Electron, X11, Wayland, GTK, or a running D-Bus/GNOME Keyring when used in default `file` mode.

1. Extract only `language_server` from the official Linux tarball (`linux-arm` or `linux-x64` from `https://antigravity.google/download`) into a detected location (no `root` required):

   ```bash
   mkdir -p ~/.local/share/antigravity ~/.local/bin
   curl -fsSL "<OFFICIAL_LINUX_TARBALL_URL>" -o /tmp/antigravity-hub.tar.gz
   tar -tzf /tmp/antigravity-hub.tar.gz | grep language_server
   # Example for linux-arm (Antigravity-arm64/resources/bin/language_server):
   tar -xzf /tmp/antigravity-hub.tar.gz -C ~/.local/share/antigravity --strip-components=1 Antigravity-arm64/resources/bin/language_server
   chmod 755 ~/.local/share/antigravity/resources/bin/language_server
   rm -f /tmp/antigravity-hub.tar.gz
   ```

   Alternatively on Debian/Ubuntu, download the `.deb` and extract just the binary with `dpkg-deb -x` to avoid installing X11/GTK package dependencies.

2. *(Optional)* Install the `agy` CLI binary:

   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```

3. Verify the headless server binary starts and binds a loopback port:

   ```bash
   ldd ~/.local/share/antigravity/resources/bin/language_server
   TMP_HOME=$(mktemp -d)
   mkdir -p "$TMP_HOME/.gemini"
   HOME="$TMP_HOME" AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 \
     ~/.local/share/antigravity/resources/bin/language_server \
       --standalone --override_ide_name antigravity --subclient_type hub \
       --https_server_port 0 --http_server_port 0 --app_data_dir antigravity \
       --gemini_dir "$TMP_HOME/.gemini" < /dev/null
   ```

   Expect `Language server listening on random port at <PORT> for HTTP` without display errors (Antigravity `2.43.1+` disables HTTPS when `--https_server_port 0` and serves loopback HTTP; older `2.39.0` binaries may bind HTTPS/HTTP).

## Adding & importing accounts

### 1. Interactive login (`agy acp --login`)

```bash
tuxevil-rotator login --provider antigravity-agy
```

Wraps `agy acp --login` (stripping `SSH_*` and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`), strictly validates the `accounts.google.com` authorization URL and `https://antigravity.google/oauth-callback` + `state` response, absorbs the resulting keychain login into `agy-accounts.json`, and restores any prior keychain baseline if login cancels or fails.

### 2. Import current OS keychain session

```bash
tuxevil-rotator login --provider antigravity-agy --import-keychain
```

Reads `service="gemini"`, `account="antigravity"` (`go-keyring-base64:` or JSON), decodes JWT `id_token` claims (or `id_token_email` in `agy 1.5+`), saves into `agy-accounts.json`, and merges an `antigravity-agy` credential onto the matching email in the rotator account store.

### 3. Import from `cc-switch` (`agy_accounts.json`)

```bash
# Default path (~/.cc-switch/agy_accounts.json):
tuxevil-rotator login --provider antigravity-agy --import-cc-switch

# Explicit path (for example, copied to a headless VPS via scp):
tuxevil-rotator login --provider antigravity-agy --import-cc-switch ~/.tuxevil-rotator/cc-switch-agy.json
```

Imports every valid entry into `agy-accounts.json` (`0600`) and registers `credentials: [{ provider: "antigravity-agy", providerAccountId, refreshToken }]` onto matching email accounts without disturbing sibling `google-antigravity`, `ollama`, `openai-codex`, or `opencode-zen` credentials.

## Isolated `HOME` & worker lifecycle

`language_server` ignores `--gemini_dir` when loading `jetski-standalone-oauth-token` and always opens `$HOME/.gemini/jetski-standalone-oauth-token` (while `--gemini_dir` redirects `config/`, `antigravity/`, and conversation/MCP files).

In default `file` mode (`AGY_AUTH_MODE=file`):

- Each account gets an isolated profile home at `<configDir>/agy-profiles/<sha256-prefix>/` with its token stored at `<home>/.gemini/jetski-standalone-oauth-token`.
- Any stale Desktop `credential-user-scope` cache inside `<home>/.config/antigravity/` is removed.
- Up to `ANTIGRAVITY_AGY_MAX_WORKERS` (`4`) LRU `language_server` workers stay warm concurrently and are reaped after 10 minutes of idle time.
- After RPC completion, any refreshed token written to `<home>/.gemini/jetski-standalone-oauth-token` is absorbed back into `agy-accounts.json`.

In `keychain` mode (`TUXEVIL_ROTATOR_AGY_AUTH_MODE=keychain`):

- Worker access is serialized behind a single keychain handle.
- Before switching accounts in the OS keychain (`service="gemini"`, `account="antigravity"`), any unmanaged/unrecognized live login is backed up to `agy-login-stash.json`, `switch_incomplete` guards partial failures, the keychain is read back twice to confirm, `~/.gemini/jetski-standalone-oauth-token` is synced if it already exists, and the Desktop `credential-user-scope` file is cleared.
- On Windows, oversized `id_token` claims are trimmed if the encoded payload exceeds `2560` bytes (`WINCRED_BLOB_LIMIT`).

## Quota polling, model discovery, and rotation

- **Active-target polling (`sticky-quota` / `sequential-quota`):** Under quota-aware policies, scheduled bulk polls query only the currently active serving account (or next best pick / exhausted account whose reset deadline has elapsed / account with in-flight requests) for `agy:gemini` and `agy:claude`. Dormant standby AGY accounts do not spawn idle `language_server` workers until needed; manual single-account refreshes still poll AGY directly.
- **Tier & quota sync:** `fetchAgyQuota` calls `GetAuthStatus`, falls back to `GetUserStatus` (`planStatus.planInfo.teamsTier` / `planName`) when `licenseType` is absent to infer `ultra`/`pro`/`plus`/`free`, refreshes `agyModelCatalog` via `GetAvailableModels`, and maps `RetrieveUserQuotaSummary` groups into `agy:gemini` and `agy:claude` quota rows.
- **HTTP 429 during generation:** Only a positive `Resets in …` duration in the AGY error message (for example, `Resets in 2h38m48s`) marks the account quota exhausted and permits rotation. Other 429s preserve quota and retry on the same eligible account after 60 seconds, within `streamRecoveryMaxRetries`. The wait releases the concurrency slot and stops on cancellation. Requests that already emitted model output are never replayed.
- **Streaming vs. tool calls:** Plain text/thinking requests stream over `StreamModelResponse` (`application/connect+json`, 5-byte frame headers + gzip). Requests containing `tools` or tool message history automatically use unary `GetModelResponse` because `language_server` rejects tool payloads on `StreamModelResponse`. Both emit Gemini-native SSE frames translated by the rotator's OpenAI/Anthropic compatibility adapters.
- **Routing precedence:** Shared model IDs listed by multiple providers follow `providerOrder`. `/v1internal:*` remains exclusive to `google-antigravity`; use `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, or `/v1beta/models/...` to reach `antigravity-agy`.

## Message limit and unary keepalives

- **256-message Language Server cap:** `language_server` rejects payloads with more than 256 messages (`messages exceeds maximum of 256 items`). The AGY translator keeps admitted histories within the cap by coalescing adjacent same-role messages and, when still over the limit, folding the oldest turns into a single leading `[Earlier conversation history …]` summary. Folding is lossy by design: folded user/model texts are truncated to 400 chars (tool results to 200, tool arguments omitted) and the summary keeps only its newest 24k chars. Model→tool batches fold atomically so tool results are never orphaned from their calls. Clients that need full fidelity on very long sessions should compact client-side before hitting the cap; the OpenAI→Antigravity translator also avoids injecting synthetic assistant turns when the next message is already an assistant turn, which reduces silent expansion toward the cap.
- **Unary pre-header grace (1.5s):** Tool-bearing requests use unary `GetModelResponse`; the rotator waits up to `AGY_UNARY_PREHEADER_GRACE_MS` (1.5s) for the RPC to settle so fast validation/quota errors keep their exact HTTP status, then flushes `200` headers with an immediate SSE `: keepalive` while generation continues. An error that arrives only after the grace window is reported as a stream error instead of its exact status — the accepted tradeoff for beating downstream ~5s first-byte timeouts.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TUXEVIL_ROTATOR_AGY_AUTH_MODE` / `ANTIGRAVITY_AGY_AUTH_MODE` | `file` | `file` for concurrent per-account isolated `HOME` workers; `keychain` for serialized OS keychain switching |
| `TUXEVIL_ROTATOR_AGY_LS_BIN` / `ANTIGRAVITY_AGY_LS_BIN` | auto-detected | Explicit path to the `language_server` executable |
| `TUXEVIL_ROTATOR_AGY_CLI_BIN` / `ANTIGRAVITY_AGY_CLI_BIN` | auto-detected / `PATH` | Explicit path to the `agy` CLI executable |
| `TUXEVIL_ROTATOR_ANTIGRAVITY_VERSION` | macOS `Info.plist` or `2.43.1` | IDE version reported to `language_server --override_ide_version` |
| `TUXEVIL_ROTATOR_AGY_AUTO_INSTALL` / `ANTIGRAVITY_AGY_AUTO_INSTALL` / `AGY_AUTO_INSTALL` | `true` | Enabled by default; set to `false` / `0` to disable automatic on-demand installation of missing `language_server`/`agy` binaries |
| `TUXEVIL_ROTATOR_AGY_INFERENCE_TIMEOUT_MS` | `240000` | Inference timeout in milliseconds for `GetModelResponse` and `StreamModelResponse` RPCs (`>= 1000`) |
| `ANTIGRAVITY_AGY_MAX_WORKERS` | `4` | Maximum concurrent isolated `language_server` worker processes in `file` mode |

## Verification checklist

- [ ] `language_server` binary resolves cleanly (auto-detected or via `TUXEVIL_ROTATOR_AGY_LS_BIN`)
- [ ] Accounts appear in `<configDir>/agy-accounts.json` (`0600`) and in `/dashboard/accounts`
- [ ] `GET /v1/models` exposes `antigravity-agy` models (`owned_by: "antigravity-agy"`)
- [ ] `/api/status` reports `agy:gemini` and `agy:claude` quota windows
- [ ] Both streaming (`StreamModelResponse`) and tool-calling (`GetModelResponse`) requests return HTTP `200`
