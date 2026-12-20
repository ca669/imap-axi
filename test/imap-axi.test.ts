import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import { afterEach, describe, expect, it } from "vitest";
import { parseAutoconfigXml } from "../src/autoconfig.js";
import { resolveAccount, type AccountConfig } from "../src/config.js";
import { clearContext, readContext, writeContext } from "../src/context.js";
import { AxiError } from "../src/errors.js";
import { buildReplyMetadata, findDraftsFolder, type FolderInfo, type MessageDetail } from "../src/imap.js";
import { markdownToHtml } from "../src/markdown.js";
import { buildDraftMessage, verifyDraftBytes } from "../src/mime.js";
import { block, toJson } from "../src/render.js";
import {
    detectClosingWarnings,
    extractCids,
    isInternalMail,
    loadSignatureProfile,
    type InlineImage,
    type SignatureProfile,
} from "../src/signature.js";
import { setLatestVersionOptionsForTests, updateCommand } from "../src/update.js";

const FAKE_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);
const tempDirs: string[] = [];

function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "imap-axi-test-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    setLatestVersionOptionsForTests(undefined);
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

function makeAccount(overrides: Partial<AccountConfig> = {}): AccountConfig {
    return {
        name: "work",
        email: "alice@example.com",
        displayName: "Alice Example",
        imapHost: "imap.example.com",
        imapPort: 993,
        signature: "work",
        internalDomain: "example.com",
        internalSignatureTag: null,
        ...overrides,
    };
}

function makeSignature(baseDir: string): SignatureProfile {
    const profileDir = join(baseDir, "work");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
        join(profileDir, "signature.html"),
        '<p>Best regards<br />Alice Example&nbsp;<br />Engineering</p><p><img src="cid:logo_company" alt="Logo" /></p>',
        "utf8",
    );
    writeFileSync(join(profileDir, "signature.txt"), "Best regards\n\nAlice Example\nEngineering\n", "utf8");
    writeFileSync(join(profileDir, "logo_company.png"), FAKE_PNG);
    return loadSignatureProfile("work", baseDir);
}

describe("MIME structure and round-trip verification", () => {
    it("builds multipart/related -> multipart/alternative + inline image when no attachments", async () => {
        const dir = createTempDir();
        const sig = makeSignature(dir);
        const draft = buildDraftMessage({
            account: makeAccount(),
            to: ["bob@example.com"],
            cc: [],
            bcc: [],
            subject: "Draft check",
            bodyMarkdown: "Hello **Bob**, this is a test.",
            signature: sig,
        });

        const raw = draft.messageBytes.toString("utf8");
        expect(raw).toContain("Content-Type: multipart/related;");
        expect(raw).toContain("Content-Type: multipart/alternative;");
        expect(raw).toContain("Content-ID: <logo_company>");
        expect(raw).toContain('Content-Disposition: inline; filename="logo_company.png"');
        expect(raw).not.toContain("Content-Type: multipart/mixed;");

        const verified = await verifyDraftBytes(draft.messageBytes, "Draft check", draft.inlineImages);
        expect(verified.hasPlain).toBe(true);
        expect(verified.hasHtml).toBe(true);
        expect(verified.inlineImages).toHaveLength(1);
        expect(verified.inlineImages[0]?.cid).toBe("logo_company");
        expect(verified.inlineImages[0]?.size).toBe(FAKE_PNG.length);
    });

    it("wraps in multipart/mixed when real attachments are present", async () => {
        const dir = createTempDir();
        const sig = makeSignature(dir);
        const pdfPath = join(dir, "proposal.pdf");
        writeFileSync(pdfPath, Buffer.from("%PDF-1.4\n%test\n"));

        const draft = buildDraftMessage({
            account: makeAccount(),
            to: ["client@external.example"],
            cc: [],
            bcc: [],
            subject: "Proposal",
            bodyMarkdown: "Please find the proposal attached.",
            signature: sig,
            attachments: [pdfPath],
        });

        const raw = draft.messageBytes.toString("utf8");
        expect(raw).toContain("Content-Type: multipart/mixed;");
        expect(raw).toContain("Content-Type: multipart/related;");
        expect(raw).toContain('Content-Disposition: attachment; filename="proposal.pdf"');

        const parsed = await simpleParser(draft.messageBytes);
        const pdf = parsed.attachments.find((a) => a.filename === "proposal.pdf");
        expect(pdf).toBeDefined();
        expect(pdf?.contentDisposition).toBe("attachment");
    });

    it("rejects corrupted inline image byte size during verification", async () => {
        const dir = createTempDir();
        const sig = makeSignature(dir);
        const draft = buildDraftMessage({
            account: makeAccount(),
            to: ["bob@example.com"],
            cc: [],
            bcc: [],
            subject: "Check",
            bodyMarkdown: "Hello.",
            signature: sig,
        });

        const wrongImage: InlineImage = {
            cid: "logo_company",
            filename: "logo_company.png",
            path: join(dir, "work", "logo_company.png"),
            contentType: "image/png",
            data: Buffer.concat([FAKE_PNG, Buffer.from("extra")]),
        };

        await expect(verifyDraftBytes(draft.messageBytes, "Check", [wrongImage])).rejects.toThrow(/size mismatch/);
    });

    it("sets In-Reply-To and full References chain", () => {
        const draft = buildDraftMessage({
            account: makeAccount(),
            to: ["bob@example.com"],
            cc: [],
            bcc: [],
            subject: "Re: Follow-up",
            bodyMarkdown: "Thanks for the update.",
            signature: null,
            replyToMessageId: "msg-2@example.com",
            references: ["<msg-1@example.com>"],
        });

        const raw = draft.messageBytes.toString("utf8");
        expect(raw).toContain("In-Reply-To: <msg-2@example.com>");
        expect(raw).toContain("References: <msg-1@example.com> <msg-2@example.com>");
    });
});

describe("security hardening", () => {
    it("rejects CR/LF header injection in subject, recipients, and Message-ID", () => {
        const account = makeAccount();
        expect(() =>
            buildDraftMessage({
                account,
                to: ["bob@example.com\r\nBcc: evil@external.example"],
                cc: [],
                bcc: [],
                subject: "Hello",
                bodyMarkdown: "Hi",
            }),
        ).toThrow(AxiError);

        expect(() =>
            buildDraftMessage({
                account,
                to: ["bob@example.com"],
                cc: [],
                bcc: [],
                subject: "Hello\nX-Injected: yes",
                bodyMarkdown: "Hi",
            }),
        ).toThrow(AxiError);

        expect(() =>
            buildDraftMessage({
                account,
                to: ["bob@example.com"],
                cc: [],
                bcc: [],
                subject: "Hello",
                bodyMarkdown: "Hi",
                replyToMessageId: "abc@example.com\r\nBcc: evil@external.example",
            }),
        ).toThrow(AxiError);
    });

    it("rejects path traversal in signature profile names and cid references", () => {
        const dir = createTempDir();
        expect(() => loadSignatureProfile("../etc", dir)).toThrow(AxiError);

        const profileDir = join(dir, "evil");
        mkdirSync(profileDir, { recursive: true });
        writeFileSync(join(profileDir, "signature.html"), '<img src="cid:../../secret.png" />', "utf8");
        writeFileSync(join(profileDir, "signature.txt"), "Text", "utf8");
        expect(() => loadSignatureProfile("evil", dir)).toThrow(/path separators are forbidden/);
    });
});

describe("cid validation", () => {
    it("extracts unique cids in order", () => {
        const html = '<img src="cid:logo_a"><img src=\'cid:logo_b\'><img src="cid:logo_a">';
        expect(extractCids(html)).toEqual(["logo_a", "logo_b"]);
    });

    it("throws AxiError when a cid image file is missing", () => {
        const dir = createTempDir();
        const profileDir = join(dir, "broken");
        mkdirSync(profileDir, { recursive: true });
        writeFileSync(join(profileDir, "signature.html"), '<img src="cid:does_not_exist" />', "utf8");
        writeFileSync(join(profileDir, "signature.txt"), "Text", "utf8");

        expect(() => loadSignatureProfile("broken", dir)).toThrow(AxiError);
        expect(() => loadSignatureProfile("broken", dir)).toThrow(/cid:does_not_exist/);
    });
});

describe("internal vs external detection and optional internal_signature_tag", () => {
    it("marks mail internal only when all To/Cc/Bcc match internalDomain", () => {
        expect(
            isInternalMail(["bob@example.com"], ["Carol <carol@EXAMPLE.COM>"], ["team@example.com"], "example.com"),
        ).toBe(true);
        expect(isInternalMail(["bob@example.com"], ["partner@other.example"], [], "example.com")).toBe(false);
        expect(isInternalMail(["bob@example.com"], [], ["archive@other.example"], "example.com")).toBe(false);
    });

    it("defaults internal_signature_tag to off and applies it only when configured + internal + not disabled", async () => {
        const dir = createTempDir();
        const sig = makeSignature(dir);

        // Default off
        const defaultDraft = buildDraftMessage({
            account: makeAccount({ internalSignatureTag: null }),
            to: ["bob@example.com"],
            cc: [],
            bcc: [],
            subject: "Internal default",
            bodyMarkdown: "Hi Bob",
            signature: sig,
        });
        expect(defaultDraft.internal).toBe(true);
        expect(defaultDraft.internalTagApplied).toBe(false);
        const parsedDefault = await simpleParser(defaultDraft.messageBytes);
        expect(parsedDefault.text).not.toContain("(AI Draft)");

        // Configured + internal
        const taggedAccount = makeAccount({ internalSignatureTag: "(AI Draft)" });
        const internalDraft = buildDraftMessage({
            account: taggedAccount,
            to: ["bob@example.com"],
            cc: [],
            bcc: [],
            subject: "Internal tagged",
            bodyMarkdown: "Hi Bob",
            signature: sig,
        });
        expect(internalDraft.internalTagApplied).toBe(true);
        const parsedInternal = await simpleParser(internalDraft.messageBytes);
        expect(parsedInternal.text).toContain("Alice Example (AI Draft)");
        expect(String(parsedInternal.html)).toContain("Alice Example (AI Draft)&nbsp;");

        // Explicitly disabled via --no-internal-tag
        const disabledDraft = buildDraftMessage({
            account: taggedAccount,
            to: ["bob@example.com"],
            cc: [],
            bcc: [],
            subject: "Internal disabled",
            bodyMarkdown: "Hi Bob",
            signature: sig,
            disableInternalTag: true,
        });
        expect(disabledDraft.internalTagApplied).toBe(false);

        // External recipient disables tag automatically
        const externalDraft = buildDraftMessage({
            account: taggedAccount,
            to: ["bob@example.com"],
            cc: ["client@other.example"],
            bcc: [],
            subject: "External",
            bodyMarkdown: "Hi all",
            signature: sig,
        });
        expect(externalDraft.internal).toBe(false);
        expect(externalDraft.internalTagApplied).toBe(false);
        const parsedExternal = await simpleParser(externalDraft.messageBytes);
        expect(parsedExternal.text).not.toContain("(AI Draft)");
    });
});

describe("closing phrase warnings", () => {
    it("warns on German and English closing phrases", () => {
        for (const body of [
            "Hello,\n\nMit freundlichen Grüßen\nAlice",
            "Thanks!\nViele Grüße",
            "See you,\nBeste Grüße",
            "Thanks,\nBest regards",
            "Cheers\nMfG",
        ]) {
            expect(detectClosingWarnings(body).length).toBeGreaterThan(0);
        }
    });

    it("returns no warnings for a clean body", () => {
        expect(detectClosingWarnings("Hi Bob, just checking in about tomorrow's release.")).toEqual([]);
    });
});

describe("subject RFC 2047 UTF-8 encoding", () => {
    it("encodes and decodes German umlauts cleanly", async () => {
        const subject = "Rückmeldung zu Verträgen & Ölheizung – Grüße (ÄÖÜß)";
        const draft = buildDraftMessage({
            account: makeAccount(),
            to: ["bob@example.com"],
            cc: [],
            bcc: [],
            subject,
            bodyMarkdown: "Test with umlauts: äöüß.",
            signature: null,
        });

        const headerBlock = draft.messageBytes.toString("utf8").split("\r\n\r\n", 1)[0] ?? "";
        expect(headerBlock).toContain("=?UTF-8?B?");

        const verified = await verifyDraftBytes(draft.messageBytes, subject, []);
        expect(verified.subject).toBe(subject);
    });
});

describe("reply metadata, context, folders, markdown, autoconfig, TOON, and update", () => {
    it("builds reply and reply-all metadata cleanly without duplicating Re: or self", () => {
        const original: MessageDetail = {
            uid: 42,
            folder: "INBOX",
            date: "2026-01-15 10:00",
            from: "Bob <bob@example.com>",
            reply_to: [],
            to: ["Alice <alice@example.com>", "Carol <carol@example.com>"],
            cc: ["Dave <dave@example.com>"],
            subject: "Quarterly plan",
            message_id: "<m2@example.com>",
            in_reply_to: "<m1@example.com>",
            references: ["<m1@example.com>"],
            flags: ["\\Seen"],
            text: "Looks good.",
            attachments: [],
        };

        const single = buildReplyMetadata(original, "alice@example.com", false);
        expect(single.to).toEqual(["Bob <bob@example.com>"]);
        expect(single.cc).toEqual([]);
        expect(single.subject).toBe("Re: Quarterly plan");
        expect(single.inReplyTo).toBe("<m2@example.com>");
        expect(single.references).toEqual(["<m1@example.com>", "<m2@example.com>"]);

        const all = buildReplyMetadata({ ...original, subject: "Re: Quarterly plan" }, "alice@example.com", true);
        expect(all.subject).toBe("Re: Quarterly plan");
        expect(all.cc).toEqual(["Carol <carol@example.com>", "Dave <dave@example.com>"]);
    });

    it("stores, reads, clears context and resolves account priority", () => {
        const dir = createTempDir();
        writeFileSync(
            join(dir, "config.toml"),
            `[accounts.work]\nemail = "alice@example.com"\ndisplay_name = "Alice"\nimap_host = "imap.example.com"\n`,
            "utf8",
        );

        expect(resolveAccount(undefined, dir).source).toBe("single");
        writeContext({ account: "work" }, dir);
        expect(readContext(dir)).toEqual({ account: "work" });
        expect(resolveAccount(undefined, dir).source).toBe("context");
        expect(resolveAccount("work", dir).source).toBe("flag");
        expect(clearContext(dir)).toBe(true);
        expect(readContext(dir)).toEqual({});
    });

    it("converts markdown, parses autoconfig, detects drafts folder, renders TOON/JSON, and checks updates", async () => {
        const html = markdownToHtml("Hello **World** with *italic* and [Link](https://example.com).\n\n- One\n- Two");
        expect(html).toContain("<strong>World</strong>");
        expect(html).toContain("<em>italic</em>");
        expect(html).toContain('<a href="https://example.com">Link</a>');
        expect(html).toContain("<li>One</li>");

        const xml = `<clientConfig version="1.1"><emailProvider id="example"><incomingServer type="imap"><hostname>imap.example.com</hostname><port>993</port><socketType>SSL</socketType></incomingServer></emailProvider></clientConfig>`;
        expect(parseAutoconfigXml(xml, "https://autoconfig.example.com/mail/config-v1.1.xml")?.imap_host).toBe(
            "imap.example.com",
        );

        const folders: FolderInfo[] = [
            { path: "INBOX", name: "INBOX", delimiter: "/", specialUse: null, flags: [] },
            { path: "Entwürfe", name: "Entwürfe", delimiter: "/", specialUse: null, flags: [] },
        ];
        expect(findDraftsFolder(folders).path).toBe("Entwürfe");

        const toon = block({ status: "verified", uid: 7 });
        expect(JSON.parse(toJson(toon))).toEqual({ status: "verified", uid: 7 });

        setLatestVersionOptionsForTests({ fetchImpl: null, npmView: () => Promise.resolve("0.2.0") });
        const updateOut = await updateCommand(["--check"]);
        expect(updateOut).toContain("update available");
        expect(updateOut).toContain("npm install -g imap-axi@0.2.0");
    });
});
