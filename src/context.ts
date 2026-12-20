import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "./config.js";
import { axiError } from "./errors.js";

export interface ContextData {
    readonly account?: string;
}

export function getContextFile(configDir: string = getConfigDir()): string {
    return join(configDir, "context.json");
}

export function readContext(configDir: string = getConfigDir()): ContextData {
    const filePath = getContextFile(configDir);
    if (!existsSync(filePath)) {
        return {};
    }

    let raw: string;
    try {
        raw = readFileSync(filePath, "utf8");
    } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw axiError(`Could not read context file ${filePath}: ${reason}`, "CONFIG_ERROR", [
            "Run `imap-axi context clear` to reset the stored context",
        ]);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw axiError(`Context file ${filePath} is not valid JSON.`, "CONFIG_ERROR", [
            "Run `imap-axi context clear` to remove the damaged file",
        ]);
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw axiError(`Context file ${filePath} must be a JSON object.`, "CONFIG_ERROR", [
            "Run `imap-axi context clear` to remove the damaged file",
        ]);
    }

    const record = parsed as Record<string, unknown>;
    const account = record["account"];
    if (account !== undefined && (typeof account !== "string" || account.trim().length === 0)) {
        throw axiError(`Context file ${filePath} contains an invalid 'account' value.`, "CONFIG_ERROR", [
            "Run `imap-axi context clear` to reset the stored context",
        ]);
    }

    if (account !== undefined) {
        return { account: account.trim() };
    }
    return {};
}

export function writeContext(data: ContextData, configDir: string = getConfigDir()): string {
    const filePath = getContextFile(configDir);
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
    return filePath;
}

export function clearContext(configDir: string = getConfigDir()): boolean {
    const filePath = getContextFile(configDir);
    if (!existsSync(filePath)) {
        return false;
    }
    unlinkSync(filePath);
    return true;
}
