// Firefox end-to-end suite: throwaway profile, temporary install over RDP
// (the about:debugging mechanism), evaluated in the extension's background
// event page and an extension-page control client. Tests are sequential but
// restore a steady-state baseline after each case.

import crypto from "crypto";
import fs from "fs";
import http from "http";
import path from "path";

import firefox from "../../scripts/lib/firefox.js";
import { inBackgroundContext } from "./background-context.mjs";
import { registerSharedBrowserCases } from "./cases/shared-browser.cases.mjs";
import { createE2EControlClient, createRecoveringControlTransport } from "./control-client.mjs";
import { CONTROL_PAGE_PATH, CONTROL_READY_EXPRESSION } from "./control-target.mjs";
import {
  runContentDispositionScenario,
  runExternalExtensionScenario,
  runInterruptedTransferRecoveryScenario,
  runPrivateBrowserActivityScenario,
  runPrivateContextScenario,
} from "./shared-scenarios.mjs";
import { createHarnessSession } from "./harness-session.mjs";
import {
  createScriptMediaVisitRoutes,
  runScriptMediaVisitScenario,
} from "./script-media-visit-scenario.mjs";
import {
  checkAutomaticPreview,
  appendImageAndWaitForSourceExpression,
  embedPlayerAndSaveExpression,
  serveEmbeddedPlayer,
  arrayOf,
  beginResourceScope,
  closeLocal,
  createLazyPageEvaluator,
  decodeBoolean,
  decodeNumber,
  decodeRecord,
  decodeString,
  evaluateJson,
  listenLocal,
  objectOf,
  optional,
  parseJson,
  poll,
  requireValue,
  waitForPageCondition,
} from "./helpers.mjs";

/** @typedef {import("./control-protocol.mjs").DownloadEntry} DownloadEntry */

/** @type {Awaited<ReturnType<typeof firefox.launch>>} */
let session;
let suiteFailed = false;
/** @type {{invalidate: () => void, close: () => void, isSameRealm: (error: unknown) => Promise<boolean>, callFunction: (declaration: string, args?: unknown[], timeoutMs?: number) => Promise<unknown>, waitForFunction: (declaration: string, expected: unknown, timeoutMs?: number) => Promise<unknown>} | undefined} */
let controlRealm;
/** @type {import("./helpers.mjs").E2EResourceScope | undefined} */
let resourceScope;
/** @type {ReturnType<typeof createHarnessSession> | undefined} */
let harness;
const FIRST_INSTALL_TEST = "first install starts with a focused welcome";
const ARTIFACTS = process.env.E2E_ARTIFACT_DIR
  ? path.resolve(process.env.E2E_ARTIFACT_DIR)
  : path.resolve("dist", "e2e-artifacts");

/** @param {string} expr @param {number} [timeoutMs] @returns {Promise<unknown>} */
const rawEvalOptions = (expr, timeoutMs) =>
  session.evaluateInTab("src/options/options.html", expr, timeoutMs);
/** @param {string} expr @param {number} [timeoutMs] @returns {Promise<unknown>} */
const evalBackground = (expr, timeoutMs) =>
  controlRealm
    ? controlRealm.callFunction(`() => (${inBackgroundContext(expr)})`, [], timeoutMs)
    : Promise.reject(new Error("Firefox E2E control realm was not initialized"));
const requestOptionsReload = async () => {
  await session.reloadExtensionPage("src/options/options.html");
};
const recoverOptionsPage = async () => {
  await requestOptionsReload();
  await poll(
    async () =>
      (await rawEvalOptions(
        `document.readyState === "complete" &&
        Boolean(browser.runtime?.id) &&
        Boolean(document.querySelector("#autocomplete-paths")) &&
        document.querySelector("#paths")?.getAttribute("aria-busy") === "false" &&
        document.querySelector("#filenamePatterns")?.getAttribute("aria-busy") === "false"`,
        // Probe briefly: a stale console actor left by the reload has to fail
        // fast enough to refresh and retry within the poll rather than burning
        // the whole deadline on one 30s RDP timeout.
        2500,
      ))
        ? true
        : null,
    { description: "reloaded Firefox options page", ignoreErrors: true, timeoutMs: 15000 },
  );
};
const recoverControlPage = async () => {
  controlRealm?.invalidate();
  await session.ensureExtensionPage(CONTROL_PAGE_PATH, { active: false, reload: true });
  if (!controlRealm) throw new Error("Firefox E2E control realm was not initialized");
  await controlRealm.waitForFunction(`() => String(${CONTROL_READY_EXPRESSION})`, "true", 15000);
};
const control = createE2EControlClient({
  callFunction: createRecoveringControlTransport({
    callFunction: (functionDeclaration, args, timeoutMs) =>
      controlRealm
        ? controlRealm.callFunction(functionDeclaration, args, timeoutMs)
        : Promise.reject(new Error("Firefox E2E control realm was not initialized")),
    recover: recoverControlPage,
    canRetryOneShot: (error) => controlRealm?.isSameRealm(error) ?? false,
  }),
});
const reloadOptionsPage = async () => {
  // browser.tabs.reload resolves before Firefox replaces the page's BiDi
  // realm. Dispatching waitReady immediately can therefore attach its
  // observer to the document being destroyed; Firefox 140 leaves that call
  // alive until its timeout even though the replacement page is ready. The
  // RDP evaluator detects the stale console actor and follows the target
  // switch, so use the same recovery path for deliberate reloads.
  await recoverOptionsPage();
};
const optionsPage = createLazyPageEvaluator({
  evaluate: rawEvalOptions,
  prepare: recoverOptionsPage,
});
const evalOptions = optionsPage.evaluate;
/** @param {string} name */
const artifactName = (name) =>
  name
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/(^-|-$)/g, "")
    .toLowerCase();

/** @param {string} testName @param {number | undefined} durationMs */
const captureFailureArtifacts = async (testName, durationMs) => {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  /** @type {Record<string, unknown>} */
  const report = {
    testName,
    durationMs,
    capturedAt: new Date().toISOString(),
    runId: process.env.E2E_RUN_ID,
    browser: {
      executable: session?.browserPath,
      version: session?.browserVersion,
    },
  };
  try {
    const [inspect, logs, history, local, tabs] = await Promise.all([
      control.inspect(),
      control.logs.get(),
      control.history.get(),
      control.storage.local.get(),
      control.tabs.query(),
    ]);
    report.background = { inspect, logs, history, local, tabs };
  } catch (error) {
    report.backgroundCaptureError = String(error);
  }
  try {
    if (session?.bidi) {
      fs.writeFileSync(
        path.join(ARTIFACTS, `firefox-failure-${artifactName(testName)}.png`),
        Buffer.from(await session.bidi.captureScreenshot("src/options/options.html"), "base64"),
      );
    }
  } catch (error) {
    report.screenshotCaptureError = String(error);
  }
  try {
    report.browserLogTail = session?.logPath
      ? fs.readFileSync(session.logPath, "utf8").slice(-12000).trim()
      : "";
  } catch (error) {
    report.browserLogError = String(error);
  }
  fs.writeFileSync(
    path.join(ARTIFACTS, `firefox-failure-${artifactName(testName)}.json`),
    JSON.stringify(report, null, 2),
  );
};

/** @param {string} filenamePart @param {number} [deadlineMs] @returns {Promise<DownloadEntry[]>} */
const waitForDownloads = async (filenamePart, deadlineMs = 8000) =>
  control.downloads.wait({ filenameIncludes: filenamePart, timeoutMs: deadlineMs });

/** @param {string} url @returns {Promise<string>} */
const waitForDownloadUrl = async (url) => {
  const rows = await control.downloads.wait({ url });
  return path.basename(
    requireValue(rows.at(-1), `No completed download found for ${url}`).filename,
  );
};

/** @param {string} url @returns {Promise<string>} */
const downloadUsingBrowserFilename = async (url) => {
  await control.tabs.create({ url });
  return waitForDownloadUrl(url);
};

/** @param {number} baseline @param {string[]} messages @param {number} [deadlineMs] */
const waitForLog = async (baseline, messages, deadlineMs = 8000) =>
  control.logs.wait({ baseline, messages, timeoutMs: deadlineMs });

// 1x1 transparent PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const startPageServer = async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/pic.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG);
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        '<html><body><a id="image-link" href="/opened"><img id="img" src="/pic.png" width="50" height="50"></a></body></html>',
      );
    }
  });
  const port = await listenLocal(server);
  return { server, port };
};

// Minimal but structurally valid PDF: header, one empty page object, xref, EOF.
const SOURCE_PDF = Buffer.from(
  "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF",
);

const startSourcePanelServer = async () => {
  const visitRoutes = createScriptMediaVisitRoutes();
  const server = http.createServer((req, res) => {
    if (serveEmbeddedPlayer(req.url, res)) return;
    if (visitRoutes.handle(req, res)) return;
    if (req.url === "/script-media-frame") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><title>Script media frame</title>");
      return;
    }
    if (req.url === "/script-only.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-VERSION:3\n");
      return;
    }
    if (req.url === "/script-seg-1.mp4") {
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(Buffer.alloc(16));
      return;
    }
    if (req.url?.endsWith(".png")) {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": PNG.length });
      res.end(PNG);
      return;
    }
    if (req.url?.endsWith(".pdf")) {
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": SOURCE_PDF.length,
      });
      res.end(SOURCE_PDF);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    // The linked doc.pdf and the phase-b-background CSS background image are
    // only adopted by the automatic scan when a test explicitly turns on
    // autoDownloadDocuments/autoDownloadBackgrounds — every other case here
    // leaves both content options off, so they add no candidates.
    // A dedicated /automatic-data-sources page carries an inline data: image so
    // the phase-C scan can adopt it without perturbing the shared page's
    // discovered image set (asserted exactly by the panel discovery test).
    const inlineDataImage = req.url?.includes("data-sources")
      ? `<img id="phase-c-data" src="data:image/png;base64,${PNG.toString("base64")}" alt="inline">`
      : "";
    res.end(`<!doctype html><title>Page Sources e2e</title>
      <img src="/first.png" alt="first"><img src="/second.png" alt="second">
      <a href="/doc.pdf">document</a>
      <div id="phase-b-background" style="width:10px;height:10px;background-image:url('/bg.png')"></div>
      ${inlineDataImage}`);
  });
  const port = await listenLocal(server);
  return { server, port, visitRoutes };
};

beforeAll(async () => {
  try {
    session = await firefox.launch();
    controlRealm = session.controlRealm;
    await recoverControlPage();
    // Native notifications are exercised by one focused test below. Keep the
    // rest of the download-heavy suite from submitting Windows toasts.
    await control.options.set({
      notifyOnSuccess: false,
      notifyOnFailure: false,
      notifyOnRuleMatch: false,
      notifyOnLinkPreferred: false,
    });
    harness = createHarnessSession({
      control,
      downloadDir: () => session.downloadDir,
    });
  } catch (error) {
    suiteFailed = true;
    throw error;
  }
});

beforeEach(async ({ task }) => {
  resourceScope = beginResourceScope();
  if (task.name !== FIRST_INSTALL_TEST) optionsPage.invalidate();
  if (!harness) throw new Error("Firefox E2E harness was not initialized");
  await harness.beginCase();
});

afterAll(async () => {
  controlRealm?.close();
  if (session) {
    let cleanupError;
    try {
      await session.cleanup();
    } catch (error) {
      cleanupError = error;
    }
    if (!suiteFailed && !cleanupError && session.logPath)
      fs.rmSync(session.logPath, { force: true });
    if (cleanupError) throw cleanupError;
  }
});

afterEach(async ({ task }) => {
  /** @type {unknown[]} */
  const cleanupErrors = [];
  if (task.result?.state === "fail") {
    suiteFailed = true;
    try {
      await captureFailureArtifacts(task.name, task.result?.duration);
    } catch (error) {
      process.stderr.write(
        `Unable to capture Firefox failure artifacts: ${error instanceof Error ? error.stack || error.message : String(error)}\n`,
      );
    }
  }
  try {
    await resourceScope?.dispose();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    await harness?.endCase({
      preserveLocal: task.name === FIRST_INSTALL_TEST && task.result?.state !== "fail",
    });
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (cleanupErrors.length) {
    suiteFailed = true;
    if (task.result?.state !== "fail") {
      try {
        await captureFailureArtifacts(`${task.name} cleanup`, task.result?.duration);
      } catch (error) {
        process.stderr.write(
          `Unable to capture Firefox cleanup failure artifacts: ${error instanceof Error ? error.stack || error.message : String(error)}\n`,
        );
      }
    }
    throw new AggregateError(cleanupErrors, "Firefox E2E case cleanup failed");
  }
});

test("first install starts with a focused welcome", async () => {
  await waitForPageCondition(
    evalOptions,
    `browser.storage.local.get("welcomePendingVersion").then((stored) =>
      document.querySelector("#welcome-dialog")?.open === true &&
      document.activeElement === document.querySelector(".welcome-accept") &&
      stored.welcomePendingVersion === 1)`,
    { description: "Firefox first-install welcome dialog" },
  );
  const welcome = requireValue(
    await evaluateJson(
      evalOptions,
      `browser.storage.local.get("welcomePendingVersion").then((stored) =>
          JSON.stringify({
            open: document.querySelector("#welcome-dialog")?.open === true,
            focused: document.activeElement === document.querySelector(".welcome-accept"),
            pending: stored.welcomePendingVersion,
          }))`,
      objectOf({
        open: decodeBoolean,
        focused: decodeBoolean,
        pending: optional(decodeNumber),
      }),
    ),
    "Firefox first-install welcome dialog was not observed",
  );
  expect(welcome.pending).toBe(1);

  await evalOptions(`document.querySelector(".welcome-accept").click()`);
  await waitForPageCondition(
    evalOptions,
    `browser.storage.local.get("welcomePendingVersion").then((stored) =>
      !document.querySelector("#welcome-dialog") && stored.welcomePendingVersion === undefined)`,
    { description: "Firefox welcome dismissal" },
  );
});

test("background event page initialises cleanly", async () => {
  const state = await control.inspect();

  expect(state.browser).toBe("FIREFOX");
  expect(state.capabilities).toMatchObject({
    tabContextMenus: true,
    downloadFilenameSuggestion: false,
    downloadDeltaFilename: false,
    conflictActionPrompt: false,
    conflictRenameDetection: true,
    downloadRequestHeaders: true,
    notificationButtons: false,
    shortcutFileExtensions: false,
  });
  // No native prompt, but Save In emulates one from Firefox's rename.
  expect(state.promptConflictAction).toBe("prompt");
  // Event pages keep a real DOM (unlike Chrome's service worker)...
  expect(state.hasObjectUrl).toBe(true);
  expect((await control.logs.get()).some((entry) => entry.message === "init failed")).toBe(false);
});

test("structured control coalesces recovery for its missing dedicated target", async () => {
  await session.bidi.closeContext(CONTROL_PAGE_PATH);

  const [ready, stored] = await Promise.all([
    control.runtime.ready(),
    control.storage.local.get("contentClickToSave"),
  ]);
  expect(ready).toEqual({ type: "OK" });
  expect(stored).toBeTypeOf("object");
  expect(await controlRealm?.callFunction(`() => String(${CONTROL_READY_EXPRESSION})`)).toBe(
    "true",
  );
});

test("options page autosaves through Firefox host APIs", async () => {
  const original = await control.options.get("promptOnShift");
  const changed = !original;
  try {
    await waitForPageCondition(
      evalOptions,
      `(() => {
        const checkbox = document.querySelector("#promptOnShift");
        return document.readyState === "complete" && checkbox && !checkbox.disabled;
      })()`,
      { description: "Firefox options controls" },
    );
    // restoreOptions() runs last in the options init and is async, so on a slow
    // runner the checkbox can be enabled before init settles: a lone change then
    // fires before its autosave listener is wired, or the still-in-flight
    // restore resets the box under it. A checkbox autosaves immediately, so once
    // wiring and restore have settled a single dispatch sticks — re-dispatch,
    // pacing on the event-driven storage wait rather than a timer, until it does.
    const dispatchToggle = () =>
      evalOptions(
        `(() => {
          const checkbox = document.querySelector("#promptOnShift");
          checkbox.checked = ${JSON.stringify(changed)};
          checkbox.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        })()`,
      );
    let stored;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await dispatchToggle();
      stored = await control.storage.local
        .wait("promptOnShift", changed, 2500)
        .catch(() => undefined);
      if (stored === changed) break;
    }
    const state = { stored, live: await control.options.get("promptOnShift") };
    expect(state).toEqual({ stored: changed, live: changed });
  } finally {
    await control.options.set({ promptOnShift: original });
  }
});

test("event-page reload hydrates persisted options before replying", async () => {
  const original = await control.options.get("promptOnShift");
  const persisted = !original;
  try {
    await control.storage.local.set({ promptOnShift: persisted });
    await session.reloadBackgroundPage();
    expect(await control.options.get("promptOnShift")).toBe(persisted);
  } finally {
    await control.options
      .set({ promptOnShift: original })
      .catch(() => control.storage.local.set({ promptOnShift: original }).catch(() => {}));
  }
});

test("event-page cold start removes a stale Referer session rule", async () => {
  await control.dnr.updateSessionRules({
    removeRuleIds: [66000001],
    addRules: [
      {
        id: 66000001,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            {
              header: "Referer",
              operation: "set",
              value: "https://stale.example/",
            },
          ],
        },
        condition: {
          urlFilter: "|http://127.0.0.1/",
          resourceTypes: ["xmlhttprequest"],
        },
      },
    ],
  });
  await session.reloadBackgroundPage();
  const remaining = (await control.dnr.getSessionRules()).map((rule) => rule.id);
  expect(remaining).not.toContain(66_000_001);
});

test("event-page cold start recovers an interrupted in-flight fetch", async () => {
  await runInterruptedTransferRecoveryScenario({
    control,
    evaluate: evalBackground,
    restartBackground: () => session.reloadBackgroundPage(),
    filename: "interrupted-firefox.bin",
  });
});

test("download completes through the real pipeline", async () => {
  await control.background.startDownload({
    content: "firefox e2e content",
    suggestedFilename: "ff-smoke.txt",
    pageUrl: "https://example.com/",
  });
  const downloads = await waitForDownloads("ff-smoke");

  expect(downloads).toHaveLength(1);
  const completed = requireValue(downloads[0], "Firefox smoke download was not captured");
  expect(completed.state).toBe("complete");
  expect(fs.readFileSync(completed.filename, "utf8")).toBe("firefox e2e content");
});

/** @param {string} filename @param {string} description */
const waitForPrivateDownload = async (filename, description) => {
  const privatePath = path.join(session.downloadDir, "e2e", "private", `${filename}.txt`);
  await poll(
    () => (fs.existsSync(privatePath) && fs.statSync(privatePath).size > 0 ? true : null),
    {
      description,
    },
  );
  return [{ state: "complete", filename: privatePath }];
};

test("private context-menu saves isolate Last used to the private session", async () => {
  const privateWindow = await control.windows.create({ incognito: true, url: "about:blank" });
  try {
    await runPrivateContextScenario({
      control,
      waitForDownloads: (filename) =>
        waitForPrivateDownload(filename, "Firefox private download file"),
      filename: "private-firefox",
      privateWindowId: privateWindow.id,
    });
  } finally {
    await control.windows.remove(privateWindow.id);
    await control.storage.session.wait("siPrivateLastUsed", undefined);
  }
});

test("private activity persistence uses normal local state without leaving Private Browsing", async () => {
  const privateWindow = await control.windows.create({ incognito: true, url: "about:blank" });
  try {
    await runPrivateContextScenario({
      control,
      waitForDownloads: (filename) =>
        waitForPrivateDownload(filename, "Firefox persisted private download file"),
      filename: "private-persisted-firefox",
      privateWindowId: privateWindow.id,
      persistActivity: true,
    });
  } finally {
    await control.windows.remove(privateWindow.id);
  }
});

test("real Private Browsing activity stays out of routing, history, and automatic saves until opted in", async () => {
  await runPrivateBrowserActivityScenario({
    control,
    openPrivatePage: async (url) => {
      const opened = await control.windows.create({ incognito: true, url });
      const tab = await control.tabs.wait({ urlIncludes: "/private-browser" });
      const tabId = requireValue(tab.id, "Private Firefox tab has no id");
      const tabUrl = requireValue(tab.url, "Private Firefox tab has no URL");
      return {
        tabId,
        target: `127.0.0.1:${new URL(tabUrl).port}/private-browser`,
        close: async () => {
          await control.windows.remove(opened.id);
        },
      };
    },
    evaluatePrivatePage: (target, expression, timeoutMs) =>
      session.evaluateInTab(target, expression, timeoutMs),
    waitForFile: async (relativePath) => {
      const fullPath = path.join(session.downloadDir, relativePath);
      await poll(
        () => (fs.existsSync(fullPath) && fs.statSync(fullPath).size > 0 ? fullPath : null),
        {
          description: `Firefox private file ${relativePath}`,
        },
      );
      return fullPath;
    },
    filenamePrefix: "private-firefox-real",
  });
});

test("Save In filenames match live Firefox Content-Disposition behavior", async () => {
  await runContentDispositionScenario({
    control,
    downloadUsingBrowserFilename,
    waitForDownloadUrl,
  });
});

test("success notifications are created by the real download listener", async () => {
  try {
    await control.background.notificationCalls("reset");
    await Promise.all(
      Object.keys(await control.notifications.getAll()).map((id) =>
        control.notifications.clear(id),
      ),
    );
    await control.options.set({ notifyOnSuccess: true, notifyDuration: 0 });
    const beforeLog = (await control.logs.get()).length;

    await control.background.startDownload({
      content: "firefox notification content",
      suggestedFilename: "ff-notification-e2e.txt",
      pageUrl: "https://example.com/",
    });
    const downloads = await waitForDownloads("ff-notification-e2e");
    const download = requireValue(
      downloads.find((row) => row.state === "complete"),
      "Firefox notification download did not complete",
    );
    expect(download.id).toEqual(expect.any(Number));
    const notificationId = String(download.id);

    const notification = await control.background.waitForNotification(notificationId);
    if (!notification) throw new Error("Success notification call was not captured");
    expect(notification.message).toContain("ff-notification-e2e");
    const failures = (await control.logs.get())
      .slice(beforeLog)
      .filter((entry) => entry.message === "notification create failed");
    expect(failures).toEqual([]);
  } finally {
    await Promise.all(
      Object.keys(await control.notifications.getAll()).map((id) =>
        control.notifications.clear(id),
      ),
    );
    await control.storage.local.set({ notifyOnSuccess: false });
    await control.storage.local.remove("notifyDuration");
    await control.runtime.reset();
  }
});

test("options reset re-initialises", async () => {
  expect(await control.runtime.reset()).toEqual({
    type: "OK",
    body: { instanceId: expect.any(String), generation: expect.any(Number) },
  });
});

test("downloads receive the configured Referer header", async () => {
  /** @type {Array<{method: string, referer: string}>} */
  const receivedRequests = [];
  const body = "firefox referer protected content";
  const expectedHash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 12);
  const server = http.createServer((req, res) => {
    receivedRequests.push({ method: req.method || "", referer: req.headers.referer || "" });
    if (req.headers.referer !== referer) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("missing referer");
      return;
    }
    res.writeHead(200, { "Content-Type": "image/webp" });
    res.end(body);
  });
  const port = await listenLocal(server);
  const url = `http://127.0.0.1:${port}/referer-probe.txt`;
  const referer = "http://referrer.example/download-test";
  const previous = {
    setRefererHeader: await control.options.get("setRefererHeader"),
    setRefererHeaderFilter: await control.options.get("setRefererHeaderFilter"),
  };

  try {
    await control.options.set({
      setRefererHeader: true,
      setRefererHeaderFilter: "*://127.0.0.1/*",
    });
    await control.background.startDownload({
      url,
      pageUrl: referer,
      path: "e2e/referer-protected-firefox-:mimeext:-:sha256:.txt",
      suggestedFilename: "referer-probe-firefox.txt",
    });
    const rows = await waitForDownloads("referer-protected-firefox");
    const done = requireValue(
      rows.find((row) => row.state === "complete"),
      "Referer-protected Firefox download did not complete",
    );
    expect(receivedRequests.map(({ method }) => method)).toEqual(["HEAD", "GET"]);
    expect(receivedRequests.every(({ referer: observed }) => observed === referer)).toBe(true);
    expect(done.filename).toContain(`referer-protected-firefox-webp-${expectedHash}`);
    expect(fs.readFileSync(done.filename, "utf8")).toBe(body);
    const remainingRules = (await control.dnr.getSessionRules()).map((rule) => rule.id);
    expect(remainingRules).not.toContain(66_000_001);
  } finally {
    try {
      await control.options.set(previous);
    } finally {
      await closeLocal(server);
    }
  }
});

test("message-driven downloads work and never inherit a stale route", async () => {
  // Establish the stale-state precondition locally so this regression remains
  // meaningful when the test is isolated or reordered.
  const staleRoute = "filename: routeme\ninto: stale-message/renamed-:filename:";
  await control.options.set({ filenamePatterns: staleRoute });

  const response = await control.background.downloadMessage("ff message download", {
    pageUrl: "https://example.com/",
    srcUrl: "https://example.com/src.png",
    suggestedFilename: "ff-msg-download.txt",
  });
  expect(response.body.status).toBe("OK");
  const downloads = await waitForDownloads("ff-msg-download");
  expect(downloads).toHaveLength(1);
  expect(downloads.map((x) => x.state)).toEqual(["complete"]);
  const completed = requireValue(downloads[0], "Firefox message download was not captured");
  expect(completed.filename).toMatch(/ff-msg-download\.txt$/);
  expect(completed.filename).not.toMatch(/stale-message/);
});

test("a separately installed extension negotiates, authorizes, and routes a download", async () => {
  const callerId = "save-in-e2e-caller@example.invalid";
  const root = await session.rdp.getRoot();
  await session.rdp.installTemporaryAddon(
    root.addonsActor,
    path.resolve("test", "e2e", "fixtures", "external-caller"),
  );
  const callerActor = await session.rdp.findAddonActor(callerId);
  const callerConsole = await session.rdp.getConsoleActor(callerActor);

  await runExternalExtensionScenario({
    control,
    sendExternal: (message) =>
      session.rdp
        .evaluate(
          callerConsole,
          `browser.runtime.sendMessage(
            "{72d92df5-2aa0-4b06-b807-aa21767545cd}",
            ${JSON.stringify(message)}
          ).then((response) => JSON.stringify(response))`,
        )
        .then((value) => parseJson(value, decodeRecord)),
    callerId,
    waitForDownloads,
    filename: "external-firefox.bin",
  });
});

test("ordinary browser downloads can be tracked and experimentally rerouted on Firefox", async () => {
  /** @type {import("node:http").ServerResponse | undefined} */
  let heldNativeResponse;
  let nativeRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/native-ff.bin") {
      nativeRequests += 1;
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="native-ff.bin"',
      });
      // Keep the browser-owned request in flight until Firefox's experimental
      // route cancels it. The routed replacement is the second request.
      if (nativeRequests === 1) {
        heldNativeResponse = res;
        res.write("ordinary firefox download");
        return;
      }
      res.end("ordinary firefox download");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<a id="native" href="/native-ff.bin">download</a>');
  });
  const port = await listenLocal(server);
  const pageUrl = `http://127.0.0.1:${port}/`;
  const target = `127.0.0.1:${port}`;

  try {
    await control.options.set({
      trackBrowserDownloads: true,
      routeBrowserDownloadsFirefox: true,
      browserDownloadFilter: "*://127.0.0.1/*",
      filenamePatterns:
        "mime: ^application/octet-stream$\nreferrerdomain: ^127\\.0\\.0\\.1$\ninto: browser-routed/:filename:",
    });
    const created = await control.tabs.create({ url: pageUrl });
    await control.tabs.wait({
      ...(created.id === undefined ? {} : { id: created.id }),
      urlIncludes: target,
    });
    await session.evaluateInTab(target, `document.querySelector("#native").click()`);

    const rows = await waitForDownloads("browser-routed");
    expect(rows.some((row) => row.state === "complete")).toBe(true);
    expect(rows.some((row) => row.filename.includes("browser-routed"))).toBe(true);
    const observed = await control.history.wait({ context: "browser", status: "complete" });
    expect(observed.at(-1)).toMatchObject({ status: "complete", info: { context: "browser" } });
  } finally {
    heldNativeResponse?.destroy();
    await control.options.set({
      trackBrowserDownloads: false,
      routeBrowserDownloadsFirefox: false,
      browserDownloadFilter: "",
      filenamePatterns: "",
    });
    await closeLocal(server);
  }
});

test("page-generated blob downloads are routed on Firefox or left to the browser", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/html",
      // connect-src also governs the content script, so this page's bytes are
      // unreadable to it and the click must be left alone.
      ...(req.url === "/strict"
        ? { "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'" }
        : {}),
    });
    // Mint, click, and revoke in one task, as generated-download code does.
    res.end(`<button id="routed">routed</button><button id="native">native</button><button id="routed-strict">strict</button><button id="routed-detached">detached</button>
<script>
  for (const button of document.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob(["bytes for " + button.id], { type: "text/plain" }));
      link.download = "minted-" + button.id + ".txt";
      if (button.id === "routed-detached") {
        link.dispatchEvent(new MouseEvent("click"));
        return;
      }
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(link.href);
    });
  }
</script>`);
  });
  const port = await listenLocal(server);
  const origin = `127.0.0.1:${port}`;
  /** @param {string} id @param {string} [target] */
  const press = async (id, target = origin) => {
    const point = parseJson(
      await session.evaluateInTab(
        target,
        `(() => {
          const rect = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
          return JSON.stringify({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        })()`,
      ),
      objectOf({ x: decodeNumber, y: decodeNumber }),
    );
    await session.bidi.click(target, point.x, point.y);
  };

  try {
    await control.options.set({
      routeBlobDownloadsFirefox: true,
      browserDownloadFiltersEnabled: true,
      browserDownloadFilter: "blob:http://127.0.0.1/*",
      filenamePatterns:
        "pageurl: /maker$\nsourcedomain: ^127\\.0\\.0\\.1$\nfilename: ^minted-routed\ninto: e2e/generated/maker/:filename:\n\n" +
        "mime: ^text/plain$\nfilename: ^minted-routed\ninto: e2e/generated/:filename:",
    });
    /** @param {string} pathname */
    const open = async (pathname) => {
      const created = await control.tabs.create({ url: `http://${origin}${pathname}` });
      const tabId = requireValue(created.id, "generated-download tab missing");
      await control.tabs.wait({ id: tabId, urlIncludes: `${origin}${pathname}` });
      await control.tabs.waitContentReady(tabId);
      await control.tabs.update(tabId, { active: true });
    };
    await open("/");

    await press("routed");
    const routed = await waitForDownloads("minted-routed.txt");
    expect(routed).toHaveLength(1);
    expect(routed[0]?.state).toBe("complete");
    expect(routed[0]?.filename).toMatch(/e2e[\\/]generated[\\/]minted-routed\.txt$/);
    expect(fs.readFileSync(requireValue(routed[0]?.filename, "routed path"), "utf8")).toBe(
      "bytes for routed",
    );
    const observed = await control.history.wait({ context: "browser", status: "complete" });
    expect(observed.at(-1)).toMatchObject({
      status: "complete",
      info: { context: "browser", pageUrl: `http://${origin}/` },
      variables: { filename: "minted-routed.txt", mime: "text/plain" },
    });

    // FileSaver-style: the link is never attached, so only the browser's own
    // download reveals it. Exactly one copy may remain. The tab opened above
    // shares the origin, and must not answer for the page that made the file.
    await open("/maker");
    await press("routed-detached", `${origin}/maker`);
    await control.history.wait({
      finalFullPath: "e2e/generated/maker/minted-routed-detached.txt",
      status: "complete",
    });
    const nativeCopy = path.join(session.downloadDir, "minted-routed-detached.txt");
    // Removed before History reports the routed copy complete.
    expect(fs.existsSync(nativeCopy)).toBe(false);
    const detached = await waitForDownloads("minted-routed-detached");
    expect(detached).toHaveLength(1);
    expect(fs.readFileSync(requireValue(detached[0]?.filename, "detached path"), "utf8")).toBe(
      "bytes for routed-detached",
    );

    // No rule matches, and the page has already revoked its URL: the file must
    // still arrive, exactly once, where Firefox would have put it.
    await press("native", `${origin}/maker`);
    const native = await waitForDownloads("minted-native");
    expect(native).toHaveLength(1);
    expect(native[0]?.filename).not.toContain("generated");
    expect(fs.readFileSync(requireValue(native[0]?.filename, "native path"), "utf8")).toBe(
      "bytes for native",
    );

    // A rule matches, but the policy forbids reading the bytes.
    await open("/strict");
    await press("routed-strict", `${origin}/strict`);
    const strict = await waitForDownloads("minted-routed-strict");
    expect(strict).toHaveLength(1);
    expect(strict[0]?.filename).not.toContain("generated");
  } finally {
    await control.options.set({
      routeBlobDownloadsFirefox: false,
      browserDownloadFiltersEnabled: false,
      browserDownloadFilter: "",
      filenamePatterns: "",
    });
    await closeLocal(server);
  }
});

test("click-to-save rejects synthetic input and handles trusted single, double, and long clicks", async () => {
  const { server, port } = await startPageServer();
  const pageUrl = `http://127.0.0.1:${port}/`;
  const targetUrl = `127.0.0.1:${port}`;
  const previousContentClickToSave = await control.options.get("contentClickToSave");
  const previousContentClickToSaveCombo = await control.options.get("contentClickToSaveCombo");
  const previousContentClickToSaveBindings = await control.options.get(
    "contentClickToSaveBindings",
  );
  const previousContentClickToSaveLongPressMs = await control.options.get(
    "contentClickToSaveLongPressMs",
  );
  const previousFilenamePatterns = (await control.storage.local.get("filenamePatterns"))
    .filenamePatterns;

  try {
    // Enable click-to-save and reinitialise so the content script picks it up
    await control.options.set({
      contentClickToSave: true,
      contentClickToSaveBindings: "",
      contentClickToSaveCombo: 18,
    });

    const created = await control.tabs.create({ url: pageUrl });
    // Firefox reports the new tab's initial about:blank as complete, so an
    // id-only wait can return before the fixture URL is visible.
    const fixtureTab = await control.tabs.wait({
      ...(created.id === undefined ? {} : { id: created.id }),
      urlIncludes: targetUrl,
    });
    const fixtureTabId = requireValue(fixtureTab?.id, "click-to-save fixture tab missing");
    await control.tabs.waitContentReady(fixtureTabId);

    await session.evaluateInTab(
      targetUrl,
      `(() => {
        const alt = new KeyboardEvent("keydown", { keyCode: 18, bubbles: true });
        window.dispatchEvent(alt);
        const img = document.getElementById("img");
        img.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, buttons: 1 }));
        return "clicked";
      })()`,
    );

    const downloads = (await control.downloads.search()).filter(
      (item) => item.url === `${pageUrl}pic.png`,
    );
    expect(downloads).toHaveLength(0);

    await control.tabs.update(fixtureTabId, { active: true });
    const point = parseJson(
      await session.evaluateInTab(
        targetUrl,
        `(() => {
          const rect = document.getElementById("img").getBoundingClientRect();
          return JSON.stringify({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        })()`,
      ),
      objectOf({ x: decodeNumber, y: decodeNumber }),
    );
    await session.bidi.altClick(targetUrl, point.x, point.y);

    const trustedDownloads = await waitForDownloads("pic.png");
    expect(trustedDownloads.some((item) => item.state === "complete")).toBe(true);
    const trusted = requireValue(trustedDownloads.at(-1), "Trusted Firefox download was missing");
    expect(fs.readFileSync(trusted.filename)).toEqual(PNG);

    const longClickConfig = {
      contentClickToSaveBindings: JSON.stringify({
        version: 1,
        bindings: [{ gesture: "long-left-click", combo: "" }],
      }),
      contentClickToSaveLongPressMs: 500,
      filenamePatterns:
        "context: ^click$\ngesture: ^long-left-click$\ninto: e2e/long-click/:filename:",
    };
    const appliedLongClick = await control.runtime.send({
      type: "APPLY_CONFIG",
      body: { config: longClickConfig },
    });
    expect(appliedLongClick.body.applied).toMatchObject(longClickConfig);
    await session.evaluateInTab(
      targetUrl,
      `(() => {
        document.getElementById("image-link").href = "#opened";
        window.__saveInLongClickEvents = [];
        for (const type of ["mousedown", "mouseup", "click"]) {
          window.addEventListener(type, (event) => {
            window.__saveInLongClickEvents.push(type);
          }, true);
        }
        return true;
      })()`,
    );
    const longMouseId = "save-in-long-click";
    const longContext = await session.bidi.findContext(targetUrl);
    const performLongActions = (/** @type {Array<Record<string, unknown>>} */ actions) =>
      session.bidi.send("input.performActions", {
        context: longContext,
        actions: [
          {
            type: "pointer",
            id: longMouseId,
            parameters: { pointerType: "mouse" },
            actions,
          },
        ],
      });

    await performLongActions([
      { type: "pointerMove", x: point.x, y: point.y, duration: 0, origin: "viewport" },
      { type: "pointerDown", button: 0 },
      { type: "pointerUp", button: 0 },
    ]);
    expect(
      parseJson(
        await session.evaluateInTab(targetUrl, "JSON.stringify(window.__saveInLongClickEvents)"),
        arrayOf(decodeString),
      ),
    ).toEqual(["mousedown", "mouseup", "click"]);
    expect(await session.evaluateInTab(targetUrl, "location.hash")).toBe("#opened");
    await session.evaluateInTab(
      targetUrl,
      `history.replaceState(null, "", location.pathname); window.__saveInLongClickEvents = []; true`,
    );

    await performLongActions([
      { type: "pointerMove", x: point.x, y: point.y, duration: 0, origin: "viewport" },
      { type: "pointerDown", button: 0 },
    ]);
    const longClickDownloads = await waitForDownloads("long-click");
    const remountedLongClick = await control.runtime.send({
      type: "APPLY_CONFIG",
      body: { config: { contentClickToSaveLongPressMs: 550 } },
    });
    expect(remountedLongClick.body.applied).toMatchObject({ contentClickToSaveLongPressMs: 550 });
    await performLongActions([{ type: "pointerUp", button: 0 }]);
    expect(longClickDownloads).toHaveLength(1);
    expect(longClickDownloads[0]?.state).toBe("complete");
    expect(fs.readFileSync(requireValue(longClickDownloads[0]?.filename, "path"))).toEqual(PNG);
    const longEvents = parseJson(
      await session.evaluateInTab(targetUrl, "JSON.stringify(window.__saveInLongClickEvents)"),
      arrayOf(decodeString),
    );
    expect(longEvents.slice(0, 2)).toEqual(["mousedown", "mouseup"]);
    expect(await session.evaluateInTab(targetUrl, "location.hash")).toBe("");

    const doubleClickConfig = {
      contentClickToSaveBindings: JSON.stringify({
        version: 1,
        bindings: [{ gesture: "double-left-click", combo: "" }],
      }),
      filenamePatterns:
        "context: ^click$\ngesture: ^double-left-click$\ninto: e2e/double-click/:filename:",
    };
    const appliedDoubleClick = await control.runtime.send({
      type: "APPLY_CONFIG",
      body: { config: doubleClickConfig },
    });
    expect(appliedDoubleClick.body.applied).toMatchObject(doubleClickConfig);
    await session.evaluateInTab(
      targetUrl,
      `(() => {
        window.__saveInDoubleClickEvents = [];
        for (const type of ["mousedown", "click", "dblclick"]) {
          window.addEventListener(type, (event) => {
            window.__saveInDoubleClickEvents.push({ type, detail: event.detail, button: event.button });
            if (type === "click") event.preventDefault();
          }, true);
        }
        return true;
      })()`,
    );
    await session.bidi.doubleClick(targetUrl, point.x, point.y);
    const doubleClickEvents = parseJson(
      await session.evaluateInTab(targetUrl, "JSON.stringify(window.__saveInDoubleClickEvents)"),
      arrayOf(objectOf({ type: decodeString, detail: decodeNumber, button: decodeNumber })),
    );
    expect(doubleClickEvents).toEqual([
      { type: "mousedown", detail: 1, button: 0 },
      { type: "click", detail: 1, button: 0 },
    ]);
    const doubleClickDownloads = await waitForDownloads("double-click");
    expect(doubleClickDownloads).toHaveLength(1);
    expect(doubleClickDownloads[0]?.state).toBe("complete");
    expect(fs.readFileSync(requireValue(doubleClickDownloads[0]?.filename, "path"))).toEqual(PNG);

    // #15: two bindings of one mouse action with different keys route to two
    // folders through keys:, which only the binding that fired can supply.
    const keysConfig = {
      contentClickToSaveBindings: JSON.stringify({
        version: 1,
        bindings: [
          { gesture: "left-click", combo: "Alt" },
          { gesture: "left-click", combo: "Ctrl+Shift" },
        ],
      }),
      filenamePatterns: [
        "keys: ^alt$",
        "into: e2e/keys-alt/:filename:",
        "",
        "keys: ^ctrl\\+shift$",
        "into: e2e/keys-ctrl-shift/:filename:",
      ].join("\n"),
    };
    const appliedKeys = await control.runtime.send({
      type: "APPLY_CONFIG",
      body: { config: keysConfig },
    });
    expect(appliedKeys.body.applied).toMatchObject(keysConfig);
    const keysContext = await session.bidi.findContext(targetUrl);
    // WebDriver key values: Shift U+E008, Control U+E009, Alt U+E00A. Key and
    // pointer sources advance tick by tick, so every key is down before the
    // press and released only after it.
    const keyedClick = (/** @type {string[]} */ keys) =>
      session.bidi.send("input.performActions", {
        context: keysContext,
        actions: [
          {
            type: "key",
            id: "save-in-keys",
            actions: [
              ...keys.map((value) => ({ type: "keyDown", value })),
              { type: "pause", duration: 0 },
              { type: "pause", duration: 0 },
              { type: "pause", duration: 0 },
              ...keys.toReversed().map((value) => ({ type: "keyUp", value })),
            ],
          },
          {
            type: "pointer",
            id: "save-in-keys-mouse",
            parameters: { pointerType: "mouse" },
            actions: [
              ...keys.map(() => ({ type: "pause", duration: 0 })),
              { type: "pointerMove", x: point.x, y: point.y, duration: 0, origin: "viewport" },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
          },
        ],
      });
    await keyedClick(["\uE00A"]);
    const altDownloads = await waitForDownloads("keys-alt");
    await keyedClick(["\uE009", "\uE008"]);
    const ctrlShiftDownloads = await waitForDownloads("keys-ctrl-shift");
    expect(altDownloads).toHaveLength(1);
    expect(altDownloads[0]?.filename).toMatch(/e2e[\\/]keys-alt[\\/]pic\.png$/);
    expect(ctrlShiftDownloads).toHaveLength(1);
    expect(ctrlShiftDownloads[0]?.filename).toMatch(/e2e[\\/]keys-ctrl-shift[\\/]pic\.png$/);
  } finally {
    try {
      await control.options.set({
        contentClickToSave: previousContentClickToSave,
        contentClickToSaveBindings: previousContentClickToSaveBindings,
        contentClickToSaveCombo: previousContentClickToSaveCombo,
        contentClickToSaveLongPressMs: previousContentClickToSaveLongPressMs,
        filenamePatterns:
          typeof previousFilenamePatterns === "string" ? previousFilenamePatterns : "",
      });
      const fixtureIds = (await control.tabs.query())
        .filter((tab) => tab.url?.includes(targetUrl))
        .flatMap((tab) => (tab.id === undefined ? [] : [tab.id]));
      if (fixtureIds.length) await control.tabs.remove(fixtureIds);
    } finally {
      await closeLocal(server);
    }
  }
});

test("click gestures on a link save without the native action", async () => {
  // Measured for this case (Firefox 152, BiDi input): a synthesized middle
  // click on a link opens it in a new tab unless content cancels `auxclick`,
  // and a synthesized right click delivers a cancelable `contextmenu` — the
  // defaults the matched gesture must cancel alongside its own mousedown.
  // The page registers its observers at parse time, before the content
  // script, so it still sees suppressed events; defaultPrevented is read in
  // a queued task because the extension's capture listener runs later.
  const server = http.createServer((req, res) => {
    if (req.url === "/pic.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG);
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<html><body style="margin:0">
        <a id="lnk" href="/pic.png" style="display:block;width:200px;height:60px">save target</a>
        <script>
          window.__saveInGestureEvents = [];
          for (const type of ["auxclick", "contextmenu", "click"]) {
            window.addEventListener(type, (event) => {
              window.__saveInGestureEvents.push({ type, event });
            }, true);
          }
        </script></body></html>`);
    }
  });
  const port = await listenLocal(server);
  const pageUrl = `http://127.0.0.1:${port}/`;
  const targetUrl = `127.0.0.1:${port}`;
  const previousStoredPatterns = (await control.storage.local.get("filenamePatterns"))
    .filenamePatterns;
  const previousOptions = {
    contentClickToSave: await control.options.get("contentClickToSave"),
    contentClickToSaveBindings: await control.options.get("contentClickToSaveBindings"),
    filenamePatterns: typeof previousStoredPatterns === "string" ? previousStoredPatterns : "",
  };

  const clickWithButton = async (
    /** @type {number} */ button,
    /** @type {{x: number, y: number}} */ point,
  ) => {
    const context = await session.bidi.findContext(targetUrl);
    await session.bidi.send("input.performActions", {
      context,
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", x: point.x, y: point.y, duration: 0, origin: "viewport" },
            { type: "pointerDown", button },
            { type: "pointerUp", button },
          ],
        },
      ],
    });
  };

  try {
    await control.options.set({
      contentClickToSave: true,
      contentClickToSaveBindings: JSON.stringify({
        version: 1,
        bindings: [
          { gesture: "middle-click", combo: "" },
          { gesture: "right-click", combo: "" },
          { gesture: "left-click", combo: "" },
        ],
      }),
      // The default links:true content option resolves the enclosing link.
      filenamePatterns: [
        "context: ^click$",
        "gesture: ^middle-click$",
        "into: e2e/middle-gesture/:filename:",
        "",
        "context: ^click$",
        "gesture: ^right-click$",
        "into: e2e/right-gesture/:filename:",
        "",
        "context: ^click$",
        "gesture: ^left-click$",
        "into: e2e/left-gesture/:filename:",
      ].join("\n"),
    });

    const created = await control.tabs.create({ url: pageUrl });
    const fixtureTab = await control.tabs.wait(
      created.id === undefined ? { urlIncludes: targetUrl } : { id: created.id },
    );
    const fixtureTabId = requireValue(fixtureTab.id, "gesture fixture tab missing");
    await control.tabs.waitContentReady(fixtureTabId);
    await control.tabs.update(fixtureTabId, { active: true });
    const tabsBefore = (await control.tabs.query()).length;

    const point = parseJson(
      await session.evaluateInTab(
        targetUrl,
        `(() => {
          const rect = document.getElementById("lnk").getBoundingClientRect();
          return JSON.stringify({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        })()`,
      ),
      objectOf({ x: decodeNumber, y: decodeNumber }),
    );

    await clickWithButton(1, point);
    const middleDownloads = await waitForDownloads("middle-gesture");
    expect(middleDownloads).toHaveLength(1);
    expect(middleDownloads[0]?.state).toBe("complete");
    expect(fs.readFileSync(requireValue(middleDownloads[0]?.filename, "path"))).toEqual(PNG);

    await clickWithButton(2, point);
    const rightDownloads = await waitForDownloads("right-gesture");
    expect(rightDownloads).toHaveLength(1);
    expect(rightDownloads[0]?.state).toBe("complete");

    // A left click still delivers `click` after its canceled mousedown; left
    // alone, that click follows the link and replaces the page being saved from.
    await clickWithButton(0, point);
    const leftDownloads = await waitForDownloads("left-gesture");
    expect(leftDownloads).toHaveLength(1);
    expect(leftDownloads[0]?.state).toBe("complete");

    // An in-page navigation changes the page's address without a new document.
    // The gesture must still reach its rule afterwards: the background accepts
    // gesture, keys, and CSS evidence only from the page the sender is on.
    await session.evaluateInTab(targetUrl, `history.pushState({}, "", "/moved"), true`);
    await clickWithButton(0, point);
    await control.downloads.wait({
      filenameIncludes: "left-gesture",
      minimumComplete: 2,
      timeoutMs: 10000,
    });

    // defaultPrevented is read here, after the dispatches completed: a
    // microtask checkpoint runs between listeners, so any deferred read
    // queued by this early observer would still run before the extension's
    // later-registered capture listener called preventDefault.
    const observed = parseJson(
      await session.evaluateInTab(
        targetUrl,
        `JSON.stringify(window.__saveInGestureEvents.map(({ type, event }) =>
          ({ type, button: event.button, prevented: event.defaultPrevented })))`,
      ),
      arrayOf(objectOf({ type: decodeString, button: decodeNumber, prevented: decodeBoolean })),
    );
    // The middle click's auxclick (new-tab default) and the right click's
    // contextmenu (menu default) were both canceled by the extension.
    expect(observed).toContainEqual({ type: "auxclick", button: 1, prevented: true });
    expect(observed).toContainEqual({ type: "contextmenu", button: 2, prevented: true });
    expect(observed).toContainEqual({ type: "click", button: 0, prevented: true });
    expect(observed.filter((event) => event.prevented === false)).toEqual([]);

    // The saved link did not also open: the page stayed put and no tab opened.
    const tabs = await control.tabs.query();
    expect(tabs.length).toBe(tabsBefore);
    expect(tabs.filter((tab) => tab.url?.includes("pic.png"))).toEqual([]);
  } finally {
    try {
      await control.options.set(previousOptions);
      const fixtureIds = (await control.tabs.query())
        .filter((tab) => tab.url?.includes(targetUrl))
        .flatMap((tab) => (tab.id === undefined ? [] : [tab.id]));
      if (fixtureIds.length) await control.tabs.remove(fixtureIds);
    } finally {
      await closeLocal(server);
    }
  }
});

test("automatic Page Sources routes initial and live matches and enforces the visit limit", async () => {
  const { server, port } = await startSourcePanelServer();
  const target = `localhost:${port}/automatic-sources`;
  const pageUrl = `http://${target}`;
  const previous = await control.storage.local.get([
    "autoDownloadEnabled",
    "autoDownloadLive",
    "autoDownloadMaxPerPage",
    "filenamePatterns",
  ]);
  const automaticKeys = [
    "autoDownloadEnabled",
    "autoDownloadLive",
    "autoDownloadMaxPerPage",
    "filenamePatterns",
  ];
  const missingAutomaticKeys = automaticKeys.filter((key) => !(key in previous));

  try {
    await control.options.set({
      autoDownloadEnabled: true,
      autoDownloadLive: true,
      autoDownloadMaxPerPage: 3,
      filenamePatterns: `url: .*
into: e2e/ordinary-should-not-match/

context: ^auto$
pageurl: ^http://localhost:${port}/automatic-sources$
sourcekind: ^image$
sourceurl: \\.png$
into: e2e/automatic-firefox/:filename:`,
    });
    const created = await control.tabs.create({ url: pageUrl });
    await control.tabs.wait({
      ...(created.id === undefined ? {} : { id: created.id }),
      urlIncludes: target,
    });
    const completed = await control.downloads.wait({
      filenameIncludes: "automatic-firefox",
      minimumComplete: 2,
      timeoutMs: 10000,
    });
    expect(completed.filter((row) => row.state === "complete")).toHaveLength(2);
    expect(completed.every((row) => !row.filename.includes("ordinary-should-not-match"))).toBe(
      true,
    );

    await session.evaluateInTab(
      target,
      `(() => {
        for (const name of ["late.png", "over-limit.png"]) {
          const image = document.createElement("img");
          image.src = "/" + name;
          document.body.append(image);
        }
        return true;
      })()`,
    );
    await waitForDownloadUrl(`http://localhost:${port}/late.png`);
    const rows = (await control.downloads.search()).filter(
      (item) => item.url === `http://localhost:${port}/over-limit.png`,
    );
    expect(rows).toHaveLength(0);
    await checkAutomaticPreview(evalOptions, pageUrl, "automatic-firefox");
  } finally {
    await Promise.all([
      control.storage.local.set(previous),
      control.storage.local.remove(missingAutomaticKeys),
    ]);
    const fixtureIds = (await control.tabs.query())
      .filter((tab) => tab.url?.includes(target))
      .map((tab) => tab.id)
      .filter((id) => id !== undefined);
    if (fixtureIds.length) await control.tabs.remove(fixtureIds);
    await control.runtime.reset();
    await closeLocal(server);
  }
});

test("automatic scan phase B adopts a linked document and a background image only when their options are on", async () => {
  const { server, port } = await startSourcePanelServer();
  const target = `localhost:${port}/automatic-sources`;
  const pageUrl = `http://${target}`;
  const automaticKeys = [
    "autoDownloadEnabled",
    "autoDownloadLive",
    "autoDownloadDocuments",
    "autoDownloadBackgrounds",
    "autoDownloadMaxPerPage",
    "filenamePatterns",
  ];
  const previous = await control.storage.local.get(automaticKeys);
  const missingAutomaticKeys = automaticKeys.filter((key) => !(key in previous));

  try {
    await control.options.set({
      autoDownloadEnabled: true,
      autoDownloadLive: false,
      autoDownloadDocuments: true,
      autoDownloadBackgrounds: true,
      autoDownloadMaxPerPage: 3,
      filenamePatterns: `context: ^auto$
pageurl: ^http://localhost:${port}/automatic-sources$
sourcekind: ^document$
sourceurl: doc\\.pdf$
into: e2e/automatic-phase-b-firefox/:filename:

context: ^auto$
pageurl: ^http://localhost:${port}/automatic-sources$
sourcekind: ^image$
sourceurl: bg\\.png$
into: e2e/automatic-phase-b-firefox/:filename:`,
    });
    const created = await control.tabs.create({ url: pageUrl });
    await control.tabs.wait({
      ...(created.id === undefined ? {} : { id: created.id }),
      urlIncludes: target,
    });
    const completed = await control.downloads.wait({
      filenameIncludes: "automatic-phase-b-firefox",
      minimumComplete: 2,
      timeoutMs: 10000,
    });
    expect(completed.filter((row) => row.state === "complete")).toHaveLength(2);
    expect(completed.some((row) => row.filename.endsWith("doc.pdf"))).toBe(true);
    expect(completed.some((row) => row.filename.endsWith("bg.png"))).toBe(true);
  } finally {
    await Promise.all([
      control.storage.local.set(previous),
      control.storage.local.remove(missingAutomaticKeys),
    ]);
    const fixtureIds = (await control.tabs.query())
      .filter((tab) => tab.url?.includes(target))
      .map((tab) => tab.id)
      .filter((id) => id !== undefined);
    if (fixtureIds.length) await control.tabs.remove(fixtureIds);
    await control.runtime.reset();
    await closeLocal(server);
  }
});

test("automatic scan phase C adopts an inline data: image and names it by its parsed mediatype", async () => {
  const { server, port } = await startSourcePanelServer();
  const target = `localhost:${port}/automatic-data-sources`;
  const pageUrl = `http://${target}`;
  const automaticKeys = [
    "autoDownloadEnabled",
    "autoDownloadLive",
    "autoDownloadDataUrls",
    "autoDownloadMaxPerPage",
    "filenamePatterns",
  ];
  const previous = await control.storage.local.get(automaticKeys);
  const missingAutomaticKeys = automaticKeys.filter((key) => !(key in previous));

  try {
    await control.options.set({
      autoDownloadEnabled: true,
      autoDownloadLive: false,
      autoDownloadDataUrls: true,
      autoDownloadMaxPerPage: 3,
      // The inline data:image/png source has no path, so :mimeext: resolves from
      // the mediatype the background parses out of the data: URL header.
      filenamePatterns: `context: ^auto$
pageurl: ^http://localhost:${port}/automatic-data-sources$
sourcekind: ^image$
sourceurl: ^data:image/png
into: e2e/automatic-phase-c-firefox/inline.:mimeext:`,
    });
    const created = await control.tabs.create({ url: pageUrl });
    await control.tabs.wait({
      ...(created.id === undefined ? {} : { id: created.id }),
      urlIncludes: target,
    });
    const completed = await control.downloads.wait({
      filenameIncludes: "automatic-phase-c-firefox",
      minimumComplete: 1,
      timeoutMs: 10000,
    });
    expect(completed.filter((row) => row.state === "complete")).toHaveLength(1);
    expect(completed.some((row) => row.filename.endsWith("inline.png"))).toBe(true);
  } finally {
    await Promise.all([
      control.storage.local.set(previous),
      control.storage.local.remove(missingAutomaticKeys),
    ]);
    const fixtureIds = (await control.tabs.query())
      .filter((tab) => tab.url?.includes(target))
      .map((tab) => tab.id)
      .filter((id) => id !== undefined);
    if (fixtureIds.length) await control.tabs.remove(fixtureIds);
    await control.runtime.reset();
    await closeLocal(server);
  }
});

test("script-media permission discovers hidden fetches, saves the whole file, and revokes cleanly", async () => {
  const { server, port, visitRoutes } = await startSourcePanelServer();
  const pageMatch = `localhost:${port}/script-media-sources`;
  const pageTarget = `localhost:${port}`;
  const pageUrl = `http://${pageMatch}`;
  const automaticKeys = [
    "autoDownloadEnabled",
    "autoDownloadLive",
    "autoDownloadScriptMedia",
    "autoDownloadMaxPerPage",
    "filenamePatterns",
  ];
  const previous = await control.storage.local.get(automaticKeys);
  const missingAutomaticKeys = automaticKeys.filter((key) => !(key in previous));

  try {
    await evalOptions(`browser.permissions.remove({ permissions: ["webRequest"] })`);
    await control.storage.local.set({
      sourcePanelEnabled: true,
      sourcePanelLive: true,
      sourcePanelPreviews: false,
      sourcePanelBackgrounds: false,
      sourcePanelResourceHints: false,
      sourcePanelLinks: false,
      sourcePanelScriptMedia: false,
      // The same frame traffic feeds automatic saves: the rule matches both
      // the segment and the manifest, so only the whole-file filter decides.
      autoDownloadEnabled: true,
      autoDownloadLive: true,
      autoDownloadScriptMedia: true,
      autoDownloadMaxPerPage: 5,
      filenamePatterns: `context: ^auto$
pageurl: ^http://localhost:${port}/script-media-sources$
sourcekind: ^(?:stream|video)$
sourceurl: /script-
into: e2e/script-media-auto-firefox/:filename:`,
    });
    await control.runtime.reset();
    await reloadOptionsPage();
    await evalOptions(`document.querySelector(".welcome-accept")?.click()`);
    await waitForPageCondition(
      evalOptions,
      `!document.querySelector("#welcome-dialog") &&
        Boolean(document.querySelector("#tab-section-page-sources"))`,
      { description: "Firefox options ready for Page Sources" },
    );
    await evalOptions(`document.querySelector("#tab-section-page-sources")?.click()`);
    await waitForPageCondition(
      evalOptions,
      `document.querySelector("#tab-section-page-sources")?.getAttribute("aria-selected") ===
        "true"`,
      { description: "Firefox Page Sources options tab" },
    );

    const point = parseJson(
      await evalOptions(`JSON.stringify((() => {
        const checkbox = document.querySelector("#sourcePanelScriptMedia");
        checkbox.scrollIntoView({ block: "center" });
        const rect = checkbox.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })())`),
      objectOf({ x: decodeNumber, y: decodeNumber }),
    );
    const context = await session.bidi.findContext("src/options/options.html");
    await Promise.all([
      evalOptions(`new Promise((resolve, reject) => {
        const permission = { permissions: ["webRequest"] };
        const timeout = AbortSignal.timeout(8000);
        let settled = false;
        const finish = (callback) => {
          if (settled) return;
          settled = true;
          browser.permissions.onAdded.removeListener(onAdded);
          timeout.removeEventListener("abort", onTimeout);
          callback();
        };
        const onAdded = (added) => {
          if (added.permissions?.includes("webRequest")) finish(() => resolve(true));
        };
        const onTimeout = () => finish(() => reject(
          new Error("Timed out waiting for Firefox script-media permission")
        ));
        browser.permissions.onAdded.addListener(onAdded);
        timeout.addEventListener("abort", onTimeout, { once: true });
        browser.permissions.contains(permission).then((held) => {
          if (held) finish(() => resolve(true));
        }, (error) => finish(() => reject(error)));
      })`),
      control.storage.local.wait("sourcePanelScriptMedia", true),
      session.bidi.send("input.performActions", {
        context,
        actions: [
          {
            type: "pointer",
            id: "script-media-permission",
            parameters: { pointerType: "mouse" },
            actions: [
              { type: "pointerMove", x: point.x, y: point.y, duration: 0, origin: "viewport" },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
          },
        ],
      }),
    ]);
    await waitForPageCondition(
      evalOptions,
      `(() => {
        const label = document.querySelector("#sourcePanelScriptMedia")?.labels?.item(0)
          ?.textContent?.trim();
        return Boolean(label) &&
          [...document.querySelectorAll("#saved-change-popover li")]
            .some((item) => item.textContent?.includes(label));
      })()`,
      { description: "Firefox script-media option save acknowledgement" },
    );
    expect(await control.options.get("sourcePanelScriptMedia")).toBe(true);
    // The background restores the shared open state to the tab, through its
    // own queue, when the tab finishes loading, becomes active, or its content
    // script announces itself. Those restores are not ordered with this test's
    // direct open message, so one that read the closed state first can close
    // the panel after it opened. Writing the open state before the tab exists
    // makes every restore agree with the open message.
    await control.storage.session.set({ sourcePanelOpen: true });
    const tab = await control.tabs.create({ url: pageUrl, active: true });
    const ready = await control.tabs.wait(
      tab.id === undefined ? { urlIncludes: pageMatch } : { id: tab.id },
    );
    const tabId = requireValue(tab.id ?? ready.id, "script-media fixture tab missing");
    await control.tabs.update(tabId, { active: true });
    await waitForPageCondition(
      (expression, timeoutMs) => session.evaluateInTab(pageTarget, expression, timeoutMs),
      "document.readyState === 'complete'",
      { description: "Firefox script-media fixture" },
    );
    const collectorPersisted = evalOptions(`new Promise((resolve, reject) => {
      const key = "siScriptMediaByTab";
      const timeout = AbortSignal.timeout(8000);
      let settled = false;
      const finish = (callback) => {
        if (settled) return;
        settled = true;
        browser.storage.onChanged.removeListener(onChanged);
        timeout.removeEventListener("abort", onTimeout);
        callback();
      };
      const matches = (record) => Object.values(record?.[key] ?? {}).some((entries) =>
        Array.isArray(entries) &&
        entries.some((entry) => entry?.url?.endsWith("/script-only.m3u8"))
      );
      const onChanged = (changes, area) => {
        if (area === "session" && matches({ [key]: changes[key]?.newValue })) {
          finish(() => resolve(true));
        }
      };
      const onTimeout = () => finish(() => reject(
        new Error("Timed out waiting for Firefox script-media collector persistence")
      ));
      browser.storage.onChanged.addListener(onChanged);
      timeout.addEventListener("abort", onTimeout, { once: true });
      browser.storage.session.get(key).then((stored) => {
        if (matches(stored)) finish(() => resolve(true));
      }, (error) => finish(() => reject(error)));
    })`);
    await Promise.all([
      collectorPersisted,
      session.evaluateInTab(
        pageTarget,
        `new Promise((resolve, reject) => {
          const frame = document.createElement("iframe");
          frame.hidden = true;
          // An MSE-style fragmented-MP4 segment first, then the manifest, so a
          // wrongly adopted segment would be queued ahead of the manifest's save.
          frame.onload = () => frame.contentWindow.fetch("/script-seg-1.mp4")
            .then(() => frame.contentWindow.fetch("/script-only.m3u8"))
            .then(() => resolve(true), reject);
          frame.onerror = () => reject(new Error("Script-media frame failed to load"));
          frame.src = "/script-media-frame";
          document.body.append(frame);
        })`,
      ),
      control.tabs.sendMessage(tabId, { type: "SET_SOURCE_PANEL", body: { open: true } }),
    ]);
    await waitForPageCondition(
      (expression) => session.evaluateInTab(pageTarget, expression),
      `[...document.querySelector("#save-in-source-panel")?.shadowRoot
        ?.querySelectorAll(".name") ?? []]
        .some((element) => element.textContent === "script-only.m3u8")`,
      { description: "subframe-loaded HLS source in Firefox Page Sources" },
    );
    // Exactly one automatic save: the manifest. The segment was fetched first,
    // so had it been adopted it would already be among these rows.
    const saved = await control.downloads.wait({
      filenameRegex: "script-media-auto-firefox",
      minimumComplete: 1,
      timeoutMs: 10000,
    });
    expect(saved.map((row) => row.filename.split(/[\\/]/).at(-1))).toEqual(["script-only.m3u8"]);
    await runScriptMediaVisitScenario({
      control,
      routes: visitRoutes,
      tabId,
      origin: `http://localhost:${port}`,
      folder: "e2e/script-media-visit-firefox",
      evalPage: (target, expression) => session.evaluateInTab(target, expression),
    });

    const optionReverted = control.storage.local.wait("sourcePanelScriptMedia", false);
    expect(await evalOptions(`browser.permissions.remove({ permissions: ["webRequest"] })`)).toBe(
      true,
    );
    await optionReverted;
  } finally {
    await evalOptions(`browser.permissions.remove({ permissions: ["webRequest"] })`).catch(
      () => {},
    );
    await Promise.all([
      control.storage.session.set({ sourcePanelOpen: false }),
      control.storage.local.set({
        ...previous,
        sourcePanelEnabled: false,
        sourcePanelScriptMedia: false,
      }),
      control.storage.local.remove(missingAutomaticKeys),
    ]);
    const fixtureIds = (await control.tabs.query())
      .filter((tab) => tab.url?.includes(`localhost:${port}/script-media-sources`))
      .map((tab) => tab.id)
      .filter((id) => id !== undefined);
    if (fixtureIds.length) await control.tabs.remove(fixtureIds);
    await control.runtime.reset();
    await closeLocal(server);
  }
});

test("Page Sources discovers, updates live, and restores across tabs", async () => {
  const { server, port } = await startSourcePanelServer();
  const firstMatch = `localhost:${port}/sources-one`;
  const secondMatch = `localhost:${port}/sources-two`;
  const firstTarget = `localhost:${port}`;
  const secondTarget = `localhost:${port}`;
  const firstUrl = `http://${firstMatch}`;
  const secondUrl = `http://${secondMatch}`;

  try {
    await control.storage.local.set({
      sourcePanelEnabled: true,
      sourcePanelLive: true,
      sourcePanelPreviews: false,
      sourcePanelBackgrounds: false,
      sourcePanelResourceHints: false,
      sourcePanelLinks: false,
    });
    await control.runtime.reset();
    // As in the script-media case: the background restores the shared open
    // state to the tab through its own queue, unordered with the direct open
    // message below, so the state is written before the tab exists.
    await control.storage.session.set({ sourcePanelOpen: true });
    const created = await control.tabs.create({ url: firstUrl });
    await control.tabs.wait(
      created.id === undefined ? { urlIncludes: firstMatch } : { id: created.id },
    );
    await poll(
      async () => {
        try {
          return (await session.evaluateInTab(
            firstTarget,
            "document.readyState === 'complete'",
          )) === true
            ? true
            : null;
        } catch {
          return null;
        }
      },
      { description: "Firefox Page Sources fixture target" },
    );
    const [discoveryJson] = await Promise.all([
      session.evaluateInTab(
        firstTarget,
        appendImageAndWaitForSourceExpression("/late.png", "late.png", ["second.png", "first.png"]),
      ),
      (async () => {
        const tab = (await control.tabs.query()).find((candidate) =>
          candidate.url?.includes(firstMatch),
        );
        if (tab?.id === undefined) throw new Error("Page Sources fixture tab missing");
        await control.tabs.sendMessage(tab.id, { type: "SET_SOURCE_PANEL", body: { open: true } });
      })(),
    ]);
    const discovery = parseJson(
      discoveryJson,
      objectOf({ initial: arrayOf(decodeString), current: arrayOf(decodeString) }),
    );
    expect(discovery.initial).toEqual(["second.png", "first.png"]);
    expect(discovery.current).toContain("late.png");

    await session.evaluateInTab(
      firstTarget,
      `(() => {
        const rows = [...document.querySelector("#save-in-source-panel").shadowRoot
          .querySelectorAll(".row")];
        const row = rows.find((candidate) => candidate.querySelector(".name")?.textContent === "first.png");
        row?.querySelector(".actions .primary-action")?.click();
        return Boolean(row);
      })()`,
    );
    expect(await waitForDownloadUrl(`http://localhost:${port}/first.png`)).toMatch(/first\.png$/);

    // Another site's player: only the script Save In adds to frames can see it.
    await session.evaluateInTab(
      firstTarget,
      embedPlayerAndSaveExpression(`http://127.0.0.1:${port}/embed`, "embedded.mp4"),
    );
    expect(await waitForDownloadUrl(`http://127.0.0.1:${port}/embedded.mp4`)).toMatch(
      /embedded\.mp4$/,
    );

    const first = (await control.tabs.query()).find((tab) => tab.url?.includes(firstMatch));
    if (first?.id !== undefined) await control.tabs.remove(first.id);
    const second = await control.tabs.create({ url: secondUrl, active: true });
    await control.tabs.wait(
      second.id === undefined ? { urlIncludes: secondMatch } : { id: second.id },
    );
    await poll(
      async () => {
        try {
          return (await session.evaluateInTab(
            secondTarget,
            "!!document.querySelector('#save-in-source-panel')?.shadowRoot",
          )) === true
            ? true
            : null;
        } catch {
          return null;
        }
      },
      { description: "Firefox Page Sources restored on activated tab" },
    );
  } finally {
    await Promise.all([
      control.storage.session.set({ sourcePanelOpen: false }),
      control.storage.local.set({ sourcePanelEnabled: false }),
    ]);
    const fixtureIds = (await control.tabs.query())
      .filter((tab) => tab.url?.includes(`:${port}/sources-`))
      .map((tab) => tab.id)
      .filter((id) => id !== undefined);
    if (fixtureIds.length) await control.tabs.remove(fixtureIds);
    await control.runtime.reset();
    await closeLocal(server);
  }
});

registerSharedBrowserCases({
  control,
  evaluate: evalBackground,
  evaluateOptions: evalOptions,
  evaluatePage: (target, expression) => session.evaluateInTab(target, expression),
  clickPage: async (target, x, y) =>
    session.bidi.send("input.performActions", {
      context: await session.bidi.findContext(target),
      actions: [
        {
          type: "pointer",
          id: "save-in-page-click",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", x, y, duration: 0, origin: "viewport" },
            { type: "pointerDown", button: 0 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    }),
  waitForDownloads,
  waitForLog,
  downloadDir: () => session.downloadDir,
  browserLabel: "firefox",
  browserProcess: () => session?.proc,
  routingContent: "ff routed content",
  symlinkSupported: true,
  reloadOptions: reloadOptionsPage,
});

test("history and the debug log record a self-contained download", async () => {
  const [beforeHistory, beforeLog] = await Promise.all([control.history.get(), control.logs.get()]);
  await control.background.startDownload({
    content: "firefox history e2e content",
    suggestedFilename: "ff-history-e2e.txt",
    pageUrl: "https://example.com/",
  });
  await waitForDownloads("ff-history-e2e");

  const [history, log] = await Promise.all([control.history.get(), control.logs.get()]);
  const matchingHistory = history.filter((entry) =>
    String(entry.finalFullPath).includes("ff-history-e2e"),
  );
  const matchingRequests = log
    .slice(beforeLog.length)
    .filter(
      (entry) =>
        entry.message === "download requested" &&
        JSON.stringify(entry.data).includes("ff-history-e2e"),
    );

  expect(history.length).toBeGreaterThan(beforeHistory.length);
  expect(matchingHistory).toHaveLength(1);
  expect(matchingRequests).toHaveLength(1);
});

// Firefox has no "skip" and no "prompt" conflict action. Save In reads the
// "name(1).ext" Firefox picks for a file that already exists on disk — here one
// the browser never downloaded — and discards that copy before it is kept.
test("an existing file is skipped or asked about instead of saved again", async () => {
  const directory = path.join(session.downloadDir, "e2e");
  fs.mkdirSync(directory, { recursive: true });
  const stamp = Date.now();
  /** @param {string} prefix */
  const filesNamed = (prefix) =>
    fs.readdirSync(directory).filter((name) => name.startsWith(prefix));

  const skipped = `exists-skip-${stamp}.txt`;
  fs.writeFileSync(path.join(directory, skipped), "original");
  await control.options.set({ conflictAction: "skip" });
  await control.background.startDownload({
    content: "duplicate",
    suggestedFilename: skipped,
    pageUrl: "https://example.com/",
  });
  await control.history.wait({ finalFullPath: `e2e/${skipped}`, status: "CONFLICT_SKIPPED" });
  expect(filesNamed(`exists-skip-${stamp}`)).toEqual([skipped]);
  expect(fs.readFileSync(path.join(directory, skipped), "utf8")).toBe("original");
  // The discarded copy leaves no row in the browser's download list either.
  expect(await control.downloads.search({ filenameRegex: `exists-skip-${stamp}` })).toEqual([]);

  const asked = `exists-ask-${stamp}.txt`;
  fs.writeFileSync(path.join(directory, asked), "original");
  await control.options.set({ conflictAction: "prompt" });
  const baseline = (await control.logs.get()).length;
  await control.background.startDownload({
    content: "duplicate",
    suggestedFilename: asked,
    pageUrl: "https://example.com/",
  });
  // Headless Firefox has no file picker: downloads.download({ saveAs: true })
  // rejects outright (measured on 140 and 158). That refusal is the Save As
  // replacement; a replacement without the dialog would have saved name(1).
  const logs = await waitForLog(baseline, ["downloads.download failed"]);
  const messages = logs.slice(baseline).map((entry) => entry.message);
  expect(messages).toContain("existing file found; asking where to save");
  expect(filesNamed(`exists-ask-${stamp}`)).toEqual([asked]);
  expect(fs.readFileSync(path.join(directory, asked), "utf8")).toBe("original");

  // Save As cannot pin Downloads itself. Keep the browser's unique name,
  // including the completed file and its normal History row, without a picker.
  const rootName = `exists-root-${stamp}.txt`;
  fs.writeFileSync(path.join(session.downloadDir, rootName), "original");
  await control.background.startDownload({
    content: "duplicate",
    suggestedFilename: rootName,
    pageUrl: "https://example.com/",
    path: ".",
  });
  const kept = await waitForDownloads(`exists-root-${stamp}`);
  expect(kept).toHaveLength(1);
  const completed = requireValue(kept[0], "Unique-name download was not captured");
  expect(completed.state).toBe("complete");
  expect(completed.filename).toBe(path.join(session.downloadDir, `exists-root-${stamp}(1).txt`));
  expect(fs.readFileSync(completed.filename, "utf8")).toBe("duplicate");
  expect(fs.readFileSync(path.join(session.downloadDir, rootName), "utf8")).toBe("original");
  await control.history.wait({ finalFullPath: rootName, status: "complete" });
});
