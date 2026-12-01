import commonjs from "@rollup/plugin-commonjs";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";
import typescript from "@rollup/plugin-typescript";
import { minify } from "@swc/core";
import MagicString from "magic-string";
import { dts } from "rollup-plugin-dts";
import { visualizer } from "rollup-plugin-visualizer";
import { prepareReleaseCdn } from "./scripts/cdn.mjs";

const esmOutput = {
  format: "es",
  sourcemap: true,
};

const externalOpenTelemetry = (id) => id.startsWith("@opentelemetry/");
const compile = () => typescript({ tsconfig: "./tsconfig.src.json" });

const cdnFeatures = {
  name: "cdn-features",
  transform(code, id) {
    if (!/[\\/]src[\\/]shared[\\/]buildFeatures\.ts$/.test(id)) return null;
    const source = new MagicString(code);
    for (const name of ["CUSTOMER_SDK_STATS_ENABLED", "CLICK_ANALYTICS_ENABLED"]) {
      const declaration = `export const ${name} = true;`;
      const index = code.indexOf(declaration);
      if (index === -1) this.error(`${name} build flag was not found.`);
      source.overwrite(index, index + declaration.length, `export const ${name} = false;`);
    }
    return { code: source.toString(), map: source.generateMap({ hires: true }) };
  },
};
const bundleForBrowser = () => [nodeResolve({ browser: true }), commonjs(), compile()];

const nodeApiBridge = (loader) => ({
  name: "node-api-bridge",
  transform(code, id) {
    if (!/[\\/]src[\\/]shared[\\/]buildFeatures\.ts$/.test(id)) return null;
    const source = new MagicString(code);
    const replace = (original, replacement) => {
      const start = code.indexOf(original);
      if (start === -1) this.error("Node API bridge declaration was not found.");
      source.overwrite(start, start + original.length, replacement);
    };
    replace("NODE_API_BRIDGE_ENABLED = false", "NODE_API_BRIDGE_ENABLED = true");
    replace(
      "export const loadAlternateApi = () => undefined;",
      `export const loadAlternateApi = () => {
        if (typeof process === "undefined" || !process.versions?.node) return;
        ${loader}
      };`,
    );
    return { code: source.toString(), map: source.generateMap({ hires: true }) };
  },
});

const esmApiBridge = nodeApiBridge(
  'return process.getBuiltinModule("module").createRequire(import.meta.url)("@opentelemetry/api");',
);
const commonJsApiBridge = nodeApiBridge(
  // A nonliteral specifier avoids a browser split point for this Node-only import.
  'const api = "@opentelemetry/api"; return import(api);',
);

/**
 * Instrumentation members that the distro reads or replaces by name on
 * instrumentations that may come from another bundle or the application, so they keep their names.
 */
const crossBundleProperties = [
  "_active",
  "_config",
  "_isEnabled",
  "_isFetchPatched",
  "_isHistoryPatched",
  "_isPatched",
  "_isXhrPatched",
  "_onErrorHandler",
  "_state",
  "_unwrap",
  "_wrap",
  "_xhrSpanMap",
];

/**
 * Minifies a self-contained global bundle with SWC. It also shortens `_`-prefixed properties, the
 * TypeScript `private` convention used by OpenTelemetry, since nothing outside the bundle can
 * reach them except `crossBundleProperties`.
 */
const swcMinify = () => ({
  name: "swc-minify",
  async renderChunk(code) {
    const { code: minified, map } = await minify(code, {
      ecma: 2022,
      compress: { passes: 2 },
      mangle: { props: { regex: "^_[a-zA-Z]", reserved: crossBundleProperties } },
      sourceMap: true,
    });
    return { code: minified, map };
  },
});

/** Self-contained UMD and IIFE bundles, unminified and minified, exposing `name` as a global. */
const globalBundle = (input, module, name) => ({
  input,
  plugins: [cdnFeatures, ...bundleForBrowser()],
  output: ["umd", "iife"].flatMap((format) =>
    [false, true].map((minify) => ({
      file: `dist/browser/${module}.${format}${minify ? ".min" : ""}.js`,
      format,
      name,
      exports: "named",
      inlineDynamicImports: true,
      sourcemap: true,
      ...(minify ? { plugins: [swcMinify()] } : {}),
    })),
  ),
});
// The CommonJS runtime loads its ESM-only dependencies with `import()`, so its declarations must
// resolve them as ESM too; otherwise TypeScript rejects them under Node16 module resolution.
const commonJsDeclarationImports = {
  name: "commonjs-declaration-imports",
  renderChunk: (code) =>
    code.replace(
      /^import (?!type )(.+) from '([^']+)';$/gm,
      "import type $1 from '$2' with { 'resolution-mode': 'import' };",
    ),
};

export default [
  {
    input: "src/debug/index.ts",
    external: externalOpenTelemetry,
    plugins: [compile()],
    output: [
      { ...esmOutput, file: "dist/esm/debug.js" },
      { file: "dist/commonjs/debug.cjs", format: "cjs", exports: "named", sourcemap: true },
    ],
  },
  {
    input: "src/debug/index.ts",
    plugins: [dts({ tsconfig: "./tsconfig.src.json" })],
    output: [
      { file: "dist/esm/debug.d.ts", format: "es" },
      { file: "dist/commonjs/debug.d.cts", format: "es", plugins: [commonJsDeclarationImports] },
    ],
  },
  {
    input: "src/index.ts",
    // Share APIs with npm consumers and let their bundler select the SDK platform.
    external: externalOpenTelemetry,
    plugins: [compile()],
    output: {
      ...esmOutput,
      file: "dist/esm/index.js",
    },
  },
  {
    input: "src/index.ts",
    external: externalOpenTelemetry,
    plugins: [esmApiBridge, compile()],
    output: {
      ...esmOutput,
      file: "dist/esm/index.node.js",
    },
  },
  {
    // A separate entry point, so an application that never configures instrumentations does not
    // pay for them. Its on-demand imports stay external here, leaving the consumer's bundler to
    // split out the instrumentations they enable.
    input: "src/instrumentation/browserInstrumentation/index.ts",
    external: externalOpenTelemetry,
    plugins: [typescript({ tsconfig: "./tsconfig.src.json", outDir: "dist/esm" })],
    output: {
      ...esmOutput,
      dir: "dist/esm",
      entryFileNames: "instrumentations.js",
      chunkFileNames: "click-analytics.js",
    },
  },
  {
    input: "src/index.ts",
    external: externalOpenTelemetry,
    plugins: [commonJsApiBridge, compile()],
    output: {
      file: "dist/commonjs/index.cjs",
      format: "cjs",
      exports: "named",
      sourcemap: true,
    },
  },
  {
    input: "src/instrumentation/browserInstrumentation/index.ts",
    external: externalOpenTelemetry,
    plugins: [typescript({ tsconfig: "./tsconfig.src.json", outDir: "dist/commonjs" })],
    output: {
      dir: "dist/commonjs",
      entryFileNames: "instrumentations.cjs",
      chunkFileNames: "click-analytics.cjs",
      format: "cjs",
      exports: "named",
      sourcemap: true,
    },
  },
  {
    input: "src/index.ts",
    // Retain the application's API singletons, including pre-initialization handles.
    external: ["@opentelemetry/api"],
    plugins: bundleForBrowser(),
    output: {
      ...esmOutput,
      file: "dist/esm/index.min.js",
      plugins: [
        terser({ compress: { passes: 3 } }),
        visualizer({
          filename: "reports/bundle-stats.html",
          title: "OpenTelemetry browser ESM bundle",
          template: "treemap",
          sourcemap: true,
          gzipSize: true,
          brotliSize: true,
        }),
      ],
    },
  },
  globalBundle("src/browser.ts", "opentelemetry-browser", "Microsoft.OpenTelemetry"),
  globalBundle(
    "src/instrumentation/browserInstrumentation/browser.ts",
    "opentelemetry-browser-instrumentations",
    "Microsoft.OpenTelemetryInstrumentations",
  ),
  {
    input: "src/index.ts",
    plugins: [dts({ tsconfig: "./tsconfig.src.json" })],
    // `.d.cts` copies keep TypeScript from treating the `require` entry points as ESM.
    output: [
      { file: "dist/esm/index.d.ts", format: "es" },
      { file: "dist/commonjs/index.d.cts", format: "es", plugins: [commonJsDeclarationImports] },
    ],
  },
  {
    input: "src/instrumentation/browserInstrumentation/index.ts",
    plugins: [dts({ tsconfig: "./tsconfig.src.json" })],
    output: [
      { file: "dist/esm/instrumentations.d.ts", format: "es" },
      {
        file: "dist/commonjs/instrumentations.d.cts",
        format: "es",
        plugins: [commonJsDeclarationImports],
      },
    ],
  },
  {
    input: "src/snippet.ts",
    plugins: [compile()],
    output: {
      ...esmOutput,
      file: "dist/esm/snippet.js",
      // CDN filenames change the source map comment, so use the manifest for the final bytes.
      async intro() {
        const { hashes } = await prepareReleaseCdn();
        return `const DEFAULT_CDN_INTEGRITY = "sha384-${hashes.sha384}";`;
      },
    },
  },
  {
    input: "src/snippet.ts",
    plugins: [dts({ tsconfig: "./tsconfig.src.json" })],
    output: {
      file: "dist/esm/snippet.d.ts",
      format: "es",
    },
  },
];
