import { build } from "esbuild";
import { isBuiltin } from "node:module";

const { metafile } = await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  // Keep the portable JS implementation in the standalone artifact.
  define: { "process.env.WS_NO_BUFFER_UTIL": "true", "process.env.WS_NO_UTF_8_VALIDATE": "true" },
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: "dist/gate.mjs",
  metafile: true,
  // yaml uses CommonJS for a few Node built-ins.
  banner: {
    js: 'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);',
  },
});
for (const { imports } of Object.values(metafile.outputs)) {
  for (const dep of imports) {
    if (dep.external && !isBuiltin(dep.path)) throw Error("Unbundled dependency " + dep.path);
  }
}
