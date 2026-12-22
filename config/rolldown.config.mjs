import { defineConfig } from "rolldown";

const e2eBuild = process.env.SAVE_IN_BUILD_MODE === "e2e";
const backgroundEntry = e2eBuild ? "src/entries/background.e2e.ts" : "src/entries/background.ts";
const bundleDir = e2eBuild ? "dist/bundled-e2e" : "dist/bundled";
/** @type {import("rolldown").RolldownOptions[]} */
const e2eControlConfig = e2eBuild
  ? [
      {
        input: "test/e2e/control-page.mjs",
        output: {
          file: `${bundleDir}/e2e-control.js`,
          format: "esm",
          minify: false,
          sourcemap: true,
        },
      },
    ]
  : [];

// Store-submission bundler for the TypeScript/ESM codebase.
// Each target has one module under src/entries; rolldown strips the types (oxc), resolves the imports and
// scope-hoists every module into ONE readable, NON-minified file per target — so
// top-level side effects and synchronous MV3 listener registration are preserved,
// while explicit composition calls preserve synchronous listener registration.
//
// Output format is per-target and load-bearing:
//   - background / background.sw / options / offscreen use `esm`: an entry with
//     NO exports emits bare top-level code (no `export` statements), valid as a
//     classic script in the SW / event page / page. The e2e-only background
//     entry installs one same-extension command; store builds use the production
//     entry and contain no test-control surface.
//   - content uses `iife`: it runs as a classic content script and is isolated
//     (nothing outside reads its bindings), so a function wrapper is fine; `esm`
//     would emit `export` statements (a syntax error when injected).

export default defineConfig([
  // Share one module graph between the event page and service worker.
  // Keep distinct filenames and source maps for each manifest entry.
  {
    input: backgroundEntry,
    output: ["background.js", "background.sw.js"].map((name) => ({
      file: `${bundleDir}/${name}`,
      format: /** @type {const} */ ("esm"),
      minify: false,
      sourcemap: true,
    })),
  },
  {
    input: "src/entries/options.ts",
    output: {
      file: `${bundleDir}/options.js`,
      format: "esm",
      minify: false,
      sourcemap: true,
    },
  },
  {
    input: "src/entries/offscreen.ts",
    output: {
      file: `${bundleDir}/offscreen.js`,
      format: "esm",
      minify: false,
      sourcemap: true,
    },
  },
  // content is a classic content script (isolated); iife keeps its bindings
  // private and, unlike esm, emits no top-level `export` statements
  {
    input: "src/content/content.ts",
    moduleTypes: {
      ".css": "text",
    },
    transform: {
      define: {
        SAVE_IN_CONTENT_E2E: JSON.stringify(e2eBuild),
      },
    },
    output: {
      file: `${bundleDir}/content.js`,
      format: "iife",
      name: "__saveInContent",
      minify: false,
      sourcemap: true,
    },
  },
  // The all-frames page-blob server is a second isolated content script.
  {
    input: "src/entries/page-blob.ts",
    transform: {
      define: {
        SAVE_IN_CONTENT_E2E: JSON.stringify(e2eBuild),
      },
    },
    output: {
      file: `${bundleDir}/page-blob.js`,
      format: "iife",
      name: "__saveInPageBlob",
      minify: false,
      sourcemap: true,
    },
  },
  {
    input: "src/entries/content-frame.ts",
    output: {
      file: `${bundleDir}/content-frame.js`,
      format: "iife",
      name: "__saveInContentFrame",
      minify: false,
      sourcemap: true,
    },
  },
  {
    input: "src/entries/reference-page.ts",
    output: {
      file: `${bundleDir}/reference-page.js`,
      format: "iife",
      name: "__saveInReferencePage",
      minify: false,
      sourcemap: true,
    },
  },
  ...e2eControlConfig,
]);
