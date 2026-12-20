import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { discoverImapConfig } from "./autoconfig.js";
import { getConfigFile, listAccounts, loadAccount, resolveAccount, type AccountConfig } from "./config.js";
import { clearContext, readContext, writeContext } from "./context.js";
import { AxiError, axiError, exitCodeForError, usageError } from "./errors.js";
import {
    appendAndVerifyDraft,
    buildReplyMetadata,
    deleteDraftConfirmed,
    getMailboxOverview,
    listDraftMessages,
    listImapFolders,
    previewDeleteDraft,
    searchImapMessages,
    showDraftMessage,
    showImapMessage,
    type DeleteTarget,
    type MessageDetail,
    type SearchMailOptions,
} from "./imap.js";
import { authSetupHint, deletePassword, hasPassword, readPassword, storePassword } from "./keychain.js";
import { buildDraftMessage, type BuiltDraft } from "./mime.js";
import { block, countLine, helpBlock, out, renderErrorOutput, shellQuote, toJson, truncateText } from "./render.js";
import { loadSignatureProfile, type SignatureProfile } from "./signature.js";
import { UPDATE_HELP, updateCommand } from "./update.js";
import { VERSION } from "./version.js";

const TOP_HELP = `usage: imap-axi [command] [args] [flags]
commands[10]:
  (none)=live mailbox overview, mail, draft, preview, folders, context, auth, setup, update, delete-draft
flags[4]:
  --account <name> (on mailbox commands; defaults to context or single account), --confirm (destructive writes; preview without it), --json (JSON instead of TOON, anywhere), --help/-h / -v/-V/--version
notes:
  imap-axi never sends email (no SMTP). All operations outside the Drafts folder are strictly read-only.
  Draft creation and replies append with (\\Draft \\Seen) and verify the uploaded message by Message-ID.
  Destructive actions (draft delete, auth delete) preview what they would do until --confirm is given.
  Passwords live exclusively in the OS keyring (macOS Keychain, Linux Secret Service, Windows Credential Manager).
examples:
  imap-axi
  imap-axi context set work
  imap-axi auth set work
  imap-axi setup work
  imap-axi folders
  imap-axi mail list --unread --limit 20
  imap-axi mail search --from alice@example.com --since 2026-01-01
  imap-axi mail show 42
  imap-axi draft list
  imap-axi draft create --to bob@example.com --subject "Hello" --body-stdin
  imap-axi draft reply 42 --body-stdin
  imap-axi draft delete 268 --confirm
  imap-axi preview --to bob@example.com --subject "Hello" --body mail.md --output /tmp/preview.eml
`;

const MAIL_HELP = `usage: imap-axi mail <list|search|show> [args] [flags]
commands[3]:
  list [--folder INBOX] [--unread] [--since YYYY-MM-DD] [--limit 20]
  search [--folder INBOX] [--from ...] [--to ...] [--subject ...] [--text ...] [--since YYYY-MM-DD] [--before YYYY-MM-DD] [--unread] [--limit 20]
  show <uid> [--folder INBOX] [--full]
notes:
  Strictly read-only. Body output in \`mail show\` is truncated at 1000 chars unless \`--full\` is passed.
`;

const DRAFT_HELP = `usage: imap-axi draft <list|show|create|reply|delete> [args] [flags]
commands[5]:
  list [--limit 20]
  show <uid> [--full]
  create --to <addr> [--cc ...] [--bcc ...] --subject <text> (--body <file.md> | --body-stdin) [--attach <file>] [--signature <name> | --no-signature] [--no-internal-tag] [--reply-to-message-id <id>]
  reply <uid> [--folder INBOX] [--reply-all] (--body <file.md> | --body-stdin) [--attach <file>] [--signature <name> | --no-signature] [--no-internal-tag]
  delete (<uid> | --message-id <id>) [--confirm]
notes:
  \`draft create\` (or \`draft --to ...\`) and \`draft reply\` upload to the Drafts folder with \\Draft \\Seen and verify the uploaded message by Message-ID.
  \`draft delete\` previews until \`--confirm\` is given and refuses messages without the \\Draft flag.
`;

const PREVIEW_HELP = `usage: imap-axi preview --to <addr> --subject <text> (--body <file.md> | --body-stdin) [flags]
flags:
  --account <name>, --cc <addr>, --bcc <addr>, --attach <file>, --signature <name> | --no-signature, --no-internal-tag, --reply-to-message-id <id>, --output <file.eml>
notes:
  Renders the complete MIME draft to a local .eml file without connecting to IMAP.
`;

const CONTEXT_HELP = `usage: imap-axi context [set <account> | clear]
notes:
  Shows, sets, or clears the default account stored in context.json.
`;

const AUTH_HELP = `usage: imap-axi auth <set|status|delete> [account] [flags]
commands[3]:
  set <account>              Prompt interactively (hidden TTY input) and store password in OS keyring
  status [--account <name>]  Check whether a password is stored in the OS keyring
  delete <account> [--confirm]  Remove password from OS keyring (previews until --confirm)
`;

const SETUP_HELP = `usage: imap-axi setup [account]
notes:
  Checks config.toml (running Thunderbird Autoconfig if imap_host is empty), keyring status, and tests IMAP login.
`;

const FOLDERS_HELP = `usage: imap-axi folders [--account <name>]
notes:
  Lists IMAP folders including SPECIAL-USE attributes and identifies the Drafts folder.
`;

const COMMAND_HELP: Readonly<Record<string, string>> = {
    mail: MAIL_HELP,
    draft: DRAFT_HELP,
    preview: PREVIEW_HELP,
    folders: FOLDERS_HELP,
    context: CONTEXT_HELP,
    auth: AUTH_HELP,
    setup: SETUP_HELP,
    update: UPDATE_HELP,
    "delete-draft": DRAFT_HELP,
};

interface DraftCreateArgs {
    account?: string;
    to: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    bodyFile?: string;
    bodyStdin: boolean;
    attach: string[];
    signature?: string;
    noSignature: boolean;
    noInternalTag: boolean;
    replyToMessageId?: string;
    output?: string;
}

function splitAddresses(values: readonly string[]): string[] {
    const result: string[] = [];
    for (const item of values) {
        for (const part of item.split(",")) {
            const cleaned = part.trim();
            if (cleaned) {
                result.push(cleaned);
            }
        }
    }
    return result;
}

function requireFlagValue(args: readonly string[], index: number, flag: string): string {
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) {
        throw usageError(`Option '${flag}' requires a value.`);
    }
    return next;
}

function parsePositiveInt(raw: string, label: string, max = 500): number {
    if (!/^\d+$/.test(raw)) {
        throw usageError(`Invalid ${label} '${raw}': expected a positive integer.`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (parsed < 1 || parsed > max) {
        throw usageError(`Invalid ${label} '${raw}': must be between 1 and ${max}.`);
    }
    return parsed;
}

function parseUid(raw: string): number {
    if (!/^\d+$/.test(raw)) {
        throw usageError(`Invalid UID '${raw}': expected a positive integer.`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (parsed < 1) {
        throw usageError(`Invalid UID '${raw}': expected a positive integer.`);
    }
    return parsed;
}

function parseIsoDate(raw: string, label: string): Date {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        throw usageError(`Invalid ${label} '${raw}': expected YYYY-MM-DD.`);
    }
    const date = new Date(`${raw}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) {
        throw usageError(`Invalid ${label} '${raw}': could not parse date.`);
    }
    return date;
}

async function readStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function readHiddenPassword(promptText: string): Promise<string> {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
        throw axiError(
            "`imap-axi auth set` requires an interactive terminal (TTY) so passwords are never passed via flags or pipes.",
            "TTY_REQUIRED",
        );
    }

    process.stderr.write(promptText);
    return new Promise<string>((resolvePromise, rejectPromise) => {
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding("utf8");

        let value = "";
        const cleanup = (): void => {
            stdin.removeListener("data", onData);
            stdin.setRawMode(wasRaw);
            stdin.pause();
        };

        const onData = (chunk: string): void => {
            for (const ch of chunk) {
                if (ch === "\u0003") {
                    cleanup();
                    process.stderr.write("\n");
                    rejectPromise(axiError("Aborted by user.", "ABORTED"));
                    return;
                }
                if (ch === "\r" || ch === "\n") {
                    cleanup();
                    process.stderr.write("\n");
                    resolvePromise(value);
                    return;
                }
                if (ch === "\u007f" || ch === "\b") {
                    value = value.slice(0, -1);
                } else {
                    value += ch;
                }
            }
        };

        stdin.on("data", onData);
    });
}

async function readBody(bodyFile: string | undefined, bodyStdin: boolean): Promise<string> {
    if (bodyStdin) {
        return readStdin();
    }
    const filePath = bodyFile ?? "";
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        throw axiError(`Body file not found: ${filePath}`, "NOT_FOUND");
    }
    return readFileSync(filePath, "utf8");
}

function resolveSignature(
    account: AccountConfig,
    signatureFlag: string | undefined,
    noSignature: boolean,
): SignatureProfile | null {
    if (noSignature) {
        return null;
    }
    const profileName = signatureFlag ?? account.signature;
    if (!profileName) {
        return null;
    }
    return loadSignatureProfile(profileName);
}

async function requireImapHost(account: AccountConfig): Promise<{ host: string; port: number }> {
    if (account.imapHost) {
        return { host: account.imapHost, port: account.imapPort };
    }

    const suggestion = await discoverImapConfig(account.email);
    if (suggestion) {
        throw axiError(
            `imap_host is not configured for account '${account.name}'. Thunderbird Autoconfig suggests ${suggestion.imap_host}:${suggestion.imap_port} (${suggestion.socket_type}).`,
            "CONFIG_ERROR",
            [
                `Add \`imap_host = "${suggestion.imap_host}"\` and \`imap_port = ${suggestion.imap_port}\` to ${getConfigFile()}`,
            ],
        );
    }

    throw axiError(
        `imap_host is not configured for account '${account.name}' and Thunderbird Autoconfig could not determine it automatically.`,
        "CONFIG_ERROR",
        [`Add \`imap_host = "imap.example.com"\` to ${getConfigFile()}`],
    );
}

function parseDraftCreateArgs(args: readonly string[], allowOutput: boolean): DraftCreateArgs {
    let account: string | undefined;
    const to: string[] = [];
    const cc: string[] = [];
    const bcc: string[] = [];
    let subject = "";
    let bodyFile: string | undefined;
    let bodyStdin = false;
    const attach: string[] = [];
    let signature: string | undefined;
    let noSignature = false;
    let noInternalTag = false;
    let replyToMessageId: string | undefined;
    let output: string | undefined;

    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (token === undefined) {
            continue;
        }
        switch (token) {
            case "--account":
                account = requireFlagValue(args, i, token);
                i += 1;
                break;
            case "--to":
                to.push(requireFlagValue(args, i, token));
                i += 1;
                break;
            case "--cc":
                cc.push(requireFlagValue(args, i, token));
                i += 1;
                break;
            case "--bcc":
                bcc.push(requireFlagValue(args, i, token));
                i += 1;
                break;
            case "--subject":
                subject = requireFlagValue(args, i, token);
                i += 1;
                break;
            case "--body":
                bodyFile = requireFlagValue(args, i, token);
                i += 1;
                break;
            case "--body-stdin":
                bodyStdin = true;
                break;
            case "--attach":
                attach.push(requireFlagValue(args, i, token));
                i += 1;
                break;
            case "--signature":
                signature = requireFlagValue(args, i, token);
                i += 1;
                break;
            case "--no-signature":
                noSignature = true;
                break;
            case "--no-internal-tag":
                noInternalTag = true;
                break;
            case "--reply-to-message-id":
                replyToMessageId = requireFlagValue(args, i, token);
                i += 1;
                break;
            case "--output":
                if (!allowOutput) {
                    throw usageError("Unknown option '--output' for 'draft create'.");
                }
                output = requireFlagValue(args, i, token);
                i += 1;
                break;
            default:
                throw usageError(`Unknown argument '${token}'.`);
        }
    }

    if (to.length === 0) {
        throw usageError("Missing required option '--to'.");
    }
    if (!subject) {
        throw usageError("Missing required option '--subject'.");
    }
    if (bodyFile !== undefined && bodyStdin) {
        throw usageError("Options '--body' and '--body-stdin' are mutually exclusive.");
    }
    if (bodyFile === undefined && !bodyStdin) {
        throw usageError("Either '--body <file.md>' or '--body-stdin' is required.");
    }
    if (signature !== undefined && noSignature) {
        throw usageError("Options '--signature' and '--no-signature' are mutually exclusive.");
    }

    const result: DraftCreateArgs = {
        to: splitAddresses(to),
        cc: splitAddresses(cc),
        bcc: splitAddresses(bcc),
        subject,
        bodyStdin,
        attach,
        noSignature,
        noInternalTag,
    };
    if (account !== undefined) {
        result.account = account;
    }
    if (bodyFile !== undefined) {
        result.bodyFile = bodyFile;
    }
    if (signature !== undefined) {
        result.signature = signature;
    }
    if (replyToMessageId !== undefined) {
        result.replyToMessageId = replyToMessageId;
    }
    if (output !== undefined) {
        result.output = output;
    }
    return result;
}

function renderMessageDetail(detail: MessageDetail, full: boolean, accountFlag?: string): string {
    const acctOpt = accountFlag ? ` --account ${shellQuote(accountFlag)}` : "";
    const folderOpt = detail.folder !== "INBOX" ? ` --folder ${shellQuote(detail.folder)}` : "";
    const bodyResult = full ? { text: detail.text, truncated: false } : truncateText(detail.text);

    const payload: Record<string, unknown> = {
        uid: detail.uid,
        folder: detail.folder,
        date: detail.date,
        from: detail.from,
        to: detail.to,
        subject: detail.subject,
        message_id: detail.message_id,
        flags: detail.flags,
        body: bodyResult.text,
    };
    if (detail.cc.length > 0) {
        payload["cc"] = detail.cc;
    }
    if (detail.in_reply_to) {
        payload["in_reply_to"] = detail.in_reply_to;
    }
    if (detail.attachments.length > 0) {
        payload["attachments"] = detail.attachments;
    }

    const hints: string[] = [];
    if (bodyResult.truncated) {
        hints.push(`imap-axi mail show ${detail.uid}${folderOpt}${acctOpt} --full`);
    }
    hints.push(`imap-axi draft reply ${detail.uid}${folderOpt}${acctOpt} --body-stdin`);

    return out(block(payload), helpBlock(hints));
}

async function cmdHome(): Promise<string> {
    const accounts = listAccounts();
    if (accounts.length === 0) {
        return out(
            block({
                status: "unconfigured",
                config_file: getConfigFile(),
                accounts: "0 accounts",
            }),
            helpBlock([
                `Create ${getConfigFile()} with an [accounts.<name>] section, then run \`imap-axi setup <name>\``,
            ]),
        );
    }

    const resolved = resolveAccount();
    const { account, source } = resolved;

    if (!account.imapHost || !hasPassword(account.email)) {
        return out(
            block({
                account: account.name,
                source,
                email: account.email,
                imap_host: account.imapHost || "(unset)",
                password_stored: hasPassword(account.email),
                accounts_configured: accounts.length,
            }),
            helpBlock([`imap-axi setup ${shellQuote(account.name)}`]),
        );
    }

    const password = readPassword(account.email, account.name);
    const overview = await getMailboxOverview(account.imapHost, account.imapPort, account.email, password);

    return out(
        block({
            account: account.name,
            source,
            email: account.email,
            imap_host: account.imapHost,
            inbox: `${overview.inbox_unread} unread / ${overview.inbox_total} total`,
            drafts_folder: overview.drafts_folder,
            drafts: overview.drafts_total,
            folders: overview.folder_count,
        }),
        helpBlock(["imap-axi mail list --unread", "imap-axi draft list", "imap-axi folders"]),
    );
}

function cmdContext(args: readonly string[]): string {
    const sub = args[0];
    if (!sub) {
        const ctx = readContext();
        const accounts = listAccounts();
        return out(
            block({
                default_account: ctx.account ?? "(none)",
                accounts: accounts.map((a) => ({ name: a.name, email: a.email, imap_host: a.imapHost || "(unset)" })),
            }),
            accounts.length > 0
                ? helpBlock([`imap-axi context set ${shellQuote(accounts[0]?.name ?? "<account>")}`])
                : undefined,
        );
    }

    if (sub === "set") {
        const name = args[1];
        if (!name || args.length > 2) {
            throw usageError("Usage: imap-axi context set <account>");
        }
        const account = loadAccount(name);
        const filePath = writeContext({ account: account.name });
        return out(
            block({
                default_account: account.name,
                email: account.email,
                saved_to: filePath,
            }),
            helpBlock(["imap-axi"]),
        );
    }

    if (sub === "clear") {
        if (args.length > 1) {
            throw usageError("Usage: imap-axi context clear");
        }
        const removed = clearContext();
        return block({ cleared: removed, default_account: "(none)" });
    }

    throw usageError(`Unknown context subcommand '${sub}'.`, ["Run `imap-axi context --help`"]);
}

async function cmdAuth(args: readonly string[]): Promise<string> {
    const sub = args[0];
    if (!sub) {
        throw usageError("Usage: imap-axi auth <set|status|delete> [account]", ["Run `imap-axi auth --help`"]);
    }

    if (sub === "set") {
        const name = args[1];
        if (!name || args.length > 2) {
            throw usageError("Usage: imap-axi auth set <account>");
        }
        const account = loadAccount(name);
        const password = await readHiddenPassword(`IMAP password for ${account.email}: `);
        storePassword(account.email, password);
        return out(
            block({
                account: account.name,
                email: account.email,
                stored: true,
            }),
            helpBlock([`imap-axi setup ${shellQuote(account.name)}`]),
        );
    }

    if (sub === "status") {
        let flagAccount: string | undefined;
        for (let i = 1; i < args.length; i += 1) {
            if (args[i] === "--account") {
                flagAccount = requireFlagValue(args, i, "--account");
                i += 1;
            } else {
                throw usageError(`Unknown argument '${args[i] ?? ""}'.`);
            }
        }
        const { account } = resolveAccount(flagAccount);
        const stored = hasPassword(account.email);
        return out(
            block({
                account: account.name,
                email: account.email,
                password_stored: stored,
            }),
            stored
                ? helpBlock([`imap-axi setup ${shellQuote(account.name)}`])
                : helpBlock([authSetupHint(account.name, account.email)]),
        );
    }

    if (sub === "delete") {
        let name = "";
        let confirm = false;
        for (let i = 1; i < args.length; i += 1) {
            const token = args[i];
            if (token === "--confirm") {
                confirm = true;
            } else if (token && !token.startsWith("-") && !name) {
                name = token;
            } else {
                throw usageError(`Unknown argument '${token ?? ""}'.`);
            }
        }
        if (!name) {
            throw usageError("Usage: imap-axi auth delete <account> [--confirm]");
        }
        const account = loadAccount(name);
        if (!confirm) {
            return out(
                block({
                    preview: `Remove stored IMAP password for '${account.name}' (${account.email}) from OS keyring`,
                    result: "NOT executed - add --confirm",
                }),
                helpBlock([`imap-axi auth delete ${shellQuote(account.name)} --confirm`]),
            );
        }
        const deleted = deletePassword(account.email);
        return block({
            account: account.name,
            email: account.email,
            deleted,
        });
    }

    throw usageError(`Unknown auth subcommand '${sub}'.`, ["Run `imap-axi auth --help`"]);
}

async function cmdSetup(args: readonly string[]): Promise<string> {
    if (args.length > 1) {
        throw usageError("Usage: imap-axi setup [account]");
    }
    const { account } = resolveAccount(args[0]);
    const hint = authSetupHint(account.name, account.email);

    if (!account.imapHost) {
        const suggestion = await discoverImapConfig(account.email);
        const suggestions = [hint];
        if (suggestion) {
            suggestions.unshift(
                `Add \`imap_host = "${suggestion.imap_host}"\` and \`imap_port = ${suggestion.imap_port}\` to ${getConfigFile()}`,
            );
        }
        throw axiError(`imap_host is empty for account '${account.name}'.`, "CONFIG_ERROR", suggestions);
    }

    const password = readPassword(account.email, account.name);
    const { draftsFolder } = await listImapFolders(account.imapHost, account.imapPort, account.email, password);

    return out(
        block({
            account: account.name,
            email: account.email,
            imap_host: account.imapHost,
            imap_port: account.imapPort,
            login_ok: true,
            drafts_folder: draftsFolder.path,
        }),
        helpBlock([
            `imap-axi context set ${shellQuote(account.name)}`,
            `imap-axi mail list --account ${shellQuote(account.name)}`,
        ]),
    );
}

async function cmdFolders(args: readonly string[]): Promise<string> {
    let flagAccount: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--account") {
            flagAccount = requireFlagValue(args, i, "--account");
            i += 1;
        } else {
            throw usageError(`Unknown argument '${args[i] ?? ""}'.`);
        }
    }

    const { account } = resolveAccount(flagAccount);
    const { host, port } = await requireImapHost(account);
    const password = readPassword(account.email, account.name);
    const { folders, draftsFolder } = await listImapFolders(host, port, account.email, password);

    return out(
        block({
            account: account.name,
            drafts_folder: draftsFolder.path,
            count: folders.length,
            folders: folders.map((f) => ({
                path: f.path,
                special_use: f.specialUse ?? "-",
                flags: f.flags.join(" ") || "-",
            })),
        }),
        helpBlock([`imap-axi mail list --folder ${shellQuote(draftsFolder.path)}`]),
    );
}

async function cmdMail(args: readonly string[]): Promise<string> {
    const sub = args[0];
    if (!sub) {
        throw usageError("Usage: imap-axi mail <list|search|show> [args]", ["Run `imap-axi mail --help`"]);
    }

    const rest = args.slice(1);

    if (sub === "list" || sub === "search") {
        let flagAccount: string | undefined;
        let folder = "INBOX";
        let from: string | undefined;
        let to: string | undefined;
        let subject: string | undefined;
        let text: string | undefined;
        let since: Date | undefined;
        let before: Date | undefined;
        let unreadOnly = false;
        let limit = 20;

        for (let i = 0; i < rest.length; i += 1) {
            const token = rest[i];
            switch (token) {
                case "--account":
                    flagAccount = requireFlagValue(rest, i, token);
                    i += 1;
                    break;
                case "--folder":
                    folder = requireFlagValue(rest, i, token);
                    i += 1;
                    break;
                case "--unread":
                    unreadOnly = true;
                    break;
                case "--since":
                    since = parseIsoDate(requireFlagValue(rest, i, token), "--since");
                    i += 1;
                    break;
                case "--before":
                    before = parseIsoDate(requireFlagValue(rest, i, token), "--before");
                    i += 1;
                    break;
                case "--limit":
                    limit = parsePositiveInt(requireFlagValue(rest, i, token), "--limit", 200);
                    i += 1;
                    break;
                case "--from":
                    from = requireFlagValue(rest, i, token);
                    i += 1;
                    break;
                case "--to":
                    to = requireFlagValue(rest, i, token);
                    i += 1;
                    break;
                case "--subject":
                    subject = requireFlagValue(rest, i, token);
                    i += 1;
                    break;
                case "--text":
                    text = requireFlagValue(rest, i, token);
                    i += 1;
                    break;
                default:
                    throw usageError(`Unknown argument '${token ?? ""}'.`);
            }
        }

        const { account } = resolveAccount(flagAccount);
        const { host, port } = await requireImapHost(account);
        const password = readPassword(account.email, account.name);

        const searchOpts: SearchMailOptions = {
            folder,
            unreadOnly,
            limit,
            ...(from !== undefined ? { from } : {}),
            ...(to !== undefined ? { to } : {}),
            ...(subject !== undefined ? { subject } : {}),
            ...(text !== undefined ? { text } : {}),
            ...(since !== undefined ? { since } : {}),
            ...(before !== undefined ? { before } : {}),
        };

        const res = await searchImapMessages(host, port, account.email, password, searchOpts);

        if (res.messages.length === 0) {
            return block({
                account: account.name,
                folder: res.folder,
                unread_in_folder: res.unreadTotal,
                messages: "0 results",
            });
        }

        const firstUid = res.messages[0]?.uid;
        const folderOpt = folder !== "INBOX" ? ` --folder ${shellQuote(folder)}` : "";
        const acctOpt = flagAccount ? ` --account ${shellQuote(flagAccount)}` : "";

        return out(
            block({
                account: account.name,
                folder: res.folder,
                unread_in_folder: res.unreadTotal,
                count: countLine(res.messages.length, res.totalMatched),
                messages: res.messages.map((m) => ({
                    uid: m.uid,
                    date: m.date,
                    from: m.from,
                    subject: m.subject,
                    state: m.unread ? "unread" : "read",
                })),
            }),
            firstUid !== undefined ? helpBlock([`imap-axi mail show ${firstUid}${folderOpt}${acctOpt}`]) : undefined,
        );
    }

    if (sub === "show") {
        let flagAccount: string | undefined;
        let folder = "INBOX";
        let full = false;
        let uidRaw = "";

        for (let i = 0; i < rest.length; i += 1) {
            const token = rest[i];
            if (token === "--account") {
                flagAccount = requireFlagValue(rest, i, token);
                i += 1;
            } else if (token === "--folder") {
                folder = requireFlagValue(rest, i, token);
                i += 1;
            } else if (token === "--full") {
                full = true;
            } else if (token && !token.startsWith("-") && !uidRaw) {
                uidRaw = token;
            } else {
                throw usageError(`Unknown argument '${token ?? ""}'.`);
            }
        }

        if (!uidRaw) {
            throw usageError("Usage: imap-axi mail show <uid> [--folder INBOX] [--full]");
        }
        const uid = parseUid(uidRaw);

        const { account } = resolveAccount(flagAccount);
        const { host, port } = await requireImapHost(account);
        const password = readPassword(account.email, account.name);
        const detail = await showImapMessage(host, port, account.email, password, folder, uid);

        return renderMessageDetail(detail, full, flagAccount);
    }

    throw usageError(`Unknown mail subcommand '${sub}'.`, ["Run `imap-axi mail --help`"]);
}

async function cmdDraftCreate(args: readonly string[]): Promise<string> {
    const parsed = parseDraftCreateArgs(args, false);
    const { account } = resolveAccount(parsed.account);
    const bodyMarkdown = await readBody(parsed.bodyFile, parsed.bodyStdin);
    const signature = resolveSignature(account, parsed.signature, parsed.noSignature);

    const draft: BuiltDraft = buildDraftMessage({
        account,
        to: parsed.to,
        cc: parsed.cc,
        bcc: parsed.bcc,
        subject: parsed.subject,
        bodyMarkdown,
        signature,
        disableInternalTag: parsed.noInternalTag,
        attachments: parsed.attach,
        replyToMessageId: parsed.replyToMessageId ?? null,
    });

    const { host, port } = await requireImapHost(account);
    const password = readPassword(account.email, account.name);
    const result = await appendAndVerifyDraft(host, port, account.email, password, draft);

    const payload: Record<string, unknown> = {
        status: "verified",
        account: account.name,
        folder: result.folder,
        uid: result.uid,
        message_id: result.message_id,
        internal: result.internal,
        internal_tag_applied: result.internal_tag_applied,
    };
    if (result.warnings.length > 0) {
        payload["warnings"] = [...result.warnings];
    }

    return out(block(payload), helpBlock([`imap-axi draft show ${result.uid}`, `imap-axi draft delete ${result.uid}`]));
}

async function cmdDraftReply(args: readonly string[]): Promise<string> {
    let uidRaw = "";
    let flagAccount: string | undefined;
    let folder = "INBOX";
    let replyAll = false;
    let bodyFile: string | undefined;
    let bodyStdin = false;
    const attach: string[] = [];
    let signatureFlag: string | undefined;
    let noSignature = false;
    let noInternalTag = false;

    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (token === "--account") {
            flagAccount = requireFlagValue(args, i, token);
            i += 1;
        } else if (token === "--folder") {
            folder = requireFlagValue(args, i, token);
            i += 1;
        } else if (token === "--reply-all") {
            replyAll = true;
        } else if (token === "--body") {
            bodyFile = requireFlagValue(args, i, token);
            i += 1;
        } else if (token === "--body-stdin") {
            bodyStdin = true;
        } else if (token === "--attach") {
            attach.push(requireFlagValue(args, i, token));
            i += 1;
        } else if (token === "--signature") {
            signatureFlag = requireFlagValue(args, i, token);
            i += 1;
        } else if (token === "--no-signature") {
            noSignature = true;
        } else if (token === "--no-internal-tag") {
            noInternalTag = true;
        } else if (token && !token.startsWith("-") && !uidRaw) {
            uidRaw = token;
        } else {
            throw usageError(`Unknown argument '${token ?? ""}'.`);
        }
    }

    if (!uidRaw) {
        throw usageError(
            "Usage: imap-axi draft reply <uid> [--folder INBOX] [--reply-all] (--body <file> | --body-stdin)",
        );
    }
    if (bodyFile !== undefined && bodyStdin) {
        throw usageError("Options '--body' and '--body-stdin' are mutually exclusive.");
    }
    if (bodyFile === undefined && !bodyStdin) {
        throw usageError("Either '--body <file.md>' or '--body-stdin' is required.");
    }
    if (signatureFlag !== undefined && noSignature) {
        throw usageError("Options '--signature' and '--no-signature' are mutually exclusive.");
    }

    const uid = parseUid(uidRaw);
    const { account } = resolveAccount(flagAccount);
    const { host, port } = await requireImapHost(account);
    const password = readPassword(account.email, account.name);

    const original = await showImapMessage(host, port, account.email, password, folder, uid);
    const replyMeta = buildReplyMetadata(original, account.email, replyAll);
    const bodyMarkdown = await readBody(bodyFile, bodyStdin);
    const signature = resolveSignature(account, signatureFlag, noSignature);

    const draft = buildDraftMessage({
        account,
        to: replyMeta.to,
        cc: replyMeta.cc,
        bcc: [],
        subject: replyMeta.subject,
        bodyMarkdown,
        signature,
        disableInternalTag: noInternalTag,
        attachments: attach,
        replyToMessageId: replyMeta.inReplyTo || null,
        references: replyMeta.references,
    });

    const result = await appendAndVerifyDraft(host, port, account.email, password, draft);
    const payload: Record<string, unknown> = {
        status: "verified",
        account: account.name,
        folder: result.folder,
        uid: result.uid,
        message_id: result.message_id,
        reply_to_uid: uid,
        to: replyMeta.to,
        subject: replyMeta.subject,
        internal: result.internal,
        internal_tag_applied: result.internal_tag_applied,
    };
    if (replyMeta.cc.length > 0) {
        payload["cc"] = replyMeta.cc;
    }
    if (result.warnings.length > 0) {
        payload["warnings"] = [...result.warnings];
    }

    return out(block(payload), helpBlock([`imap-axi draft show ${result.uid}`, `imap-axi draft delete ${result.uid}`]));
}

async function cmdDraftDelete(args: readonly string[]): Promise<string> {
    let flagAccount: string | undefined;
    let messageId: string | undefined;
    let uidRaw = "";
    let confirm = false;

    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (token === "--account") {
            flagAccount = requireFlagValue(args, i, token);
            i += 1;
        } else if (token === "--message-id") {
            messageId = requireFlagValue(args, i, token);
            i += 1;
        } else if (token === "--confirm") {
            confirm = true;
        } else if (token && !token.startsWith("-") && !uidRaw) {
            uidRaw = token;
        } else {
            throw usageError(`Unknown argument '${token ?? ""}'.`);
        }
    }

    if (uidRaw && messageId) {
        throw usageError("Specify either a draft <uid> or --message-id, not both.");
    }
    if (!uidRaw && !messageId) {
        throw usageError("Usage: imap-axi draft delete (<uid> | --message-id <id>) [--confirm]");
    }

    const target: DeleteTarget = uidRaw ? { uid: parseUid(uidRaw) } : { messageId: messageId ?? "" };
    const { account } = resolveAccount(flagAccount);
    const { host, port } = await requireImapHost(account);
    const password = readPassword(account.email, account.name);

    const acctOpt = flagAccount ? ` --account ${shellQuote(flagAccount)}` : "";
    const targetCmd =
        target.uid !== undefined ? String(target.uid) : `--message-id ${shellQuote(target.messageId ?? "")}`;

    if (!confirm) {
        const preview = await previewDeleteDraft(host, port, account.email, password, target);
        return out(
            block({
                preview: `Delete ${preview.matches.length} draft(s) from '${preview.folder}'`,
                account: account.name,
                folder: preview.folder,
                drafts: preview.matches.map((m) => ({
                    uid: m.uid,
                    date: m.date,
                    to: m.to,
                    subject: m.subject,
                    message_id: m.message_id,
                })),
                result: "NOT executed - add --confirm",
            }),
            helpBlock([`imap-axi draft delete ${targetCmd}${acctOpt} --confirm`]),
        );
    }

    const deleted = await deleteDraftConfirmed(host, port, account.email, password, target);
    return block({
        status: "deleted",
        account: account.name,
        folder: deleted.folder,
        deleted_uids: deleted.deleted_uids,
    });
}

async function cmdDraft(args: readonly string[]): Promise<string> {
    const first = args[0];
    if (!first) {
        throw usageError("Usage: imap-axi draft <list|show|create|reply|delete> [args]", [
            "Run `imap-axi draft --help`",
        ]);
    }

    // Backwards-compatible alias: `imap-axi draft --to ...` routes to `draft create`
    if (first.startsWith("--")) {
        return cmdDraftCreate(args);
    }

    const rest = args.slice(1);
    switch (first) {
        case "create":
            return cmdDraftCreate(rest);
        case "reply":
            return cmdDraftReply(rest);
        case "delete":
            return cmdDraftDelete(rest);
        case "list": {
            let flagAccount: string | undefined;
            let limit = 20;
            for (let i = 0; i < rest.length; i += 1) {
                if (rest[i] === "--account") {
                    flagAccount = requireFlagValue(rest, i, "--account");
                    i += 1;
                } else if (rest[i] === "--limit") {
                    limit = parsePositiveInt(requireFlagValue(rest, i, "--limit"), "--limit", 200);
                    i += 1;
                } else {
                    throw usageError(`Unknown argument '${rest[i] ?? ""}'.`);
                }
            }
            const { account } = resolveAccount(flagAccount);
            const { host, port } = await requireImapHost(account);
            const password = readPassword(account.email, account.name);
            const res = await listDraftMessages(host, port, account.email, password, limit);

            if (res.drafts.length === 0) {
                return block({
                    account: account.name,
                    folder: res.folder,
                    drafts: "0 drafts",
                });
            }

            const firstUid = res.drafts[0]?.uid;
            return out(
                block({
                    account: account.name,
                    folder: res.folder,
                    count: countLine(res.drafts.length, res.total),
                    drafts: res.drafts.map((d) => ({
                        uid: d.uid,
                        date: d.date,
                        to: d.to,
                        subject: d.subject,
                        message_id: d.message_id,
                    })),
                }),
                firstUid !== undefined
                    ? helpBlock([`imap-axi draft show ${firstUid}`, `imap-axi draft delete ${firstUid}`])
                    : undefined,
            );
        }
        case "show": {
            let flagAccount: string | undefined;
            let full = false;
            let uidRaw = "";
            for (let i = 0; i < rest.length; i += 1) {
                const token = rest[i];
                if (token === "--account") {
                    flagAccount = requireFlagValue(rest, i, token);
                    i += 1;
                } else if (token === "--full") {
                    full = true;
                } else if (token && !token.startsWith("-") && !uidRaw) {
                    uidRaw = token;
                } else {
                    throw usageError(`Unknown argument '${token ?? ""}'.`);
                }
            }
            if (!uidRaw) {
                throw usageError("Usage: imap-axi draft show <uid> [--full]");
            }
            const uid = parseUid(uidRaw);
            const { account } = resolveAccount(flagAccount);
            const { host, port } = await requireImapHost(account);
            const password = readPassword(account.email, account.name);
            const detail = await showDraftMessage(host, port, account.email, password, uid);
            return renderMessageDetail(detail, full, flagAccount);
        }
        default:
            throw usageError(`Unknown draft subcommand '${first}'.`, ["Run `imap-axi draft --help`"]);
    }
}

async function cmdPreview(args: readonly string[]): Promise<string> {
    const parsed = parseDraftCreateArgs(args, true);
    const { account } = resolveAccount(parsed.account);
    const bodyMarkdown = await readBody(parsed.bodyFile, parsed.bodyStdin);
    const signature = resolveSignature(account, parsed.signature, parsed.noSignature);

    const draft = buildDraftMessage({
        account,
        to: parsed.to,
        cc: parsed.cc,
        bcc: parsed.bcc,
        subject: parsed.subject,
        bodyMarkdown,
        signature,
        disableInternalTag: parsed.noInternalTag,
        attachments: parsed.attach,
        replyToMessageId: parsed.replyToMessageId ?? null,
    });

    const outputPath = resolve(parsed.output ?? "preview-draft.eml");
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, draft.messageBytes);

    const payload: Record<string, unknown> = {
        output_path: outputPath,
        message_id: draft.messageId,
        subject: draft.subject,
        internal: draft.internal,
        internal_tag_applied: draft.internalTagApplied,
        inline_images: draft.inlineImages.map((img) => ({
            cid: img.cid,
            filename: img.filename,
            size: img.data.length,
        })),
        attachments: [...draft.attachments],
    };
    if (draft.warnings.length > 0) {
        payload["warnings"] = [...draft.warnings];
    }

    return block(payload);
}

export async function main(rawArgv: readonly string[] = process.argv.slice(2)): Promise<number> {
    let wantJson = false;
    const argv: string[] = [];
    for (const token of rawArgv) {
        if (token === "--json") {
            wantJson = true;
        } else {
            argv.push(token);
        }
    }

    const emit = (toon: string): void => {
        const text = toon.endsWith("\n") ? toon : `${toon}\n`;
        process.stdout.write(wantJson ? toJson(text) : text);
    };

    const first = argv[0];
    if (first === "-h" || first === "--help") {
        emit(TOP_HELP);
        return 0;
    }
    if (first === "-v" || first === "-V" || first === "--version") {
        process.stdout.write(`imap-axi ${VERSION}\n`);
        return 0;
    }

    const rest = argv.slice(1);
    if (first && (rest.includes("-h") || rest.includes("--help"))) {
        const helpText = COMMAND_HELP[first];
        if (helpText) {
            emit(helpText);
            return 0;
        }
    }

    try {
        let output: string;
        if (!first) {
            output = await cmdHome();
        } else {
            switch (first) {
                case "context":
                    output = cmdContext(rest);
                    break;
                case "auth":
                    output = await cmdAuth(rest);
                    break;
                case "setup":
                    output = await cmdSetup(rest);
                    break;
                case "folders":
                    output = await cmdFolders(rest);
                    break;
                case "mail":
                    output = await cmdMail(rest);
                    break;
                case "draft":
                    output = await cmdDraft(rest);
                    break;
                case "delete-draft":
                    output = await cmdDraftDelete(rest);
                    break;
                case "preview":
                    output = await cmdPreview(rest);
                    break;
                case "update":
                    output = await updateCommand(rest);
                    break;
                default:
                    throw usageError(`Unknown command '${first}'.`, ["Run `imap-axi --help` for usage"]);
            }
        }
        emit(output);
        return 0;
    } catch (error: unknown) {
        const axi =
            error instanceof AxiError
                ? error
                : axiError(error instanceof Error ? error.message : String(error), "UNKNOWN", [
                      "Re-run with the same arguments; if it persists, report it",
                  ]);
        emit(renderErrorOutput(axi.message, axi.code, axi.suggestions));
        const code = exitCodeForError(axi);
        process.exitCode = code;
        return code;
    }
}
