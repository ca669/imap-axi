import { resolveMx } from "node:dns/promises";

export interface ImapSuggestion {
    readonly imap_host: string;
    readonly imap_port: number;
    readonly socket_type: string;
    readonly source: string;
}

const INCOMING_SERVER_RE = /<incomingServer\b([^>]*)>([\s\S]*?)<\/incomingServer>/gi;
const TYPE_IMAP_RE = /\btype\s*=\s*["']imap["']/i;
const HOSTNAME_RE = /<hostname>\s*([^<\s]+)\s*<\/hostname>/i;
const PORT_RE = /<port>\s*(\d+)\s*<\/port>/i;
const SOCKET_TYPE_RE = /<socketType>\s*([^<\s]+)\s*<\/socketType>/i;

export function parseAutoconfigXml(xml: string, source: string): ImapSuggestion | null {
    const candidates: ImapSuggestion[] = [];
    for (const match of xml.matchAll(INCOMING_SERVER_RE)) {
        const attrs = match[1] ?? "";
        const body = match[2] ?? "";
        if (!TYPE_IMAP_RE.test(attrs)) {
            continue;
        }
        const hostMatch = HOSTNAME_RE.exec(body);
        if (!hostMatch?.[1]) {
            continue;
        }
        const portMatch = PORT_RE.exec(body);
        const socketMatch = SOCKET_TYPE_RE.exec(body);
        const port = portMatch?.[1] ? Number.parseInt(portMatch[1], 10) : 993;
        const socketType = (socketMatch?.[1] ?? "SSL").toUpperCase();
        candidates.push({
            imap_host: hostMatch[1].trim(),
            imap_port: Number.isInteger(port) ? port : 993,
            socket_type: socketType,
            source,
        });
    }

    if (candidates.length === 0) {
        return null;
    }

    const sslCandidate = candidates.find((c) => c.socket_type === "SSL");
    return sslCandidate ?? candidates[0] ?? null;
}

async function fetchXml(url: string): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort();
    }, 5000);

    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: { "User-Agent": "imap-axi/0.1.0" },
        });
        if (!response.ok) {
            return null;
        }
        return await response.text();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function lookupMxBaseDomains(domain: string): Promise<string[]> {
    try {
        const records = await resolveMx(domain);
        const sorted = [...records].sort((a, b) => a.priority - b.priority);
        const result: string[] = [];
        const seen = new Set<string>();
        for (const rec of sorted) {
            const labels = rec.exchange.replace(/\.$/, "").toLowerCase().split(".");
            if (labels.length < 2) {
                continue;
            }
            const base = labels.slice(-2).join(".");
            if (base !== domain.toLowerCase() && !seen.has(base)) {
                seen.add(base);
                result.push(base);
            }
        }
        return result;
    } catch {
        return [];
    }
}

function candidateUrls(domain: string, email?: string): string[] {
    const query = email ? `?emailaddress=${encodeURIComponent(email)}` : "";
    return [
        `https://autoconfig.${domain}/mail/config-v1.1.xml${query}`,
        `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,
        `https://autoconfig.thunderbird.net/v1.1/${domain}`,
    ];
}

export async function discoverImapConfig(email: string): Promise<ImapSuggestion | null> {
    const atIndex = email.lastIndexOf("@");
    if (atIndex === -1) {
        return null;
    }
    const domain = email
        .slice(atIndex + 1)
        .trim()
        .toLowerCase();
    if (!domain) {
        return null;
    }

    const urls = candidateUrls(domain, email);
    const mxDomains = await lookupMxBaseDomains(domain);
    for (const mxDomain of mxDomains) {
        urls.push(...candidateUrls(mxDomain));
    }

    for (const url of urls) {
        const xml = await fetchXml(url);
        if (!xml) {
            continue;
        }
        const suggestion = parseAutoconfigXml(xml, url);
        if (suggestion) {
            return suggestion;
        }
    }

    return null;
}
