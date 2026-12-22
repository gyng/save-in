// @vitest-environment jsdom
import {
  createSyntaxEditor,
  renderSyntaxHighlight,
  setSyntaxEditorDiagnostics,
  setupSyntaxEditors,
  SYNTAX_EDITOR_LINE_SELECTED_EVENT,
} from "../../../src/options/syntax-editor/syntax-editor.ts";

// Read a CSSStyleDeclaration member so its methods keep the real receiver.
const bound = (target: CSSStyleDeclaration, property: PropertyKey): unknown => {
  const value: unknown = Reflect.get(target, property, target);
  return typeof value === "function" ? value.bind(target) : value;
};

describe("syntax editor surface", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  test("mirrors edits in the highlighted source overlay", () => {
    document.body.innerHTML = '<label>Rules<textarea id="rules"></textarea></label>';
    const label = document.querySelector("label")!;
    const textarea = document.querySelector("textarea")!;
    textarea.value = "filename/i: \\.png$\ninto: images/:date:";
    const editor = createSyntaxEditor(textarea, "routing");

    expect(textarea.getAttribute("wrap")).toBe("off");
    const overlay = label.querySelector<HTMLElement>('pre[aria-hidden="true"]')!;
    expect(overlay.textContent).toContain(textarea.value);

    textarea.value += "\nbroken";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const diagnostic = overlay.querySelector<HTMLElement>("[data-diagnostic]")!;
    expect(diagnostic.textContent).toBe("broken");
    expect(diagnostic.dataset.diagnostic).toContain("L3:");

    setSyntaxEditorDiagnostics(textarea, [
      {
        start: textarea.value.length - "broken".length,
        end: textarea.value.length,
        line: 3,
        column: 0,
        message: "Invalid clause: broken",
        severity: "error",
      },
    ]);
    expect(document.querySelector('[data-diagnostic="L3: Invalid clause: broken"]')).not.toBeNull();

    editor.destroy();
    expect(label.querySelector("pre")).toBeNull();
    expect(textarea.parentElement).toBe(label);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  test("renders read-only routing highlights without editor chrome", () => {
    const source = "filename/i: \\.png$\ninto: images/:date:";
    const target = document.createElement("pre");

    renderSyntaxHighlight(target, "routing", source);

    expect(target.textContent).toBe(source);
    expect(target.querySelector(".syntax-token-matcher")?.textContent).toBe("filename");
    expect(target.querySelector(".syntax-token-variable")?.textContent).toBe(":date:");
    expect(target.querySelector(".syntax-editor-end-marker")).toBeNull();
  });

  test("refreshes highlighting after stored options are restored", () => {
    document.body.innerHTML = '<textarea id="filter"></textarea>';
    const textarea = document.querySelector("textarea")!;
    createSyntaxEditor(textarea, "match-patterns");

    textarea.value = "https://example.com/*";
    document.dispatchEvent(new Event("options-restored"));

    expect(document.querySelector(".syntax-editor-overlay")?.textContent).toContain(textarea.value);
    expect(document.querySelector(".syntax-token-matcher")?.textContent).toBe("https");
  });

  test("exposes persistent validation feedback for configured syntax editors", () => {
    document.body.innerHTML = `<textarea
      id="filter"
      data-syntax-validation-summary="filter-error"
      aria-describedby="filter-help filter-error"
    >not a pattern</textarea>
    <div id="filter-help">Enter one pattern per line.</div>
    <div id="filter-error" role="status" hidden>No downloads will match.</div>`;
    const textarea = document.querySelector<HTMLTextAreaElement>("#filter")!;
    const summary = document.querySelector<HTMLElement>("#filter-error")!;
    const editor = createSyntaxEditor(textarea, "match-patterns");

    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(textarea.getAttribute("aria-describedby")).toBe("filter-help filter-error");
    expect(summary.hidden).toBe(false);

    textarea.value = "https://example.com/*";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(textarea.hasAttribute("aria-invalid")).toBe(false);
    expect(summary.hidden).toBe(true);

    editor.destroy();
    expect(textarea.hasAttribute("aria-invalid")).toBe(false);
    expect(summary.hidden).toBe(true);
  });

  test("renders diagnostics, caret feedback, and gutter navigation without hover tooltips", () => {
    document.body.innerHTML = '<textarea id="paths">first\nsecond</textarea>';
    const textarea = document.querySelector("textarea")!;
    createSyntaxEditor(textarea, "directories");
    setSyntaxEditorDiagnostics(textarea, [
      {
        start: 6,
        end: 12,
        line: 2,
        column: 0,
        message: "Bad destination",
        severity: "warning",
      },
    ]);

    const overlay = document.querySelector<HTMLElement>('pre[aria-hidden="true"]')!;
    const diagnostic = overlay.querySelector<HTMLElement>(
      '[data-diagnostic="L2: Bad destination"]',
    )!;
    expect(diagnostic.textContent).toBe("second");
    expect(diagnostic.dataset.diagnostic).toBe("L2: Bad destination");
    expect(
      document.querySelector<HTMLElement>('[data-start="6"][data-diagnostic="L2: Bad destination"]')
        ?.textContent,
    ).toBe("2");

    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue({
      top: 0,
      left: 0,
      right: 400,
      bottom: 200,
      width: 400,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    textarea.dispatchEvent(new MouseEvent("mousemove", { clientX: 2, clientY: 25 }));
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tooltip.hidden).toBe(true);

    textarea.setSelectionRange(8, 8);
    textarea.dispatchEvent(new MouseEvent("click"));
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("Bad destination");
    textarea.dispatchEvent(new MouseEvent("mouseleave"));
    expect(tooltip.hidden).toBe(false);
    textarea.dispatchEvent(new FocusEvent("blur"));
    expect(tooltip.hidden).toBe(true);

    textarea.value = "first\nfixed";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(overlay.querySelector('[data-diagnostic="L2: Bad destination"]')).toBeNull();
    setSyntaxEditorDiagnostics(textarea, [
      {
        start: textarea.value.length,
        end: textarea.value.length,
        line: 2,
        column: 5,
        message: "Value required",
        severity: "error",
      },
    ]);
    expect(overlay.querySelector('[data-diagnostic="L2: Value required"]')?.textContent).toBe("d");

    document
      .querySelector<HTMLElement>('div[aria-hidden="true"] [data-start="6"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(textarea.selectionStart).toBe(6);
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("L2");
  });

  test("sets up all option syntax editors once and rejects a disconnected textarea", () => {
    document.body.innerHTML = [
      '<textarea id="paths">one</textarea>',
      '<textarea id="filenamePatterns">into: images</textarea>',
      '<textarea id="preferLinksFilter">example\\.com</textarea>',
      '<textarea id="browserDownloadFilter">*://example.com/*</textarea>',
      '<textarea id="browserDownloadExcludeFilter" data-syntax-validation-summary="exclude-error">blob:https://example.com/*</textarea>',
      '<textarea id="setRefererHeaderFilter" data-syntax-validation-summary="referer-error">blob:https://example.com/*</textarea>',
      '<div id="exclude-error"></div><div id="referer-error"></div>',
    ].join("");

    const editors = setupSyntaxEditors();
    expect(editors.map(({ textarea }) => textarea.getAttribute("aria-invalid"))).toEqual([
      null,
      null,
      null,
      null,
      null,
      "true",
    ]);
    expect(editors.map(({ language }) => language)).toEqual([
      "directories",
      "routing",
      "regular-expressions",
      "match-patterns",
      "match-patterns",
      "match-patterns",
    ]);
    expect(createSyntaxEditor(editors[0]!.textarea, "directories")).toBe(editors[0]);
    expect(setupSyntaxEditors()).toEqual(editors);

    editors.forEach((editor) => editor.destroy());
    document.body.innerHTML = "";
    expect(setupSyntaxEditors()).toEqual([]);

    const disconnected = document.createElement("textarea");
    expect(() => createSyntaxEditor(disconnected, "routing")).toThrow(
      "Syntax editor textarea must be connected",
    );
  });

  test("keeps diagnostic prose out of editable code lines", () => {
    document.body.innerHTML = '<textarea id="paths">first\nsecond</textarea>';
    const textarea = document.querySelector("textarea")!;
    createSyntaxEditor(textarea, "directories");
    setSyntaxEditorDiagnostics(textarea, [
      {
        start: 7,
        end: 10,
        line: 2,
        column: 1,
        message: "Bad destination",
        severity: "error",
      },
    ]);

    textarea.focus();
    textarea.setSelectionRange(8, 8);
    textarea.dispatchEvent(new Event("select"));
    expect(document.querySelector(".syntax-editor-inline-diagnostic")).toBeNull();
    expect(document.querySelector(".syntax-editor-inline-row")).toBeNull();
    expect(document.querySelector<HTMLElement>(".syntax-editor-tooltip")?.textContent).toContain(
      "Bad destination",
    );
  });

  test("places a caret tooltip by an assumed 16px font when none is computed", () => {
    document.body.innerHTML = '<textarea id="paths">first\nsecond</textarea>';
    const textarea = document.querySelector("textarea")!;
    createSyntaxEditor(textarea, "directories");
    setSyntaxEditorDiagnostics(textarea, [
      { start: 6, end: 12, line: 2, column: 0, message: "Bad destination", severity: "warning" },
    ]);
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const computed = real(element);
      if (element !== textarea) return computed;
      return new Proxy(computed, {
        get: (target, property) => (property === "fontSize" ? "" : bound(target, property)),
      });
    });

    // jsdom lays nothing out, so the probe measures 0 and the font decides.
    textarea.setSelectionRange(8, 8);
    textarea.dispatchEvent(new MouseEvent("click"));
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.style.left).not.toContain("NaN");
    vi.restoreAllMocks();
  });

  test("handles caret, keyboard, visibility, and scroll states", () => {
    document.body.innerHTML = '<textarea id="paths">first\n\tsecond</textarea>';
    const textarea = document.querySelector("textarea")!;
    const lineSelections: number[] = [];
    textarea.addEventListener(SYNTAX_EDITOR_LINE_SELECTED_EVENT, (event) => {
      if (event instanceof CustomEvent) {
        lineSelections.push(Reflect.get(event.detail ?? {}, "sourceIndex"));
      }
    });
    const editor = createSyntaxEditor(textarea, "directories");
    const lineNumbers = () => document.querySelectorAll<HTMLElement>(".syntax-editor-line-number");
    expect(lineNumbers()[0]?.classList).toContain("is-current");
    expect(lineSelections).toEqual([0]);
    setSyntaxEditorDiagnostics(textarea, [
      {
        start: 6,
        end: 13,
        line: 2,
        column: 0,
        message: "Bad destination",
        severity: "warning",
      },
    ]);
    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue({
      top: 10,
      left: 10,
      right: 410,
      bottom: 210,
      width: 400,
      height: 200,
      x: 10,
      y: 10,
      toJSON: () => ({}),
    });
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;

    textarea.setSelectionRange(0, 2);
    textarea.dispatchEvent(new MouseEvent("click"));
    expect(tooltip.hidden).toBe(true);

    textarea.setSelectionRange(0, 0);
    textarea.dispatchEvent(new MouseEvent("click"));
    expect(tooltip.hidden).toBe(true);

    textarea.dispatchEvent(new MouseEvent("mousemove", { clientX: 5, clientY: 500 }));
    textarea.dispatchEvent(new MouseEvent("mousemove", { clientX: 12, clientY: 12 }));
    expect(tooltip.hidden).toBe(true);

    textarea.dispatchEvent(new MouseEvent("mousemove", { clientX: 12, clientY: 40 }));
    expect(tooltip.hidden).toBe(true);
    textarea.setSelectionRange(8, 8);
    textarea.dispatchEvent(new MouseEvent("click"));
    expect(lineNumbers()[0]?.classList).not.toContain("is-current");
    expect(lineNumbers()[1]?.classList).toContain("is-current");
    expect(lineSelections).toEqual([0, 1]);
    textarea.dispatchEvent(new MouseEvent("mousemove", { clientX: 12, clientY: 12 }));
    expect(tooltip.hidden).toBe(false);

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(tooltip.hidden).toBe(true);
    textarea.dispatchEvent(
      new CustomEvent("syntax-editor-visibility", { detail: { visible: true } }),
    );
    expect(lineSelections).toEqual([0, 1, 1]);
    textarea.dispatchEvent(new Event("syntax-editor-visibility"));
    textarea.dispatchEvent(new CustomEvent("syntax-editor-visibility"));
    textarea.dispatchEvent(
      new CustomEvent("syntax-editor-visibility", { detail: { visible: false } }),
    );

    textarea.scrollLeft = 12;
    textarea.scrollTop = 24;
    textarea.dispatchEvent(new Event("scroll"));
    expect(document.querySelector<HTMLElement>(".syntax-editor-overlay")!.style.transform).toBe(
      "translate(-12px, -24px)",
    );
    const selectionStart = vi.spyOn(textarea, "selectionStart", "get").mockReturnValue(-1);
    textarea.dispatchEvent(new Event("select"));
    selectionStart.mockRestore();
    editor.destroy();
  });

  test("asks for each webhook rejection's own message", () => {
    // The reason a rejected endpoint carries is the catalog key, and every
    // reason has to fetch its own: a mapping that reached for a neighbour's
    // would show the wrong cause, and one that reached for nothing would put a
    // bare identifier in front of the user. Echoing the key back proves which
    // was asked for. The literals here are also what check-i18n reads to call a
    // catalog entry used.
    const reasons = [
      "webhookEndpointMalformed",
      "webhookEndpointNotHttps",
      "webhookEndpointNotHttpOrHttps",
      "webhookEndpointCredentials",
      "webhookEndpointFragment",
      "webhookEndpointOverLimit",
    ];
    document.body.innerHTML = '<textarea id="webhookUrl">bad</textarea>';
    const textarea = document.querySelector("textarea")!;
    vi.mocked(global.browser.i18n.getMessage).mockImplementation(
      (key: string) => `translated:${key}`,
    );
    createSyntaxEditor(textarea, "webhook-endpoints");

    reasons.forEach((reason) => {
      setSyntaxEditorDiagnostics(textarea, [
        { start: 0, end: 3, line: 1, column: 0, message: reason, severity: "error" },
      ]);
      expect(
        document.querySelector(`[data-diagnostic="L1: translated:${reason}"]`),
        `${reason} must render its own message`,
      ).not.toBeNull();
    });

    // A catalog that has not caught up yet leaves the reason itself on screen:
    // unhelpful, but the line still says which endpoint it blames.
    vi.mocked(global.browser.i18n.getMessage).mockReturnValue("");
    reasons.forEach((reason) => {
      setSyntaxEditorDiagnostics(textarea, [
        { start: 0, end: 3, line: 1, column: 0, message: reason, severity: "error" },
      ]);
      expect(
        document.querySelector(`[data-diagnostic="L1: ${reason}"]`),
        `${reason} must fall back to its own reason`,
      ).not.toBeNull();
    });
  });

  test("deduplicates diagnostics and contains malformed gutter targets", () => {
    document.body.innerHTML = '<textarea id="paths">abc\ndef</textarea>';
    const textarea = document.querySelector("textarea")!;
    vi.mocked(global.browser.i18n.getMessage).mockReturnValue("");
    createSyntaxEditor(textarea, "directories");
    setSyntaxEditorDiagnostics(textarea, [
      { start: 0, end: 1, line: 1, column: 0, message: "matchPatternInvalid", severity: "error" },
      {
        start: 1,
        end: 2,
        line: 1,
        column: 1,
        message: "regularExpressionInvalid",
        severity: "warning",
      },
      { start: 4, end: 5, line: 2, column: 0, message: "ruleBadClause", severity: "error" },
    ]);
    setSyntaxEditorDiagnostics(textarea, [
      { start: -10, end: 99, line: 1, column: 0, message: "html_required", severity: "error" },
      { start: 0, end: 3, line: 1, column: 0, message: "html_required: detail", severity: "error" },
      { start: 1, end: 2, line: 1, column: 0, message: "html_required", severity: "error" },
      { start: 0, end: 0, line: 1, column: 0, message: "At start", severity: "warning" },
      { start: 0, end: 3, line: 1, column: 0, message: "Other", severity: "warning" },
      { start: 4, end: 7, line: 2, column: 0, message: "Second", severity: "warning" },
    ]);

    const gutter = document.querySelector<HTMLElement>(".syntax-editor-gutter")!;
    const second = gutter.querySelector<HTMLElement>('[data-line="2"]')!;
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tooltip.textContent).toContain("Second");
    second.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    expect(tooltip.hidden).toBe(true);

    textarea.setSelectionRange(5, 5);
    textarea.dispatchEvent(new MouseEvent("click"));
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    expect(tooltip.textContent).toContain("Second");
    second.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    expect(tooltip.hidden).toBe(false);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    setSyntaxEditorDiagnostics(textarea, []);
    const cleanSecond = gutter.querySelector<HTMLElement>('[data-start="4"]')!;
    cleanSecond.dataset.line = "2";
    cleanSecond.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    expect(document.querySelector<HTMLElement>('[role="tooltip"]')!.hidden).toBe(true);

    gutter.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    gutter.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const text = document.createTextNode("x");
    gutter.append(text);
    text.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    text.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
});
