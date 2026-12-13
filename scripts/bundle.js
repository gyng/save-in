// @ts-check

const { availableParallelism } = require("node:os");
const path = require("path");
const { pathToFileURL } = require("url");

const { parseBuildMode } = require("./lib/build-mode");

const root = path.join(__dirname, "..");
const buildMode = parseBuildMode(process.argv.slice(2));

async function main() {
  process.env.SAVE_IN_BUILD_MODE = buildMode;
  // Small single-file bundles spend more time coordinating a large pool
  // than parsing modules. Respect explicit overrides and constrained hosts.
  process.env.RAYON_NUM_THREADS ??= String(Math.min(4, availableParallelism()));
  const [{ rolldown }, configModule] = await Promise.all([
    import("rolldown"),
    import(pathToFileURL(path.join(root, "config", "rolldown.config.mjs")).href),
  ]);
  const configs = Array.isArray(configModule.default)
    ? configModule.default
    : [configModule.default];

  // Build each input graph once, even when multiple hosts need their own
  // output. Keep writes to the shared directory sequential.
  for (const { output, ...input } of configs) {
    const bundle = await rolldown(input);
    try {
      for (const target of Array.isArray(output) ? output : [output]) await bundle.write(target);
    } finally {
      await bundle.close();
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
