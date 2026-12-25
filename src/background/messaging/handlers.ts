import { webExtensionApi } from "../../platform/web-extension-api.ts";
import { getMessage } from "../../platform/localization.ts";

import { splitLines, withUrl } from "../../shared/util.ts";
import { normalizeClickKeys } from "../../shared/click-gesture.ts";
import { MESSAGE_TYPES, DOWNLOAD_TYPES } from "../../shared/constants.ts";
import { applyVariables, transformers } from "../../routing/variable.ts";
import { ROUTING_ACTION_VALUES } from "../../routing/action-values.ts";
import { isRoutingAccepted } from "../../downloads/download-pipeline-state.ts";
import { Path } from "../../routing/path.ts";
import { OptionsManagement } from "../../config/option.ts";
import { allowsExternalPrivateTabs, options } from "../../config/options-data.ts";
import { buildTree } from "../../menus/menu-tree.ts";
import { resolveDefaultDestination } from "../../menus/quick-save-target.ts";
import { matcherFunctions, parseRulesCollecting, traceRules } from "../../routing/router.ts";
import { launchDownload } from "../../downloads/download.ts";
import { createSourceSidecarRequest } from "../../downloads/source-sidecar.ts";
import { currentTab, type CurrentTab } from "../../platform/current-tab.ts";
import type { DownloadInfo, DownloadPipelineState } from "../../downloads/download-types.ts";
import { backgroundRuntime } from "../runtime.ts";
import { getLastUsed } from "../menu-build.ts";
import { addLogEntry } from "../log.ts";
import { fromWireDownloadState, toWireDownloadState } from "../../downloads/wire-state.ts";
import type { InternalEvent, MessageOf, ResponseFor } from "../../shared/message-protocol.ts";
import { applyConfigSerialized } from "../config-apply.ts";
import { broadcastContentOptions } from "../content-options.ts";
import { configWriteState } from "../application-state.ts";
import { getPersistenceDiagnostics } from "../../shared/persistence-diagnostics.ts";
import { previewRoutes } from "../route-preview.ts";
import { isEligibleAutomaticRoutingRuleForCandidate } from "../../automation/automatic-routing.ts";
import { PAGE_SOURCE_KINDS } from "../../shared/page-source.ts";
import { INTEGRATION_GRAMMARS } from "../integration-grammars.ts";
import { SELECTOR_MATCHER_NAMES } from "../../routing/rule-types.ts";
import {
  AUTOMATIC_CONTEXT,
  AUTOMATIC_PAGE_MATCHERS,
  AUTOMATIC_SOURCE_MATCHERS,
} from "../../routing/automatic-rule.ts";
import { getFilenameFromUrl } from "../../routing/filename.ts";
import { isDataUrl, parseDataUrlMediaType } from "../../shared/data-url.ts";
import {
  createExternalValidationRateLimiter,
  externalValidationRequestError,
  unsafeExternalRegexSources,
} from "../external-validation.ts";
import { createSourcePanelCopy } from "../../shared/source-panel-copy.ts";
import {
  API_CAPABILITIES,
  API_ERRORS,
  API_VERSION,
  isValidDownloadUrl,
  isWebMcpDownloadRequest,
  type MessageSender,
  type ProtocolSendResponse,
} from "./protocol.ts";
import { closeRoutingSourceTab } from "../tab-action.ts";
import { refreshScriptMediaCollectorPermission } from "../script-media-collector.ts";

export const sourcePanelCopies = new Map<string, ReturnType<typeof createSourcePanelCopy>>();
const allowExternalValidation = createExternalValidationRateLimiter();

export const resetMessagingTransientState = (): void => {
  sourcePanelCopies.clear();
  allowExternalValidation.reset();
};

export const getUntrustedValidationRejection = (
  request: MessageOf<typeof MESSAGE_TYPES.VALIDATE>,
  sender: MessageSender,
): ResponseFor<MessageOf<typeof MESSAGE_TYPES.VALIDATE>>["body"] | undefined => {
  const requestError = externalValidationRequestError(request.body);
  if (requestError) {
    return {
      status: MESSAGE_TYPES.ERROR,
      error: API_ERRORS.BAD_REQUEST,
      message: requestError,
    };
  }
  if (!allowExternalValidation(sender.id || "unknown")) {
    return {
      status: MESSAGE_TYPES.ERROR,
      error: API_ERRORS.RATE_LIMITED,
      message: "Too many validation requests",
    };
  }
  return undefined;
};

export const handlePing = (
  _request: MessageOf<typeof MESSAGE_TYPES.PING>,
  _sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.PING>>,
): void => {
  sendResponse({
    type: MESSAGE_TYPES.PONG,
    body: {
      version: API_VERSION,
      capabilities: API_CAPABILITIES.slice(),
    },
  });
};

// Live routing/variable preview for the options page. Async because
// Variable interpolation and route checking may await.
export const handleCheckRoutes = async (
  request: MessageOf<typeof MESSAGE_TYPES.CHECK_ROUTES>,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.CHECK_ROUTES>>,
): Promise<void> => {
  const lastState =
    (request.body?.state && fromWireDownloadState(request.body.state)) ||
    (backgroundRuntime.lastDownloadState != null && backgroundRuntime.lastDownloadState);

  let interpolatedVariables: Record<string, string> | null = null;
  if (lastState) {
    const keys = Object.keys(transformers);
    // Preview only: :counter: peeks instead of consuming a value
    const previewInfo = Object.assign({}, lastState.info, {
      now: lastState.info.now instanceof Date ? lastState.info.now : new Date(),
      preview: true,
    });
    const interpolationEntries = await Promise.all(
      keys.map(async (key) => {
        const path = await applyVariables(new Path(key), previewInfo);
        return [key, path.finalize()] as const;
      }),
    );
    interpolatedVariables = Object.fromEntries(interpolationEntries);
  }

  // The legacy no-state path evaluates to false; checkRoutes treats every
  // nullish/falsy input as an empty preview.
  const routeInfo = await previewRoutes(lastState || null);

  sendResponse({
    type: MESSAGE_TYPES.CHECK_ROUTES_RESPONSE,
    body: {
      optionErrors: backgroundRuntime.optionErrors,
      routeInfo,
      lastDownload:
        backgroundRuntime.lastDownloadState == null
          ? backgroundRuntime.lastDownloadState
          : toWireDownloadState(backgroundRuntime.lastDownloadState),
      interpolatedVariables,
      persistenceErrors: getPersistenceDiagnostics(),
    },
  });
};

// ─── Scriptable / AI-assisted configuration (docs/integrating/INTEGRATIONS.md §4) ───

// Read-only: the option schema (name, type, default, human description) so an
// agent knows what it may set. Safe to expose externally.
export const handleGetSchema = (
  _request: MessageOf<typeof MESSAGE_TYPES.GET_SCHEMA>,
  _sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.GET_SCHEMA>>,
): void => {
  sendResponse({
    type: MESSAGE_TYPES.SCHEMA,
    body: {
      version: API_VERSION,
      options: OptionsManagement.OPTION_KEYS.map((k) => ({
        name: k.name,
        type: k.type,
        default: k.default,
        description: OptionsManagement.OPTION_DESCRIPTIONS[k.name] || "",
      })),
    },
  });
};

// Internal-only readback uses the persisted representation accepted by
// APPLY_CONFIG. Runtime values such as parsed routing rules are deliberately
// not exposed because they cannot be safely round-tripped by an agent.
export const handleGetConfig = async (
  _request: MessageOf<typeof MESSAGE_TYPES.GET_CONFIG>,
  _sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.GET_CONFIG>>,
): Promise<void> => {
  const keys = OptionsManagement.getKeys();
  const stored = await webExtensionApi.storage.local.get(keys);
  const config = Object.fromEntries(
    OptionsManagement.OPTION_KEYS.map((key) => {
      const value = stored[key.name];
      const validStoredType =
        key.type === OptionsManagement.OPTION_TYPES.BOOL
          ? typeof value === "boolean"
          : (typeof value === "string" || typeof value === "number") &&
            (typeof value !== "number" || Number.isFinite(value));
      return [key.name, validStoredType ? value : key.default];
    }),
  ) as Record<string, string | number | boolean>;
  sendResponse({
    type: MESSAGE_TYPES.CONFIG,
    body: { version: API_VERSION, config },
  });
};

export const handleGetKeywords = (
  _request: MessageOf<typeof MESSAGE_TYPES.GET_KEYWORDS>,
  _sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.GET_KEYWORDS>>,
): void => {
  sendResponse({
    type: MESSAGE_TYPES.KEYWORD_LIST,
    body: {
      matchers: [...Object.keys(matcherFunctions), ...SELECTOR_MATCHER_NAMES],
      variables: Object.keys(transformers),
      routingActions: Object.entries(ROUTING_ACTION_VALUES).map(
        ([name, value]) => `${name}: ${value}`,
      ),
      automaticMatchers: [...AUTOMATIC_PAGE_MATCHERS, ...AUTOMATIC_SOURCE_MATCHERS],
      // Context matchers normalize their input before testing. Expose the
      // value an integration should place in its case-sensitive pattern,
      // not the internal synthetic event sentinel.
      automaticContext: AUTOMATIC_CONTEXT.toLowerCase(),
      sourceKinds: [...PAGE_SOURCE_KINDS],
    },
  });
};

export const handleGetGrammars = (
  _request: MessageOf<typeof MESSAGE_TYPES.GET_GRAMMARS>,
  _sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.GET_GRAMMARS>>,
): void => {
  sendResponse({
    type: MESSAGE_TYPES.GRAMMAR_LIST,
    body: {
      version: API_VERSION,
      grammars: INTEGRATION_GRAMMARS.map((grammar) => ({
        ...grammar,
        semantics: [...grammar.semantics],
        examples: [...grammar.examples],
      })),
    },
  });
};

// Read-only: dry-run the two grammars and return structured errors + a menu
// preview, without saving anything. Powers an agent's generate→validate→fix
// loop and the options-page "paste config" affordance. Safe externally.
export const handleValidate = async (
  request: MessageOf<typeof MESSAGE_TYPES.VALIDATE>,
  _sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.VALIDATE>>,
  external = false,
): Promise<void> => {
  // Filename limits and replacement come from the options. A failed startup
  // leaves the defaults, which still answer whether the rules are valid.
  if (backgroundRuntime.ready) await backgroundRuntime.ready.catch(() => {});
  const body = request.body || {};
  const result: Extract<
    ResponseFor<MessageOf<typeof MESSAGE_TYPES.VALIDATE>>,
    { type: typeof MESSAGE_TYPES.VALIDATE_RESULT }
  >["body"] = { version: API_VERSION };

  if (typeof body.paths === "string") {
    const pathsArray = splitLines(body.paths);
    const tree = buildTree(pathsArray);
    result.menuPreview = tree.items;
    result.pathErrors = tree.errors;
  }
  if (typeof body.filenamePatterns === "string") {
    const parsed = parseRulesCollecting(body.filenamePatterns);
    result.ruleErrors = parsed.errors;
    // A rule an external trace must not execute is reported and dropped, the
    // same way the parser drops any other invalid rule: inert, without
    // consuming a later match. Rejecting the whole request instead told the
    // caller only that something, somewhere, was too complex.
    let traceableRules = parsed.rules;
    if (external) {
      traceableRules = parsed.rules.filter((rule) => {
        const unsafe = unsafeExternalRegexSources(rule);
        for (const source of unsafe) {
          result.ruleErrors?.push({
            message:
              getMessage("ruleRegexUnverifiedExternal") ||
              "Regular expression is too complex to validate here",
            error: source,
          });
        }
        return unsafe.length === 0;
      });
      const cssWarnings = parsed.rules.flatMap((rule) =>
        rule.flatMap((clause) =>
          clause.type === "MATCHER" && typeof clause.value === "string"
            ? [
                {
                  message:
                    getMessage("ruleCssSyntaxUnverified") ||
                    "CSS selector syntax is not verified in background validation",
                  error: clause.value,
                  warning: true as const,
                },
              ]
            : [],
        ),
      );
      result.ruleErrors.push(...cssWarnings);
    }
    if (body.info && typeof body.info === "object" && !Array.isArray(body.info)) {
      const { now, ...wireInfo } = body.info;
      const normalizedInfo = {
        ...wireInfo,
        ...(now ? { now: new Date(now) } : {}),
      };
      const traceInfo =
        external && !Object.hasOwn(body.info, "currentTab")
          ? { ...normalizedInfo, currentTab: null }
          : normalizedInfo;
      result.ruleTrace = await traceRules(traceableRules, traceInfo);
    }
    if (body.automaticCandidate) {
      const candidate = body.automaticCandidate;
      const suggestedFilename =
        candidate.suggestedFilename ||
        (isDataUrl(candidate.sourceUrl) ? "download" : getFilenameFromUrl(candidate.sourceUrl));
      result.automaticTrace = await traceRules(
        traceableRules,
        {
          context: AUTOMATIC_CONTEXT,
          // A real automatic save carries the sender tab, so a caller may name
          // the page it is asking about. An absent key makes pagetitle: fall
          // back to the tracked tab, so an external caller that named none must
          // be answered about its candidate only — never about the page the
          // user happens to be on.
          ...(Object.hasOwn(candidate, "currentTab")
            ? { currentTab: candidate.currentTab }
            : external
              ? { currentTab: null }
              : {}),
          pageUrl: candidate.pageUrl,
          sourceUrl: candidate.sourceUrl,
          url: candidate.sourceUrl,
          sourceKind: candidate.sourceKind,
          mediaType: candidate.sourceKind,
          // A data: URL has no path, so mime: is how a rule matches one, and
          // the automatic save seeds it from the header (automatic-routing.ts's
          // candidateInfo). The trace has to seed it the same way or it answers
          // that the one clause such a rule can use never matched.
          ...(isDataUrl(candidate.sourceUrl)
            ? { mime: parseDataUrlMediaType(candidate.sourceUrl) }
            : {}),
          ...(suggestedFilename
            ? {
                suggestedFilename,
                filename: suggestedFilename,
                initialFilename: suggestedFilename,
              }
            : {}),
          // traceRules replays this for the rules' pagetext: selectors, as it
          // does info.pageText; without it every automatic pagetext: rule
          // traced as unmatched.
          ...(typeof candidate.pageText === "string" ? { pageText: candidate.pageText } : {}),
        },
        (rule) => isEligibleAutomaticRoutingRuleForCandidate(rule, candidate),
      );
    }
  }

  sendResponse({ type: MESSAGE_TYPES.VALIDATE_RESULT, body: result });
};

// An applied legacy autoDownloadRules value is converted into filenamePatterns
// by the reset's load, which writes storage but tells no tab. The applied
// delta alone would leave open tabs without the imported automatic rules until
// they reload, so hand them the routing rules the migration just stored.
const withMigratedRoutingRules = async (
  applied: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  if (!Object.hasOwn(applied, "autoDownloadRules")) return applied;
  const stored = await webExtensionApi.storage.local.get("filenamePatterns").catch(() => ({}));
  const migrated: unknown = Reflect.get(stored, "filenamePatterns");
  return typeof migrated === "string" ? { ...applied, filenamePatterns: migrated } : applied;
};

// Mutating: apply a partial options object, validated against the schema
// (unknown keys and type mismatches rejected). onSave normalises the stored
// form; the load-time onLoad validators still coerce cross-browser-invalid
// values, so this can't silently break downloads (#89). INTERNAL ONLY —
// rewriting a user's config is not something an arbitrary extension may do.
export const handleApplyConfig = async (
  request: MessageOf<typeof MESSAGE_TYPES.APPLY_CONFIG>,
  _sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.APPLY_CONFIG>>,
): Promise<void> => {
  const config = (request.body && request.body.config) || {};
  const { applied, rejected } = await applyConfigSerialized(
    configWriteState,
    webExtensionApi.storage.local,
    config,
    request.body?.expected,
    (appliedConfig) => backgroundRuntime.reset(appliedConfig),
  );
  await broadcastContentOptions(await withMigratedRoutingRules(applied));
  if (Object.hasOwn(applied, "sourcePanelScriptMedia")) {
    await refreshScriptMediaCollectorPermission();
  }

  sendResponse({
    type: MESSAGE_TYPES.APPLY_CONFIG_RESULT,
    body: {
      version: API_VERSION,
      instanceId: backgroundRuntime.instanceId,
      generation: backgroundRuntime.readyGeneration,
      applied,
      rejected,
    },
  });
};

// Fires off and does not expect a return value
export const emitDownloaded = (state: DownloadPipelineState): void => {
  // In MV3 sendMessage rejects when no receiver (options page) is open;
  // that is expected, so swallow it rather than leak an unhandled rejection
  const event: InternalEvent = {
    type: MESSAGE_TYPES.DOWNLOADED,
    body: { state: toWireDownloadState(state) },
  };
  webExtensionApi.runtime.sendMessage(event).catch(() => {});
};

/**
 * Official, versioned DOWNLOAD API for external extensions (issue #110).
 * Other extensions push a URL into save-in's routing/rename pipeline by
 * sending this message; PING first to negotiate the version. The user must
 * allow the caller's browser-authenticated sender.id before DOWNLOAD reaches
 * this handler.
 *
 * Request:  { type: "DOWNLOAD", body: { url, info?, comment?, version? } }
 * Response: { type: "DOWNLOAD", body: { status: "OK", version, url } }
 *      or:  { type: "DOWNLOAD", body: { status: "ERROR", error, message, version } }
 *
 * See docs/integrating/INTEGRATIONS.md and
 * https://github.com/gyng/save-in/wiki/Integrations
 *
 * In Foxy Gestures:
 *
 * const source = data.element.mediaInfo && data.element.mediaInfo.source;
 *
 * if (source) {
 *   const payload = {
 *     type: "DOWNLOAD",
 *       body: {
 *         url: source,
 *         // You can use `comment` for targeting in routing rules
 *         info: { pageUrl: `${window.location}`, srcUrl: source, comment: "foo" }
 *       }
 *   };
 *
 *   // The user must first allow Foxy Gestures' own extension ID in Save In.
 *   // The destination ID below is Save In's ID, obtained from manifest.json.
 *   webExtensionApi.runtime.sendMessage("{72d92df5-2aa0-4b06-b807-aa21767545cd}", payload);
 * }
 */
type RememberedSave = Pick<DownloadPipelineState, "path"> & {
  info: Pick<DownloadInfo, "menuIndex" | "comment">;
};

const rememberedMenuSave = (tab: CurrentTab | null | undefined): RememberedSave | undefined => {
  const lastUsed = getLastUsed(tab?.incognito === true && !options.persistPrivateActivity);
  if (!lastUsed.path) return undefined;
  return {
    path: new Path(lastUsed.path),
    info: { menuIndex: lastUsed.meta?.menuIndex, comment: lastUsed.meta?.comment },
  };
};

export const handleDownloadMessage = (
  request: MessageOf<typeof MESSAGE_TYPES.DOWNLOAD>,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.DOWNLOAD>>,
  internal = false,
  external = false,
): Promise<void> | void => {
  const requestBody = request.body || {};
  const { url: requestedUrl, target, comment } = requestBody;
  // Callers may pin a version; default to the current one
  const version = requestBody.version || API_VERSION;
  // The registered listeners admit this marker only from Save In's own pages;
  // the external flag keeps an external caller from shedding its private
  // marker with it even if a listener let one through.
  const webMcp = !external && isWebMcpDownloadRequest(requestBody);
  // A WebMCP save arrives from the options tab, which is Save In's settings
  // page, not a page being saved: its title must not reach pagetitle: rules,
  // History, a source sidecar, or a webhook, and no rule may close it.
  const senderTab = webMcp ? undefined : sender.tab;

  // Validate before triggering a download: external callers are untrusted,
  // and a malformed message should get typed feedback, not silent failure.
  const fail = (error: string, message: string): void =>
    sendResponse({
      type: MESSAGE_TYPES.DOWNLOAD,
      body: { status: MESSAGE_TYPES.ERROR, error, message, version },
    });
  // Allowing an integration grants downloads, not private-tab access, unless
  // the user also chose to remember private browsing activity: otherwise an
  // external caller never borrows a private tab it did not send from — no
  // address, title, or id reaches its save. The save is still private, though:
  // a gesture made while a private window has focus must stay out of History,
  // diagnostics, and the regular download list, as it did before the tab's
  // details were withheld. Only the private marker is kept.
  const ambientTab = (): CurrentTab | null =>
    external && currentTab?.incognito === true && !allowsExternalPrivateTabs()
      ? { incognito: true }
      : currentTab;
  const launch = (
    url: string,
    selectedTab?: CurrentTab,
    postSaveActionTab: CurrentTab | null = internal ? senderTab || null : null,
  ): Promise<void> | void => {
    const tabTied = Boolean(selectedTab || senderTab);
    const resolvedTab = selectedTab || senderTab || (webMcp ? null : ambientTab());
    if (!isValidDownloadUrl(url)) {
      fail(API_ERRORS.INVALID_URL, "URL must be http(s), ftp, data or blob");
      return;
    }
    // Chrome reports downloadItem.url in WHATWG-canonical form and the
    // pipeline correlates pending saves by exact string, so a caller's
    // non-canonical spelling must not become the correlation key.
    url = withUrl(url, (parsed) => parsed.href, url);
    // A blob URL is readable only through the document that created it. An
    // external caller tied to no tab names no such document, and the ambient
    // tab is merely whichever page the user last focused.
    if (external && !tabTied && url.startsWith("blob:")) {
      fail(API_ERRORS.INVALID_URL, "A blob URL must come from the calling tab");
      return;
    }

    // The external DOWNLOAD API may omit info
    const info = requestBody.info || {};
    // The folder a click inherits is the one last picked from the menu, which
    // is exactly what the Last used record holds: persisted, so it does not
    // depend on whether the background slept since (#238), and kept apart for
    // private windows. The in-memory last download is not that — any later
    // save rewrites it (a routed click re-roots its path, an automatic or
    // external save replaces it), and it only ever describes regular saves, so
    // a private click would inherit the regular window's folder.
    const last = rememberedMenuSave(resolvedTab);

    const opts: DownloadInfo = {
      // Prefer the tab the message came from over the tracked global (#172).
      currentTab: resolvedTab,
      // Page Sources saves from the top frame on behalf of the frames in it.
      frameId: internal ? (info.frameId ?? sender.frameId) : undefined,
      frameUrl: internal ? info.frameUrl : undefined,
      now: new Date(),
      pageUrl: info.pageUrl,
      selectionText: info.selectionText,
      selectedUrl: url,
      // A WebMCP save is an agent acting through the settings page, not a
      // direct Save In command, so it is excluded like an external caller.
      webhookEligible: sender.id === webExtensionApi.runtime.id && !webMcp,
      linkText: info.linkText,
      linkTitle: info.linkTitle,
      linkDownload: info.linkDownload,
      altText: info.altText,
      sourceUrl: info.srcUrl,
      menuIndex: info.menuIndex,
      comment: info.comment,
      modifiers: info.modifiers,
      suggestedFilename: info.suggestedFilename,
      mime: info.mime,
      mediaType: info.mediaType,
      sourceKind: info.sourceKind,
      gesture: internal ? info.gesture : undefined,
      clickKeys: internal ? normalizeClickKeys(info.clickKeys) : undefined,
      ...(internal && info.matchedCssSelectorsByOrigin
        ? { matchedCssSelectorsByOrigin: info.matchedCssSelectorsByOrigin }
        : {}),
      // Page text is evidence only the page's own content script can give.
      ...(internal && info.capturedPageText ? { capturedPageText: info.capturedPageText } : {}),
      url,
      context: DOWNLOAD_TYPES.CLICK,
    };

    // Useful for passing in from external extensions
    if (comment) {
      opts.comment = comment;
    }

    // Reuse the last download's directory and routing metadata
    // (comment/menuindex rules stay usable), but never its route, filenames,
    // or scratch: those describe a different URL, and inheriting them names
    // this download after the previous one. renameAndDownload re-evaluates
    // the routing rules and filenames for this URL.
    //
    // Inheriting the folder is what #162 asked to opt out of: picking one other
    // folder from the menu silently redirects every later click. When the user
    // opts out, take the same destination Quick save resolves, so the two
    // one-click saves cannot disagree about where "default" is. A matched
    // `into:` route still overrides this — download-plan re-roots CLICK saves.
    //
    // A rule that matches on the inherited comment/menuindex belongs to the
    // menu entry the folder came from, so that pairing keeps the folder (#238).
    // It needs both halves inherited: a caller-supplied comment or menuindex
    // names a different entry than the one that chose the folder.
    const inheritedFolder = options.contentClickToSaveUseDefault ? undefined : last?.path;
    const inheritsMenuMetadata =
      inheritedFolder !== undefined &&
      opts.menuIndex == null &&
      opts.comment == null &&
      (last?.info.menuIndex != null || last?.info.comment != null);
    const clickState: DownloadPipelineState = {
      path: options.contentClickToSaveUseDefault
        ? new Path(resolveDefaultDestination(options))
        : inheritedFolder || new Path("."),
      scratch: inheritsMenuMetadata ? { keepInheritedFolder: true } : {},
      info: {
        ...opts,
        menuIndex: opts.menuIndex ?? last?.info.menuIndex,
        comment: opts.comment ?? last?.info.comment,
      },
    };

    if (
      resolvedTab?.incognito !== true &&
      sender.id === webExtensionApi.runtime.id &&
      !webMcp &&
      info.sourceKind &&
      info.sourceKind !== "link" &&
      options.saveSourceSidecar
    ) {
      clickState.scratch.sourceSidecar = createSourceSidecarRequest(
        clickState,
        url,
        resolvedTab?.title,
      );
    }

    // Keep the MV3 message event alive through routing, lazy variables and the
    // downloads API call. The response still acknowledges browser acceptance,
    // not eventual download completion.
    return launchDownload(clickState).then(async (result) => {
      // Page Sources counts these answers. External callers keep the documented
      // contract, where OK means the request was accepted.
      if (internal && result.status === "failed") {
        fail(API_ERRORS.DOWNLOAD_FAILED, "The browser could not start this download");
        return;
      }
      // Acknowledge the accepted primary save before doing optional child
      // work. Content-script batches must not wait for a second download,
      // and a sidecar failure must never turn the primary save into a retry.
      sendResponse({
        type: MESSAGE_TYPES.DOWNLOAD,
        body: { status: MESSAGE_TYPES.OK, version, url },
      });
      if (
        isRoutingAccepted(clickState) &&
        result.status === "started" &&
        clickState.scratch.routeTabAction === "close" &&
        postSaveActionTab?.id != null
      ) {
        try {
          await closeRoutingSourceTab(postSaveActionTab, postSaveActionTab.id);
        } catch (error) {
          await addLogEntry("post-save tab action failed", String(error), {
            privateContext: postSaveActionTab.incognito === true,
          });
        }
      }
    });
  };

  // An explicit URL always wins, even when a reusable recipe also includes a
  // target. This keeps existing callers deterministic.
  if (typeof requestedUrl === "string" && requestedUrl) {
    return launch(requestedUrl);
  }
  if (target !== "activeTab") {
    fail(API_ERRORS.BAD_REQUEST, "Missing or non-string 'url'");
    return;
  }

  // Cross-add-on commands such as Gesturefy's are sent from the other
  // extension's background context, so sender.tab is often absent. Query the
  // last-focused window instead of relying on Save In's lifecycle-bound tab
  // mirror; prefer sender.tab when the caller did originate in a tab.
  if (senderTab && senderTab.url) {
    return launch(senderTab.url, senderTab, senderTab);
  }
  return webExtensionApi.tabs
    .query({ active: true, lastFocusedWindow: true })
    .then((tabs) => {
      const tab = tabs[0];
      // Unless private activity is remembered, a private active tab answers
      // exactly like a missing one, so the caller learns neither its URL nor
      // that a private window has focus.
      if (
        !tab ||
        !tab.url ||
        (external && tab.incognito === true && !allowsExternalPrivateTabs())
      ) {
        fail(API_ERRORS.BAD_REQUEST, "No active tab with a URL was found");
        return;
      }
      return launch(tab.url, tab, tab);
    })
    .then(() => undefined);
};
