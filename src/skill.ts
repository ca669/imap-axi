export const DESCRIPTION =
    "IMAP CLI for agents - read-only mailbox inspection (list, search, show) and verified HTML email drafts with inline signatures, never sending mail.";

export function createSkillMarkdown(): string {
    return `---
name: imap-axi
description: ${JSON.stringify(DESCRIPTION)}
user-invocable: false
author: Pascal Misler
---

# imap-axi

${DESCRIPTION}

## House rules

- Use the global install \`imap-axi\`, never \`npx -y imap-axi\`.
- \`imap-axi\` **never sends email** (no SMTP). All mailbox commands outside Drafts are strictly read-only.
- Read freely (\`imap-axi\`, \`folders\`, \`mail list\`, \`mail search\`, \`mail show\`, \`draft list\`, \`draft show\`, \`context\`, \`auth status\`).
- Creating or replying to drafts (\`draft create\`, \`draft reply\`) writes only to the Drafts folder with \`\\Draft \\Seen\` and verifies the uploaded message by Message-ID.
- Destructive draft deletion (\`draft delete\`) previews what would be deleted until \`--confirm\` is given, and refuses any message without the \`\\Draft\` flag.
- Passwords live only in the OS keyring (\`imap-axi auth set <account>\` run by the human in their own terminal). Never ask for passwords in chat.

## Current guidance lives in the CLI

Do not rely on stale command lists in this file. Get the live source of truth from the CLI:

- \`imap-axi\` for the live mailbox overview of the active account
- \`imap-axi --help\` for the command index
- \`imap-axi <command> --help\` for per-command usage
- \`imap-axi update\` to check whether a newer release is available
`;
}
