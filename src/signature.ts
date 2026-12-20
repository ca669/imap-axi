import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { getSignaturesDir } from "./config.js";
import { axiError, usageError } from "./errors.js";

const CID_SRC_RE = /src\s*=\s*["']cid:([^"']+)["']/gi;
const PROFILE_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"] as const;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".csv": "text/csv",
    ".json": "application/json",
    ".zip": "application/zip",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const PHRASE_CLOSING_RE =
    /\b(mit freundlichen grüßen|mit freundlichen gruessen|mit freundlichem gruß|mit freundlichem gruss|freundliche grüße|freundliche gruesse|viele grüße|viele gruesse|beste grüße|beste gruesse|herzliche grüße|herzliche gruesse|liebe grüße|liebe gruesse|schöne grüße|schoene gruesse|sonnige grüße|sonnige gruesse|best regards|kind regards|warm regards|yours sincerely|yours faithfully)\b/gi;

const LINE_CLOSING_RE = /^\s*(mfg|lg|vg|regards|sincerely|cheers)\b[,!.]?\s*$/gim;

export interface InlineImage {
    readonly cid: string;
    readonly filename: string;
    readonly path: string;
    readonly contentType: string;
    readonly data: Buffer;
}

export interface SignatureProfile {
    readonly name: string;
    readonly html: string;
    readonly text: string;
    readonly inlineImages: readonly InlineImage[];
}

export function guessMimeType(filename: string): string {
    const ext = extname(filename).toLowerCase();
    return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function isFile(filePath: string): boolean {
    if (!existsSync(filePath)) {
        return false;
    }
    return statSync(filePath).isFile();
}

function assertSafeProfileName(profileName: string): void {
    if (
        !PROFILE_NAME_RE.test(profileName) ||
        profileName === "." ||
        profileName === ".." ||
        profileName.includes("..")
    ) {
        throw usageError(
            `Invalid signature profile name '${profileName}'. Only letters, digits, '.', '_' and '-' are allowed.`,
        );
    }
}

function assertContainedPath(baseDir: string, candidatePath: string, label: string): void {
    const rel = relative(resolve(baseDir), resolve(candidatePath));
    if (rel.startsWith("..") || isAbsolute(rel)) {
        throw axiError(`Refusing path outside signature directory for ${label}.`, "SECURITY_ERROR");
    }
}

export function extractCids(signatureHtml: string): string[] {
    const seen = new Set<string>();
    const cids: string[] = [];
    for (const match of signatureHtml.matchAll(CID_SRC_RE)) {
        const cleaned = (match[1] ?? "").trim();
        if (cleaned && !seen.has(cleaned)) {
            if (/[\r\n]/.test(cleaned)) {
                throw axiError("Invalid Content-ID containing line breaks in signature.html.", "VALIDATION_ERROR");
            }
            seen.add(cleaned);
            cids.push(cleaned);
        }
    }
    return cids;
}

function findImageForCid(profileDir: string, cid: string): { path: string; filename: string } {
    if (cid.includes("/") || cid.includes("\\") || cid.includes("..")) {
        throw axiError(
            `Invalid Content-ID '${cid}' in signature.html: path separators are forbidden.`,
            "SECURITY_ERROR",
        );
    }

    const exact = join(profileDir, cid);
    assertContainedPath(profileDir, exact, `cid:${cid}`);
    if (isFile(exact)) {
        return { path: exact, filename: cid };
    }

    const matches: { path: string; filename: string }[] = [];
    for (const ext of IMAGE_EXTENSIONS) {
        const filename = `${cid}${ext}`;
        const candidate = join(profileDir, filename);
        assertContainedPath(profileDir, candidate, `cid:${cid}`);
        if (isFile(candidate)) {
            matches.push({ path: candidate, filename });
        }
    }

    if (matches.length === 0) {
        throw axiError(
            `Signature references 'cid:${cid}', but no matching image file was found in ${profileDir}.`,
            "CONFIG_ERROR",
        );
    }

    if (matches.length > 1) {
        const names = matches.map((m) => m.filename).join(", ");
        throw axiError(`Ambiguous image files for 'cid:${cid}' in ${profileDir}: ${names}.`, "CONFIG_ERROR");
    }

    const found = matches[0];
    if (!found) {
        throw axiError(`No image found for 'cid:${cid}' in ${profileDir}.`, "CONFIG_ERROR");
    }
    return found;
}

export function loadSignatureProfile(
    profileName: string,
    signaturesDir: string = getSignaturesDir(),
): SignatureProfile {
    assertSafeProfileName(profileName);

    const profileDir = join(signaturesDir, profileName);
    assertContainedPath(signaturesDir, profileDir, `profile '${profileName}'`);

    if (!existsSync(profileDir) || !statSync(profileDir).isDirectory()) {
        throw axiError(`Signature profile directory not found: ${profileDir}`, "NOT_FOUND");
    }

    const htmlPath = join(profileDir, "signature.html");
    const txtPath = join(profileDir, "signature.txt");

    if (!isFile(htmlPath)) {
        throw axiError(`Missing signature.html in signature profile '${profileName}': ${htmlPath}`, "CONFIG_ERROR");
    }
    if (!isFile(txtPath)) {
        throw axiError(`Missing signature.txt in signature profile '${profileName}': ${txtPath}`, "CONFIG_ERROR");
    }

    const sigHtml = readFileSync(htmlPath, "utf8");
    const sigTxt = readFileSync(txtPath, "utf8");

    const cids = extractCids(sigHtml);
    const inlineImages: InlineImage[] = cids.map((cid) => {
        const { path, filename } = findImageForCid(profileDir, cid);
        return {
            cid,
            filename,
            path,
            contentType: guessMimeType(filename),
            data: readFileSync(path),
        };
    });

    return {
        name: profileName,
        html: sigHtml,
        text: sigTxt,
        inlineImages,
    };
}

export function extractEmailAddress(raw: string): string {
    const trimmed = raw.trim();
    const angleMatch = /<([^>]+)>/.exec(trimmed);
    const candidate = angleMatch?.[1] ? angleMatch[1].trim() : trimmed;
    return candidate.toLowerCase();
}

export function isInternalMail(
    to: readonly string[],
    cc: readonly string[],
    bcc: readonly string[],
    internalDomain: string | null,
): boolean {
    if (!internalDomain) {
        return false;
    }
    const target = internalDomain.trim().toLowerCase().replace(/^@/, "");
    if (!target) {
        return false;
    }

    const addresses = [...to, ...cc, ...bcc].map(extractEmailAddress).filter((a) => a.length > 0);
    if (addresses.length === 0) {
        return false;
    }

    for (const addr of addresses) {
        const atIdx = addr.lastIndexOf("@");
        if (atIdx === -1) {
            return false;
        }
        const domain = addr.slice(atIdx + 1);
        if (domain !== target) {
            return false;
        }
    }

    return true;
}

/**
 * Append ` <tag>` after `displayName` in both HTML and plain-text signature.
 * No-op if `tag` is null/empty or `displayName` is empty.
 */
export function applyInternalSignatureTag(
    signature: SignatureProfile,
    displayName: string,
    tag: string | null,
): SignatureProfile {
    const name = displayName.trim();
    const cleanedTag = tag?.trim() ?? "";
    if (!name || !cleanedTag) {
        return signature;
    }
    const replacement = `${name} ${cleanedTag}`;
    return {
        name: signature.name,
        html: signature.html.replace(name, replacement),
        text: signature.text.replace(name, replacement),
        inlineImages: signature.inlineImages,
    };
}

export function detectClosingWarnings(bodyText: string): string[] {
    const found: string[] = [];
    const seen = new Set<string>();

    for (const match of bodyText.matchAll(PHRASE_CLOSING_RE)) {
        const phrase = match[1];
        if (!phrase) {
            continue;
        }
        const key = phrase.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            found.push(phrase);
        }
    }

    for (const match of bodyText.matchAll(LINE_CLOSING_RE)) {
        const phrase = match[1];
        if (!phrase) {
            continue;
        }
        const key = phrase.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            found.push(phrase);
        }
    }

    if (found.length === 0) {
        return [];
    }

    const joined = found.map((p) => `'${p}'`).join(", ");
    return [`Body already contains a closing phrase (${joined}), but the signature already includes one.`];
}
