import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as mainApi from "@opentelemetry/api";
import { startBrowserSdk } from "@opentelemetry/browser-sdk";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  BatchLogRecordProcessor,
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace";
import commonjs from "@rollup/plugin-commonjs";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import { parse as parseScript } from "acorn";
import { rollup } from "rollup";
import ts from "typescript";
import { browserBundleBudgets } from "../../scripts/measure-bundle-size.mjs";

const root = new URL("../../", import.meta.url);
const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const require = createRequire(import.meta.url);
const esmBundle = "dist/esm/index";
const sharedApiPackages = ["@opentelemetry/api"];
const { context, diag, logs, propagation, SpanKind, trace } = mainApi;

function findUndeclaredRequireCalls(code) {
  const source = ts.createSourceFile("bundle.js", code, ts.ScriptTarget.Latest, true);
  const scopes = new Map([[source, new Set()]]);
  const calls = [];
  const enclosingScope = (node) => {
    let current = node.parent;
    while (current && !scopes.has(current)) current = current.parent;
    return current ?? source;
  };
  const declare = (node, name) => {
    if (name && ts.isIdentifier(name)) scopes.get(enclosingScope(node)).add(name.text);
  };
  const visit = (node) => {
    if (ts.isFunctionLike(node)) {
      // A function declaration's name belongs to the surrounding scope; everything else is local.
      if (ts.isFunctionDeclaration(node)) declare(node, node.name);
      scopes.set(node, new Set());
      if (ts.isFunctionExpression(node) && node.name) scopes.get(node).add(node.name.text);
    } else if (
      ts.isParameter(node) ||
      ts.isVariableDeclaration(node) ||
      ts.isClassDeclaration(node)
    ) {
      declare(node, node.name);
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      /^require(?:$|[$A-Z_])/.test(node.expression.text)
    ) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const undeclared = new Set();
  for (const call of calls) {
    const name = call.expression.text;
    let scope = enclosingScope(call);
    while (scope && !scopes.get(scope).has(name)) {
      scope = scope === source ? undefined : enclosingScope(scope);
    }
    if (!scope) undeclared.add(name);
  }
  return [...undeclared].sort();
}

test("the package is configured for a public beta release", () => {
  assert.equal(pkg.name, "@microsoft/opentelemetry-browser");
  assert.equal(pkg.version, "0.1.0-beta.2");
  assert.equal(Object.hasOwn(pkg, "private"), false);
  assert.deepEqual(pkg.publishConfig, {
    access: "public",
    tag: "beta",
  });
});

test("the package targets the SDK3 dependency set", () => {
  assert.equal(pkg.peerDependencies["@opentelemetry/api"], ">=1.10.0 <1.11.0");
  assert.equal(pkg.devDependencies["@opentelemetry/api"], "1.10.0");
  assert.deepEqual(
    Object.fromEntries(
      [
        "@opentelemetry/browser-instrumentation",
        "@opentelemetry/browser-sdk",
        "@opentelemetry/core",
        "@opentelemetry/exporter-logs-otlp-http",
        "@opentelemetry/exporter-trace-otlp-http",
        "@opentelemetry/instrumentation",
        "@opentelemetry/resources",
        "@opentelemetry/sdk-logs",
        "@opentelemetry/sdk-trace",
        "@opentelemetry/semantic-conventions",
      ].map((name) => [name, pkg.dependencies[name]]),
    ),
    {
      "@opentelemetry/browser-instrumentation": "0.12.1",
      "@opentelemetry/browser-sdk": "0.9.1",
      "@opentelemetry/core": "3.1.1",
      "@opentelemetry/exporter-logs-otlp-http": "0.301.2",
      "@opentelemetry/exporter-trace-otlp-http": "0.301.2",
      "@opentelemetry/instrumentation": "0.301.2",
      "@opentelemetry/resources": "3.1.1",
      "@opentelemetry/sdk-logs": "3.1.1",
      "@opentelemetry/sdk-trace": "3.1.1",
      "@opentelemetry/semantic-conventions": "1.45.0",
    },
  );
  for (const removed of [
    "@opentelemetry/api-logs",
    "@opentelemetry/browser-api",
    "@opentelemetry/sdk-trace-base",
    "@opentelemetry/sdk-trace-web",
  ]) {
    assert.equal(Object.hasOwn(pkg.dependencies, removed), false);
  }
});

async function bundleConsumer(source, external = []) {
  const input = "\0consumer";
  const bundle = await rollup({
    input,
    external,
    plugins: [
      {
        name: "package-consumer",
        resolveId(id) {
          if (id === input) return input;
          if (id === "distro") return fileURLToPath(new URL(pkg.exports["."].import.default, root));
          if (id === `${pkg.name}/debug`) {
            return {
              id: fileURLToPath(new URL(pkg.exports["./debug"].import.default, root)),
              moduleSideEffects: false,
            };
          }
        },
        load(id) {
          if (id === input) return source;
        },
      },
      nodeResolve({ browser: true }),
      commonjs(),
    ],
    onwarn(warning, defaultHandler) {
      if (warning.code === "UNRESOLVED_IMPORT") throw new Error(warning.message);
      if (warning.code !== "EMPTY_BUNDLE") defaultHandler(warning);
    },
  });
  try {
    const { output } = await bundle.generate({ format: "es" });
    assert.equal(output.length, 1);
    assert.equal(output[0].type, "chunk");
    assert.deepEqual(output[0].imports.sort(), [...external].sort());
    return output[0];
  } finally {
    await bundle.close();
  }
}

test("the package exposes ESM and CommonJS entry points", () => {
  assert.equal(pkg.type, "module");
  assert.equal(pkg.sideEffects, false);
  assert.equal(pkg.main, "./dist/commonjs/index.cjs");
  assert.equal(pkg.module, "./dist/esm/index.js");
  assert.deepEqual(pkg.exports, {
    ".": {
      import: {
        types: "./dist/esm/index.d.ts",
        node: "./dist/esm/index.node.js",
        default: "./dist/esm/index.js",
      },
      require: {
        types: "./dist/commonjs/index.d.cts",
        default: "./dist/commonjs/index.cjs",
      },
    },
    "./instrumentations": {
      import: {
        types: "./dist/esm/instrumentations.d.ts",
        default: "./dist/esm/instrumentations.js",
      },
      require: {
        types: "./dist/commonjs/instrumentations.d.cts",
        default: "./dist/commonjs/instrumentations.cjs",
      },
    },
    "./snippet": {
      import: {
        types: "./dist/esm/snippet.d.ts",
        default: "./dist/esm/snippet.js",
      },
    },
    "./debug": {
      import: {
        types: "./dist/esm/debug.d.ts",
        default: "./dist/esm/debug.js",
      },
      require: {
        types: "./dist/commonjs/debug.d.cts",
        default: "./dist/commonjs/debug.cjs",
      },
    },
    "./package.json": "./package.json",
  });
  assert.equal(pkg.types, pkg.exports["."].import.types);
});

test("customer SDK stats expose configuration only, not internal reporting controls", async () => {
  for (const file of ["dist/esm/index.d.ts", "dist/commonjs/index.d.cts"]) {
    const declarations = await readFile(new URL(file, root), "utf8");
    const source = ts.createSourceFile(file, declarations, ts.ScriptTarget.Latest, true);
    const options = source.statements.filter(
      (node) => ts.isInterfaceDeclaration(node) && node.name.text === "AzureMonitorSdkStatsOptions",
    );
    assert.equal(options.length, 1, `${file} must declare customer SDK stats options`);
    assert.equal(options[0].heritageClauses, undefined);
    assert.deepEqual(
      options[0].members.map((member) => member.getText(source).replace(/\s+/g, " ")).sort(),
      ["readonly collectionIntervalMillis?: number;", "readonly enabled?: boolean;"],
    );
    assert.doesNotMatch(declarations, /internalReportingControls/);
  }
});

test("click analytics exposes a type-only capture interface and matching factory exports", async () => {
  for (const file of ["dist/esm/instrumentations.d.ts", "dist/commonjs/instrumentations.d.cts"]) {
    const declarations = await readFile(new URL(file, root), "utf8");
    assert.match(declarations, /interface ClickAnalyticsInstrumentation\b/);
    assert.doesNotMatch(declarations, /class ClickAnalyticsInstrumentation\b/);
    assert.match(declarations, /interface ClickAnalyticsInstrumentationConfig\s*\{/);
    assert.doesNotMatch(declarations, /["']@opentelemetry\/instrumentation["']/);
  }
  for (const instrumentations of [
    await import(new URL("dist/esm/instrumentations.js", root).href),
    require(fileURLToPath(new URL("dist/commonjs/instrumentations.cjs", root))),
  ]) {
    assert.equal(Object.hasOwn(instrumentations, "ClickAnalyticsInstrumentation"), false);
    for (const name of [
      "createClickAnalyticsInstrumentation",
      "BehaviorMapValidator",
      "BehaviorValueValidator",
      "BehaviorEnumValidator",
    ]) {
      assert.equal(typeof instrumentations[name], "function");
    }
    const clicks = await instrumentations.createClickAnalyticsInstrumentation();
    assert.equal(clicks.getConfig().enabled, false);
    assert.equal(typeof clicks.setLoggerProvider, "function");
    assert.equal(typeof clicks.setConfig, "function");
    assert.equal(clicks.enable.length, 0);
    assert.equal(typeof clicks.capturePageAction, "function");
    assert.equal(typeof clicks.trackPageAction, "function");
    const selected = await instrumentations.getInstrumentations({
      fetch: { enabled: false },
      xhr: { enabled: false },
      clickAnalytics: { enabled: true, autoCapture: false },
    });
    assert.equal(selected.length, 1);
    assert.equal(
      selected[0].instrumentationName,
      "@microsoft/opentelemetry-browser/click-analytics",
    );
    assert.equal(selected[0].getConfig().enabled, false);
    assert.equal(typeof selected[0].trackPageAction, "function");
  }
  const snippetDeclarations = await readFile(new URL("dist/esm/snippet.d.ts", root), "utf8");
  assert.doesNotMatch(snippetDeclarations, /clickAnalytics|ClickAnalytics/);
});

test("ESM and CommonJS omit malformed click URLs after hooks without dropping events", async () => {
  const urls = [
    "\u0000 \nht\rt\tp\ns://user:password@example.test:invalid/path?token=secret",
    "1https://user:password@example.test:invalid/path?token=secret",
    "ht*tp://user:password@example.test/path?token=secret",
    "://user:password@example.test/path?token=secret",
  ];
  for (const instrumentations of [
    await import(`${pkg.name}/instrumentations`),
    require(`${pkg.name}/instrumentations`),
  ]) {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    const clicks = await instrumentations.createClickAnalyticsInstrumentation({
      autoCapture: false,
    });
    try {
      clicks.setLoggerProvider(provider);
      clicks.enable();
      for (const url of urls) {
        const attributes = Object.freeze({
          "url.full": url,
          "url.referrer": url,
          "browser.click.target_url": url,
          custom: "kept",
        });
        clicks.setConfig({
          enabled: true,
          autoCapture: false,
          applyCustomLogRecordData: (record) => {
            record.attributes = Object.freeze({ ...record.attributes, ...attributes });
          },
        });
        clicks.trackPageAction({ name: "safe" });
        for (const key of ["url.full", "url.referrer", "browser.click.target_url"]) {
          assert.equal(attributes[key], url);
        }
      }
      await provider.forceFlush();
      const records = exporter.getFinishedLogRecords();
      assert.equal(records.length, urls.length);
      for (const record of records) {
        assert.equal(record.eventName, "browser.click");
        assert.deepEqual(record.attributes, {
          "browser.click.name": "safe",
          "browser.click.properties": "{}",
          custom: "kept",
        });
      }
    } finally {
      clicks.disable();
      await provider.shutdown();
    }
  }
});

test("SDK stats expose root configuration without runtime exports or snippet configuration", async () => {
  for (const file of ["dist/esm/index.d.ts", "dist/commonjs/index.d.cts"]) {
    const declarations = await readFile(new URL(file, root), "utf8");
    assert.match(declarations, /sdkStats\?: AzureMonitorSdkStatsOptions/);
    assert.doesNotMatch(declarations, /InternalSdkStats|createCustomerSdkStats|CustomerSdkStats/);
  }
  const snippetDeclarations = await readFile(new URL("dist/esm/snippet.d.ts", root), "utf8");
  assert.doesNotMatch(snippetDeclarations, /sdkStats|SdkStats/);
  for (const distro of [
    await import(new URL("dist/esm/index.js", root).href),
    require(fileURLToPath(new URL("dist/commonjs/index.cjs", root))),
  ]) {
    assert.equal(
      Object.keys(distro).some((name) => /sdkstats/i.test(name)),
      false,
    );
  }
});

test("the build produces ESM, CommonJS, UMD, and IIFE artifacts", async () => {
  assert.deepEqual((await readdir(new URL("dist/", root))).sort(), ["browser", "commonjs", "esm"]);
  assert.deepEqual((await readdir(new URL("dist/esm/", root))).sort(), [
    "click-analytics.js",
    "click-analytics.js.map",
    "debug.d.ts",
    "debug.js",
    "debug.js.map",
    "index.d.ts",
    "index.js",
    "index.js.map",
    "index.min.js",
    "index.min.js.map",
    "index.node.js",
    "index.node.js.map",
    "instrumentations.d.ts",
    "instrumentations.js",
    "instrumentations.js.map",
    "snippet.d.ts",
    "snippet.js",
    "snippet.js.map",
  ]);
  assert.deepEqual((await readdir(new URL("dist/commonjs/", root))).sort(), [
    "click-analytics.cjs",
    "click-analytics.cjs.map",
    "debug.cjs",
    "debug.cjs.map",
    "debug.d.cts",
    "index.cjs",
    "index.cjs.map",
    "index.d.cts",
    "instrumentations.cjs",
    "instrumentations.cjs.map",
    "instrumentations.d.cts",
  ]);
  assert.deepEqual((await readdir(new URL("dist/browser/", root))).sort(), [
    "opentelemetry-browser-instrumentations.iife.js",
    "opentelemetry-browser-instrumentations.iife.js.map",
    "opentelemetry-browser-instrumentations.iife.min.js",
    "opentelemetry-browser-instrumentations.iife.min.js.map",
    "opentelemetry-browser-instrumentations.umd.js",
    "opentelemetry-browser-instrumentations.umd.js.map",
    "opentelemetry-browser-instrumentations.umd.min.js",
    "opentelemetry-browser-instrumentations.umd.min.js.map",
    "opentelemetry-browser.iife.js",
    "opentelemetry-browser.iife.js.map",
    "opentelemetry-browser.iife.min.js",
    "opentelemetry-browser.iife.min.js.map",
    "opentelemetry-browser.umd.js",
    "opentelemetry-browser.umd.js.map",
    "opentelemetry-browser.umd.min.js",
    "opentelemetry-browser.umd.min.js.map",
  ]);
});

test("browser bundles contain only ES2022 syntax and have size budgets", async () => {
  const files = (await readdir(new URL("dist/browser/", root)))
    .filter((file) => file.endsWith(".js"))
    .sort();
  for (const file of files) {
    const code = await readFile(new URL(`dist/browser/${file}`, root), "utf8");
    assert.doesNotThrow(
      () => parseScript(code, { ecmaVersion: 2022, sourceType: "script" }),
      `${file} must contain only ES2022 syntax`,
    );
  }
  assert.deepEqual(
    Object.keys(browserBundleBudgets).sort(),
    files.filter((file) => file.endsWith(".min.js")).map((file) => `dist/browser/${file}`),
  );
});

// Post-ES2022 built-ins. Names that collide with common APIs (`with`, `transfer`, `union`) are
// omitted to avoid false positives such as OpenTelemetry's `context.with`.
const newerPrototypeMethods = new Set([
  "findLast",
  "findLastIndex",
  "toReversed",
  "toSorted",
  "toSpliced",
  "isWellFormed",
  "toWellFormed",
  "transferToFixedLength",
  "symmetricDifference",
  "isSubsetOf",
  "isSupersetOf",
  "isDisjointFrom",
  "getOrInsert",
  "getOrInsertComputed",
  "toBase64",
  "toHex",
]);
const newerStaticMethods = new Set([
  "Object.groupBy",
  "Map.groupBy",
  "Promise.withResolvers",
  "Promise.try",
  "Array.fromAsync",
  "Iterator.from",
  "RegExp.escape",
  "Math.sumPrecise",
  "Math.f16round",
  "Error.isError",
  "Uint8Array.fromBase64",
  "Uint8Array.fromHex",
  "Atomics.pause",
]);
// ES2023 `Array.prototype.findLast` ships in web-vitals (via @opentelemetry/browser-instrumentation)
// and is available in every supported latest-stable browser.
const allowedNewerBuiltIns = new Set(["findLast"]);

function findNewerBuiltIns(code) {
  const found = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node.type !== "string") return;
    const { property } = node;
    const name =
      node.type !== "MemberExpression"
        ? undefined
        : !node.computed && property.type === "Identifier"
          ? property.name
          : node.computed && property.type === "Literal" && typeof property.value === "string"
            ? property.value
            : undefined;
    if (name !== undefined) {
      const qualified = node.object.type === "Identifier" ? `${node.object.name}.${name}` : "";
      if (newerStaticMethods.has(qualified)) found.add(qualified);
      else if (newerPrototypeMethods.has(name) && !allowedNewerBuiltIns.has(name)) found.add(name);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && value && typeof value === "object") visit(value);
    }
  };
  visit(parseScript(code, { ecmaVersion: 2022, sourceType: "script" }));
  return [...found].sort();
}

test("browser bundles use only ES2022 built-ins apart from documented exceptions", async () => {
  assert.deepEqual(
    findNewerBuiltIns(
      "a.findLast(f); a.toSorted(); b.findLastIndex(f); Object.groupBy(a, f); context.with(c, f);",
    ),
    ["Object.groupBy", "findLastIndex", "toSorted"],
  );
  assert.deepEqual(findNewerBuiltIns('Object["groupBy"](a, f);'), ["Object.groupBy"]);
  assert.deepEqual(findNewerBuiltIns('a["toSorted"]();'), ["toSorted"]);
  assert.deepEqual(findNewerBuiltIns('a["findLast"](f); a[name](); c["with"](f);'), []);
  const files = (await readdir(new URL("dist/browser/", root))).filter((file) =>
    file.endsWith(".js"),
  );
  for (const file of files) {
    const code = await readFile(new URL(`dist/browser/${file}`, root), "utf8");
    assert.deepEqual(findNewerBuiltIns(code), [], `${file} uses post-ES2022 built-ins`);
  }
});

function disableApi(api) {
  api.trace.disable();
  api.logs.disable();
  api.propagation.disable();
  api.context.disable();
  api.diag.disable();
}

async function exerciseNpmPackage(distro, applicationApi = mainApi) {
  const commonJsApi = require("@opentelemetry/api");
  // Both entry points can attach the other API flavor's early proxies during startup.
  disableApi(mainApi);
  disableApi(commonJsApi);
  const spans = new InMemorySpanExporter();
  const records = new InMemoryLogRecordExporter();
  const tracer = applicationApi.trace.getTracer("package-consumer");
  const logger = applicationApi.logs.getLogger("package-consumer");
  const options = {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: records })],
  };
  const telemetry = await distro.useMicrosoftOpenTelemetry(options);
  try {
    tracer.startSpan("manual").end();
    logger.emit({ eventName: "manual" });
    await telemetry.forceFlush();
    assert.equal(spans.getFinishedSpans()[0]?.name, "manual");
    assert.equal(records.getFinishedLogRecords()[0]?.eventName, "manual");
    assert.equal("forceFlush" in telemetry, true);
  } finally {
    try {
      await telemetry.shutdown();
    } finally {
      disableApi(mainApi);
      disableApi(commonJsApi);
    }
  }
}

test("the only initializer is a distro-owned wrapper", async () => {
  const distro = await import(pkg.name);
  assert.notEqual(distro.useMicrosoftOpenTelemetry, startBrowserSdk);
  assert.deepEqual(Object.keys(distro).sort(), [
    "AzureMonitorLogRecordExporter",
    "AzureMonitorSpanExporter",
    "BrowserDetector",
    "OPENTELEMETRY_BROWSER_VERSION",
    "UserAgentDetector",
    "browserDetector",
    "useMicrosoftOpenTelemetry",
    "userAgentDetector",
  ]);
});

test("the root ESM initializer configures both traces and logs", async () => {
  const distro = await import(pkg.name);
  assert.equal(distro.OPENTELEMETRY_BROWSER_VERSION, pkg.version);
  await exerciseNpmPackage(distro);
});

test("standard OTLP processors export alongside other processors", async (t) => {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        path: request.url,
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  t.after(() => {
    trace.disable();
    logs.disable();
    propagation.disable();
    context.disable();
    diag.disable();
  });

  const distro = await import(pkg.name);
  const spans = new InMemorySpanExporter();
  const records = new InMemoryLogRecordExporter();
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const headers = Object.freeze({ "x-tenant": "checkout" });
  const spanProcessors = Object.freeze([
    new SimpleSpanProcessor({ exporter: spans }),
    new BatchSpanProcessor({
      exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces`, headers }),
    }),
  ]);
  const logRecordProcessors = Object.freeze([
    new SimpleLogRecordProcessor({ exporter: records }),
    new BatchLogRecordProcessor({
      exporter: new OTLPLogExporter({ url: `${endpoint}/v1/logs`, headers }),
    }),
  ]);
  const telemetry = await distro.useMicrosoftOpenTelemetry({
    spanProcessors,
    logRecordProcessors,
  });
  try {
    trace.getTracer("additive-export").startSpan("checkout").end();
    logs.getLogger("additive-export").emit({ eventName: "checkout.started" });
    await Promise.all([...spanProcessors, ...logRecordProcessors].map((p) => p.forceFlush()));
    assert.equal(spans.getFinishedSpans()[0]?.name, "checkout");
    assert.equal(records.getFinishedLogRecords()[0]?.eventName, "checkout.started");
  } finally {
    await telemetry.shutdown();
  }

  assert.deepEqual(requests.map((request) => request.path).sort(), ["/v1/logs", "/v1/traces"]);
  for (const request of requests) assert.equal(request.headers["x-tenant"], "checkout");
  const traceRequest = requests.find((request) => request.path === "/v1/traces");
  const logRequest = requests.find((request) => request.path === "/v1/logs");
  assert.equal(traceRequest.body.resourceSpans[0].scopeSpans[0].spans[0].name, "checkout");
  assert.equal(
    logRequest.body.resourceLogs[0].scopeLogs[0].logRecords[0].eventName,
    "checkout.started",
  );
});

test("the built package redacts only upstream fetch/XHR URLs before OTLP export", async (t) => {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  t.after(() => {
    trace.disable();
    logs.disable();
    propagation.disable();
    context.disable();
    diag.disable();
  });

  const distro = await import(pkg.name);
  const spans = new InMemorySpanExporter();
  const telemetry = await distro.useMicrosoftOpenTelemetry({
    spanProcessors: [
      new SimpleSpanProcessor({ exporter: spans }),
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({
          url: `http://127.0.0.1:${server.address().port}/v1/traces`,
        }),
      }),
    ],
  });
  const sensitiveUrl = "https://user:secret@example.test/app.js?token=private";
  const redactedUrl = "https://REDACTED:REDACTED@example.test/app.js?token=REDACTED";
  const eventAttributes = Object.freeze({ "exception.message": `Failed ${sensitiveUrl}` });
  try {
    const scopeNames = [
      "@opentelemetry/browser-instrumentation/fetch",
      "@opentelemetry/browser-instrumentation/xhr",
      "application-http-client",
      "@third-party/http-client",
    ];
    const createdSpans = scopeNames.map((scopeName) => {
      const span = trace.getTracer(scopeName).startSpan("dependency", {
        kind: SpanKind.CLIENT,
        attributes: { "url.full": sensitiveUrl, "http.request.method": "GET" },
      });
      span.addEvent("exception", eventAttributes);
      span.end();
      return span;
    });
    await telemetry.forceFlush();

    assert.deepEqual(spans.getFinishedSpans(), createdSpans);
    assert.equal(eventAttributes["exception.message"], `Failed ${sensitiveUrl}`);
    assert.equal(requests.length, 1);
    const scopeSpans = requests[0].resourceSpans[0].scopeSpans;
    assert.equal(scopeSpans.length, scopeNames.length);
    for (const [index, scopeName] of scopeNames.entries()) {
      const expectedUrl = index < 2 ? redactedUrl : sensitiveUrl;
      assert.equal(createdSpans[index].attributes["url.full"], expectedUrl);
      const exportedScope = scopeSpans.find((entry) => entry.scope.name === scopeName);
      assert.equal(exportedScope.spans.length, 1);
      const exportedSpan = exportedScope.spans[0];
      assert.deepEqual(
        exportedSpan.attributes.find((attribute) => attribute.key === "url.full"),
        { key: "url.full", value: { stringValue: expectedUrl } },
      );
      assert.deepEqual(exportedSpan.events[0].attributes, [
        { key: "exception.message", value: { stringValue: `Failed ${sensitiveUrl}` } },
      ]);
    }
  } finally {
    await telemetry.shutdown();
  }
});

test("ESM and CommonJS clear dependency URLs that cannot be redacted without a browser base", async () => {
  assert.equal(typeof document, "undefined");
  assert.equal(typeof location, "undefined");
  for (const [distro, api] of [
    [await import(pkg.name), mainApi],
    [await import(new URL("dist/esm/index.min.js", root).href), mainApi],
    [require(pkg.name), require("@opentelemetry/api")],
  ]) {
    const exporter = new InMemorySpanExporter();
    const telemetry = await distro.useMicrosoftOpenTelemetry({
      pageView: { enabled: false },
      session: { enabled: false },
      userContext: { enabled: false },
      instrumentations: [],
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    try {
      for (const name of ["fetch", "xhr"]) {
        for (const [url, expected] of [
          ["https://[redacted]/resource?token=private", ""],
          ["//[redacted]/resource?token=private", ""],
          ["/resource?token=private", ""],
          [
            "https://example.test/resource?token=private",
            "https://example.test/resource?token=REDACTED",
          ],
          ["", ""],
          [" \t ", " \t "],
        ]) {
          api.trace
            .getTracer(`@opentelemetry/browser-instrumentation/${name}`)
            .startSpan("request", {
              kind: SpanKind.CLIENT,
              attributes: { "url.full": url, "http.url": url, "http.request.method": "GET" },
            })
            .end();
          const span = exporter.getFinishedSpans().at(-1);
          assert.equal(span.attributes["url.full"], expected);
          assert.equal(span.attributes["http.url"], expected);
        }
      }
    } finally {
      await telemetry.shutdown();
      disableApi(api);
      disableApi(api === mainApi ? require("@opentelemetry/api") : mainApi);
    }
  }
});

test("using the initializer includes both SDKs but not the OTLP exporters", async () => {
  const chunk = await bundleConsumer('export { useMicrosoftOpenTelemetry } from "distro";');
  assert.doesNotMatch(chunk.code, /BrowserDetector|UserAgentDetector/);
  assert.doesNotMatch(chunk.code, /otel\.debug|createTelemetryDebugger|Search telemetry/);
  const modules = Object.entries(chunk.modules)
    .filter(([, module]) => module.renderedLength > 0)
    .map(([id]) => id.replaceAll("\\", "/"));
  // The initializer deliberately pulls in the instrumentations this distribution owns and turns
  // on by itself. They are selected by configuration, not by import, so they are part of the
  // initializer's cost by design rather than an accidental dependency.
  for (const name of ["sdk-trace", "sdk-logs"]) {
    assert.ok(
      modules.some((id) => id.includes(`/@opentelemetry/${name}/`)),
      `${name} must be included by the combined initializer`,
    );
  }
  assert.ok(
    !modules.some((id) => /\/@opentelemetry\/(otlp-|exporter-.*-otlp-)/.test(id)),
    "OTLP exporters are opt-in through caller processors",
  );
});

test("the optional debugger resolves without importing SDKs or mounting on import", async () => {
  const esm = await import(`${pkg.name}/debug`);
  const cjs = require(`${pkg.name}/debug`);
  assert.deepEqual(Object.keys(esm), ["createTelemetryDebugger"]);
  assert.deepEqual(Object.keys(cjs), Object.keys(esm));
  assert.throws(() => esm.createTelemetryDebugger(), /browser mount container/);
  const chunk = await bundleConsumer(`export * from "${pkg.name}/debug";`);
  for (const [id, module] of Object.entries(chunk.modules)) {
    if (module.renderedLength > 0) {
      assert.doesNotMatch(
        id.replaceAll("\\", "/"),
        /\/@opentelemetry\/(?:sdk-|exporter-|browser-instrumentation)/,
      );
    }
  }
  const unused = await bundleConsumer(`import "${pkg.name}/debug";`);
  assert.equal(unused.code.trim(), "");
});

test("individual upstream instrumentation imports do not retain other instrumentations", async () => {
  for (const [name, className] of [
    ["navigation", "NavigationInstrumentation"],
    ["fetch", "FetchInstrumentation"],
  ]) {
    const chunk = await bundleConsumer(`
      import { useMicrosoftOpenTelemetry } from "distro";
      import { ${className} } from "@opentelemetry/browser-instrumentation/experimental/${name}";
      export const telemetry = useMicrosoftOpenTelemetry({
        instrumentations: [new ${className}({ enabled: false })],
      });
    `);
    const modules = Object.entries(chunk.modules)
      .filter(([, module]) => module.renderedLength > 0)
      .map(([id]) => id.replaceAll("\\", "/"));
    assert.ok(
      modules.some((id) => id.includes(`/browser-instrumentation/dist/${name}/`)),
      `the selected ${name} instrumentation must remain in the consumer bundle`,
    );
    for (const omitted of [
      "console",
      "errors",
      "navigation",
      "navigation-timing",
      "resource-timing",
      "user-action",
      "web-vitals",
      "fetch",
      "xhr",
    ].filter((candidate) => candidate !== name)) {
      assert.ok(
        modules.every((id) => !id.includes(`/browser-instrumentation/dist/${omitted}/`)),
        `selecting ${name} must not include ${omitted}`,
      );
    }
    assert.ok(modules.every((id) => !id.includes("/web-vitals/")));
  }
});

test("detector-only imports do not retain telemetry SDKs or exporters", async () => {
  const chunk = await bundleConsumer(
    'export { browserDetector, userAgentDetector } from "distro";',
  );
  assert.doesNotMatch(
    chunk.code,
    /SessionManager|SessionSpanProcessor|SessionLogRecordProcessor|opentelemetry-session/,
  );
  for (const [id, module] of Object.entries(chunk.modules)) {
    if (module.renderedLength > 0) {
      assert.doesNotMatch(id.replaceAll("\\", "/"), /\/@opentelemetry\/(?:sdk-|exporter-)/);
    }
  }
});

test("the minified artifact keeps the API package external", async () => {
  const bundle = await rollup({
    input: fileURLToPath(new URL(`${esmBundle}.min.js`, root)),
    external: sharedApiPackages,
    onwarn(warning) {
      throw new Error(warning.message);
    },
  });
  try {
    const { output } = await bundle.generate({ format: "es" });
    assert.deepEqual(output[0].imports.sort(), sharedApiPackages);
    const map = JSON.parse(await readFile(new URL(`${esmBundle}.min.js.map`, root), "utf8"));
    assert.ok(
      map.sources.every((source) => !/\/@opentelemetry\/api\//.test(source.replaceAll("\\", "/"))),
      "API implementations must not be embedded in the minified SDK bundle",
    );
  } finally {
    await bundle.close();
  }
});

test("the CommonJS initializer configures both traces and logs", async () => {
  const distro = require(pkg.name);
  assert.equal(distro.OPENTELEMETRY_BROWSER_VERSION, pkg.version);
  const api = require("@opentelemetry/api");
  await exerciseNpmPackage(distro, api);
});

test("the CommonJS initializer activates ESM API handles acquired before startup", async () => {
  await exerciseNpmPackage(require(pkg.name));
});

test("the ESM initializer activates CommonJS API handles acquired before startup", async () => {
  await exerciseNpmPackage(await import(pkg.name), require("@opentelemetry/api"));
});

for (const format of ["CommonJS", "ESM"]) {
  test(`failed ${format} startup leaves the other format's early handles available for retry`, async () => {
    const cjs = require(pkg.name);
    const esm = await import(pkg.name);
    const api = require("@opentelemetry/api");
    const [initial, retry, applicationApi] =
      format === "CommonJS" ? [cjs, esm, mainApi] : [esm, cjs, api];
    const failure = new Error("instrumentation startup failed");
    const spans = new InMemorySpanExporter();
    const records = new InMemoryLogRecordExporter();
    const options = {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: records })],
    };
    const tracer = applicationApi.trace.getTracer("early");
    const logger = applicationApi.logs.getLogger("early");
    let telemetry;
    try {
      await assert.rejects(
        initial.useMicrosoftOpenTelemetry({
          ...options,
          instrumentations: [
            {
              setTracerProvider() {},
              getConfig: () => ({ enabled: false }),
              enable() {
                throw failure;
              },
              disable() {},
            },
          ],
        }),
        failure,
      );
      // A provisional delegate would cache a no-op on these early handles before retry.
      tracer.startSpan("before retry").end();
      logger.emit({ eventName: "before retry" });
      const retrySpans = new InMemorySpanExporter();
      const retryRecords = new InMemoryLogRecordExporter();
      telemetry = await retry.useMicrosoftOpenTelemetry({
        spanProcessors: [new SimpleSpanProcessor({ exporter: retrySpans })],
        logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: retryRecords })],
      });
      tracer.startSpan("retried").end();
      logger.emit({ eventName: "retried" });
      await telemetry.forceFlush();
      assert.equal(retrySpans.getFinishedSpans()[0]?.name, "retried");
      assert.equal(retryRecords.getFinishedLogRecords()[0]?.eventName, "retried");
    } finally {
      try {
        await telemetry?.shutdown();
      } finally {
        disableApi(mainApi);
        disableApi(api);
      }
    }
  });
}

test("the CommonJS instrumentations subpath constructs selected instrumentations", async () => {
  const { getInstrumentations } = require(`${pkg.name}/instrumentations`);
  const instrumentations = await getInstrumentations({
    fetch: { enabled: false },
    xhr: { enabled: false },
    console: { enabled: true },
  });
  assert.equal(instrumentations.length, 1);
  assert.equal(instrumentations[0].constructor.name, "ConsoleInstrumentation");
});

test("version-only and bare imports can tree-shake all SDKs", async () => {
  for (const source of [
    'export { OPENTELEMETRY_BROWSER_VERSION } from "distro";',
    'import "distro";',
  ]) {
    const chunk = await bundleConsumer(source);
    assert.ok(
      Object.entries(chunk.modules)
        .filter(([, module]) => module.renderedLength > 0)
        .every(([id]) => !id.includes("node_modules")),
    );
    if (source.startsWith("import")) assert.equal(chunk.code.trim(), "");
    else assert.match(chunk.code, /OPENTELEMETRY_BROWSER_VERSION/);
  }
});

test("the root entry ships the combined initializer's declarations", async () => {
  for (const declarationPath of [pkg.exports["."].import.types, pkg.exports["."].require.types]) {
    const declaration = await readFile(new URL(declarationPath, root), "utf8");
    for (const name of ["OPENTELEMETRY_BROWSER_VERSION", "useMicrosoftOpenTelemetry"])
      assert.match(declaration, new RegExp(`export\\s*\\{[^}]*\\b${name}\\b`));
    assert.doesNotMatch(declaration, /@opentelemetry\/(?:api-logs|sdk-trace-base|sdk-trace-web)/);
  }
});

test("the package metadata remains exported", () => {
  assert.deepEqual(require(`${pkg.name}/package.json`), pkg);
});

for (const suffix of [".js", ".min.js"]) {
  test(`the ${suffix} bundle exposes the same ESM API`, async () => {
    const distro = await import(new URL(`${esmBundle}${suffix}`, root));
    const entry = await import(pkg.name);
    assert.deepEqual(Object.keys(distro).sort(), Object.keys(entry).sort());
    assert.equal(distro.OPENTELEMETRY_BROWSER_VERSION, pkg.version);
    await exerciseNpmPackage(distro);
  });
}

test("Terser produces a smaller ESM bundle", async () => {
  const [standard, minified] = await Promise.all([
    bundleConsumer('export * from "distro";', sharedApiPackages),
    readFile(new URL(`${esmBundle}.min.js`, root)),
  ]);
  assert.ok(minified.byteLength < Buffer.byteLength(standard.code));
});

for (const [name, module, moduleResolution] of [
  ["NodeNext", ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
  ["Bundler", ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler],
]) {
  test(`ESM consumers resolve declarations with ${name}`, () => {
    const program = ts.createProgram(
      [fileURLToPath(new URL("fixtures/consumer.mts", import.meta.url))],
      {
        target: ts.ScriptTarget.ES2022,
        module,
        moduleResolution,
        strict: true,
        exactOptionalPropertyTypes: true,
        noEmit: true,
        types: [],
      },
    );
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.equal(
      diagnostics.length,
      0,
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: ts.sys.getCurrentDirectory,
        getNewLine: () => "\n",
      }),
    );
  });
}

for (const [name, module, moduleResolution] of [
  ["Node16", ts.ModuleKind.Node16, ts.ModuleResolutionKind.Node16],
  ["NodeNext", ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
]) {
  test(`CommonJS consumers resolve CommonJS declarations with ${name}`, () => {
    const program = ts.createProgram(
      [fileURLToPath(new URL("fixtures/consumer.cts", import.meta.url))],
      {
        target: ts.ScriptTarget.ES2022,
        module,
        moduleResolution,
        strict: true,
        exactOptionalPropertyTypes: true,
        noEmit: true,
        types: ["node"],
      },
    );
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.equal(
      diagnostics.length,
      0,
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: ts.sys.getCurrentDirectory,
        getNewLine: () => "\n",
      }),
    );
    const packageDist = fileURLToPath(new URL("dist/", root)).replaceAll("\\", "/");
    const resolved = program
      .getSourceFiles()
      .map((file) => file.fileName.replaceAll("\\", "/"))
      .filter((file) => file.toLowerCase().startsWith(packageDist.toLowerCase()));
    assert.ok(resolved.length > 0);
    assert.ok(
      resolved.every((file) => file.endsWith(".d.cts")),
      resolved.join("\n"),
    );
  });
}

test("browser bundlers resolve the CommonJS entry without Node runtime imports", async () => {
  const bundle = await rollup({
    input: fileURLToPath(new URL("fixtures/browser-consumer.cjs", import.meta.url)),
    plugins: [nodeResolve({ browser: true }), commonjs()],
    onwarn(warning, defaultHandler) {
      if (warning.code === "UNRESOLVED_IMPORT") throw new Error(warning.message);
      defaultHandler(warning);
    },
  });
  try {
    const { output } = await bundle.generate({ format: "es" });
    assert.equal(output.length, 1);
    assert.deepEqual(output[0].imports, []);
    assert.deepEqual(output[0].dynamicImports, []);
    const moduleIds = Object.keys(output[0].modules).map((id) => id.replaceAll("\\", "/"));
    assert.ok(moduleIds.some((id) => id.includes("/dist/commonjs/index.cjs")));
    assert.ok(moduleIds.some((id) => id.includes("/dist/commonjs/debug.cjs")));
    assert.ok(moduleIds.every((id) => !id.includes("/dist/esm/index.js")));
    assert.deepEqual(findUndeclaredRequireCalls(output[0].code), []);
    assert.doesNotMatch(output[0].code, /Could not dynamically require/);
    assert.match(output[0].code, /useMicrosoftOpenTelemetry/);
    assert.match(output[0].code, /createTelemetryDebugger/);
  } finally {
    await bundle.close();
  }
});

test("unused exports and side-effect-only imports remain tree-shakeable", async () => {
  const bundle = await rollup({
    input: fileURLToPath(new URL("fixtures/tree-shaking.mjs", import.meta.url)),
    plugins: [nodeResolve({ browser: true }), commonjs()],
  });
  try {
    const { output } = await bundle.generate({ format: "es" });
    assert.equal(output.length, 1);
    assert.equal(output[0].code.trim(), "const retained = true;\n\nexport { retained };");
  } finally {
    await bundle.close();
  }
});

test("every JavaScript bundle ships a source map", async () => {
  for (const directory of ["esm", "commonjs", "browser"]) {
    const files = await readdir(new URL(`dist/${directory}/`, root));
    for (const file of files.filter((path) => path.endsWith(".js") || path.endsWith(".cjs"))) {
      const url = new URL(`dist/${directory}/${file.replaceAll("\\", "/")}`, root);
      const code = await readFile(url, "utf8");
      assert.ok(code.includes(`//# sourceMappingURL=${url.pathname.split("/").at(-1)}.map`));
      const sourceMap = JSON.parse(await readFile(new URL(`${url}.map`), "utf8"));
      assert.equal(sourceMap.version, 3);
      assert.ok(sourceMap.sources.length > 0);
      assert.ok(sourceMap.sourcesContent.some((source) => typeof source === "string" && source));
    }
  }
});

test("the instrumentations subpath stays out of the root bundle", async () => {
  for (const file of ["index.js", "index.min.js"]) {
    const bundle = await readFile(new URL(`dist/esm/${file}`, root), "utf8");
    // Matches import specifiers rather than any occurrence of the name: the unminified bundle
    // keeps doc comments, and documentation that names the upstream package is not a dependency
    // on it.
    const specifier = /(?:^|[^\w$])(?:import|from)\s*\(?\s*["'][^"']*browser-instrumentation/m;
    assert.equal(
      specifier.test(bundle),
      false,
      `${file} must not import @opentelemetry/browser-instrumentation`,
    );
  }
});

test("the instrumentations subpath imports each instrumentation on demand", async () => {
  const bundle = await readFile(
    new URL(pkg.exports["./instrumentations"].import.default, root),
    "utf8",
  );
  // Enrichment uses the browser-safe API and suppression contract. Instrumentations load on demand, avoiding
  // resource-timing's top-level window access outside a browser.
  const staticImports = [...bundle.matchAll(/^import .+ from ['"]([^'"]+)['"]/gm)];
  assert.deepEqual(staticImports.map((match) => match[1]).sort(), [
    "@opentelemetry/api",
    "@opentelemetry/core",
  ]);
  for (const name of [
    "fetch",
    "xhr",
    "console",
    "errors",
    "navigation",
    "navigation-timing",
    "resource-timing",
    "user-action",
    "web-vitals",
  ])
    assert.match(
      bundle,
      new RegExp(`import\\(['"]@opentelemetry/browser-instrumentation/experimental/${name}['"]\\)`),
    );
});

test("the instrumentations subpath ships its declarations", async () => {
  const declaration = await readFile(
    new URL(pkg.exports["./instrumentations"].import.types, root),
    "utf8",
  );
  for (const name of ["getInstrumentations", "InstrumentationOptions"])
    assert.match(declaration, new RegExp(`\\b${name}\\b`));
});
