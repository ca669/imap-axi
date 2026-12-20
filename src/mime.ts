import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { simpleParser } from "mailparser";
import type { AccountConfig } from "./config.js";
import { axiError, usageError } from "./errors.js";
import { markdownToHtml } from "./markdown.js";
import {
    applyInternalSignatureTag,
    detectClosingWarnings,
    guessMimeType,
    isInternalMail,
    type InlineImage,
    type SignatureProfile,
} from "./signature.js";

const CRLF = "\r\n";

export interface BuiltDraft {
    readonly messageBytes: Buffer;
    readonly messageId: string;
    readonly subject: string;
    readonly internal: boolean;
    readonly internalTagApplied: boolean;
    readonly inlineImages: readonly InlineImage[];
    readonly attachments: readonly string[];
    readonly warnings: readonly string[];
}

export interface VerificationResult {
    readonly subject: string;
    readonly hasPlain: boolean;
    readonly hasHtml: boolean;
    readonly inlineImages: readonly {
        readonly cid: string;
        readonly filename: string;
        readonly size: number;
    }[];
}

function assertNoCrLf(value: string, label: string): void {
    if (/[\r\n]/.test(value)) {
        throw usageError(`Invalid ${label}: line breaks (CR/LF) are not allowed in email headers.`);
    }
}

function isAsciiPrintable(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code > 0x7e) {
            return false;
        }
    }
    return true;
}

/** Encode a header value as RFC 2047 UTF-8 Base64 encoded-words if non-ASCII. */
export function encodeRfc2047(value: string): string {
    assertNoCrLf(value, "header value");
    if (isAsciiPrintable(value)) {
        return value;
    }

    const maxBytesPerWord = 42;
    const words: string[] = [];
    let chunk = "";
    let chunkBytes = 0;

    for (const ch of value) {
        const chBytes = Buffer.byteLength(ch, "utf8");
        if (chunkBytes + chBytes > maxBytesPerWord && chunk.length > 0) {
            words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
            chunk = ch;
            chunkBytes = chBytes;
        } else {
            chunk += ch;
            chunkBytes += chBytes;
        }
    }

    if (chunk.length > 0) {
        words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
    }

    return words.join(`${CRLF} `);
}

function wrapBase64(data: Buffer): string {
    const b64 = data.toString("base64");
    const lines: string[] = [];
    for (let i = 0; i < b64.length; i += 76) {
        lines.push(b64.slice(i, i + 76));
    }
    return lines.join(CRLF);
}

function makeBoundary(prefix: string): string {
    return `----=_${prefix}_${randomBytes(12).toString("hex")}`;
}

function makeMessageId(email: string): string {
    const domain = email.slice(email.lastIndexOf("@") + 1).trim();
    const stamp = Date.now().toString(36);
    const rand = randomBytes(8).toString("hex");
    return `<${stamp}.${rand}@${domain}>`;
}

export function normalizeMessageId(messageId: string): string {
    assertNoCrLf(messageId, "Message-ID");
    const cleaned = messageId.trim();
    if (!cleaned) {
        throw usageError("Message-ID must not be empty.");
    }
    const withLeft = cleaned.startsWith("<") ? cleaned : `<${cleaned}`;
    return withLeft.endsWith(">") ? withLeft : `${withLeft}>`;
}

function formatFromHeader(displayName: string, email: string): string {
    assertNoCrLf(email, "From email");
    if (!displayName) {
        return email;
    }
    assertNoCrLf(displayName, "From display name");
    const encoded = encodeRfc2047(displayName);
    if (encoded === displayName && /[",;<>@\\]/.test(displayName)) {
        const escaped = displayName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        return `"${escaped}" <${email}>`;
    }
    return `${encoded} <${email}>`;
}

function formatRfc2822Date(date: Date): string {
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const pad = (n: number): string => String(n).padStart(2, "0");

    const tzOffsetMin = -date.getTimezoneOffset();
    const sign = tzOffsetMin >= 0 ? "+" : "-";
    const absMin = Math.abs(tzOffsetMin);
    const tzHours = pad(Math.floor(absMin / 60));
    const tzMins = pad(absMin % 60);

    const dayName = days[date.getDay()] ?? "Mon";
    const monthName = months[date.getMonth()] ?? "Jan";

    return `${dayName}, ${pad(date.getDate())} ${monthName} ${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${sign}${tzHours}${tzMins}`;
}

function buildHtmlDocument(bodyHtml: string, signatureHtml: string | null): string {
    const parts = [
        '<div style="font-family: Arial, Helvetica, sans-serif; font-size: 11pt; color: #000000;">',
        bodyHtml,
        "</div>",
    ];
    if (signatureHtml) {
        parts.push(signatureHtml);
    }
    return [
        "<!DOCTYPE html>",
        '<html><head><meta charset="utf-8" /></head>',
        "<body>",
        parts.join("\n"),
        "</body></html>",
        "",
    ].join("\n");
}

function buildPlainText(bodyText: string, signatureText: string | null): string {
    const cleaned = bodyText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
    if (!signatureText) {
        return `${cleaned}\n`;
    }
    return `${cleaned}\n\n${signatureText}`;
}

function buildTextPart(subtype: "plain" | "html", content: string): string {
    return [
        `Content-Type: text/${subtype}; charset="utf-8"`,
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(Buffer.from(content, "utf8")),
    ].join(CRLF);
}

function buildInlineImagePart(img: InlineImage): string {
    assertNoCrLf(img.cid, "inline image cid");
    assertNoCrLf(img.filename, "inline image filename");
    const safeName = img.filename.replace(/"/g, '\\"');
    return [
        `Content-Type: ${img.contentType}; name="${safeName}"`,
        "Content-Transfer-Encoding: base64",
        `Content-ID: <${img.cid}>`,
        `Content-Disposition: inline; filename="${safeName}"`,
        "",
        wrapBase64(img.data),
    ].join(CRLF);
}

function buildAttachmentPart(filePath: string): string {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        throw axiError(`Attachment file not found: ${filePath}`, "NOT_FOUND");
    }
    const filename = basename(filePath);
    assertNoCrLf(filename, "attachment filename");
    const safeName = filename.replace(/"/g, '\\"');
    const contentType = guessMimeType(filename);
    const data = readFileSync(filePath);
    return [
        `Content-Type: ${contentType}; name="${safeName}"`,
        "Content-Transfer-Encoding: base64",
        `Content-Disposition: attachment; filename="${safeName}"`,
        "",
        wrapBase64(data),
    ].join(CRLF);
}

function buildMultipart(
    subtype: "alternative" | "related" | "mixed",
    parts: readonly string[],
): { contentTypeHeader: string; body: string } {
    const boundary = makeBoundary(subtype);
    const segments = parts.map((part) => `--${boundary}${CRLF}${part}`).join(CRLF);
    return {
        contentTypeHeader: `Content-Type: multipart/${subtype}; boundary="${boundary}"`,
        body: `${segments}${CRLF}--${boundary}--${CRLF}`,
    };
}

export interface BuildDraftOptions {
    readonly account: AccountConfig;
    readonly to: readonly string[];
    readonly cc: readonly string[];
    readonly bcc: readonly string[];
    readonly subject: string;
    readonly bodyMarkdown: string;
    readonly signature?: SignatureProfile | null;
    readonly disableInternalTag?: boolean;
    readonly attachments?: readonly string[];
    readonly replyToMessageId?: string | null;
    readonly references?: readonly string[];
}

export function buildDraftMessage(options: BuildDraftOptions): BuiltDraft {
    const { account, to, cc, bcc, subject, bodyMarkdown } = options;
    if (to.length === 0) {
        throw usageError("At least one --to recipient is required.");
    }

    for (const addr of to) {
        assertNoCrLf(addr, "To address");
    }
    for (const addr of cc) {
        assertNoCrLf(addr, "Cc address");
    }
    for (const addr of bcc) {
        assertNoCrLf(addr, "Bcc address");
    }
    assertNoCrLf(subject, "Subject");

    const attachmentPaths = [...(options.attachments ?? [])];
    for (const filePath of attachmentPaths) {
        if (!existsSync(filePath) || !statSync(filePath).isFile()) {
            throw axiError(`Attachment file not found: ${filePath}`, "NOT_FOUND");
        }
    }

    const internal = isInternalMail(to, cc, bcc, account.internalDomain);
    const warnings: string[] = [];

    let effectiveSignature = options.signature ?? null;
    let internalTagApplied = false;
    if (effectiveSignature !== null) {
        warnings.push(...detectClosingWarnings(bodyMarkdown));
        if (internal && !options.disableInternalTag && account.internalSignatureTag) {
            effectiveSignature = applyInternalSignatureTag(
                effectiveSignature,
                account.displayName,
                account.internalSignatureTag,
            );
            internalTagApplied = true;
        }
    }

    const plainText = buildPlainText(bodyMarkdown, effectiveSignature ? effectiveSignature.text : null);
    const htmlDoc = buildHtmlDocument(
        markdownToHtml(bodyMarkdown),
        effectiveSignature ? effectiveSignature.html : null,
    );

    const alt = buildMultipart("alternative", [buildTextPart("plain", plainText), buildTextPart("html", htmlDoc)]);

    const inlineImages = effectiveSignature ? effectiveSignature.inlineImages : [];
    let contentNode = alt;

    if (inlineImages.length > 0) {
        const altPart = `${alt.contentTypeHeader}${CRLF}${CRLF}${alt.body}`;
        const imgParts = inlineImages.map((img) => buildInlineImagePart(img));
        contentNode = buildMultipart("related", [altPart, ...imgParts]);
    }

    let rootNode = contentNode;
    if (attachmentPaths.length > 0) {
        const innerPart = `${contentNode.contentTypeHeader}${CRLF}${CRLF}${contentNode.body}`;
        const attParts = attachmentPaths.map((p) => buildAttachmentPart(p));
        rootNode = buildMultipart("mixed", [innerPart, ...attParts]);
    }

    const messageId = makeMessageId(account.email);
    const headers: string[] = [`From: ${formatFromHeader(account.displayName, account.email)}`, `To: ${to.join(", ")}`];
    if (cc.length > 0) {
        headers.push(`Cc: ${cc.join(", ")}`);
    }
    if (bcc.length > 0) {
        headers.push(`Bcc: ${bcc.join(", ")}`);
    }
    headers.push(
        `Subject: ${encodeRfc2047(subject)}`,
        `Date: ${formatRfc2822Date(new Date())}`,
        `Message-ID: ${messageId}`,
        "MIME-Version: 1.0",
    );

    const refList: string[] = [];
    const seenRefs = new Set<string>();
    for (const ref of options.references ?? []) {
        const norm = normalizeMessageId(ref);
        if (!seenRefs.has(norm)) {
            seenRefs.add(norm);
            refList.push(norm);
        }
    }

    if (options.replyToMessageId) {
        const normalizedReply = normalizeMessageId(options.replyToMessageId);
        headers.push(`In-Reply-To: ${normalizedReply}`);
        if (!seenRefs.has(normalizedReply)) {
            refList.push(normalizedReply);
        }
    }

    if (refList.length > 0) {
        headers.push(`References: ${refList.join(" ")}`);
    }

    headers.push(rootNode.contentTypeHeader);

    const rawMessage = `${headers.join(CRLF)}${CRLF}${CRLF}${rootNode.body}`;

    return {
        messageBytes: Buffer.from(rawMessage, "utf8"),
        messageId,
        subject,
        internal,
        internalTagApplied,
        inlineImages,
        attachments: attachmentPaths.map((p) => basename(p)),
        warnings,
    };
}

export async function verifyDraftBytes(
    rawBytes: Buffer,
    expectedSubject: string,
    expectedInlineImages: readonly InlineImage[],
): Promise<VerificationResult> {
    const parsed = await simpleParser(rawBytes);

    const decodedSubject = parsed.subject ?? "";
    if (decodedSubject !== expectedSubject) {
        throw axiError(
            `Verification failed: subject mismatch after download (expected ${JSON.stringify(expectedSubject)}, got ${JSON.stringify(decodedSubject)}).`,
            "VERIFICATION_ERROR",
        );
    }

    const hasPlain = typeof parsed.text === "string" && parsed.text.trim().length > 0;
    const hasHtml = typeof parsed.html === "string" && parsed.html.trim().length > 0;

    if (!hasPlain) {
        throw axiError("Verification failed: text/plain part is missing or empty.", "VERIFICATION_ERROR");
    }
    if (!hasHtml) {
        throw axiError("Verification failed: text/html part is missing or empty.", "VERIFICATION_ERROR");
    }

    const foundInline = new Map<string, Buffer>();
    for (const att of parsed.attachments) {
        const isImage = att.contentType.toLowerCase().startsWith("image/");
        const isInline = att.contentDisposition?.toLowerCase() === "inline" || Boolean(att.cid);
        if (!isImage || !isInline) {
            continue;
        }
        const rawCid = att.cid ?? "";
        const cid = rawCid.trim().replace(/^<|>$/g, "");
        if (!cid) {
            throw axiError("Verification failed: inline image is missing Content-ID header.", "VERIFICATION_ERROR");
        }
        if (foundInline.has(cid)) {
            throw axiError(`Verification failed: duplicate inline image Content-ID '${cid}'.`, "VERIFICATION_ERROR");
        }
        foundInline.set(cid, att.content);
    }

    const expectedByCid = new Map<string, InlineImage>();
    for (const img of expectedInlineImages) {
        expectedByCid.set(img.cid, img);
    }

    const missing = [...expectedByCid.keys()].filter((cid) => !foundInline.has(cid)).sort();
    const extra = [...foundInline.keys()].filter((cid) => !expectedByCid.has(cid)).sort();
    if (missing.length > 0 || extra.length > 0) {
        throw axiError(
            `Verification failed: inline image Content-ID mismatch (missing=${JSON.stringify(missing)}, extra=${JSON.stringify(extra)}).`,
            "VERIFICATION_ERROR",
        );
    }

    const verifiedImages: { cid: string; filename: string; size: number }[] = [];
    for (const [cid, expectedImg] of expectedByCid.entries()) {
        const actualData = foundInline.get(cid);
        if (!actualData) {
            throw axiError(`Verification failed: inline image '${cid}' not found.`, "VERIFICATION_ERROR");
        }
        if (actualData.length !== expectedImg.data.length) {
            throw axiError(
                `Verification failed: inline image '${cid}' size mismatch (expected ${expectedImg.data.length} bytes, got ${actualData.length} bytes).`,
                "VERIFICATION_ERROR",
            );
        }
        if (!actualData.equals(expectedImg.data)) {
            throw axiError(
                `Verification failed: inline image '${cid}' byte content differs from source file.`,
                "VERIFICATION_ERROR",
            );
        }
        verifiedImages.push({
            cid,
            filename: expectedImg.filename,
            size: actualData.length,
        });
    }

    return {
        subject: decodedSubject,
        hasPlain,
        hasHtml,
        inlineImages: verifiedImages,
    };
}
