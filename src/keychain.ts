import { execFileSync } from "node:child_process";
import { Entry } from "@napi-rs/keyring";
import { axiError } from "./errors.js";

export const KEYCHAIN_SERVICE = "imap-axi";

export function authSetupHint(accountName: string, email: string): string {
    if (process.platform === "darwin") {
        return (
            `Run \`imap-axi auth set ${accountName}\` in your terminal ` +
            `(or \`security add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${email} -w\`)`
        );
    }
    return `Run \`imap-axi auth set ${accountName}\` in your terminal to store the password in your OS keyring`;
}

function readMacOsSecurityFallback(email: string): string | null {
    if (process.platform !== "darwin") {
        return null;
    }
    try {
        const stdout = execFileSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", email, "-w"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        });
        const pw = stdout.replace(/\r?\n$/, "");
        return pw.length > 0 ? pw : null;
    } catch {
        return null;
    }
}

export function readPassword(email: string, accountName = "<account>"): string {
    try {
        const entry = new Entry(KEYCHAIN_SERVICE, email);
        const found = entry.getPassword();
        if (found && found.length > 0) {
            return found;
        }
    } catch {
        // Fall through to macOS security fallback or error.
    }

    const macFallback = readMacOsSecurityFallback(email);
    if (macFallback) {
        return macFallback;
    }

    throw axiError(
        `No password found in OS keyring for service '${KEYCHAIN_SERVICE}' and account '${email}'.`,
        "AUTH_REQUIRED",
        [authSetupHint(accountName, email)],
    );
}

export function hasPassword(email: string): boolean {
    try {
        readPassword(email);
        return true;
    } catch {
        return false;
    }
}

export function storePassword(email: string, password: string): void {
    if (!password) {
        throw axiError("Password must not be empty.", "VALIDATION_ERROR");
    }
    try {
        const entry = new Entry(KEYCHAIN_SERVICE, email);
        entry.setPassword(password);
    } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw axiError(`Failed to store password in OS keyring: ${reason}`, "KEYRING_ERROR");
    }
}

export function deletePassword(email: string): boolean {
    try {
        const entry = new Entry(KEYCHAIN_SERVICE, email);
        return entry.deletePassword();
    } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw axiError(`Failed to delete password from OS keyring: ${reason}`, "KEYRING_ERROR");
    }
}
