import { failureCodeOfError, knownFailureReason } from "../../src/shared/failure-reason.ts";

test.each([
  ["Error: HTTP 401", "SERVER_FORBIDDEN"],
  ["Error: HTTP 403", "SERVER_FORBIDDEN"],
  ["Error: HTTP 404", "SERVER_BAD_CONTENT"],
  ["Error: HTTP 410", "SERVER_BAD_CONTENT"],
  ["Error: HTTP 503", "SERVER_FAILED"],
  ["Error: TypeError: Failed to fetch", "NETWORK_FAILED"],
  ["TypeError: NetworkError when attempting to fetch resource.", "NETWORK_FAILED"],
  ["Error: Reload the page and try again.", "Reload the page and try again."],
])("names %s as %s", (error, code) => {
  expect(failureCodeOfError(error)).toBe(code);
});

test("translates a known code, falls back to English, and leaves the rest alone", () => {
  expect(knownFailureReason("FILE_NO_SPACE", (key) => `<${key}>`)).toBe("<failureNoSpace>");
  expect(knownFailureReason("FILE_NO_SPACE", () => "")).toBe("Not enough disk space");
  expect(knownFailureReason("FILE_FAILED", () => "")).toBe("The file could not be written");
  expect(knownFailureReason("OTHER", (key) => key)).toBeUndefined();
  expect(knownFailureReason("constructor", (key) => key)).toBeUndefined();
});
