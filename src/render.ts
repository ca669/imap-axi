import { decode, encode } from "@toon-format/toon";

export type Json = Record<string, unknown>;

export const MAX_BODY_CHARS = 1000;

/** Encode one structured block as TOON. */
export function block(value: Json): string {
    return encode(value);
}

/** Next-step suggestions, one per line. */
export function helpBlock(lines: readonly string[]): string {
    if (lines.length === 0) {
        return "";
    }
    return `help[${lines.length}]:\n${lines.map((line) => `  - ${listItem(line)}`).join("\n")}`;
}

function listItem(line: string): string {
    try {
        const decoded = decode(`x[1]:\n  - ${line}`, { strict: true });
        if (
            decoded !== null &&
            typeof decoded === "object" &&
            "x" in decoded &&
            Array.isArray((decoded as Record<string, unknown>)["x"]) &&
            (decoded as Record<string, unknown[]>)["x"]?.[0] === line
        ) {
            return line;
        }
    } catch {
        // Falls through to quoting.
    }
    const escaped = line
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
    return `"${escaped}"`;
}

/** Join blocks into one stdout payload, skipping empty ones. */
export function out(...blocks: (string | undefined)[]): string {
    return blocks.filter((b): b is string => Boolean(b)).join("\n");
}

/** `--json` payload: decodes TOON output to structured JSON. */
export function toJson(toon: string): string {
    let value: unknown;
    try {
        value = decode(toon, { strict: true });
    } catch {
        value = { text: toon.trimEnd() };
    }
    return `${JSON.stringify(value, null, 2)}\n`;
}

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;

/** POSIX single-quoting so suggested commands paste back into a shell unchanged. */
export function shellQuote(value: string): string {
    if (SHELL_SAFE.test(value)) {
        return value;
    }
    return `'${value.replace(/'/g, "'\\''")}'`;
}

export function renderErrorOutput(message: string, code: string, suggestions: readonly string[]): string {
    return out(block({ error: message, code }), helpBlock(suggestions));
}

export function countLine(shown: number, total: number): number | string {
    if (total === shown) {
        return shown;
    }
    return `${shown} of ${total} total`;
}

export function truncateText(text: string, limit: number = MAX_BODY_CHARS): { text: string; truncated: boolean } {
    if (text.length <= limit) {
        return { text, truncated: false };
    }
    return {
        text: `${text.slice(0, limit).trimEnd()}... (truncated, ${text.length} chars total)`,
        truncated: true,
    };
}
