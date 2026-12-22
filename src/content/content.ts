import { readLastError } from "../platform/runtime-error.ts";
import { AUTOMATIC_SCAN_REQUEST } from "../shared/automatic-preview.ts";
import { scanAutomaticPreview } from "./automatic-preview.ts";
import {
  mergeScriptMediaSources,
  replaceSourcePanel,
  setSourcePanelOpen,
  toggleSourcePanel,
  type PageSource,
} from "./source-panel.ts";
import { isPageSourceKind, type PageSourceKind } from "../shared/page-source.ts";
import {
  CONTENT_OPTION_DEFAULTS,
  CONTENT_LONG_PRESS_DEFAULT_MS,
  CONTENT_OPTIONS_CHANGED_MESSAGE,
  CONTENT_OPTION_KEYS,
  CONTENT_STORAGE_KEYS,
  contentClickComboToKeyCodes,
  normalizeContentOptionsPatch,
  resolveContentOptions,
  type ContentOptionName,
  type ContentOptions,
  type ResolvedContentOptions,
} from "../config/content-options.ts";
import {
  DEFAULT_SOURCE_PANEL_COPY,
  createSourcePanelCopy,
  isSourcePanelCopy,
  type SourcePanelCopy,
} from "../shared/source-panel-copy.ts";
import {
  createAutoDownloadDedup,
  scriptMediaCandidates,
  setupAutoDownloadDiscovery,
  type AutoDownloadDedup,
  type AutoDownloadSendResult,
  type ScriptMediaCandidate,
} from "./auto-download.ts";
import { matchesAnyPatternOrUnreadable } from "../shared/match-pattern.ts";
import { trackPageVisit } from "./page-visit.ts";
import type { AutomaticRoutingCandidate } from "../automation/automatic-routing.ts";
import { pageRouting } from "./page-routing.ts";
import type { RoutingRule } from "../routing/rule-types.ts";
import { isDataUrl, isDataUrlWithinCap } from "../shared/data-url.ts";
import {
  CLICK_ACTIONS,
  CLICK_GESTURES,
  clickKeysForCombo,
  effectiveClickBindings,
  resolveClickToSaveBindings,
  resolvePickerBindings,
  type EffectiveClickBinding,
  type ClickGesture,
} from "../shared/click-gesture.ts";
import {
  createDoubleClickTracker,
  createFollowUpSuppressor,
  createLongClickReleaseSuppressor,
  createLongPressTracker,
  isSingleGestureButton,
  mostSpecificBinding,
} from "./click-gesture-model.ts";
import { parseRegularExpressionList } from "../shared/pattern-list.ts";
import {
  FRAME_SOURCES_FOUND,
  parseFrameSourcesReport,
  type FrameSourcesReport,
} from "../shared/frame-sources.ts";
import type { FrameSourceTransport } from "./frame-source-feed.ts";
import { configureContentPorts } from "./ports.ts";
import { matchedCssSelectorsByOrigin, sourceOriginElements } from "./css-routing.ts";
import { setupBlobDownloadRouting } from "./blob-download.ts";
import { composedElementsFromPoint } from "./open-shadow-roots.ts";
import { contextLinkMetadataFromEvent } from "./context-link-metadata.ts";
import { contextImageFromEvent, imageAltText } from "./context-image.ts";
import { capturePageText } from "./page-text.ts";
import { pageTextSelectorsForPage } from "../routing/page-text.ts";
import { PAGE_TEXT_REQUEST, type PageTextCapture } from "../shared/page-text-capture.ts";
import { isSourcePanelHost } from "./source-panel-host.ts";
import { CONTEXT_IMAGE_REQUEST, type ContextImage } from "../shared/context-image.ts";
import { HOVERED_SOURCE_REQUEST } from "../shared/hovered-source.ts";
import { hoveredSourceFromDocument } from "./hovered-source.ts";
import { PICKER_OPEN_REQUEST, parsePickerSource } from "../shared/destination-picker.ts";
import { closeDestinationPicker, isDestinationPickerHost } from "./destination-picker.ts";
import { createDestinationPickerClient } from "./destination-picker-client.ts";
import {
  CONTEXT_LINK_METADATA_REQUEST,
  parseContextLinkMetadata,
  type ContextLinkMetadata,
} from "../shared/context-link-metadata.ts";

declare const SAVE_IN_CONTENT_E2E: boolean;

// Runs in every page. Uses callback-style chrome.* APIs: available in both
// Chrome and Firefox content scripts (no polyfill is loaded here). try/catch
// guards cover the extension being reloaded underneath the page
// ("Extension context invalidated").

// This file is the content bundle's entry, so it composes the layer before
// anything below it runs, as the background and options entries do.
configureContentPorts();

const ClickToSave = {
  isKeyboardComboActive: (combo: number[], activeKeys: Record<number, boolean>) =>
    combo.map((code) => activeKeys[code]).every((code) => code === true),

  // Resolves what to download for a click: media under the cursor first
  // (e.target can be an overlay), then the enclosing link (#226)
  findSource: (
    e: {
      target: EventTarget | null;
      clientX: number;
      clientY: number;
      composedPath?: () => Array<EventTarget | null>;
    },
    allowLinks: boolean,
    preferLink = false,
  ): { url: string; kind: PageSource["kind"]; element: Element } | undefined => {
    const withElement = (
      url: string,
      kind: PageSource["kind"],
      element: Element,
    ): { url: string; kind: PageSource["kind"]; element: Element } => {
      const result = { url, kind, element };
      // Keep findSource's established enumerable {url, kind} shape for callers
      // while retaining the DOM origin for routing inside this content script.
      Object.defineProperty(result, "element", { enumerable: false });
      return result;
    };
    let source: { url: string; kind: PageSource["kind"]; element: Element } | undefined;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [];
    // The panel's shadow root is closed, so a gesture on a panel row reports
    // only the host. The coordinate lookup below would then reach through the
    // panel and save page media the user cannot even see beneath it. The
    // destination picker floats over the page the same way.
    const isOwnSurface = (candidate: unknown): boolean =>
      isSourcePanelHost(candidate) || isDestinationPickerHost(candidate);
    if (path.some(isOwnSurface) || isOwnSurface(e.target)) return undefined;
    // Report the element's kind so a saved click carries its true source kind:
    // the `sourcekind:` routing matcher and the source sidecar both read it.
    const mediaSource = (
      element: unknown,
    ): { url: string; kind: PageSource["kind"]; element: Element } | undefined => {
      let kind: "image" | "video" | "audio";
      if (element instanceof HTMLVideoElement) kind = "video";
      else if (element instanceof HTMLAudioElement) kind = "audio";
      else if (element instanceof HTMLImageElement) kind = "image";
      else return undefined;
      const candidate = element.currentSrc || element.src;
      return /^(https?|ftp|blob|data):/i.test(candidate) &&
        (!isDataUrl(candidate) || isDataUrlWithinCap(candidate))
        ? withElement(candidate, kind, element)
        : undefined;
    };

    // Shadow-DOM retargeting can hide the actual media element from e.target.
    // Prefer the composed path, then retain the coordinate lookup for overlays.
    if (path.length > 0) {
      path.some((el) => {
        source = mediaSource(el);
        return !!source;
      });
    }

    if (!source) {
      composedElementsFromPoint(e.clientX, e.clientY).some((el) => {
        source = mediaSource(el);
        return !!source;
      });
    }

    if (!source) {
      source = mediaSource(e.target);
    }

    if (allowLinks) {
      const pathAnchor = path.find(
        (el): el is HTMLAnchorElement => el instanceof HTMLAnchorElement && el.matches("a[href]"),
      );
      const targetAnchor =
        e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
      const sourceAnchor = source?.element.closest<HTMLAnchorElement>("a[href]");
      const anchor = pathAnchor ?? targetAnchor ?? sourceAnchor;
      const href = anchor?.href;
      if (
        href &&
        /^(https?|ftp|blob|data):/i.test(href) &&
        (!isDataUrl(href) || isDataUrlWithinCap(href))
      ) {
        if (!source || preferLink) source = withElement(href, "link", anchor);
      }
    }

    return source;
  },
};

const setContentOption = <Name extends ContentOptionName>(
  target: ContentOptions,
  name: Name,
  value: ResolvedContentOptions[Name],
): void => {
  target[name] = value;
};

// Chrome keeps an orphaned content script's listeners running after the
// extension is updated, disabled, or removed, and every runtime call then
// throws "Extension context invalidated". Its runtime id disappears with the
// context, which separates that state from a transient send failure that a
// retry or a WAKE_WARM prewarm recovers. releaseInvalidatedContext is
// declared with the module state it releases.
const releaseIfContextInvalidated = (): boolean => {
  if (chrome.runtime?.id) return false;
  releaseInvalidatedContext();
  return true;
};

const warmBackground = () => {
  try {
    // Reading lastError stops Chrome logging an unchecked error.
    chrome.runtime.sendMessage({ type: "WAKE_WARM" }, () => chrome.runtime.lastError);
  } catch {
    // Extension context invalidated while the page remained alive.
    releaseIfContextInvalidated();
  }
};

type ContentDownloadRequest = {
  url: string;
  info: {
    pageUrl: string;
    frameUrl?: string;
    frameId?: number;
    srcUrl: string;
    sourceKind?: PageSource["kind"];
    gesture?: ClickGesture;
    clickKeys?: string;
    linkTitle?: string;
    linkDownload?: string;
    altText?: string;
    matchedCssSelectorsByOrigin?: string[][];
    capturedPageText?: PageTextCapture;
  };
};
// The saved element is in hand for click-to-save and panel saves, so its alt
// text needs no right-click record. A panel row merges every element that
// declared the URL; the first one carrying alt text names it.
const altTextInfo = (elements: readonly Element[]): { altText?: string } => {
  for (const element of elements) {
    const altText = imageAltText(element);
    if (altText) return { altText };
  }
  return {};
};
// The user just asked for a save, which is the only moment page text is read.
// Only selectors of rules that can apply to this page are looked up.
const capturedPageTextInfo = (
  rules: readonly RoutingRule[],
): { capturedPageText?: PageTextCapture } => {
  const selectors = pageTextSelectorsForPage(rules, `${window.location}`);
  if (selectors.length === 0) return {};
  const capturedPageText = capturePageText(document, selectors);
  return capturedPageText.length > 0 ? { capturedPageText } : {};
};
type DownloadLifecycle = { signal: AbortSignal; retryTimers: Set<number> };

const sendRuntimeDownload = (
  body: ContentDownloadRequest,
  retries = 2,
  lifecycle?: DownloadLifecycle,
): Promise<boolean> =>
  new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: "DOWNLOAD", body }, (response) => {
        if (chrome.runtime.lastError) {
          if (retries > 0 && !lifecycle?.signal.aborted && !releaseIfContextInvalidated()) {
            const timer = window.setTimeout(() => {
              lifecycle?.retryTimers.delete(timer);
              void sendRuntimeDownload(body, retries - 1, lifecycle).then(resolve);
            }, 300);
            lifecycle?.retryTimers.add(timer);
            return;
          }
          resolve(false);
          return;
        }
        resolve(response?.type === "DOWNLOAD" && response.body?.status === "OK");
      });
    } catch {
      // Extension context invalidated while the page remained alive.
      resolve(false);
      releaseIfContextInvalidated();
    }
  });

type ResolvedClickToSaveOptions = Pick<
  ResolvedContentOptions,
  "contentClickToSaveCombo" | "contentClickToSaveButton" | "links"
> &
  Partial<
    Pick<
      ResolvedContentOptions,
      | "contentClickToSaveLongPressMs"
      | "preferLinks"
      | "preferLinksFilterEnabled"
      | "preferLinksFilter"
    >
  > & {
    // Absent means on: the engine is only ever set up for a gesture to listen
    // for, and its direct callers predate the picker's separate switch.
    contentClickToSave?: boolean;
    contentClickToSaveBindings?: string;
    contentPickerGesture?: boolean;
    contentPickerBindings?: string;
    filenamePatterns?: string;
  };
type GesturePoint = { x: number; y: number };
// Click-to-save and the folder picker are separate settings that share one
// gesture engine: each contributes its gestures only while it is on.
const activeClickBindings = (options: ResolvedClickToSaveOptions): EffectiveClickBinding[] =>
  effectiveClickBindings(
    options.contentClickToSave === false
      ? null
      : resolveClickToSaveBindings(
          options.contentClickToSaveBindings,
          options.contentClickToSaveCombo,
          options.contentClickToSaveButton,
        ),
    options.contentPickerGesture === true
      ? resolvePickerBindings(options.contentPickerBindings)
      : null,
  );
type ResolvedAutoDownloadOptions = Pick<
  ResolvedContentOptions,
  | "autoDownloadLive"
  | "autoDownloadLinks"
  | "autoDownloadDocuments"
  | "autoDownloadBackgrounds"
  | "autoDownloadManifests"
  | "autoDownloadDataUrls"
  | "autoDownloadScriptMedia"
  | "autoDownloadMaxPerPage"
> & { filenamePatterns: string };
type ResolvedContentScriptOptions = ResolvedContentOptions & ResolvedAutoDownloadOptions;
// Chrome can enqueue click after mouseup in a later task under load. Keep a
// bounded grace period if release produces no click (for example after detach).
const LONG_CLICK_SUPPRESSION_TTL_MS = 5000;

const setupClickToSave = (
  options: ResolvedClickToSaveOptions,
  acceptInput: (event: KeyboardEvent | MouseEvent) => boolean = (event) => event.isTrusted,
  isDisabled: () => boolean = () => false,
  sharedLongReleaseSuppression?: ReturnType<typeof createLongClickReleaseSuppressor>,
  // A matched folder picker gesture shows the destination picker at the
  // pointer; it never saves by itself.
  openPicker?: (
    source: { url: string; kind: PageSource["kind"]; alt?: string },
    point: GesturePoint,
  ) => void,
) => {
  const { rules: routingRules, hasCssSelectors } = pageRouting(options.filenamePatterns ?? "");
  const preferLinkPatterns = options.preferLinksFilterEnabled
    ? parseRegularExpressionList(options.preferLinksFilter ?? "")
    : null;
  const preferLinkAtCurrentPage = (): boolean =>
    options.preferLinks === true ||
    (preferLinkPatterns?.issues.length === 0 &&
      preferLinkPatterns.entries.some(({ value }) => value.test(`${window.location}`)));
  const controller = new AbortController();
  const listenerOptions = { capture: true, signal: controller.signal };
  const shortcutOptions = activeClickBindings(options).map((binding) => ({
    ...binding,
    keyCodes: contentClickComboToKeyCodes(binding.combo),
    clickKeys: clickKeysForCombo(binding.combo),
  }));

  let active: Record<number, boolean> = {};
  const retryTimers = new Set<number>();
  const downloadLifecycle = { signal: controller.signal, retryTimers };
  type ClickSource = NonNullable<ReturnType<typeof ClickToSave.findSource>>;
  const doubleClick = createDoubleClickTracker<ClickSource>(
    (first, second) =>
      first.element === second.element && first.url === second.url && first.kind === second.kind,
  );
  let suppressDoubleClickOn: Element | null = null;
  const longReleaseSuppression =
    sharedLongReleaseSuppression ??
    createLongClickReleaseSuppressor(LONG_CLICK_SUPPRESSION_TTL_MS, {
      set: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clear: (timer) => window.clearTimeout(timer),
    });
  const ownsLongReleaseSuppression = sharedLongReleaseSuppression === undefined;
  const followUps = createFollowUpSuppressor();
  type ShortcutBinding = (typeof shortcutOptions)[number];
  type LongPressCandidate = {
    binding: ShortcutBinding;
    source: ClickSource;
    linkMetadata: ContextLinkMetadata | null;
    point: GesturePoint;
  };

  const sendClickDownload = (
    binding: ShortcutBinding,
    source: ClickSource,
    linkMetadata: ContextLinkMetadata | null,
    point: GesturePoint,
  ): void => {
    if (binding.action === CLICK_ACTIONS.PICKER) {
      const { altText } = altTextInfo([source.element]);
      openPicker?.(
        { url: source.url, kind: source.kind, ...(altText ? { alt: altText } : {}) },
        point,
      );
      return;
    }
    void sendRuntimeDownload(
      {
        url: source.url,
        info: {
          pageUrl: `${window.location}`,
          srcUrl: source.url,
          sourceKind: source.kind,
          gesture: binding.gesture,
          clickKeys: binding.clickKeys,
          ...(linkMetadata?.title ? { linkTitle: linkMetadata.title } : {}),
          ...(linkMetadata?.download ? { linkDownload: linkMetadata.download } : {}),
          ...altTextInfo([source.element]),
          ...capturedPageTextInfo(routingRules),
          ...(hasCssSelectors
            ? {
                matchedCssSelectorsByOrigin: matchedCssSelectorsByOrigin(
                  [source.element],
                  routingRules,
                ),
              }
            : {}),
        },
      },
      2,
      downloadLifecycle,
    );
  };

  let longPressInputController: AbortController | null = null;
  const stopLongPressInputTracking = (): void => {
    longPressInputController?.abort();
    longPressInputController = null;
  };
  let startLongPressInputTracking = stopLongPressInputTracking;
  let longPressKeyCodes: readonly number[] = [];
  // A long page task can hold a physically short click's mouseup queued past
  // the hold threshold. Completion therefore never fires in the same task as
  // threshold expiry: the wait is split so the last millisecond runs as its
  // own task, giving that queued release a turn to cancel first. The follow-up
  // timer must be cleared alongside the threshold timer.
  const longPressFollowUps = new Map<number, number>();
  const longPress = shortcutOptions.some(({ gesture }) => gesture === CLICK_GESTURES.LONG_LEFT)
    ? createLongPressTracker<LongPressCandidate>(
        options.contentClickToSaveLongPressMs ?? CONTENT_LONG_PRESS_DEFAULT_MS,
        {
          set: (callback, delayMs) => {
            const timer = window.setTimeout(
              () => {
                longPressFollowUps.set(
                  timer,
                  window.setTimeout(() => {
                    longPressFollowUps.delete(timer);
                    callback();
                  }, 1),
                );
              },
              Math.max(0, delayMs - 1),
            );
            return timer;
          },
          clear: (timer) => {
            window.clearTimeout(timer);
            const followUp = longPressFollowUps.get(timer);
            if (followUp !== undefined) {
              window.clearTimeout(followUp);
              longPressFollowUps.delete(timer);
            }
          },
        },
        ({ binding, source, linkMetadata, point }) => {
          longPressKeyCodes = [];
          // Once the hold threshold wins, this physical sequence can no longer
          // become a later double-click, even if the live policy rejects save.
          doubleClick.reset();
          // The URL can change while the button is held on an SPA. Apply the live
          // page policy at the privileged action boundary, not only at mousedown.
          if (isDisabled() || !ClickToSave.isKeyboardComboActive(binding.keyCodes, active)) {
            stopLongPressInputTracking();
            return;
          }
          if (releaseIfInvalidated()) return;
          longReleaseSuppression.arm();
          sendClickDownload(binding, source, linkMetadata, point);
        },
      )
    : null;
  const cancelLongPress = (): void => {
    longPress?.cancel();
    longPressKeyCodes = [];
    stopLongPressInputTracking();
  };
  const teardown = () => {
    controller.abort();
    cancelLongPress();
    if (ownsLongReleaseSuppression) longReleaseSuppression.clear();
    retryTimers.forEach((timer) => window.clearTimeout(timer));
    retryTimers.clear();
  };
  // Checked before a gesture is claimed: an orphaned script that cancels the
  // page's input but can no longer save would break the page until reload.
  const releaseIfInvalidated = (): boolean => {
    if (chrome.runtime?.id) return false;
    teardown();
    releaseInvalidatedContext();
    return true;
  };

  const eventKeyCode = (e: KeyboardEvent) => {
    const named: Record<string, number> = { Alt: 18, Control: 17, Shift: 16, Meta: 91 };
    return named[e.key] || e.keyCode;
  };

  window.addEventListener(
    "keydown",
    (e) => {
      if (!acceptInput(e)) return;
      const code = eventKeyCode(e);
      const wasActive = active[code] === true;
      active[code] = true;

      // Wake the MV3 service worker as soon as the combo key is held so
      // it is warm by the time the click arrives
      if (!wasActive && shortcutOptions.some(({ keyCodes }) => keyCodes.includes(code))) {
        warmBackground();
      }
    },
    listenerOptions,
  );

  window.addEventListener(
    "keyup",
    (e) => {
      if (!acceptInput(e)) return;
      const code = eventKeyCode(e);
      active[code] = false;
      if (longPress?.isPending() && longPressKeyCodes.includes(code)) cancelLongPress();
    },
    listenerOptions,
  );

  const resetActive = () => {
    active = {};
    doubleClick.reset();
    suppressDoubleClickOn = null;
    followUps.disarm();
    cancelLongPress();
  };
  window.addEventListener("focus", resetActive, { signal: controller.signal });
  window.addEventListener("blur", resetActive, { signal: controller.signal });
  window.addEventListener("pagehide", resetActive, { signal: controller.signal });

  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) {
        resetActive();
      }
    },
    { signal: controller.signal },
  );

  window.addEventListener(
    "mousedown",
    (e) => {
      if (!acceptInput(e) || releaseIfInvalidated()) return;
      // Every new press clears any follow-up suppression a previous matched
      // gesture armed and any completed-double marker; a new primary press
      // also clears a completed-long marker. This must run before isDisabled()
      // check: a matched press whose follow-ups never arrive (drag released
      // off-window) followed by an SPA navigation onto a per-site-disabled
      // URL must not leave stale state to eat later clicks on this page.
      followUps.disarm();
      suppressDoubleClickOn = null;
      if (e.button === 0) longReleaseSuppression.clear();
      cancelLongPress();
      // Enforced at click time against the live URL so a single-page-app
      // navigation onto or off the disable list takes effect immediately.
      if (isDisabled()) {
        doubleClick.reset();
        return;
      }
      const bindings = shortcutOptions.filter(
        ({ keyCodes, gesture }) =>
          ClickToSave.isKeyboardComboActive(keyCodes, active) &&
          (isSingleGestureButton(gesture, e.button) ||
            ((gesture === CLICK_GESTURES.DOUBLE_LEFT || gesture === CLICK_GESTURES.LONG_LEFT) &&
              e.button === 0)),
      );
      if (bindings.length === 0) {
        doubleClick.reset();
        return;
      }
      const source = ClickToSave.findSource(e, options.links, preferLinkAtCurrentPage());
      if (!source) {
        doubleClick.reset();
        return;
      }

      const doubleBinding = mostSpecificBinding(
        bindings.filter(({ gesture }) => gesture === CLICK_GESTURES.DOUBLE_LEFT),
      );
      if (doubleBinding) {
        if (e.detail === 1) warmBackground();
        if (doubleClick.press(e.detail, e.button, source)) {
          suppressDoubleClickOn = source.element;
          e.preventDefault();
          e.stopImmediatePropagation();
          sendClickDownload(doubleBinding, source, contextLinkMetadataFromEvent(e), {
            x: e.clientX,
            y: e.clientY,
          });
          return;
        }
      } else {
        doubleClick.reset();
      }

      const longBinding = mostSpecificBinding(
        bindings.filter(({ gesture }) => gesture === CLICK_GESTURES.LONG_LEFT),
      );
      if (longBinding) {
        // Unlike every immediate gesture, a long press must leave mousedown
        // untouched so a release before the threshold remains an ordinary
        // page click and movement can still become selection or dragging.
        warmBackground();
        longPressKeyCodes = longBinding.keyCodes;
        startLongPressInputTracking();
        longPress?.press(
          {
            binding: longBinding,
            source,
            linkMetadata: contextLinkMetadataFromEvent(e),
            point: { x: e.clientX, y: e.clientY },
          },
          e.clientX,
          e.clientY,
        );
        return;
      }

      const binding = mostSpecificBinding(
        bindings.filter(({ gesture }) => isSingleGestureButton(gesture, e.button)),
      );
      if (!binding) return;
      doubleClick.reset();
      e.preventDefault();
      e.stopImmediatePropagation();
      // Canceling this mousedown does not cancel what the same input sequence
      // triggers afterwards (context menu, middle-click link navigation), so
      // arm a one-shot suppression for the matched gesture's follow-up events.
      followUps.arm(binding.gesture, e.button);
      sendClickDownload(binding, source, contextLinkMetadataFromEvent(e), {
        x: e.clientX,
        y: e.clientY,
      });
    },
    listenerOptions,
  );

  if (longPress) {
    const updateLongPress = (e: MouseEvent): void => {
      if (!acceptInput(e)) return;
      if (e.type === "mousemove") {
        if ((e.buttons & 1) === 0) {
          cancelLongPress();
          return;
        }
        const wasPending = longPress.isPending();
        longPress.move(e.clientX, e.clientY);
        if (wasPending && !longPress.isPending()) cancelLongPress();
      } else if (e.type === "mouseup" && e.button === 0) {
        cancelLongPress();
        if (ownsLongReleaseSuppression) longReleaseSuppression.release();
      } else if (e.type === "dragstart" || (e.type === "mouseout" && e.relatedTarget === null)) {
        cancelLongPress();
      }
    };
    startLongPressInputTracking = () => {
      stopLongPressInputTracking();
      const inputController = new AbortController();
      longPressInputController = inputController;
      const inputListenerOptions = { capture: true, signal: inputController.signal };
      window.addEventListener("mousemove", updateLongPress, inputListenerOptions);
      window.addEventListener("mouseup", updateLongPress, inputListenerOptions);
      window.addEventListener("dragstart", updateLongPress, inputListenerOptions);
      window.addEventListener("mouseout", updateLongPress, inputListenerOptions);
    };
  }

  // Follow-up suppression for a matched middle/right gesture. Only real input
  // consumes the one-shot state: a page-synthesized event must be able neither
  // to burn the suppression before the browser's own follow-up arrives nor to
  // have its default action canceled by us.
  //
  // Back/forward (buttons 3/4) intentionally have no handler here. Measured
  // 2026-07 with Chrome 150 (CDP Input.dispatchMouseEvent, headless and
  // headed) and Firefox 152 (BiDi input.performActions, headless): both
  // browsers deliver cancelable pointerdown/mousedown/pointerup/mouseup for
  // buttons 3/4 to content — so the bindings work in both — but Chrome also
  // fires auxclick while Firefox does not, and NEITHER browser triggered
  // history navigation from protocol-synthesized input, with or without
  // preventDefault on any of those events. The real-hardware back/forward
  // action is decided above the content layer, no content event was shown to
  // gate it, and an unverifiable mouseup/pointerup handler would only cancel
  // unrelated page defaults.
  const suppressFollowUp = (e: MouseEvent) => {
    if (!acceptInput(e)) return;
    // A click the keyboard made (Enter or Space on a focused control) reports
    // no click count. It can never be the click that follows a mouse gesture,
    // so an arm whose own click never arrived — the pressed element was
    // replaced before release — must not cancel it; that arm is stale.
    if (e.type === "click" && e.detail === 0) {
      followUps.disarm();
      return;
    }
    if (!followUps.suppress(e.type, e.button)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  window.addEventListener("contextmenu", suppressFollowUp, listenerOptions);
  window.addEventListener("auxclick", suppressFollowUp, listenerOptions);
  window.addEventListener("click", suppressFollowUp, listenerOptions);

  const suppressCompletedDoubleClick = (e: MouseEvent) => {
    // Same trust rule as suppressFollowUp: a page-synthesized click must
    // neither be canceled nor clear the marker before the browser's own
    // click/dblclick for the completed double arrive.
    if (
      !acceptInput(e) ||
      !suppressDoubleClickOn ||
      e.button !== 0 ||
      !e.composedPath().includes(suppressDoubleClickOn)
    )
      return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "dblclick") suppressDoubleClickOn = null;
  };
  window.addEventListener("click", suppressCompletedDoubleClick, listenerOptions);
  window.addEventListener("dblclick", suppressCompletedDoubleClick, listenerOptions);

  const suppressCompletedLongClick = (e: MouseEvent) => {
    // The initial mousedown remains page-owned. Only the trusted click that a
    // successful hold produces is canceled, which stops link navigation while
    // leaving short clicks, drags, and page-synthesized events untouched.
    if (!acceptInput(e) || e.button !== 0 || !longReleaseSuppression.consume(e.detail)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  if (ownsLongReleaseSuppression) {
    window.addEventListener("click", suppressCompletedLongClick, listenerOptions);
  }

  return teardown;
};

const setupAutoDownload = (options: ResolvedAutoDownloadOptions, dedup: AutoDownloadDedup) => {
  const controller = new AbortController();
  const retryTimers = new Set<number>();
  // A send is in flight from sendMessage until its callback. Teardown cannot
  // tell whether the background already launched such a send, so it reports
  // "interrupted" (the dedup slot stays held); one waiting on a retry timer
  // was never delivered and is reported "skipped".
  type PendingSend = { inFlight: boolean; resolve: (result: AutoDownloadSendResult) => void };
  const pendingSends = new Set<PendingSend>();
  const send = (candidate: AutomaticRoutingCandidate): Promise<AutoDownloadSendResult> =>
    new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve("skipped");
        return;
      }
      const pending: PendingSend = { inFlight: false, resolve };
      pendingSends.add(pending);
      const finish = (result: AutoDownloadSendResult) => {
        pendingSends.delete(pending);
        resolve(result);
      };
      const attempt = (retries: number) => {
        try {
          pending.inFlight = true;
          chrome.runtime.sendMessage(
            {
              type: "AUTO_DOWNLOAD_SOURCE",
              // The background adopts collector media only for the visit the
              // page says it is on (see page-visit.ts); it re-checks the rest.
              body:
                candidate.sourceChannel === "script-media"
                  ? { ...candidate, scriptMediaVisitStart: pageVisit.start() }
                  : candidate,
            },
            (response) => {
              pending.inFlight = false;
              const failed = Boolean(chrome.runtime.lastError);
              if (failed && releaseIfContextInvalidated()) {
                finish("skipped");
                return;
              }
              if (failed && retries > 0 && !controller.signal.aborted) {
                const timer = window.setTimeout(() => {
                  retryTimers.delete(timer);
                  attempt(retries - 1);
                }, 300);
                retryTimers.add(timer);
                return;
              }
              const status = response?.body?.status;
              finish(
                ["started", "skipped", "failed", "declined"].includes(status) ? status : "skipped",
              );
            },
          );
        } catch {
          finish("skipped");
          releaseIfContextInvalidated();
        }
      };
      attempt(2);
    });

  // The per-page limit is a silent stop otherwise: nothing tells the user
  // automatic adoption paused because it hit autoDownloadMaxPerPage. Report it
  // to the background debug log — the diagnostic surface the routing docs
  // already point users at — instead of adding new notification UI copy.
  const reportLimitReached = () => {
    try {
      chrome.runtime.sendMessage(
        {
          type: "AUTO_DOWNLOAD_LIMIT_REACHED",
          body: { maxPerPage: options.autoDownloadMaxPerPage },
        },
        () => chrome.runtime.lastError,
      );
    } catch {
      // Extension context invalidated while the page remained alive.
    }
  };

  const discovery = setupAutoDownloadDiscovery({
    rules: options.filenamePatterns,
    live: options.autoDownloadLive,
    maxPerPage: options.autoDownloadMaxPerPage,
    includeLinks: options.autoDownloadLinks,
    includeDocuments: options.autoDownloadDocuments,
    includeBackgrounds: options.autoDownloadBackgrounds,
    resourceHints: options.autoDownloadManifests,
    includeDataUrls: options.autoDownloadDataUrls,
    includeScriptMedia: options.autoDownloadScriptMedia,
    scriptMediaVisitStart: pageVisit.start,
    isPageDisabled: () =>
      isCurrentPageDisabled() ||
      matchesAnyPatternOrUnreadable(
        String(window.location),
        currentOptions.autoDownloadPausedSites,
      ),
    send,
    onLimitReached: reportLimitReached,
    dedup,
  });
  const addScriptMedia = (sources: ScriptMediaCandidate[]) => {
    if (!controller.signal.aborted && sources.length > 0) discovery.addScriptMedia(sources);
  };
  if (options.autoDownloadScriptMedia) {
    // Pushes reach only a listening discovery, so media requested before this
    // mount (or before the content script ran) is fetched from the collector's
    // buffer once. Later pushes count as sources added after load.
    if (options.autoDownloadLive) liveScriptMediaSink = addScriptMedia;
    try {
      chrome.runtime.sendMessage(
        { type: "SCRIPT_MEDIA_AUTO_REPLAY", body: { visitStart: pageVisit.start() } },
        (response) => {
          if (chrome.runtime.lastError) return;
          addScriptMedia(scriptMediaCandidates(response?.body?.sources, false));
        },
      );
    } catch {
      // Extension context invalidated while the page remained alive.
    }
  }
  return () => {
    controller.abort();
    if (liveScriptMediaSink === addScriptMedia) liveScriptMediaSink = null;
    discovery.stop();
    retryTimers.forEach((timer) => window.clearTimeout(timer));
    retryTimers.clear();
    pendingSends.forEach(({ inFlight, resolve }) => resolve(inFlight ? "interrupted" : "skipped"));
    pendingSends.clear();
  };
};

let currentOptions: ResolvedContentScriptOptions = {
  ...CONTENT_OPTION_DEFAULTS,
  filenamePatterns: "",
};
// A completed hold can overlap a live options update that replaces the
// click-to-save mount. Keep only its one-bit release marker at page lifetime;
// no source element or other page-owned object is retained across remounts.
const pageLongReleaseSuppression = createLongClickReleaseSuppressor(LONG_CLICK_SUPPRESSION_TTL_MS, {
  set: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clear: (timer) => window.clearTimeout(timer),
});
let pageLongReleaseListenersInstalled = false;
const pageLongReleaseMousedown = (event: MouseEvent): void => {
  if (event.isTrusted && event.button === 0) pageLongReleaseSuppression.clear();
};
const pageLongReleaseMouseup = (event: MouseEvent): void => {
  if (event.isTrusted && event.button === 0) pageLongReleaseSuppression.release();
};
const pageLongReleaseClick = (event: MouseEvent): void => {
  if (!event.isTrusted || event.button !== 0 || !pageLongReleaseSuppression.consume(event.detail))
    return;
  event.preventDefault();
  event.stopImmediatePropagation();
};
const ensurePageLongReleaseListeners = (): void => {
  if (pageLongReleaseListenersInstalled) return;
  pageLongReleaseListenersInstalled = true;
  // These low-frequency listeners own release suppression across click-to-save
  // remounts. High-frequency movement tracking remains transient per hold.
  window.addEventListener("mousedown", pageLongReleaseMousedown, { capture: true });
  window.addEventListener("mouseup", pageLongReleaseMouseup, { capture: true });
  window.addEventListener("click", pageLongReleaseClick, { capture: true });
};
const removePageLongReleaseListeners = (): void => {
  // A completed hold may still be awaiting the release click it must consume;
  // keep the listeners until that one-shot state resolves so a rebind cannot
  // let the click through. A skipped removal retries on the next rebind.
  if (!pageLongReleaseListenersInstalled || !pageLongReleaseSuppression.idle()) return;
  pageLongReleaseListenersInstalled = false;
  window.removeEventListener("mousedown", pageLongReleaseMousedown, { capture: true });
  window.removeEventListener("mouseup", pageLongReleaseMouseup, { capture: true });
  window.removeEventListener("click", pageLongReleaseClick, { capture: true });
};
let removeClickToSave: (() => void) | null = null;
let removeAutoDownload: (() => void) | null = null;
let removeBlobDownloadRouting: (() => void) | null = null;
// The mounted live discovery's intake for collector pushes, when it takes them.
// Collector media is adopted only for the page visit it belongs to.
const pageVisit = trackPageVisit(window);

let liveScriptMediaSink: ((sources: ScriptMediaCandidate[]) => void) | null = null;
// Owned per page load, not per discovery mount, so remounts cannot re-send
// sources this page already saved (see AutoDownloadDedup).
let autoDownloadDedup: AutoDownloadDedup = createAutoDownloadDedup();
let receivedInitialOptions = false;
let sourcePanelListenerReady = false;
let announcedSourcePanelReady = false;
let reconfigureOpenSourcePanel: (() => void) | null = null;
const E2E_CONTENT_READY_REQUEST = "SAVE_IN_E2E_CONTENT_READY";
const pendingE2EContentReadyResponses = new Set<(response: { type: string }) => void>();

const acknowledgeE2EContentReady = () => {
  if (!SAVE_IN_CONTENT_E2E || !receivedInitialOptions) return;
  pendingE2EContentReadyResponses.forEach((respond) =>
    respond({ type: E2E_CONTENT_READY_REQUEST }),
  );
  pendingE2EContentReadyResponses.clear();
};

// The per-site disable list turns off every content-script surface on matching
// pages. Feature mounts follow their own options; this predicate is re-evaluated
// at action time against the live URL so a single-page-app navigation that moves
// on or off the list takes effect without an options change. A list the parser
// cannot read in full disables every surface everywhere: a rejected line reads
// as "no match", which would keep running on the one site the line was written
// to exclude, and the list is only ever consulted to decide what to leave alone.
const isCurrentPageDisabled = (): boolean =>
  matchesAnyPatternOrUnreadable(`${window.location}`, currentOptions.perSiteDisableList);

// The opt-in destination picker is one more surface the disable list turns off.
const destinationPicker = createDestinationPickerClient({
  isPageDisabled: isCurrentPageDisabled,
  theme: () => currentOptions.uiTheme,
  releaseIfInvalidated: releaseIfContextInvalidated,
});

// Readiness is evaluated when options arrive or change; a pushState
// navigation off the disable list cannot re-trigger it (content scripts get
// no navigation event), so such a page announces only after a reload or the
// next option change.
const announceSourcePanelReady = () => {
  if (
    !receivedInitialOptions ||
    !sourcePanelListenerReady ||
    announcedSourcePanelReady ||
    isCurrentPageDisabled() ||
    currentOptions.sourcePanelEnabled !== true
  )
    return;
  announcedSourcePanelReady = true;
  try {
    chrome.runtime.sendMessage({ type: "SOURCE_PANEL_READY" }, () => chrome.runtime.lastError);
  } catch {
    // Extension context invalidated while the page remained alive.
  }
};

// Chrome renames generated downloads itself, and its JSON messages would drop
// the bytes; an imported Firefox profile must not take over clicks there.
// Private downloads always stay with the browser.
const canSendBlobs = (): boolean => {
  try {
    return (
      chrome.runtime.getURL("").startsWith("moz-extension:") &&
      chrome.extension.inIncognitoContext !== true
    );
  } catch {
    // Extension context invalidated while the page remained alive.
    return false;
  }
};

const applyOptions = (next: ContentOptions) => {
  const previous = currentOptions;
  currentOptions = { ...currentOptions, ...next };
  // Features mount by their own options; the disable list is enforced at action
  // time. A changed list still re-runs the open-panel gate so newly matching the
  // current page closes an open panel.
  const disableListChanged = previous.perSiteDisableList !== currentOptions.perSiteDisableList;
  const clickOptionsChanged = (
    [
      "contentClickToSave",
      "contentClickToSaveBindings",
      "contentClickToSaveCombo",
      "contentClickToSaveButton",
      "contentClickToSaveLongPressMs",
      "contentPickerGesture",
      "contentPickerBindings",
      "links",
      "preferLinks",
      "preferLinksFilterEnabled",
      "preferLinksFilter",
      "filenamePatterns",
    ] as const
  ).some((key) => previous[key] !== currentOptions[key]);
  // A disable-list change remounts discovery so removing the site from the
  // list resumes automatic saves without a reload — but the dedup state
  // survives that remount, so nothing already saved is re-sent.
  const autoDownloadConfigChanged = (
    [
      "autoDownloadEnabled",
      "filenamePatterns",
      "autoDownloadLive",
      "autoDownloadLinks",
      "autoDownloadDocuments",
      "autoDownloadBackgrounds",
      "autoDownloadManifests",
      "autoDownloadDataUrls",
      "autoDownloadScriptMedia",
      "autoDownloadMaxPerPage",
    ] as const
  ).some((key) => previous[key] !== currentOptions[key]);
  const autoDownloadOptionsChanged =
    disableListChanged ||
    autoDownloadConfigChanged ||
    previous.autoDownloadPausedSites !== currentOptions.autoDownloadPausedSites;
  const sourcePanelOptionsChanged =
    disableListChanged ||
    (
      [
        "sourcePanelEnabled",
        "sourcePanelBackgrounds",
        "sourcePanelLive",
        "sourcePanelPreviews",
        "sourcePanelResourceHints",
        "sourcePanelLinks",
        "uiLocale",
        "uiTheme",
      ] as const
    ).some((key) => previous[key] !== currentOptions[key]);
  if (sourcePanelOptionsChanged) reconfigureOpenSourcePanel?.();
  if (disableListChanged && isCurrentPageDisabled()) destinationPicker.close();
  if (autoDownloadOptionsChanged) {
    // Rule, limit, and toggle edits reset the dedup state (the 4.0 contract:
    // edited rules apply to media already on the page); a disable-list-only
    // edit keeps it, so toggling an unrelated site cannot re-download
    // everything this page already saved.
    if (autoDownloadConfigChanged) autoDownloadDedup = createAutoDownloadDedup();
    removeAutoDownload?.();
    removeAutoDownload =
      currentOptions.autoDownloadEnabled && currentOptions.filenamePatterns.trim()
        ? setupAutoDownload(currentOptions, autoDownloadDedup)
        : null;
  }
  if (clickOptionsChanged) {
    removeClickToSave?.();
    removeClickToSave = null;
    let hasLongPress = false;
    if (currentOptions.contentClickToSave || currentOptions.contentPickerGesture) {
      hasLongPress = activeClickBindings(currentOptions).some(
        ({ gesture }) => gesture === CLICK_GESTURES.LONG_LEFT,
      );
      if (hasLongPress) ensurePageLongReleaseListeners();
      removeClickToSave = setupClickToSave(
        currentOptions,
        undefined,
        isCurrentPageDisabled,
        pageLongReleaseSuppression,
        (source, point) => {
          void destinationPicker.openForClick(source, point);
        },
      );
    }
    if (!hasLongPress) removePageLongReleaseListeners();
  }
  const routesBlobDownloads =
    currentOptions.routeBlobDownloadsFirefox &&
    currentOptions.filenamePatterns.trim() !== "" &&
    canSendBlobs();
  if (routesBlobDownloads && !removeBlobDownloadRouting) {
    removeBlobDownloadRouting = setupBlobDownloadRouting(isCurrentPageDisabled);
  } else if (!routesBlobDownloads) {
    removeBlobDownloadRouting?.();
    removeBlobDownloadRouting = null;
  }
  announceSourcePanelReady();
};

const sendDownload = (source: PageSource) => {
  const { rules, hasCssSelectors } = pageRouting(currentOptions.filenamePatterns);
  return sendRuntimeDownload({
    url: source.url,
    info: {
      pageUrl: `${window.location}`,
      srcUrl: source.url,
      sourceKind: source.kind,
      ...(source.frameUrl ? { frameUrl: source.frameUrl } : {}),
      ...(source.frameId === undefined ? {} : { frameId: source.frameId }),
      ...altTextInfo(sourceOriginElements(source)),
      ...capturedPageTextInfo(rules),
      ...(hasCssSelectors
        ? {
            matchedCssSelectorsByOrigin: matchedCssSelectorsByOrigin(
              sourceOriginElements(source),
              rules,
            ),
          }
        : {}),
    },
  });
};

// Hoisted: the send helpers above call it before this state is declared.
// Declared before any import-time code that could reach it.
function releaseInvalidatedContext(): void {
  removeClickToSave?.();
  removeClickToSave = null;
  removeAutoDownload?.();
  removeAutoDownload = null;
  // Nothing can save for a completed hold any more, so its pending release
  // click belongs to the page.
  pageLongReleaseSuppression.clear();
  removePageLongReleaseListeners();
  // The panel's buttons and live observer can no longer reach the extension,
  // and neither can a destination the picker would offer.
  setSourcePanelOpen(false, sendDownload);
  closeDestinationPicker();
}

const changedDuringRead = new Set<string>();
let lastContextLinkMetadata: ContextLinkMetadata | null = null;
let lastContextImage: ContextImage | null = null;

try {
  window.addEventListener(
    "contextmenu",
    (event) => {
      lastContextLinkMetadata = contextLinkMetadataFromEvent(event);
      // Unlike the link record, nothing later checks this address against
      // what the browser reported, so a page-synthesized event must not be
      // able to choose what a "save page" click saves — nor erase the record
      // of the real right-click it follows. E2E drives it instead.
      if (event.isTrusted || SAVE_IN_CONTENT_E2E) lastContextImage = contextImageFromEvent(event);
    },
    { capture: true },
  );
  // The record must describe the menu that is open now. A menu can open
  // without this script seeing its contextmenu event (Firefox's Shift+right-
  // click bypass, or a page listener that stops the event first), and the
  // record from an earlier right-click would then be saved in the page's
  // place. Every such menu still begins with a press, so each press starts
  // from no record.
  window.addEventListener(
    "mousedown",
    (event) => {
      if (event.isTrusted) lastContextImage = null;
    },
    { capture: true },
  );
} catch {
  // Extension context invalidated before the page listener could be attached.
}

try {
  // Existing tabs receive later option deltas explicitly from the background.
  // Do not subscribe this every-page script to storage changes: Firefox sends
  // the complete old/new history array to every listener on every history
  // update, even though content options have no relationship to history.
  chrome.storage.local.get([...CONTENT_STORAGE_KEYS], (stored) => {
    // Reading lastError suppresses Chrome's unchecked-error log if an update
    // invalidated this long-lived content-script context during the read.
    readLastError(chrome.runtime);
    const snapshot = resolveContentOptions(stored);
    const unchangedSnapshot: ContentOptions = {};
    CONTENT_OPTION_KEYS.forEach((key) => {
      if (!changedDuringRead.has(key)) setContentOption(unchangedSnapshot, key, snapshot[key]);
    });
    if (!changedDuringRead.has("filenamePatterns")) {
      unchangedSnapshot.filenamePatterns =
        typeof stored.filenamePatterns === "string" ? stored.filenamePatterns : "";
    }
    applyOptions(unchangedSnapshot);
    receivedInitialOptions = true;
    acknowledgeE2EContentReady();
    announceSourcePanelReady();
  });
} catch (e) {
  // Extension context invalidated (extension reloaded/updated underneath us)
  receivedInitialOptions = true;
  acknowledgeE2EContentReady();
}

try {
  const createAutomaticRule = ({ url, kind }: PageSource): Promise<void> =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: "CREATE_SOURCE_RULE", body: { sourceUrl: url, sourceKind: kind } },
          () => {
            readLastError(chrome.runtime);
            resolve();
          },
        );
      } catch {
        resolve();
      }
    });
  const resolvedPanelCopies = new Map<string, SourcePanelCopy>();
  const nativePanelCopy = () =>
    createSourcePanelCopy((key, substitutions) => chrome.i18n.getMessage(key, substitutions));
  const loadPanelCopy = (locale: string): Promise<SourcePanelCopy> => {
    const cached = resolvedPanelCopies.get(locale);
    if (cached) return Promise.resolve(cached);
    if (!locale || locale === "en") {
      const copy = nativePanelCopy();
      resolvedPanelCopies.set(locale, copy);
      return Promise.resolve(copy);
    }
    return new Promise<SourcePanelCopy>((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "SOURCE_PANEL_COPY" }, (response) => {
          readLastError(chrome.runtime);
          resolve(
            response?.type === "SOURCE_PANEL_COPY" && isSourcePanelCopy(response.body)
              ? response.body
              : DEFAULT_SOURCE_PANEL_COPY,
          );
        });
      } catch {
        resolve(DEFAULT_SOURCE_PANEL_COPY);
      }
    }).then((copy) => {
      resolvedPanelCopies.set(locale, copy);
      return copy;
    });
  };
  const frameReportListeners = new Set<(report: FrameSourcesReport) => void>();
  const frameSources: FrameSourceTransport = {
    request: (body) => {
      try {
        chrome.runtime.sendMessage(
          { type: "FRAME_SOURCES_REQUEST", body },
          () => chrome.runtime.lastError,
        );
      } catch {
        // Extension context invalidated while the page remained alive.
      }
    },
    subscribe: (listener) => {
      frameReportListeners.add(listener);
      return () => frameReportListeners.delete(listener);
    },
  };
  let sourcePanelIsOpen = false;
  let sourcePanelForcedOpen = false;
  let panelLocalizationQueue = Promise.resolve();
  const createPanelOptions = (copy: SourcePanelCopy, locale: string) => ({
    enabled: currentOptions.sourcePanelEnabled === true,
    includeBackgrounds: currentOptions.sourcePanelBackgrounds !== false,
    live: currentOptions.sourcePanelLive !== false,
    previews: currentOptions.sourcePanelPreviews !== false,
    resourceHints: currentOptions.sourcePanelResourceHints !== false,
    includeLinks: currentOptions.sourcePanelLinks !== false,
    copy,
    locale:
      locale ||
      (typeof chrome.i18n.getUILanguage === "function" ? chrome.i18n.getUILanguage() : ""),
    theme: currentOptions.uiTheme,
    onSaveIntent: warmBackground,
    frameSources,
    // The background refuses private-page drafts so their page/source URLs
    // never cross into extension storage. Keep the content-side affordance in
    // sync with that boundary instead of offering an action that must silently
    // fail. Both supported hosts expose this capability in content scripts.
    ...(chrome.extension?.inIncognitoContext === true ? {} : { onCreateRule: createAutomaticRule }),
    onOpenChange: (open: boolean) => {
      sourcePanelIsOpen = open;
      if (!open) sourcePanelForcedOpen = false;
      try {
        chrome.runtime.sendMessage(
          { type: "SOURCE_PANEL_STATE", body: { open } },
          () => chrome.runtime.lastError,
        );
      } catch {
        // Extension context invalidated while the page remained alive.
      }
    },
  });
  const withPanelCopy = (action: (panelOptions: ReturnType<typeof createPanelOptions>) => void) => {
    const locale = currentOptions.uiLocale || "";
    const cached = resolvedPanelCopies.get(locale);
    if (cached) {
      action(createPanelOptions(cached, locale));
      return;
    }
    if (!locale || locale === "en") {
      const copy = nativePanelCopy();
      resolvedPanelCopies.set(locale, copy);
      action(createPanelOptions(copy, locale));
      return;
    }
    panelLocalizationQueue = panelLocalizationQueue
      .then(() => loadPanelCopy(locale))
      .then((copy) => {
        const activeLocale = currentOptions.uiLocale || "";
        if (activeLocale === locale) {
          action(createPanelOptions(copy, locale));
          return;
        }
        return loadPanelCopy(activeLocale).then((activeCopy) =>
          action(createPanelOptions(activeCopy, activeLocale)),
        );
      })
      .catch(() => {});
  };
  let panelPageWasDisabled: boolean | null = null;
  reconfigureOpenSourcePanel = () => {
    if (!sourcePanelIsOpen) {
      panelPageWasDisabled = null;
      return;
    }
    // Only a TRANSITION onto the disable list closes an open panel: a panel
    // force-opened on an already-disabled page (the explicit TOGGLE contract)
    // must survive unrelated option changes.
    const pageDisabled = isCurrentPageDisabled();
    const movedOntoDisableList = pageDisabled && panelPageWasDisabled === false;
    panelPageWasDisabled = pageDisabled;
    if (
      movedOntoDisableList ||
      (currentOptions.sourcePanelEnabled !== true && !sourcePanelForcedOpen)
    ) {
      setSourcePanelOpen(
        false,
        sendDownload,
        createPanelOptions(DEFAULT_SOURCE_PANEL_COPY, currentOptions.uiLocale || ""),
      );
      return;
    }
    withPanelCopy((panelOptions) =>
      replaceSourcePanel(
        sendDownload,
        sourcePanelForcedOpen ? { ...panelOptions, enabled: true } : panelOptions,
      ),
    );
  };
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (SAVE_IN_CONTENT_E2E && message?.type === E2E_CONTENT_READY_REQUEST) {
      if (receivedInitialOptions) {
        sendResponse({ type: E2E_CONTENT_READY_REQUEST });
        return;
      }
      pendingE2EContentReadyResponses.add(sendResponse);
      // Callback-style Chrome listeners must keep the channel open for the
      // storage-read acknowledgement; Firefox honors the same return value.
      return true;
    }
    if (message?.type === AUTOMATIC_SCAN_REQUEST) {
      sendResponse(
        receivedInitialOptions && !isCurrentPageDisabled()
          ? scanAutomaticPreview(currentOptions, autoDownloadDedup.seen, pageVisit.start())
          : null,
      );
      return;
    }
    if (message?.type === CONTEXT_LINK_METADATA_REQUEST) {
      const expectedHref = message.body?.linkUrl;
      sendResponse(
        typeof expectedHref === "string" && lastContextLinkMetadata
          ? parseContextLinkMetadata(lastContextLinkMetadata, expectedHref)
          : null,
      );
      return;
    }
    if (message?.type === CONTEXT_IMAGE_REQUEST) {
      // One menu click asks once; nothing later may reuse this record.
      const answer = lastContextImage;
      lastContextImage = null;
      sendResponse(answer);
      return;
    }
    if (message?.type === HOVERED_SOURCE_REQUEST) {
      // Wrapped so the background can tell "nothing hovered" from no answer.
      sendResponse({ hovered: hoveredSourceFromDocument(document, ClickToSave.findSource) });
      return;
    }
    if (message?.type === PICKER_OPEN_REQUEST) {
      void destinationPicker
        .open(parsePickerSource(message.body?.source))
        .then((opened) => sendResponse({ opened }));
      // Callback-style Chrome listeners must keep the channel open for the
      // answer that follows the model request; Firefox honors the same value.
      return true;
    }
    if (message?.type === PAGE_TEXT_REQUEST) {
      // The background asks only for a menu save whose rules use pagetext: on
      // this page, and names the selectors; a malformed list captures nothing.
      sendResponse(capturePageText(document, message.body?.selectors));
      return;
    }
    if (message?.type === CONTENT_OPTIONS_CHANGED_MESSAGE) {
      const changed = normalizeContentOptionsPatch(message.body?.options);
      if (!receivedInitialOptions) {
        Object.keys(changed).forEach((key) => changedDuringRead.add(key));
      }
      if (Object.keys(changed).length > 0) applyOptions(changed);
      return;
    }
    if (message?.type === FRAME_SOURCES_FOUND) {
      const report = parseFrameSourcesReport(message.body);
      if (report) frameReportListeners.forEach((listener) => listener(report));
      return;
    }
    if (message?.type === "SCRIPT_MEDIA_DETECTED") {
      const raw = message.body?.sources;
      if (Array.isArray(raw)) {
        const sources = raw.filter(
          (entry: unknown): entry is { url: string; kind: PageSourceKind } =>
            !!entry &&
            typeof (entry as { url?: unknown }).url === "string" &&
            isPageSourceKind((entry as { kind?: unknown }).kind),
        );
        if (sources.length > 0) mergeScriptMediaSources(sources);
      }
      if (!pageVisit.hidden()) liveScriptMediaSink?.(scriptMediaCandidates(raw, true));
      return;
    }
    if (!["TOGGLE_SOURCE_PANEL", "SET_SOURCE_PANEL"].includes(message?.type)) return;
    // An explicit close (SET_SOURCE_PANEL open:false) is always honored.
    if (message.type === "SET_SOURCE_PANEL" && !message.body?.open) {
      setSourcePanelOpen(
        false,
        sendDownload,
        createPanelOptions(DEFAULT_SOURCE_PANEL_COPY, currentOptions.uiLocale || ""),
      );
      return;
    }
    // TOGGLE_SOURCE_PANEL is only sent by the context menu or keyboard command,
    // so it is an explicit user action that opens even a disabled page. An
    // ambient SET_SOURCE_PANEL open:true (background state restore) stays gated.
    if (message.type === "SET_SOURCE_PANEL" && isCurrentPageDisabled()) return;
    withPanelCopy((panelOptions) => {
      if (message.type === "SET_SOURCE_PANEL") {
        setSourcePanelOpen(true, sendDownload, panelOptions);
      } else {
        sourcePanelForcedOpen = message.body?.force === true;
        toggleSourcePanel(
          sendDownload,
          sourcePanelForcedOpen ? { ...panelOptions, enabled: true } : panelOptions,
        );
      }
      // Baseline for the transition-close rule: a panel opened on an
      // already-disabled page must not be closed by later unrelated option
      // changes, only by the page newly matching the list.
      panelPageWasDisabled = sourcePanelIsOpen ? isCurrentPageDisabled() : null;
    });
    return undefined;
  });
  // Unlike timer retries in the service worker, this handshake is emitted
  // only after the receiving listener exists and reliably restores an open
  // panel after navigation or an extension worker restart.
  sourcePanelListenerReady = true;
  announceSourcePanelReady();
} catch {
  // Extension context invalidated.
}

export default { ...ClickToSave, setupClickToSave };
