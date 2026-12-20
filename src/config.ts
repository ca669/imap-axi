import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { readContext } from "./context.js";
import { axiError } from "./errors.js";

export function getConfigDir(): string {
    const envDir = process.env["IMAP_AXI_CONFIG_DIR"]?.trim();
    if (envDir) {
        return envDir;
    }
    const xdg = process.env["XDG_CONFIG_HOME"]?.trim();
    if (xdg) {
        return join(xdg, "imap-axi");
    }
    return join(homedir(), ".config", "imap-axi");
}

export function getConfigFile(configDir: string = getConfigDir()): string {
    return join(configDir, "config.toml");
}

export function getSignaturesDir(configDir: string = getConfigDir()): string {
    return join(configDir, "signatures");
}

export interface AccountConfig {
    readonly name: string;
    readonly email: string;
    readonly displayName: string;
    readonly imapHost: string;
    readonly imapPort: number;
    readonly signature: string | null;
    readonly internalDomain: string | null;
    readonly internalSignatureTag: string | null;
}

export interface ResolvedAccount {
    readonly account: AccountConfig;
    readonly source: "flag" | "context" | "single";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAccountEntry(accountName: string, raw: unknown, configPath: string): AccountConfig {
    if (!isRecord(raw)) {
        throw axiError(`Invalid account entry for '${accountName}' in ${configPath}.`, "CONFIG_ERROR");
    }

    const email = typeof raw["email"] === "string" ? raw["email"].trim() : "";
    if (!email.includes("@")) {
        throw axiError(`Account '${accountName}' is missing a valid 'email' address.`, "CONFIG_ERROR");
    }

    const displayName = typeof raw["display_name"] === "string" ? raw["display_name"].trim() : "";
    const imapHost = typeof raw["imap_host"] === "string" ? raw["imap_host"].trim() : "";

    const rawPort = raw["imap_port"] ?? 993;
    const imapPort = typeof rawPort === "number" ? rawPort : Number(rawPort);
    if (!Number.isInteger(imapPort) || imapPort <= 0 || imapPort > 65535) {
        throw axiError(`Invalid imap_port '${JSON.stringify(rawPort)}' for account '${accountName}'.`, "CONFIG_ERROR");
    }

    const rawSig = raw["signature"];
    const signature = typeof rawSig === "string" && rawSig.trim().length > 0 ? rawSig.trim() : null;

    const rawDomain = raw["internal_domain"];
    const internalDomain =
        typeof rawDomain === "string" && rawDomain.trim().length > 0 ? rawDomain.trim().toLowerCase() : null;

    const rawTag = raw["internal_signature_tag"];
    const internalSignatureTag = typeof rawTag === "string" && rawTag.trim().length > 0 ? rawTag.trim() : null;

    return {
        name: accountName,
        email,
        displayName,
        imapHost,
        imapPort,
        signature,
        internalDomain,
        internalSignatureTag,
    };
}

function readAccountsMap(configPath: string): Record<string, unknown> {
    if (!existsSync(configPath)) {
        throw axiError(`Configuration file not found: ${configPath}.`, "CONFIG_ERROR", [
            `Create ${configPath} with an [accounts.<name>] section (see README.md)`,
        ]);
    }

    let parsed: unknown;
    try {
        const rawText = readFileSync(configPath, "utf8");
        parsed = parseToml(rawText);
    } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw axiError(`Could not parse ${configPath}: ${reason}`, "CONFIG_ERROR");
    }

    const root = isRecord(parsed) ? parsed : {};
    const accounts = isRecord(root["accounts"]) ? root["accounts"] : {};
    return accounts;
}

export function listAccounts(configDir: string = getConfigDir()): AccountConfig[] {
    const configPath = getConfigFile(configDir);
    if (!existsSync(configPath)) {
        return [];
    }
    const accounts = readAccountsMap(configPath);
    return Object.keys(accounts)
        .sort()
        .map((name) => parseAccountEntry(name, accounts[name], configPath));
}

export function loadAccount(accountName: string, configDir: string = getConfigDir()): AccountConfig {
    const configPath = getConfigFile(configDir);
    const accounts = readAccountsMap(configPath);
    if (!(accountName in accounts)) {
        const available = Object.keys(accounts).sort();
        const hint =
            available.length > 0
                ? `Available accounts: ${available.join(", ")}`
                : `Add an [accounts.${accountName}] section to ${configPath}`;
        throw axiError(`Account '${accountName}' not found in ${configPath}.`, "NOT_FOUND", [hint]);
    }
    return parseAccountEntry(accountName, accounts[accountName], configPath);
}

/**
 * Resolve the active account from:
 * 1. Explicit `--account <name>`
 * 2. Stored context (`imap-axi context set <name>`)
 * 3. Single configured account in `config.toml`
 */
export function resolveAccount(flagAccount?: string, configDir: string = getConfigDir()): ResolvedAccount {
    if (flagAccount?.trim()) {
        return {
            account: loadAccount(flagAccount.trim(), configDir),
            source: "flag",
        };
    }

    const ctx = readContext(configDir);
    if (ctx.account) {
        return {
            account: loadAccount(ctx.account, configDir),
            source: "context",
        };
    }

    const all = listAccounts(configDir);
    if (all.length === 1 && all[0]) {
        return {
            account: all[0],
            source: "single",
        };
    }

    if (all.length === 0) {
        throw axiError(`No accounts configured in ${getConfigFile(configDir)}.`, "CONFIG_ERROR", [
            `Create ${getConfigFile(configDir)} with an [accounts.<name>] section`,
        ]);
    }

    const names = all.map((a) => a.name).join(", ");
    throw axiError(`Multiple accounts configured (${names}) and no default account is set.`, "NO_ACCOUNT", [
        `Run \`imap-axi context set ${all[0]?.name ?? "<account>"}\` or pass \`--account <name>\``,
    ]);
}
