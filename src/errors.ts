import { AxiError, exitCodeForError } from "axi-sdk-js";

export { AxiError, exitCodeForError };

/** A usage error: exit code 2 (the SDK maps `VALIDATION_ERROR` to 2). */
export function usageError(message: string, suggestions: string[] = []): AxiError {
    return new AxiError(message, "VALIDATION_ERROR", suggestions);
}

export function axiError(message: string, code: string, suggestions: string[] = []): AxiError {
    return new AxiError(message, code, suggestions);
}
