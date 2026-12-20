import { fetchLatestVersion, isUpdateAvailable, parseSemver, type FetchLatestOptions } from "axi-sdk-js";
import { axiError, usageError } from "./errors.js";
import { block, helpBlock, out } from "./render.js";
import { VERSION } from "./version.js";

const PACKAGE_NAME = "imap-axi";

export const UPDATE_HELP = `usage: imap-axi update [--check]
flags[1]:
  --check (accepted for compatibility with other AXI tools; update only reports)
notes:
  Reports the installed and latest published imap-axi version; it never installs anything.
  When an update is available, ask the user to run the npm install command it prints.
examples[1]:
  imap-axi update
`;

let latestOptions: FetchLatestOptions = {};

export function setLatestVersionOptionsForTests(options: FetchLatestOptions | undefined): void {
    latestOptions = options ?? {};
}

export async function updateCommand(args: readonly string[]): Promise<string> {
    for (const token of args) {
        if (token !== "--check") {
            throw usageError(`Unknown argument '${token}' for 'imap-axi update'.`, ["Run `imap-axi update --help`"]);
        }
    }

    const latest = await fetchLatestVersion(PACKAGE_NAME, latestOptions);
    if (parseSemver(latest) === null || latest !== latest.trim()) {
        throw axiError("The npm registry returned an invalid version.", "UPDATE_ERROR", [
            `Run \`npm view ${PACKAGE_NAME} version\` to check manually`,
        ]);
    }

    const available = isUpdateAvailable(VERSION, latest);
    return out(
        block({ current: VERSION, latest, status: available ? "update available" : "up to date" }),
        available ? helpBlock([`Ask the user to run \`npm install -g ${PACKAGE_NAME}@${latest}\``]) : undefined,
    );
}
