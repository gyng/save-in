// Shared because the background's notifications and the options page's History
// both name the same browser failure codes, and neither may import the other.

const NETWORK: [string, string] = ["historyStatusNetworkFailed", "Network failed"];
const REFUSED: [string, string] = ["failureSiteRefused", "The website refused access"];
const NOT_FOUND: [string, string] = ["failureSiteNotFound", "The website doesn't have this file"];
const SITE_ERROR: [string, string] = ["failureSiteError", "The website had an error"];
const NOT_WRITTEN: [string, string] = ["failureFileNotWritten", "The file could not be written"];
const BLOCKED: [string, string] = ["failureFileBlocked", "Blocked as unsafe"];

const FAILURE_REASONS: Readonly<Record<string, [key: string, fallback: string]>> = {
  NETWORK_FAILED: NETWORK,
  NETWORK_TIMEOUT: NETWORK,
  NETWORK_DISCONNECTED: NETWORK,
  NETWORK_SERVER_DOWN: NETWORK,
  NETWORK_INVALID_REQUEST: NETWORK,
  SERVER_UNREACHABLE: NETWORK,
  SERVER_FORBIDDEN: REFUSED,
  SERVER_UNAUTHORIZED: REFUSED,
  // Chrome's name for a 404.
  SERVER_BAD_CONTENT: NOT_FOUND,
  SERVER_FAILED: SITE_ERROR,
  SERVER_CERT_PROBLEM: SITE_ERROR,
  SERVER_CONTENT_LENGTH_MISMATCH: SITE_ERROR,
  SERVER_CROSS_ORIGIN_REDIRECT: SITE_ERROR,
  SERVER_NO_RANGE: SITE_ERROR,
  // All Firefox ever says about the disk, whether it is full or read-only.
  FILE_FAILED: NOT_WRITTEN,
  FILE_TOO_LARGE: NOT_WRITTEN,
  FILE_TOO_SHORT: NOT_WRITTEN,
  FILE_TRANSIENT_ERROR: NOT_WRITTEN,
  FILE_NO_SPACE: ["failureNoSpace", "Not enough disk space"],
  FILE_ACCESS_DENIED: ["failureFolderAccess", "Can't write to this folder"],
  FILE_NAME_TOO_LONG: ["failureNameTooLong", "The file name is too long"],
  FILE_BLOCKED: BLOCKED,
  FILE_VIRUS_INFECTED: BLOCKED,
  FILE_SECURITY_CHECK_FAILED: BLOCKED,
  DOWNLOAD_API_FAILED: ["historyStatusDownloadFailed", "Download failed"],
  // Firefox reports CRASH for a generic save failure such as a refused
  // connection (Mozilla bug 1633191), not a browser crash.
  CRASH: ["historyStatusDownloadFailed", "Download failed"],
};

export const knownFailureReason = (
  code: string,
  getMessage: (key: string) => string,
): string | undefined => {
  const known = Object.hasOwn(FAILURE_REASONS, code) ? FAILURE_REASONS[code] : undefined;
  return known && (getMessage(known[0]) || known[1]);
};

const httpFailureCode = (status: number): string => {
  if (status === 401 || status === 403) return "SERVER_FORBIDDEN";
  return status === 404 || status === 410 ? "SERVER_BAD_CONTENT" : "SERVER_FAILED";
};

// The code for a failure this extension's own request threw, before any browser
// download existed to report one.
export const failureCodeOfError = (error: string): string => {
  const text = error.replace(/^(?:\w*Error: )+/, "");
  const status = /^HTTP (\d{3})$/.exec(text)?.[1];
  if (status) return httpFailureCode(Number(status));
  return /^(?:Failed to fetch|NetworkError when attempting to fetch)/.test(text)
    ? "NETWORK_FAILED"
    : text;
};
