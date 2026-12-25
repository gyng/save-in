import {
  MESSAGE_TYPES,
  OptionsManagement,
  Menus,
  router,
  backgroundRuntime,
  onMessage,
  onMessageExternal,
  setupGlobals,
  waitForCall,
} from "./messaging.fixture.ts";

beforeEach(() => setupGlobals());

describe("config API", () => {
  test("GET_SCHEMA returns option name/type/default/description", () => {
    const sendResponse = vi.fn();
    onMessageExternal({ type: MESSAGE_TYPES.GET_SCHEMA }, {}, sendResponse);
    expect(sendResponse).toHaveBeenCalledWith({
      type: MESSAGE_TYPES.SCHEMA,
      body: {
        version: 1,
        options: [
          { name: "prompt", type: "BOOL", default: false, description: "Always open Save As" },
          { name: "paths", type: "VALUE", default: ".", description: "The menu structure" },
        ],
      },
    });
  });

  test("GET_SCHEMA supplies an empty description for an undocumented option", () => {
    Reflect.deleteProperty(OptionsManagement.OPTION_DESCRIPTIONS, "paths");
    const sendResponse = vi.fn();
    onMessageExternal({ type: MESSAGE_TYPES.GET_SCHEMA }, {}, sendResponse);
    expect(sendResponse.mock.calls[0]![0]!.body.options[1].description).toBe("");
  });

  test("GET_CONFIG returns saved apply-ready values and fills omitted defaults", async () => {
    vi.mocked(global.browser.storage.local.get).mockResolvedValueOnce({
      prompt: true,
      paths: { malformed: true },
    });
    const sendResponse = vi.fn();

    expect(onMessage({ type: MESSAGE_TYPES.GET_CONFIG }, {}, sendResponse)).toBe(true);
    await waitForCall(sendResponse);

    expect(global.browser.storage.local.get).toHaveBeenCalledWith(["prompt", "paths"]);
    expect(sendResponse).toHaveBeenCalledWith({
      type: MESSAGE_TYPES.CONFIG,
      body: { version: 1, config: { prompt: true, paths: "." } },
    });
  });

  test("GET_CONFIG is not reachable from external extensions", () => {
    const sendResponse = vi.fn();
    onMessageExternal({ type: MESSAGE_TYPES.GET_CONFIG }, {}, sendResponse);
    expect(global.browser.storage.local.get).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0]![0]!.body.error).toBe("UNKNOWN_TYPE");
  });

  test("exposes vocabulary and parser grammars to external integrations", () => {
    const vocabularyResponse = vi.fn();
    onMessageExternal({ type: MESSAGE_TYPES.GET_KEYWORDS }, {}, vocabularyResponse);
    expect(vocabularyResponse.mock.calls[0]![0]!.body).toMatchObject({
      matchers: expect.any(Array),
      variables: [":date:", ":year:"],
      routingActions: ["exclude: true", "after: close-tab", "convert: png"],
      automaticMatchers: expect.arrayContaining(["pagedomain", "sourcekind", "mediatype"]),
      automaticContext: "auto",
      sourceKinds: expect.arrayContaining(["image", "document", "link"]),
    });

    const grammarResponse = vi.fn();
    onMessageExternal({ type: MESSAGE_TYPES.GET_GRAMMARS }, {}, grammarResponse);
    const response = grammarResponse.mock.calls[0]![0]!;
    expect(response.type).toBe(MESSAGE_TYPES.GRAMMAR_LIST);
    expect(response.body.version).toBe(1);
    expect(response.body.grammars.map((grammar: { id: string }) => grammar.id)).toEqual([
      "directories",
      "routing",
    ]);
    expect(response.body.grammars[1]).toMatchObject({
      option: "filenamePatterns",
      ebnf: expect.stringContaining("routing-document"),
      semantics: expect.arrayContaining([
        expect.stringContaining("exclude: true"),
        expect.stringContaining("after: close-tab"),
      ]),
      examples: expect.arrayContaining([expect.stringContaining("context: ^auto$")]),
    });
  });

  test("VALIDATE dry-runs paths and rules and returns errors + preview", async () => {
    vi.mocked(router.parseRulesCollecting).mockReturnValue({
      rules: [],
      errors: [{ message: "bad rule", error: "bad rule" }],
    });
    const sendResponse = vi.fn();
    expect(
      onMessageExternal(
        { type: MESSAGE_TYPES.VALIDATE, body: { paths: " dogs \n>cats", filenamePatterns: "x" } },
        {},
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);
    expect(Menus.buildTree).toHaveBeenCalledWith(["dogs", ">cats"]);
    expect(router.parseRulesCollecting).toHaveBeenCalledWith("x");
    const { body } = sendResponse.mock.calls[0]![0]!;
    expect(body.pathErrors).toEqual([]);
    expect(body.ruleErrors).toEqual([{ message: "bad rule", error: "bad rule" }]);
    expect(body.menuPreview).toHaveLength(2);
  });

  test("external VALIDATE reports CSS syntax as unverified in a DOM-free background", async () => {
    vi.spyOn(global.browser.i18n, "getMessage").mockReturnValue("");
    vi.mocked(router.parseRulesCollecting).mockReturnValue({
      rules: [
        [
          {
            name: "css",
            value: "[",
            type: "MATCHER",
            matcher: vi.fn(),
          },
          { name: "into", value: "files/", type: "DESTINATION" },
        ] as any,
      ],
      errors: [],
    });
    const sendResponse = vi.fn();

    onMessageExternal(
      { type: MESSAGE_TYPES.VALIDATE, body: { filenamePatterns: "css: [\ninto: files/" } },
      { id: "css-validator" },
      sendResponse,
    );
    await waitForCall(sendResponse);

    expect(sendResponse.mock.calls[0]![0]!.body.ruleErrors).toEqual([
      {
        error: "[",
        message: "CSS selector syntax is not verified in background validation",
        warning: true,
      },
    ]);
  });

  test("VALIDATE returns a rule trace when sample download info is supplied", async () => {
    const rules = [{ name: "into", value: "images/:filename:", type: "DESTINATION" }] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    vi.mocked(router.traceRules).mockResolvedValue({ selectedRule: 1 } as any);
    const info = { url: "https://x/cat.jpg", filename: "cat.jpg" };
    const sendResponse = vi.fn();
    expect(
      onMessage(
        { type: MESSAGE_TYPES.VALIDATE, body: { filenamePatterns: "x", info } },
        {},
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);
    expect(router.traceRules).toHaveBeenCalledWith(rules, info);
    expect(sendResponse.mock.calls[0]![0]!.body.ruleTrace).toEqual({ selectedRule: 1 });
  });

  test("VALIDATE restores a serialized test time before tracing", async () => {
    const rules = [{ name: "into", value: ":date:-:filename:", type: "DESTINATION" }] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    vi.mocked(router.traceRules).mockResolvedValue({ selectedRule: 1 } as any);
    const sendResponse = vi.fn();

    expect(
      onMessage(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: {
            filenamePatterns: "x",
            info: { filename: "cat.jpg", now: "2026-07-15T12:30:00.000Z" },
          },
        },
        {},
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);
    expect(router.traceRules).toHaveBeenCalledWith(rules, {
      filename: "cat.jpg",
      now: new Date("2026-07-15T12:30:00.000Z"),
    });
  });

  test("external VALIDATE never falls back to the tracked browser tab", async () => {
    const rules = [[{ name: "into", value: "images", type: "DESTINATION" }]] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    const sendResponse = vi.fn();

    expect(
      onMessageExternal(
        { type: MESSAGE_TYPES.VALIDATE, body: { filenamePatterns: "x", info: {} } },
        { id: "validation-client" },
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);

    expect(router.traceRules).toHaveBeenCalledWith(rules, { currentTab: null });
  });

  // The automatic trace builds its own info from the candidate. Leaving the
  // currentTab key off it makes pagetitle: matching fall back to the tracked
  // tab, handing an external caller the title of whatever the user is reading.
  test("external automatic VALIDATE never falls back to the tracked browser tab", async () => {
    const rules = [[{ name: "into", value: "images", type: "DESTINATION" }]] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    const sendResponse = vi.fn();

    expect(
      onMessageExternal(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: {
            filenamePatterns: "x",
            automaticCandidate: {
              pageUrl: "https://example.com/gallery",
              sourceUrl: "https://example.com/img/cat.png",
              sourceKind: "image",
            },
          },
        },
        { id: "validation-client" },
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);

    expect(router.traceRules).toHaveBeenCalledWith(
      rules,
      expect.objectContaining({ currentTab: null }),
      expect.any(Function),
    );
  });

  // A real automatic save carries the sender tab, so a caller that names the
  // page it is asking about must get a trace that models :pagetitle: naming.
  test("external automatic VALIDATE traces against a named candidate tab", async () => {
    const rules = [[{ name: "into", value: "images", type: "DESTINATION" }]] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    const sendResponse = vi.fn();

    expect(
      onMessageExternal(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: {
            filenamePatterns: "x",
            automaticCandidate: {
              pageUrl: "https://example.com/gallery",
              sourceUrl: "https://example.com/img/cat.png",
              sourceKind: "image",
              currentTab: { title: "Cat Gallery" },
            },
          },
        },
        { id: "validation-client" },
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);

    expect(router.traceRules).toHaveBeenCalledWith(
      rules,
      expect.objectContaining({ currentTab: { title: "Cat Gallery" } }),
      expect.any(Function),
    );
  });

  test("external VALIDATE rejects unsafe regexes before tracing", async () => {
    const rules = [
      [
        {
          name: "filename",
          value: /(a+)+$/,
          type: "MATCHER",
          matcher: vi.fn(),
        },
        { name: "into", value: "images", type: "DESTINATION" },
      ],
    ] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    const sendResponse = vi.fn();

    expect(
      onMessageExternal(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: { filenamePatterns: "filename: (a+)+$\ninto: images", info: { filename: "a" } },
        },
        { id: "validation-client" },
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);

    // Reported and dropped, never executed: the trace runs with the rule gone.
    expect(router.traceRules).toHaveBeenCalledWith([], expect.anything());
    expect(sendResponse.mock.calls[0]![0]!.body.ruleErrors).toEqual([
      expect.objectContaining({ error: "(a+)+$" }),
    ]);
  });

  test("external VALIDATE reports an unsafe rename find behind a safe matcher", async () => {
    // A safe matcher lets the rule reach trace selection, where
    // applyRenameTransform would run the catastrophic find against an
    // attacker-supplied filename. The rule must never reach the tracer.
    const rules = [
      [
        { name: "sourceurl", value: /./, type: "MATCHER", matcher: vi.fn(() => ["x"]) },
        { name: "rename", value: "(a+)+$ -> x", find: /(a+)+$/, replacement: "x", type: "RENAME" },
        { name: "into", value: "images/", type: "DESTINATION" },
      ],
    ] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    const sendResponse = vi.fn();

    expect(
      onMessageExternal(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: {
            filenamePatterns: "sourceurl: .\nrename: (a+)+$ -> x\ninto: images/",
            info: { filename: "aaaaaaaaaaaaaaaaaaaa!" },
          },
        },
        { id: "validation-client" },
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);

    expect(router.traceRules).toHaveBeenCalledWith([], expect.anything());
    expect(sendResponse.mock.calls[0]![0]!.body.ruleErrors).toEqual([
      expect.objectContaining({ error: "(a+)+$" }),
    ]);
  });

  test("WebMCP VALIDATE uses the external regex safeguards", async () => {
    const rules = [
      [
        {
          name: "filename",
          value: /(a+)+$/,
          type: "MATCHER",
          matcher: vi.fn(),
        },
        { name: "into", value: "images", type: "DESTINATION" },
      ],
    ] as any;
    vi.mocked(router.parseRulesCollecting).mockReturnValue({ rules, errors: [] });
    const sendResponse = vi.fn();

    expect(
      onMessage(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: {
            filenamePatterns: "filename: (a+)+$\ninto: images",
            info: { filename: "a" },
            validationSource: "webmcp",
          },
        } as any,
        { id: "save-in" },
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);

    expect(router.traceRules).toHaveBeenCalledWith([], expect.anything());
    expect(sendResponse.mock.calls[0]![0]!.body.ruleErrors).toEqual([
      expect.objectContaining({ error: "(a+)+$" }),
    ]);
  });

  test("external VALIDATE rejects oversized input before parsing", () => {
    const sendResponse = vi.fn();

    onMessageExternal(
      {
        type: MESSAGE_TYPES.VALIDATE,
        body: { filenamePatterns: "x".repeat(32_769) },
      },
      { id: "validation-client" },
      sendResponse,
    );

    expect(router.parseRulesCollecting).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      type: MESSAGE_TYPES.VALIDATE,
      body: {
        status: MESSAGE_TYPES.ERROR,
        error: "BAD_REQUEST",
        message: "Validation rules are too large",
        version: 1,
      },
    });
  });

  test("VALIDATE parses and traces unified automatic routing rules", async () => {
    const filenamePatterns = [
      "context: ^auto$",
      "pagedomain: ^example\\.test$",
      "sourcekind: ^image$",
      "into: Images",
    ].join("\n");
    vi.mocked(router.traceRules).mockResolvedValue({
      selectedRule: 1,
      destination: "Images",
    } as any);
    const sendResponse = vi.fn();
    expect(
      onMessageExternal(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: {
            filenamePatterns,
            automaticCandidate: {
              pageUrl: "https://example.test/gallery",
              sourceUrl: "https://cdn.test/cat.png",
              sourceKind: "image",
            },
          },
        },
        {},
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);
    expect(router.traceRules).toHaveBeenCalledWith(
      expect.any(Array),
      {
        context: "AUTO",
        currentTab: null,
        pageUrl: "https://example.test/gallery",
        sourceUrl: "https://cdn.test/cat.png",
        url: "https://cdn.test/cat.png",
        sourceKind: "image",
        mediaType: "image",
        suggestedFilename: "cat.png",
        filename: "cat.png",
        initialFilename: "cat.png",
      },
      expect.any(Function),
    );
    expect(sendResponse.mock.calls[0]![0]!.body).toMatchObject({
      automaticTrace: { selectedRule: 1, destination: "Images" },
    });
  });

  test("automatic data validation uses execution's neutral filename and payload-safe eligibility", async () => {
    const filenamePatterns = [
      "context: ^auto$",
      "pageurl: example",
      "sourcekind: image",
      "into: :sourceurl:",
      "",
      "context: ^auto$",
      "pageurl: example",
      "sourcekind: image",
      "into: Images/download",
    ].join("\n");
    const rule = (destination: string) => [
      { name: "context", value: /^auto$/, type: "MATCHER" },
      { name: "pageurl", value: /example/, type: "MATCHER" },
      { name: "sourcekind", value: /image/, type: "MATCHER" },
      { name: "into", value: destination, type: "DESTINATION" },
    ];
    vi.mocked(router.parseRulesCollecting).mockReturnValue({
      rules: [rule(":sourceurl:"), rule("Images/download")] as any,
      errors: [],
    });
    vi.mocked(router.traceRules).mockResolvedValue({ selectedRule: 2 } as any);
    const sendResponse = vi.fn();

    expect(
      onMessageExternal(
        {
          type: MESSAGE_TYPES.VALIDATE,
          body: {
            filenamePatterns,
            automaticCandidate: {
              pageUrl: "https://example.test/gallery",
              sourceUrl: "data:image/png;base64,SECRET",
              sourceKind: "image",
            },
          },
        },
        {},
        sendResponse,
      ),
    ).toBe(true);
    await waitForCall(sendResponse);

    const [rules, info, eligible] = vi.mocked(router.traceRules).mock.calls.at(-1)!;
    expect(info).toMatchObject({
      suggestedFilename: "download",
      filename: "download",
      initialFilename: "download",
    });
    expect(eligible?.(rules[0]!)).toBe(false);
    expect(eligible?.(rules[1]!)).toBe(true);
  });

  test("automatic validation replays candidate page text for pagetext: rules", async () => {
    // The real parser and trace: the point is that a pagetext: rule, which
    // could only ever trace unmatched without page text, can now match.
    vi.mocked(router.parseRulesCollecting).mockRestore();
    vi.mocked(router.traceRules).mockRestore();
    const filenamePatterns = [
      "context: ^auto$",
      "pagedomain: ^example\\.test$",
      "sourcekind: ^image$",
      "pagetext: h1.artist",
      "into: Artists/:pagetext:",
    ].join("\n");
    const automaticCandidate = {
      pageUrl: "https://example.test/gallery",
      sourceUrl: "https://cdn.test/cat.png",
      sourceKind: "image",
    };
    const trace = async (candidate: Record<string, unknown>) => {
      const sendResponse = vi.fn();
      onMessageExternal(
        { type: MESSAGE_TYPES.VALIDATE, body: { filenamePatterns, automaticCandidate: candidate } },
        { id: "page-text-trace" },
        sendResponse,
      );
      await waitForCall(sendResponse);
      return sendResponse.mock.calls[0]![0]!.body.automaticTrace;
    };

    await expect(trace(automaticCandidate)).resolves.toMatchObject({ selectedRule: null });
    await expect(trace({ ...automaticCandidate, pageText: "Ada" })).resolves.toMatchObject({
      selectedRule: 1,
    });
  });

  test("VALIDATE is exposed on the internal listener too", async () => {
    const sendResponse = vi.fn();
    expect(
      onMessage({ type: MESSAGE_TYPES.VALIDATE, body: { paths: "dogs" } }, {}, sendResponse),
    ).toBe(true);
    await waitForCall(sendResponse);
    expect(sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ type: MESSAGE_TYPES.VALIDATE_RESULT }),
    );
  });

  test("VALIDATE accepts an omitted body as an empty dry run", async () => {
    const sendResponse = vi.fn();
    expect(onMessage({ type: MESSAGE_TYPES.VALIDATE }, {}, sendResponse)).toBe(true);
    await waitForCall(sendResponse);
    expect(sendResponse).toHaveBeenCalledWith({
      type: MESSAGE_TYPES.VALIDATE_RESULT,
      body: { version: 1 },
    });
  });

  test("APPLY_CONFIG applies known keys, rejects unknown ones, and resets", async () => {
    const sendResponse = vi.fn();
    onMessage(
      {
        type: MESSAGE_TYPES.APPLY_CONFIG,
        body: { config: { prompt: true, paths: "  images  ", bogus: 1 } },
      },
      {},
      sendResponse,
    );
    await waitForCall(sendResponse);

    expect(global.browser.storage.local.set).toHaveBeenCalledWith({
      prompt: true,
      paths: "images", // onSave trimmed it
    });
    expect(backgroundRuntime.reset).toHaveBeenCalled();
    const { body } = sendResponse.mock.calls[0]![0]!;
    expect(body.applied).toEqual({ prompt: true, paths: "images" });
    expect(body.rejected).toEqual([{ name: "bogus", reason: "unknown option" }]);
  });

  test("APPLY_CONFIG pushes only applied content options to existing tabs", async () => {
    (OptionsManagement.OPTION_KEYS as unknown as Array<Record<string, unknown>>).push({
      name: "contentClickToSave",
      type: "BOOL",
      default: false,
    });
    const sendResponse = vi.fn();

    onMessage(
      {
        type: MESSAGE_TYPES.APPLY_CONFIG,
        body: { config: { contentClickToSave: true, prompt: true } },
      },
      {},
      sendResponse,
    );
    await waitForCall(sendResponse);

    expect(global.browser.tabs.sendMessage).toHaveBeenCalledWith(42, {
      type: "CONTENT_OPTIONS_CHANGED",
      body: { options: { contentClickToSave: true } },
    });
    expect(sendResponse.mock.calls[0]![0]!.body.applied).toEqual({
      contentClickToSave: true,
      prompt: true,
    });
  });

  describe("APPLY_CONFIG with legacy automatic rules", () => {
    const applyLegacyRules = async () => {
      (OptionsManagement.OPTION_KEYS as unknown as Array<Record<string, unknown>>).push({
        name: "autoDownloadRules",
        type: "VALUE",
        default: "",
      });
      const sendResponse = vi.fn();
      onMessage(
        {
          type: MESSAGE_TYPES.APPLY_CONFIG,
          body: {
            config: {
              autoDownloadRules: "pageurl: example\\.com\nsourcekind: image\ninto: gallery/",
            },
          },
        },
        {},
        sendResponse,
      );
      await waitForCall(sendResponse);
    };

    test("pushes the migrated routing rules to existing tabs", async () => {
      const get = vi.spyOn(global.browser.storage.local, "get");
      get.mockImplementation(((keys: unknown) =>
        Promise.resolve(
          keys === "filenamePatterns" ? { filenamePatterns: "context: ^auto$\ninto: x/" } : {},
        )) as never);

      await applyLegacyRules();

      expect(global.browser.tabs.sendMessage).toHaveBeenCalledWith(42, {
        type: "CONTENT_OPTIONS_CHANGED",
        body: {
          options: expect.objectContaining({ filenamePatterns: "context: ^auto$\ninto: x/" }),
        },
      });
    });

    test.each([
      ["nothing was migrated", () => Promise.resolve({})],
      ["storage cannot be read", () => Promise.reject(new Error("unavailable"))],
    ])("still answers when %s", async (_label, read) => {
      const get = vi.spyOn(global.browser.storage.local, "get");
      get.mockImplementation(((keys: unknown) =>
        keys === "filenamePatterns" ? read() : Promise.resolve({})) as never);

      await applyLegacyRules();

      for (const call of vi.mocked(global.browser.tabs.sendMessage).mock.calls) {
        expect(call[1]).not.toMatchObject({
          body: { options: { filenamePatterns: expect.anything() } },
        });
      }
    });
  });

  test("APPLY_CONFIG synchronizes the script-media permission boundary", async () => {
    (OptionsManagement.OPTION_KEYS as unknown as Array<Record<string, unknown>>).push({
      name: "sourcePanelScriptMedia",
      type: "BOOL",
      default: false,
    });
    const sendResponse = vi.fn();

    onMessage(
      {
        type: MESSAGE_TYPES.APPLY_CONFIG,
        body: { config: { sourcePanelScriptMedia: true } },
      },
      {},
      sendResponse,
    );
    await waitForCall(sendResponse);

    expect(sendResponse.mock.calls[0]![0]!.body.applied).toEqual({
      sourcePanelScriptMedia: true,
    });
  });

  test("APPLY_CONFIG atomically rejects a stale expected value", async () => {
    vi.mocked(global.browser.storage.local.get).mockResolvedValueOnce({ prompt: false });
    const sendResponse = vi.fn();
    onMessage(
      {
        type: MESSAGE_TYPES.APPLY_CONFIG,
        body: { config: { prompt: false }, expected: { prompt: true } },
      },
      {},
      sendResponse,
    );
    await waitForCall(sendResponse);

    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    expect(backgroundRuntime.reset).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0]![0]!.body).toMatchObject({
      applied: {},
      rejected: [{ name: "prompt", reason: "changed since save" }],
    });
  });

  test("APPLY_CONFIG serializes compare-and-set requests", async () => {
    let storedPrompt = false;
    let releaseFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(global.browser.storage.local.get).mockImplementation(async () => ({
      prompt: storedPrompt,
    }));
    vi.mocked(global.browser.storage.local.set)
      .mockImplementationOnce(async (values) => {
        await firstWrite;
        storedPrompt = values.prompt as boolean;
      })
      .mockImplementationOnce(async (values) => {
        storedPrompt = values.prompt as boolean;
      });

    const firstResponse = vi.fn();
    const secondResponse = vi.fn();
    onMessage(
      { type: MESSAGE_TYPES.APPLY_CONFIG, body: { config: { prompt: true } } },
      {},
      firstResponse,
    );
    onMessage(
      {
        type: MESSAGE_TYPES.APPLY_CONFIG,
        body: { config: { prompt: false }, expected: { prompt: true } },
      },
      {},
      secondResponse,
    );
    await vi.waitFor(() => expect(global.browser.storage.local.set).toHaveBeenCalledTimes(1));
    releaseFirst();
    await waitForCall(secondResponse);

    expect(storedPrompt).toBe(false);
    expect(secondResponse.mock.calls[0]![0]!.body).toMatchObject({
      applied: { prompt: false },
      rejected: [],
    });
  });

  test("APPLY_CONFIG rejects a type mismatch", async () => {
    const sendResponse = vi.fn();
    onMessage(
      { type: MESSAGE_TYPES.APPLY_CONFIG, body: { config: { prompt: "yes" } } },
      {},
      sendResponse,
    );
    await waitForCall(sendResponse);

    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0]![0]!.body.rejected).toEqual([
      { name: "prompt", reason: "expected a boolean" },
    ]);
  });

  test("APPLY_CONFIG rejects values outside schema constraints", async () => {
    (OptionsManagement.OPTION_KEYS as unknown as Array<Record<string, unknown>>).push(
      {
        name: "conflictAction",
        type: "VALUE",
        default: "uniquify",
        validate: (value: string) => ["uniquify", "overwrite", "prompt"].includes(value),
      },
      {
        name: "notifyDuration",
        type: "VALUE",
        default: 7000,
        validate: (value: number) => value >= 0,
      },
    );
    const sendResponse = vi.fn();
    onMessage(
      {
        type: MESSAGE_TYPES.APPLY_CONFIG,
        body: { config: { conflictAction: "destroy", notifyDuration: -1 } },
      },
      {},
      sendResponse,
    );
    await waitForCall(sendResponse);

    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    expect(sendResponse.mock.calls[0]![0]!.body.rejected).toEqual([
      { name: "conflictAction", reason: "invalid value" },
      { name: "notifyDuration", reason: "invalid value" },
    ]);
  });

  test("APPLY_CONFIG ignores a malformed config container", () => {
    const sendResponse = vi.fn();
    onMessage(
      { type: MESSAGE_TYPES.APPLY_CONFIG, body: { config: ["not", "an", "object"] } },
      {},
      sendResponse,
    );

    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  test("APPLY_CONFIG accepts an omitted body as an empty update", async () => {
    const sendResponse = vi.fn();
    expect(onMessage({ type: MESSAGE_TYPES.APPLY_CONFIG }, {}, sendResponse)).toBe(true);
    await waitForCall(sendResponse);
    expect(sendResponse).toHaveBeenCalledWith({
      type: MESSAGE_TYPES.APPLY_CONFIG_RESULT,
      body: expect.objectContaining({
        version: 1,
        instanceId: expect.any(String),
        generation: expect.any(Number),
        applied: {},
        rejected: [],
      }),
    });
  });

  test("APPLY_CONFIG is NOT reachable from external extensions", () => {
    const sendResponse = vi.fn();
    onMessageExternal(
      { type: MESSAGE_TYPES.APPLY_CONFIG, body: { config: { prompt: true } } },
      {},
      sendResponse,
    );
    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    // falls through to the UNKNOWN_TYPE reply
    expect(sendResponse.mock.calls[0]![0]!.body.error).toBe("UNKNOWN_TYPE");
  });
});
