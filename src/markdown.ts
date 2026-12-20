const INLINE_CODE_RE = /`([^`]+)`/g;
const LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g;
const BOLD_RE = /\*\*(.+?)\*\*|__(.+?)__/g;
const ITALIC_RE = /(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)|(?<!\w)_([^_]+)_(?!\w)/g;
const UNORDERED_RE = /^\s*[-*+]\s+(.*)$/;
const ORDERED_RE = /^\s*\d+\.\s+(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;

function escapeHtml(text: string, escapeQuotes = false): string {
    const basic = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    if (!escapeQuotes) {
        return basic;
    }
    return basic.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function convertInline(text: string): string {
    const placeholders: string[] = [];

    const stash = (fragment: string): string => {
        const idx = placeholders.length;
        placeholders.push(fragment);
        return `\u0000PH${idx}\u0000`;
    };

    let working = text.replace(INLINE_CODE_RE, (_match, code: string) => {
        return stash(`<code>${escapeHtml(code)}</code>`);
    });

    working = working.replace(LINK_RE, (_match, label: string, url: string) => {
        return stash(`<a href="${escapeHtml(url, true)}">${escapeHtml(label)}</a>`);
    });

    working = escapeHtml(working);
    working = working.replace(BOLD_RE, (_match, a: string | undefined, b: string | undefined) => {
        return `<strong>${a ?? b ?? ""}</strong>`;
    });
    working = working.replace(ITALIC_RE, (_match, a: string | undefined, b: string | undefined) => {
        return `<em>${a ?? b ?? ""}</em>`;
    });

    for (let idx = 0; idx < placeholders.length; idx += 1) {
        const fragment = placeholders[idx];
        if (fragment !== undefined) {
            working = working.replace(`\u0000PH${idx}\u0000`, fragment);
        }
    }

    return working;
}

export function markdownToHtml(markdownText: string): string {
    const lines = markdownText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const blocks: string[] = [];
    const paragraphLines: string[] = [];
    let listType: "ul" | "ol" | null = null;
    const listItems: string[] = [];

    const flushParagraph = (): void => {
        if (paragraphLines.length === 0) {
            return;
        }
        const converted = paragraphLines.map((line) => convertInline(line)).join("<br />\n");
        blocks.push(`<p style="margin: 0 0 12pt 0;">${converted}</p>`);
        paragraphLines.length = 0;
    };

    const flushList = (): void => {
        if (listItems.length === 0 || listType === null) {
            return;
        }
        const itemsHtml = listItems.map((item) => `    <li>${convertInline(item)}</li>`).join("\n");
        blocks.push(`<${listType} style="margin: 0 0 12pt 0;">\n${itemsHtml}\n</${listType}>`);
        listItems.length = 0;
        listType = null;
    };

    for (const rawLine of lines) {
        const stripped = rawLine.trim();
        if (!stripped) {
            flushParagraph();
            flushList();
            continue;
        }

        const headingMatch = HEADING_RE.exec(stripped);
        if (headingMatch?.[1] && headingMatch[2] !== undefined) {
            flushParagraph();
            flushList();
            const level = headingMatch[1].length;
            blocks.push(`<h${level}>${convertInline(headingMatch[2].trim())}</h${level}>`);
            continue;
        }

        const ulMatch = UNORDERED_RE.exec(rawLine);
        if (ulMatch?.[1] !== undefined) {
            flushParagraph();
            if (listType !== null && listType !== "ul") {
                flushList();
            }
            listType = "ul";
            listItems.push(ulMatch[1].trim());
            continue;
        }

        const olMatch = ORDERED_RE.exec(rawLine);
        if (olMatch?.[1] !== undefined) {
            flushParagraph();
            if (listType !== null && listType !== "ol") {
                flushList();
            }
            listType = "ol";
            listItems.push(olMatch[1].trim());
            continue;
        }

        flushList();
        paragraphLines.push(rawLine.trimEnd());
    }

    flushParagraph();
    flushList();

    return blocks.join("\n");
}
