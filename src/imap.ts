import { ImapFlow, type FetchMessageObject, type ListResponse, type SearchObject } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import { axiError, usageError } from "./errors.js";
import { normalizeMessageId, verifyDraftBytes, type BuiltDraft } from "./mime.js";
import { extractEmailAddress } from "./signature.js";

const DRAFT_FALLBACK_NAMES = ["drafts", "entwürfe", "inbox.drafts"] as const;

export interface FolderInfo {
    readonly path: string;
    readonly name: string;
    readonly delimiter: string;
    readonly specialUse: string | null;
    readonly flags: readonly string[];
}

export interface MessageSummary {
    readonly uid: number;
    readonly date: string;
    readonly from: string;
    readonly to: string;
    readonly subject: string;
    readonly message_id: string;
    readonly unread: boolean;
}

export interface MessageAttachmentInfo {
    readonly filename: string;
    readonly content_type: string;
    readonly size: number;
    readonly disposition: string;
    readonly cid: string | null;
}

export interface MessageDetail {
    readonly uid: number;
    readonly folder: string;
    readonly date: string;
    readonly from: string;
    readonly reply_to: string[];
    readonly to: string[];
    readonly cc: string[];
    readonly subject: string;
    readonly message_id: string;
    readonly in_reply_to: string | null;
    readonly references: string[];
    readonly flags: string[];
    readonly text: string;
    readonly attachments: MessageAttachmentInfo[];
}

export interface MailboxOverview {
    readonly inbox_total: number;
    readonly inbox_unread: number;
    readonly drafts_folder: string;
    readonly drafts_total: number;
    readonly folder_count: number;
}

export interface ReplyMetadata {
    readonly to: string[];
    readonly cc: string[];
    readonly subject: string;
    readonly inReplyTo: string;
    readonly references: string[];
}

export function findDraftsFolder(folders: readonly FolderInfo[]): FolderInfo {
    for (const folder of folders) {
        if (
            folder.specialUse?.toLowerCase() === "\\drafts" ||
            folder.flags.some((f) => f.toLowerCase() === "\\drafts")
        ) {
            return folder;
        }
    }

    const byName = new Map<string, FolderInfo>();
    for (const folder of folders) {
        byName.set(folder.path.toLowerCase(), folder);
        byName.set(folder.name.toLowerCase(), folder);
    }

    for (const fallback of DRAFT_FALLBACK_NAMES) {
        const found = byName.get(fallback);
        if (found) {
            return found;
        }
    }

    throw axiError(
        "Could not find a Drafts folder (no \\Drafts SPECIAL-USE flag and no Drafts / Entwürfe / INBOX.Drafts folder found).",
        "NOT_FOUND",
    );
}

export function buildReplyMetadata(original: MessageDetail, selfEmail: string, replyAll: boolean): ReplyMetadata {
    const selfLower = selfEmail.trim().toLowerCase();
    const primaryTargets = original.reply_to.length > 0 ? original.reply_to : original.from ? [original.from] : [];
    const to = primaryTargets.filter((addr) => addr.trim().length > 0);
    if (to.length === 0) {
        throw axiError(`Original message UID ${original.uid} has no Reply-To or From address.`, "VALIDATION_ERROR");
    }

    const cc: string[] = [];
    if (replyAll) {
        const seen = new Set<string>([selfLower, ...to.map(extractEmailAddress)]);
        for (const candidate of [...original.to, ...original.cc]) {
            const addr = extractEmailAddress(candidate);
            if (addr && !seen.has(addr)) {
                seen.add(addr);
                cc.push(candidate);
            }
        }
    }

    const trimmedSubject = original.subject.trim();
    const subject = /^re:/i.test(trimmedSubject) ? trimmedSubject : `Re: ${trimmedSubject}`;
    const inReplyTo = original.message_id ? normalizeMessageId(original.message_id) : "";
    const references = [...original.references];
    if (inReplyTo && !references.includes(inReplyTo)) {
        references.push(inReplyTo);
    }

    return {
        to,
        cc,
        subject,
        inReplyTo,
        references,
    };
}

function mapListResponse(item: ListResponse): FolderInfo {
    return {
        path: item.path,
        name: item.name,
        delimiter: item.delimiter,
        specialUse: item.specialUse ?? null,
        flags: [...item.flags],
    };
}

function formatEnvelopeAddresses(addrs?: { name?: string; address?: string }[]): string {
    if (!addrs || addrs.length === 0) {
        return "";
    }
    return addrs
        .map((entry) => {
            const address = entry.address ?? "";
            const name = entry.name?.trim();
            if (name && address) {
                return `${name} <${address}>`;
            }
            return address || (name ?? "");
        })
        .filter((s) => s.length > 0)
        .join(", ");
}

function extractParsedAddresses(obj?: AddressObject | AddressObject[]): string[] {
    if (!obj) {
        return [];
    }
    const list = Array.isArray(obj) ? obj : [obj];
    const result: string[] = [];
    for (const item of list) {
        for (const entry of item.value) {
            const address = entry.address?.trim();
            if (!address) {
                continue;
            }
            const name = entry.name.trim();
            result.push(name ? `${name} <${address}>` : address);
        }
    }
    return result;
}

function formatDateIso(date?: Date): string {
    if (!date || Number.isNaN(date.getTime())) {
        return "";
    }
    return date.toISOString().slice(0, 16).replace("T", " ");
}

function mapFetchSummary(msg: FetchMessageObject): MessageSummary {
    const env = msg.envelope;
    const flags = msg.flags ? [...msg.flags].map((f) => f.toLowerCase()) : [];
    return {
        uid: msg.uid,
        date: formatDateIso(env?.date),
        from: formatEnvelopeAddresses(env?.from),
        to: formatEnvelopeAddresses(env?.to),
        subject: env?.subject ?? "(no subject)",
        message_id: env?.messageId ?? "",
        unread: !flags.includes("\\seen"),
    };
}

function createClient(host: string, port: number, email: string, password: string): ImapFlow {
    return new ImapFlow({
        host,
        port,
        secure: port === 993,
        tls: { rejectUnauthorized: true },
        auth: {
            user: email,
            pass: password,
        },
        logger: false,
    });
}

async function withImapClient<T>(
    host: string,
    port: number,
    email: string,
    password: string,
    fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
    const client = createClient(host, port, email, password);
    try {
        await client.connect();
        if (!client.secureConnection) {
            throw axiError(
                `Refusing unencrypted IMAP connection to ${host}:${port}. Use port 993 (TLS) or a server supporting STARTTLS.`,
                "TLS_ERROR",
            );
        }
    } catch (error: unknown) {
        try {
            await client.logout();
        } catch {
            // Ignore cleanup error.
        }
        if (error instanceof Error && error.name === "AxiError") {
            throw error;
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw axiError(`IMAP login/connection failed for ${email} on ${host}:${port}: ${reason}`, "IMAP_ERROR");
    }

    try {
        return await fn(client);
    } finally {
        try {
            await client.logout();
        } catch {
            // Ignore logout errors on cleanup.
        }
    }
}

async function searchUidsByMessageId(client: ImapFlow, messageId: string): Promise<number[]> {
    const candidates = [messageId];
    const stripped = messageId.replace(/^<|>$/g, "");
    if (stripped !== messageId) {
        candidates.push(stripped);
    }

    for (const candidate of candidates) {
        const found = await client.search({ header: { "message-id": candidate } }, { uid: true });
        if (Array.isArray(found) && found.length > 0) {
            return found;
        }
    }

    return [];
}

async function fetchSummariesByUids(client: ImapFlow, uids: readonly number[]): Promise<MessageSummary[]> {
    if (uids.length === 0) {
        return [];
    }
    const seq = uids.join(",");
    const summaries: MessageSummary[] = [];
    for await (const msg of client.fetch(seq, { uid: true, flags: true, envelope: true }, { uid: true })) {
        summaries.push(mapFetchSummary(msg));
    }
    summaries.sort((a, b) => b.uid - a.uid);
    return summaries;
}

export async function listImapFolders(
    host: string,
    port: number,
    email: string,
    password: string,
): Promise<{ folders: FolderInfo[]; draftsFolder: FolderInfo }> {
    return withImapClient(host, port, email, password, async (client) => {
        const rawList = await client.list();
        const folders = rawList.map(mapListResponse);
        const draftsFolder = findDraftsFolder(folders);
        return { folders, draftsFolder };
    });
}

export async function getMailboxOverview(
    host: string,
    port: number,
    email: string,
    password: string,
): Promise<MailboxOverview> {
    return withImapClient(host, port, email, password, async (client) => {
        const rawList = await client.list();
        const folders = rawList.map(mapListResponse);
        const draftsFolder = findDraftsFolder(folders);

        const inboxStatus = await client.status("INBOX", { messages: true, unseen: true });
        const draftsStatus = await client.status(draftsFolder.path, { messages: true });

        return {
            inbox_total: inboxStatus.messages ?? 0,
            inbox_unread: inboxStatus.unseen ?? 0,
            drafts_folder: draftsFolder.path,
            drafts_total: draftsStatus.messages ?? 0,
            folder_count: folders.length,
        };
    });
}

export interface SearchMailOptions {
    readonly folder: string;
    readonly from?: string;
    readonly to?: string;
    readonly subject?: string;
    readonly text?: string;
    readonly since?: Date;
    readonly before?: Date;
    readonly unreadOnly?: boolean;
    readonly limit: number;
}

export async function searchImapMessages(
    host: string,
    port: number,
    email: string,
    password: string,
    options: SearchMailOptions,
): Promise<{ folder: string; totalMatched: number; unreadTotal: number; messages: MessageSummary[] }> {
    return withImapClient(host, port, email, password, async (client) => {
        const lock = await client.getMailboxLock(options.folder, { readOnly: true });
        try {
            const status = await client.status(options.folder, { unseen: true });
            const query: SearchObject = {};
            if (options.from) {
                query.from = options.from;
            }
            if (options.to) {
                query.to = options.to;
            }
            if (options.subject) {
                query.subject = options.subject;
            }
            if (options.text) {
                query.body = options.text;
            }
            if (options.since) {
                query.since = options.since;
            }
            if (options.before) {
                query.before = options.before;
            }
            if (options.unreadOnly) {
                query.seen = false;
            }

            const hasFilter = Object.keys(query).length > 0;
            const matched = await client.search(hasFilter ? query : { all: true }, { uid: true });
            const allUids = Array.isArray(matched) ? matched : [];
            const sortedNewest = [...allUids].sort((a, b) => b - a);
            const slice = sortedNewest.slice(0, options.limit);
            const messages = await fetchSummariesByUids(client, slice);

            return {
                folder: options.folder,
                totalMatched: allUids.length,
                unreadTotal: status.unseen ?? 0,
                messages,
            };
        } finally {
            lock.release();
        }
    });
}

export async function listDraftMessages(
    host: string,
    port: number,
    email: string,
    password: string,
    limit: number,
): Promise<{ folder: string; total: number; drafts: MessageSummary[] }> {
    return withImapClient(host, port, email, password, async (client) => {
        const rawList = await client.list();
        const folders = rawList.map(mapListResponse);
        const draftsFolder = findDraftsFolder(folders);

        const lock = await client.getMailboxLock(draftsFolder.path, { readOnly: true });
        try {
            const matched = await client.search({ all: true }, { uid: true });
            const allUids = Array.isArray(matched) ? matched : [];
            const sortedNewest = [...allUids].sort((a, b) => b - a);
            const slice = sortedNewest.slice(0, limit);
            const drafts = await fetchSummariesByUids(client, slice);

            return {
                folder: draftsFolder.path,
                total: allUids.length,
                drafts,
            };
        } finally {
            lock.release();
        }
    });
}

export async function showImapMessage(
    host: string,
    port: number,
    email: string,
    password: string,
    folder: string,
    uid: number,
): Promise<MessageDetail> {
    return withImapClient(host, port, email, password, async (client) => {
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
            const fetched = await client.fetchOne(String(uid), { uid: true, flags: true, source: true }, { uid: true });
            if (!fetched || !fetched.source) {
                throw axiError(`Message UID ${uid} not found in folder '${folder}'.`, "NOT_FOUND");
            }

            const parsed = await simpleParser(fetched.source);
            const flags = fetched.flags ? [...fetched.flags] : [];
            const refsRaw = parsed.references;
            const references = Array.isArray(refsRaw) ? refsRaw : typeof refsRaw === "string" ? [refsRaw] : [];

            const attachments: MessageAttachmentInfo[] = parsed.attachments.map((att) => ({
                filename: att.filename ?? "(unnamed)",
                content_type: att.contentType,
                size: att.content.length,
                disposition: att.contentDisposition ?? "attachment",
                cid: att.cid ? att.cid.replace(/^<|>$/g, "") : null,
            }));

            const textBody =
                typeof parsed.text === "string" && parsed.text.trim().length > 0
                    ? parsed.text.trim()
                    : typeof parsed.html === "string"
                      ? parsed.html
                            .replace(/<[^>]+>/g, " ")
                            .replace(/\s+/g, " ")
                            .trim()
                      : "";

            return {
                uid,
                folder,
                date: formatDateIso(parsed.date),
                from: extractParsedAddresses(parsed.from)[0] ?? "",
                reply_to: extractParsedAddresses(parsed.replyTo),
                to: extractParsedAddresses(parsed.to),
                cc: extractParsedAddresses(parsed.cc),
                subject: parsed.subject ?? "(no subject)",
                message_id: parsed.messageId ?? "",
                in_reply_to: typeof parsed.inReplyTo === "string" ? parsed.inReplyTo : null,
                references,
                flags,
                text: textBody,
                attachments,
            };
        } finally {
            lock.release();
        }
    });
}

export async function showDraftMessage(
    host: string,
    port: number,
    email: string,
    password: string,
    uid: number,
): Promise<MessageDetail> {
    const { draftsFolder } = await listImapFolders(host, port, email, password);
    return showImapMessage(host, port, email, password, draftsFolder.path, uid);
}

export async function appendAndVerifyDraft(
    host: string,
    port: number,
    email: string,
    password: string,
    draft: BuiltDraft,
): Promise<{
    folder: string;
    uid: number;
    message_id: string;
    internal: boolean;
    internal_tag_applied: boolean;
    warnings: readonly string[];
}> {
    return withImapClient(host, port, email, password, async (client) => {
        const rawList = await client.list();
        const folders = rawList.map(mapListResponse);
        const draftsFolder = findDraftsFolder(folders);

        await client.append(draftsFolder.path, draft.messageBytes, ["\\Draft", "\\Seen"], new Date());

        const lock = await client.getMailboxLock(draftsFolder.path, { readOnly: true });
        try {
            const uids = await searchUidsByMessageId(client, draft.messageId);
            const uid = uids[uids.length - 1];
            if (uid === undefined) {
                throw axiError(
                    `Verification failed: appended draft with Message-ID ${draft.messageId} was not found in '${draftsFolder.path}'.`,
                    "VERIFICATION_ERROR",
                );
            }

            const fetched = await client.fetchOne(String(uid), { source: true }, { uid: true });
            if (!fetched || !fetched.source) {
                throw axiError(
                    `Verification failed: could not download RFC822 source for UID ${uid}.`,
                    "VERIFICATION_ERROR",
                );
            }

            await verifyDraftBytes(fetched.source, draft.subject, draft.inlineImages);

            return {
                folder: draftsFolder.path,
                uid,
                message_id: draft.messageId,
                internal: draft.internal,
                internal_tag_applied: draft.internalTagApplied,
                warnings: draft.warnings,
            };
        } finally {
            lock.release();
        }
    });
}

export interface DeleteTarget {
    readonly uid?: number;
    readonly messageId?: string;
}

export interface DeleteDraftPreview {
    readonly folder: string;
    readonly matches: readonly MessageSummary[];
}

async function resolveDraftsToDelete(
    client: ImapFlow,
    draftsFolder: FolderInfo,
    target: DeleteTarget,
): Promise<{ uids: number[]; summaries: MessageSummary[] }> {
    let uids: number[];
    if (target.uid !== undefined) {
        uids = [target.uid];
    } else if (target.messageId) {
        const normalized = normalizeMessageId(target.messageId);
        uids = await searchUidsByMessageId(client, normalized);
        if (uids.length === 0) {
            throw axiError(`No draft with Message-ID ${normalized} found in '${draftsFolder.path}'.`, "NOT_FOUND");
        }
    } else {
        throw usageError("Specify either a draft <uid> or --message-id <id>.");
    }

    const summaries: MessageSummary[] = [];
    for (const uid of uids) {
        const meta = await client.fetchOne(String(uid), { uid: true, flags: true, envelope: true }, { uid: true });
        if (!meta) {
            throw axiError(`Draft UID ${uid} not found in '${draftsFolder.path}'.`, "NOT_FOUND");
        }
        const flags = meta.flags ? [...meta.flags].map((f) => f.toLowerCase()) : [];
        if (!flags.includes("\\draft")) {
            throw axiError(
                `Refusing to delete UID ${uid} in '${draftsFolder.path}': message does not have the \\Draft flag.`,
                "SAFETY_ERROR",
            );
        }
        summaries.push(mapFetchSummary(meta));
    }

    return { uids, summaries };
}

export async function previewDeleteDraft(
    host: string,
    port: number,
    email: string,
    password: string,
    target: DeleteTarget,
): Promise<DeleteDraftPreview> {
    return withImapClient(host, port, email, password, async (client) => {
        const rawList = await client.list();
        const folders = rawList.map(mapListResponse);
        const draftsFolder = findDraftsFolder(folders);

        const lock = await client.getMailboxLock(draftsFolder.path, { readOnly: true });
        try {
            const { summaries } = await resolveDraftsToDelete(client, draftsFolder, target);
            return { folder: draftsFolder.path, matches: summaries };
        } finally {
            lock.release();
        }
    });
}

export async function deleteDraftConfirmed(
    host: string,
    port: number,
    email: string,
    password: string,
    target: DeleteTarget,
): Promise<{ folder: string; deleted_uids: number[]; matches: readonly MessageSummary[] }> {
    return withImapClient(host, port, email, password, async (client) => {
        const rawList = await client.list();
        const folders = rawList.map(mapListResponse);
        const draftsFolder = findDraftsFolder(folders);

        const lock = await client.getMailboxLock(draftsFolder.path, { readOnly: false });
        try {
            const { uids, summaries } = await resolveDraftsToDelete(client, draftsFolder, target);
            for (const uid of uids) {
                await client.messageDelete(String(uid), { uid: true });
            }
            return {
                folder: draftsFolder.path,
                deleted_uids: uids,
                matches: summaries,
            };
        } finally {
            lock.release();
        }
    });
}
