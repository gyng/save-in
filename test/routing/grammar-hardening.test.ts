import { matchRulesDetailed } from "../../src/routing/rule-matcher.ts";
import { parseRulesCollecting } from "../../src/routing/rule-parser.ts";

const destinationFor = (source: string, filename = "report.jpg"): string | null => {
  const parsed = parseRulesCollecting(source);
  return matchRulesDetailed(parsed.rules, { filename })?.destination ?? null;
};

describe("routing grammar hardening", () => {
  test.each([
    ["filename/i: \\.(?:jpg|png)$", "filename: ^cat\\.JPG$", true],
    ["filename: ^cat", "filename: ^catalog", true],
    ["filename: photo", "filename: ^my-photo$", true],
    ["filename: ^cat$", "filename: cat", false],
    ["filename: ^cat", "filename: catalog$", false],
    ["filename: cat$", "filename: ^cat", false],
    ["filename: cat", "filename/i: CAT", false],
    ["filename/m: ^cat", "filename/m: ^cat", true],
    ["filename/m: ^cat", "filename: ^catalog", false],
    ["filename: ^cat", "filename/m: ^catalog", false],
    ["filename: cat", "filename: ^(cat|dog)$", false],
    ["filename: cat", "filename: ^cat?$", false],
    ["filename: ^(cat|dog)$", "filename: ^dog$", true],
    ["filename: cat$", "filename: ^tomcat$", true],
    ["filename: cat", "filename: ^(cat|catalog)$", true],
  ])("checks containment of %s before %s", (first, second, shadowed) => {
    const { errors } = parseRulesCollecting(
      first + "\ninto: first/\n\n" + second + "\ninto: second/",
    );
    expect(errors.some(({ message }) => message === "ruleShadowed")).toBe(shadowed);
  });

  test("a malformed line makes only its containing rule inert", () => {
    const parsed = parseRulesCollecting(
      [
        "filename: .*",
        "this is broken",
        "into: broad/:filename:",
        "",
        "filename: \\.pdf$",
        "into: documents/:filename:",
      ].join("\n"),
    );

    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleBadClause", error: "this is broken" }),
    );
    expect(parsed.rules).toHaveLength(1);
    expect(matchRulesDetailed(parsed.rules, { filename: "photo.jpg" })).toBeNull();
    expect(matchRulesDetailed(parsed.rules, { filename: "report.pdf" })?.destination).toBe(
      "documents/:filename:",
    );
  });

  test.each(["\r", "\u2028", "\u2029"])(
    "treats %j as a line terminator instead of silently ignoring the rest of a clause",
    (terminator) => {
      const parsed = parseRulesCollecting(
        `filename: jpg${terminator}this is broken\ninto: broad\n\nfilename: pdf\ninto: safe`,
      );

      expect(parsed.errors).toContainEqual(
        expect.objectContaining({ message: "ruleBadClause", error: "this is broken" }),
      );
      expect(parsed.rules).toHaveLength(1);
      expect(matchRulesDetailed(parsed.rules, { filename: "report.pdf" })?.destination).toBe(
        "safe",
      );
    },
  );

  test.each([
    "disabled: true\nfilename: [[\ninto: x",
    "disabled: true\nfilename: .*\ninto: :typo:",
    "disabled: true\nfilename: .*\ninto: ../outside/:filename:",
  ])("validates a disabled rule without making it executable: %s", (source) => {
    const parsed = parseRulesCollecting(source);
    expect(parsed.rules).toEqual([]);
    expect(parsed.errors.some((error) => !error.warning)).toBe(true);
  });

  test("keeps a valid disabled rule without executing or rejecting it", () => {
    expect(parseRulesCollecting("disabled: true\nfilename: .*\ninto: held/:filename:")).toEqual({
      rules: [],
      errors: [],
    });
  });

  test.each([
    "/absolute/:filename:",
    "\\\\server\\share\\:filename:",
    "C:\\outside\\:filename:",
    "../outside/:filename:",
    "./../outside/:filename:",
    "inside/../outside/:filename:",
    "inside\\..\\outside\\:filename:",
  ])("rejects a non-relative destination: %s", (destination) => {
    const parsed = parseRulesCollecting(`filename: .*\ninto: ${destination}`);
    expect(parsed.rules).toEqual([]);
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleDestinationMustBeRelative", error: destination }),
    );
  });

  test("continues accepting and normalizing an explicit relative prefix", () => {
    const parsed = parseRulesCollecting("filename: .*\ninto: ./inside/:filename:");
    expect(parsed.errors).toEqual([]);
    expect(matchRulesDetailed(parsed.rules, { filename: "x" })?.destination).toBe(
      "inside/:filename:",
    );
  });

  test("locates a parent component after a normalized relative prefix", () => {
    const source = "filename: .*\ninto: ./../outside";
    const error = parseRulesCollecting(source).errors.find(
      (candidate) => candidate.message === "ruleDestinationMustBeRelative",
    );
    expect(error?.location?.start).toBe(source.indexOf(".."));
  });

  // #196: `fileext: stl` / `into: STL` looks like it files into an STL folder,
  // but a constant final component names every match "STL" instead. The rule
  // stays valid — a fixed name is legal — so this is a warning that names both
  // working forms.
  test("warns that a constant into: destination renames every match", () => {
    const source = "fileext: stl\ninto: STL";
    const parsed = parseRulesCollecting(source);
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleIntoConstantFilename", error: "STL", warning: true }),
    );
    // A warning must not discard the rule, and the reported span points at the
    // destination so the editor can highlight it.
    expect(parsed.rules).toHaveLength(1);
    expect(parsed.errors[0]?.location?.start).toBe(source.indexOf("STL", source.indexOf("into:")));
  });

  test.each([
    ["STL/", "a folder route keeps the download's own name"],
    ["STL/:filename:", "an explicit filename variable"],
    ["archive/:counter:-:filename:", "a variable-bearing final component"],
    ["files/:$1:", "a capture reference"],
    [":pagetitleslug:", "a variable that expands per page"],
  ])("does not warn for into: %s (%s)", (destination) => {
    const parsed = parseRulesCollecting(
      `filename: (.*)\ncapturegroups: filename\ninto: ${destination}`,
    );
    expect(parsed.errors.filter((error) => error.message === "ruleIntoConstantFilename")).toEqual(
      [],
    );
  });

  test("warns for a nested constant destination that reads like a folder", () => {
    const parsed = parseRulesCollecting("filename: .*\ninto: Plants/Trees");
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleIntoConstantFilename", warning: true }),
    );
  });

  // The name is the last component whichever separator precedes it: a variable
  // in an earlier component does not make the filename vary per download.
  test("warns for a constant name after a backslash-separated folder", () => {
    const parsed = parseRulesCollecting("filename: .*\ninto: :pagedomain:\\report.pdf");
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleIntoConstantFilename", warning: true }),
    );
  });

  test("does not warn when the name after a backslash expands per download", () => {
    const parsed = parseRulesCollecting("filename: .*\ninto: photos\\:filename:");
    expect(parsed.errors).not.toContainEqual(
      expect.objectContaining({ message: "ruleIntoConstantFilename" }),
    );
  });

  test.each(["/absolute", "C:\\outside", "safe/../outside", "safe\\..\\outside"])(
    "skips a rule when capture expansion creates a non-relative destination: %s",
    (captured) => {
      const parsed = parseRulesCollecting(
        "filename: ^(.*)$\ncapturegroups: filename\ninto: :$1:\n\nfilename: .*\ninto: fallback/:filename:",
      );
      expect(parsed.errors).toEqual([]);
      expect(matchRulesDetailed(parsed.rules, { filename: captured })?.destination).toBe(
        "fallback/:filename:",
      );
    },
  );

  test("warns that an empty matcher is an explicit match-all and detects its shadow", () => {
    const parsed = parseRulesCollecting(
      "filename:\ninto: first/:filename:\n\nfilename: \\.jpg$\ninto: second/:filename:",
    );

    expect(parsed.rules).toHaveLength(2);
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleEmptyMatcher", warning: true }),
    );
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleShadowed", error: "rule 2", warning: true }),
    );
    expect(destinationFor("filename:\ninto: first/:filename:")).toBe("first/:filename:");
  });

  test("reports a shadowed rule by its source ordinal after inert rules", () => {
    const parsed = parseRulesCollecting(
      "disabled: true\nfilename: z\ninto: z\n\nfilename: .*\ninto: first\n\nfilename: jpg\ninto: second",
    );

    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleShadowed", error: "rule 3", warning: true }),
    );
  });

  // ROUTING_RULE_GRAMMAR declares the space after a clause colon optional, and
  // integrations author against that EBNF. A rule written without it must route
  // exactly like the spaced form.
  test.each([
    ["fileext:png\ninto:dongs/:filename:", "dongs/:filename:"],
    ["fileext: png\ninto: dongs/:filename:", "dongs/:filename:"],
    ["sourceurl:^https://example\\.test/\ninto:saved/:filename:", "saved/:filename:"],
  ])("routes %j without the optional space", (source, destination) => {
    const parsed = parseRulesCollecting(source);

    expect(parsed.errors).toEqual([]);
    expect(
      matchRulesDetailed(parsed.rules, {
        filename: "report.png",
        sourceUrl: "https://example.test/report.png",
      })?.destination,
    ).toBe(destination);
  });

  test("accepts a css: selector whose pseudo-class carries a colon", () => {
    expect(parseRulesCollecting("css:a:hover\ninto: saved/:filename:").errors).toEqual([]);
  });

  test.each([
    "into/i: x",
    "fetch/i: https://example.test/x",
    "capture/i: filename",
    "capturegroups/i: filename",
    "disabled/i: false",
  ])("rejects flags on a non-regex clause: %s", (clause) => {
    const source = `filename: (jpg)\n${clause}\n${clause.startsWith("into") ? "" : "into: x"}`;
    const parsed = parseRulesCollecting(source);
    expect(parsed.rules).toEqual([]);
    expect(parsed.errors).toContainEqual(expect.objectContaining({ message: "ruleClauseFlags" }));
  });

  test("rejects an empty flag suffix but accepts flags on matchers and rename", () => {
    expect(parseRulesCollecting("filename/: jpg\ninto: x/:filename:").rules).toEqual([]);
    expect(parseRulesCollecting("filename/: jpg\ninto: x/:filename:").errors).toContainEqual(
      expect.objectContaining({ message: "ruleInvalidRegex" }),
    );
    expect(
      parseRulesCollecting("filename/i: JPG\nrename/gi: jpg -> jpeg\ninto: x/:filename:").errors,
    ).toEqual([]);
  });

  test.each(["filename:  jpg$\ninto: x", "filename: jpg$  \ninto: x"])(
    "warns when regex-edge whitespace changes matching: %s",
    (source) => {
      const parsed = parseRulesCollecting(source);
      expect(parsed.rules).toHaveLength(1);
      expect(parsed.errors).toContainEqual(
        expect.objectContaining({ message: "ruleSuspiciousWhitespace", warning: true }),
      );
    },
  );

  test.each([
    "filename: (jpg)\ninto: :$1:",
    "filename: (jpg)\nfetch: https://example.test/:$1:\ninto: x",
    "filename: (jpg)\nrename: jpg -> :$1:\ninto: x",
  ])("makes an unresolved capture reference execution-fatal: %s", (source) => {
    const parsed = parseRulesCollecting(source);
    expect(parsed.rules).toEqual([]);
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleMissingCapture" }),
    );
  });

  test.each([":file-name:", ":filename", ":$capture:"])(
    "rejects malformed variable syntax in destinations: %s",
    (variable) => {
      const parsed = parseRulesCollecting(`filename: .*\ninto: output/${variable}`);
      expect(parsed.rules).toEqual([]);
      expect(parsed.errors).toContainEqual(
        expect.objectContaining({ message: "ruleUnknownDestinationVariable", error: variable }),
      );
    },
  );

  test.each([":filename.txt", ":filename?download", ":$1.jpg"])(
    "rejects a known variable or capture missing its closing colon before punctuation: %s",
    (variable) => {
      const parsed = parseRulesCollecting(`filename: .*\ninto: output/${variable}`);
      expect(parsed.rules).toEqual([]);
      expect(parsed.errors).toContainEqual(
        expect.objectContaining({ message: "ruleUnknownDestinationVariable" }),
      );
    },
  );

  test("reports multiple malformed destination variables in source order", () => {
    const parsed = parseRulesCollecting("filename: .*\ninto: output/:$1.jpg/:filename.txt");
    expect(parsed.rules).toEqual([]);
    expect(
      parsed.errors
        .filter((error) => error.message === "ruleUnknownDestinationVariable")
        .map((error) => error.error),
    ).toEqual([":$1", ":filename"]);
  });

  test("does not reinterpret an IPv6 host segment as a variable", () => {
    const parsed = parseRulesCollecting(
      "filename: .*\nfetch: https://[2001:db8::1]/file\ninto: output/:filename:",
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.rules).toHaveLength(1);
  });

  test("warns locally about a potentially expensive expression", () => {
    const parsed = parseRulesCollecting("filename: (a+)+$\ninto: output/:filename:");
    expect(parsed.rules).toHaveLength(1);
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleUnsafeRegex", warning: true }),
    );

    const rename = parseRulesCollecting(
      "filename: .*\nrename: (a+)+$ -> x\ninto: output/:filename:",
    );
    expect(rename.rules).toHaveLength(1);
    expect(rename.errors).toContainEqual(
      expect.objectContaining({ message: "ruleUnsafeRegex", warning: true }),
    );
  });

  test("accepts case-insensitive HTTP schemes but rejects statically unusable addresses", () => {
    expect(
      parseRulesCollecting(
        "filename: .*\nfetch: HTTPS://example.test/file\ninto: output/:filename:",
      ).errors,
    ).toEqual([]);
    for (const address of [
      "https:///file",
      "https://exa mple.test/file",
      "https://host:bad/file",
    ]) {
      const invalid = parseRulesCollecting(
        `filename: .*\nfetch: ${address}\ninto: output/:filename:`,
      );
      expect(invalid.rules).toEqual([]);
      expect(invalid.errors).toContainEqual(
        expect.objectContaining({ message: "ruleFetchNotHttp" }),
      );
    }
  });
});

describe("v-flag nested character classes", () => {
  test.each([
    "filename/v: [^[a-z]--[aeiou]]+\\.jpg\ninto: y/",
    "sourceurl/v: [^[a]]x\ninto: y/",
    "filename: .*\nrename/v: [^[a]]+ -> b\ninto: y/",
  ])("still parse as the 4.1.0 rule %j", (source) => {
    const parsed = parseRulesCollecting(source);
    expect(parsed.errors.filter((error) => !error.warning)).toEqual([]);
    expect(parsed.rules).toHaveLength(1);
  });
});

// A fetch: template is a URL, where a colon before letters is ordinary text;
// only into: paths forbid it. There a variable is only a complete token.
describe("colons in fetch: URLs", () => {
  test.each([
    "https://commons.wikimedia.org/wiki/Special:FilePath/:$1:",
    "https://example.com/img?id=:$1:&fmt=x:y",
    "https://example.com/a:b/:$1:",
    "https://example.com/:filename:?t=:host",
    "https://example.com/view?name=:$1:&size=Original",
  ])("accepts the literal colons in %s", (url) => {
    const parsed = parseRulesCollecting(
      `filename: (.+)\ncapture: filename\nfetch: ${url}\ninto: y/`,
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.rules).toHaveLength(1);
  });

  test.each([
    ["https://example.com/:nope:", ":nope:"],
    ["https://example.com/Special:FilePath/:file-name:", ":file-name:"],
    ["https://example.com/:$name:", ":$name:"],
  ])("still rejects the complete unknown token in %s", (url, variable) => {
    const parsed = parseRulesCollecting(
      `filename: (.+)\ncapture: filename\nfetch: ${url}\ninto: y/`,
    );
    expect(parsed.rules).toEqual([]);
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({ message: "ruleUnknownDestinationVariable", error: variable }),
    );
  });

  test.each(["into: y/Special:FilePath/", "into: y/:host", "rename: x -> a:Name"])(
    "leaves other clauses' variable checks unchanged: %s",
    (clause) => {
      const destination = clause.startsWith("into:") ? clause : `${clause}\ninto: y/`;
      const parsed = parseRulesCollecting(`filename: x\n${destination}`);
      expect(parsed.rules).toEqual([]);
      expect(parsed.errors).toContainEqual(
        expect.objectContaining({ message: "ruleUnknownDestinationVariable" }),
      );
    },
  );
});
