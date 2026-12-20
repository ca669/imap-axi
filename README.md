# imap-axi

An [AXI](https://axi.md/) CLI for IMAP mailboxes, built for agents: **read-only mailbox inspection** (`mail list`, `mail search`, `mail show`, `folders`) and **verified HTML email drafts** (`draft create`, `draft reply`, `draft list`, `draft show`, `draft delete`, `preview`) with inline-image signatures.

It prints token-efficient [TOON](https://github.com/toon-format/toon) on `stdout` (with `--json` accepted anywhere), short default rows, pre-computed counts, definitive empty states, and `help[]` next-step hints. Errors are structured (`error:` / `code:` / `help[]`) on `stdout` with non-zero exit codes.

## Safety guarantees

- **Never sends mail:** `imap-axi` uses IMAP only (no SMTP code or dependency).
- **Read-only outside Drafts:** All folder and message commands outside the Drafts folder open mailboxes read-only.
- **Drafts-only writes with verification:** `draft create` and `draft reply` append with `(\Draft \Seen)`, then search by `Message-ID`, download the message back from IMAP, and verify the decoded subject, `text/plain` + `text/html` parts, and exact byte-for-byte inline image sizes before reporting success.
- **Preview before delete:** `draft delete` and `auth delete` preview what they would remove until `--confirm` is passed. `draft delete` refuses any message that is not in the Drafts folder or does not carry the `\Draft` flag.
- **No passwords on disk:** Passwords live exclusively in the OS keyring (`@napi-rs/keyring`: macOS Keychain, Linux Secret Service, Windows Credential Manager) and are never logged or accepted via CLI flags.
- **TLS required:** Port `993` connects over implicit TLS; other ports require STARTTLS and abort if the connection is not encrypted.

## Requirements

- Node.js >= 20
- An IMAP account with TLS (port 993) or STARTTLS

## Install

```sh
npm install -g imap-axi
imap-axi          # live overview of the active account
```

From source:

```sh
git clone https://github.com/ca669/imap-axi.git && cd imap-axi
npm install
npm link          # puts `imap-axi` on PATH
```

## Setup

### 1. Configure account(s) (`~/.config/imap-axi/config.toml`)

```toml
[accounts.work]
email = "alice@example.com"
display_name = "Alice Example"
imap_host = "imap.example.com"   # leave empty to discover via Thunderbird Autoconfig
imap_port = 993
signature = "work"               # optional; matches ~/.config/imap-axi/signatures/<name>/
internal_domain = "example.com"  # optional; detects internal-only drafts
# internal_signature_tag = "(AI Draft)"  # optional; off by default
```

The config directory resolves from `$IMAP_AXI_CONFIG_DIR`, else `$XDG_CONFIG_HOME/imap-axi`, else `~/.config/imap-axi`.

### 2. Store your IMAP password in the OS keyring

Run interactively in your own terminal (hidden TTY input — never saved in shell history or files):

```sh
imap-axi auth set work
```

On macOS you can alternatively use the native Keychain CLI:

```sh
security add-generic-password -U -s imap-axi -a alice@example.com -w
```

### 3. Verify login & set default account

```sh
imap-axi setup work
imap-axi context set work
```

### 4. Optional HTML signature profile (`~/.config/imap-axi/signatures/<profile>/`)

Each profile directory contains:

- `signature.html` — HTML body fragment referencing inline images via `src="cid:<name>"`
- `signature.txt` — plain-text counterpart
- `<name>.png` (or `.jpg`, `.gif`, `.webp`, `.svg`) — one image file per `cid:` referenced in `signature.html`

`imap-axi` validates that every `cid:` in `signature.html` has a matching image file inside the profile directory before building the MIME message, and preserves signature contents verbatim.

If both `internal_domain` and `internal_signature_tag` are configured on an account, and **all** recipients (`To`, `Cc`, `Bcc`) belong to `internal_domain`, `imap-axi` appends ` <tag>` after `display_name` in both HTML and plain-text signatures (disable per draft with `--no-internal-tag`). By default `internal_signature_tag` is off.

## Commands

| Command                                                                                                    | What it does                                                                                          |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `imap-axi`                                                                                                 | Live mailbox overview for the active account (`INBOX` unread/total, `Drafts` count, folder count)     |
| `context` / `context set <account>` / `context clear`                                                      | Show, store, or remove the default account (`context.json`)                                           |
| `auth set <account>` / `auth status` / `auth delete <account> [--confirm]`                                 | Manage IMAP passwords in the OS keyring                                                               |
| `setup [account]`                                                                                          | Check config (with Thunderbird Autoconfig if `imap_host` is empty) and test IMAP login                |
| `folders`                                                                                                  | List IMAP folders including SPECIAL-USE flags and the resolved Drafts folder                          |
| `mail list [--folder INBOX] [--unread] [--since YYYY-MM-DD] [--limit 20]`                                  | List newest messages (read-only)                                                                      |
| `mail search [--from ...] [--to ...] [--subject ...] [--text ...] [--since ...] [--before ...] [--unread]` | Server-side IMAP search (read-only)                                                                   |
| `mail show <uid> [--folder INBOX] [--full]`                                                                | Show headers, body (truncated at 1000 chars unless `--full`), and attachments                         |
| `draft list [--limit 20]` / `draft show <uid> [--full]`                                                    | Inspect existing drafts in the Drafts folder                                                          |
| `draft create --to <addr> --subject <text> (--body <file.md> \| --body-stdin) [...]`                       | Build MIME draft, upload to Drafts (`\Draft \Seen`), and verify round-trip                            |
| `draft reply <uid> [--folder INBOX] [--reply-all] (--body <file.md> \| --body-stdin) [...]`                | Reply to an existing message with automatic `To`/`Cc`, `Re:` subject, `In-Reply-To`, and `References` |
| `draft delete (<uid> \| --message-id <id>) [--confirm]`                                                    | Preview (or with `--confirm`, delete) a `\Draft` in the Drafts folder                                 |
| `preview ... [--output <file.eml>]`                                                                        | Render a draft locally to `.eml` without connecting to IMAP                                           |
| `update [--check]`                                                                                         | Check npm for a newer version (never installs anything)                                               |

Pass `--json` anywhere to receive JSON instead of TOON, and `--account <name>` on any mailbox command to override the default context.

## Examples

```sh
imap-axi
imap-axi mail list --unread --limit 10
imap-axi mail search --from bob@example.com --since 2026-01-01
imap-axi mail show 42

printf 'Hi Bob,\n\nThanks for sending the **updated specs**.\n' | \
  imap-axi draft reply 42 --body-stdin

printf 'Hello team,\n\nQuick update for tomorrow.\n' | \
  imap-axi draft create --to bob@example.com --subject "Status update" --body-stdin

imap-axi draft delete 268              # preview
imap-axi draft delete 268 --confirm    # execute
```

## Development

```sh
npm run check   # format:check, lint, typecheck, vitest, check:skill
```
