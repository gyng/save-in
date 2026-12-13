// Reading this getter inside a callback acknowledges the error to Chrome,
// including for best-effort calls where the caller needs no recovery.
export const readLastError = (runtime: { readonly lastError?: unknown }) => runtime.lastError;
