// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import commonjs from "@rollup/plugin-commonjs";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import { rollup } from "rollup";
import type { TestProject } from "vitest/node";
import { SDK_STATS_ENDPOINT } from "../fixtures/sdkStats.js";

declare module "vitest" {
  export interface ProvidedContext {
    cdnPageOrigin: string;
  }
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const cdnDirectory = resolve(root, "cdn");

/**
 * Serves the prepared `cdn/` files from one origin and plain HTML pages that load them through the
 * built snippet from another, under a strict Content Security Policy.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const cdnServer = createServer(async (request, response) => {
    const file = new URL(request.url ?? "/", "http://localhost").pathname.slice(1);
    if (request.method !== "GET" || !/^[\w.-]+$/.test(file)) {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(resolve(cdnDirectory, file));
      response.writeHead(200, {
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=31536000, immutable, no-transform",
        "content-type": file.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : "application/json; charset=utf-8",
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  const cdnOrigin = await listen(cdnServer);

  let mixedApiBundle: Promise<string> | undefined;
  const pageServer = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "GET" && url.pathname === "/mixed-api.js") {
        const code = await (mixedApiBundle ??= bundleMixedApi());
        response.writeHead(200, {
          "access-control-allow-origin": "*",
          "content-type": "text/javascript; charset=utf-8",
        });
        response.end(code);
        return;
      }
      if (request.method === "GET" && url.pathname === "/server-trace.html") {
        await writeServerTracePage(response, cdnOrigin, url.searchParams);
        return;
      }
      const pageVisit = /^\/page-visit\/(first|second|spa)\.html$/.test(url.pathname);
      if (request.method === "GET" && pageVisit) {
        await writePageVisitPage(response, cdnOrigin, url);
        return;
      }
      if (request.method !== "GET" || url.pathname !== "/snippet.html") {
        response.writeHead(404).end();
        return;
      }
      await writeSnippetPage(response, cdnOrigin, url.searchParams);
    } catch (error) {
      response.writeHead(500).end(error instanceof Error ? error.stack : String(error));
    }
  });
  project.provide("cdnPageOrigin", await listen(pageServer));

  return async () => {
    await Promise.all([close(cdnServer), close(pageServer)]);
  };
}

async function bundleMixedApi(): Promise<string> {
  const bundle = await rollup({
    input: resolve(root, "test/integration/fixtures/mixedApi.mjs"),
    plugins: [
      {
        name: "share-opentelemetry-api",
        resolveId(source, importer, options) {
          const nodeResolveOptions = options.custom?.["node-resolve"];
          if (source === "@opentelemetry/api" && nodeResolveOptions?.isRequire) {
            return this.resolve(source, importer, {
              ...options,
              skipSelf: true,
              custom: {
                ...options.custom,
                "node-resolve": { ...nodeResolveOptions, isRequire: false },
              },
            });
          }
        },
      },
      nodeResolve({ browser: true }),
      commonjs(),
    ],
  });
  try {
    const { output } = await bundle.generate({ format: "es", inlineDynamicImports: true });
    return output[0].code;
  } finally {
    await bundle.close();
  }
}

async function writeServerTracePage(
  response: ServerResponse,
  cdnOrigin: string,
  parameters: URLSearchParams,
): Promise<void> {
  const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
    version: string;
  };
  const scenario = required(parameters, "scenario");
  const connectionString =
    "InstrumentationKey=00000000-0000-0000-0000-000000000000;" +
    `IngestionEndpoint=${required(parameters, "ingestionEndpoint")}`;
  const endpoint = required(parameters, "requestEndpoint");
  const metaParent = "00-11111111111111111111111111111111-2222222222222222-01";
  const headerParent = "00-33333333333333333333333333333333-4444444444444444-01";
  const hasMeta = ["meta", "both", "opt-out", "invalid"].includes(scenario);
  const hasHeader = ["header", "both", "invalid"].includes(scenario);
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    ...(hasHeader
      ? {
          "server-timing":
            `traceparent;desc="${scenario === "invalid" ? "invalid" : headerParent}", ` +
            'tracestate;desc="header=state"',
        }
      : {}),
  });
  response.end(`<!doctype html>
<html lang="en">
<head>
  <title>Server trace context</title>
  ${
    hasMeta
      ? `<meta name="traceparent" content="${scenario === "invalid" ? "invalid" : metaParent}">
  <meta name="tracestate" content="meta=state">`
      : ""
  }
  <script src="${cdnOrigin}/opentelemetry-browser.${version}.min.js"></script>
  <script src="${cdnOrigin}/opentelemetry-browser-instrumentations.${version}.min.js"></script>
</head>
<body>
<script>
(async function () {
  const sdk = Microsoft.OpenTelemetry;
  const lateHash = new URL(location.href).searchParams.get("lateHash");
  if (lateHash && lateHash !== location.hash) {
    await new Promise(resolve => {
      window.addEventListener("hashchange", resolve, { once: true });
      location.hash = lateHash;
    });
  }
  const endpoint = ${JSON.stringify(endpoint)};
  const instrumentations = await Microsoft.OpenTelemetryInstrumentations.getInstrumentations({
    fetch: { propagateTraceHeaderCorsUrls: [endpoint] },
    xhr: { propagateTraceHeaderCorsUrls: [endpoint] }
  });
  const options = { azureMonitor: { connectionString: ${JSON.stringify(connectionString)} } };
  const first = await sdk.useMicrosoftOpenTelemetry({
    ...options, instrumentations, pageView: { useServerTraceContext: ${scenario !== "opt-out"} }
  });
  const second = await sdk.useMicrosoftOpenTelemetry(options);
  try {
    const operation = sdk.trace.getSpanContext(sdk.context.active());
    sdk.logs.getLogger("server-trace-test").emit({ body: "during load" });
    const fetchHeaders = await fetch(endpoint).then(response => response.json());
    const xhrHeaders = await new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("GET", endpoint);
      request.onload = () => resolve(JSON.parse(request.responseText));
      request.onerror = () => reject(new Error("XHR failed"));
      request.send();
    });
    await new Promise(resolve => {
      const settle = () => setTimeout(resolve, 0);
      if (document.readyState === "complete") settle();
      else window.addEventListener("load", settle, { once: true });
    });
    await Promise.all([first.forceFlush(), second.forceFlush()]);
    history.pushState(null, "", "/spa");
    const route = sdk.trace.getSpanContext(sdk.context.active());
    sdk.trace.getTracer("server-trace-test").startSpan("route dependency").end();
    window.dispatchEvent(new Event("pagehide"));
    await Promise.all([first.forceFlush(), second.forceFlush()]);
    document.body.dataset.state = JSON.stringify({
      traceId: operation.traceId, parentId: operation.spanId, routeId: route.traceId,
      fetchHeaders, xhrHeaders,
      serverTiming: performance.getEntriesByType("navigation")[0].serverTiming.map(entry => entry.name)
    });
  } finally {
    await second.shutdown();
    await first.shutdown();
  }
})().catch(error => { document.body.dataset.state = "failed: " + error.stack; });
</script>
</body>
</html>`);
}

/** Plain documents load the emitted IIFE directly, without Vite or source imports. */
async function writePageVisitPage(
  response: ServerResponse,
  cdnOrigin: string,
  url: URL,
): Promise<void> {
  const parameters = url.searchParams;
  const ingestionEndpoint = required(parameters, "ingestionEndpoint");
  const namePrefix = required(parameters, "namePrefix");
  const artifact = parameters.get("artifact") === "@js" ? "@js" : "@min.js";
  const spa = url.pathname.endsWith("/spa.html");
  const pageName = spa
    ? "SPA start"
    : url.pathname.endsWith("/first.html")
      ? "First document"
      : "Second document";
  const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
    version: string;
  };
  const manifest = JSON.parse(
    await readFile(
      resolve(cdnDirectory, `opentelemetry-browser.${version}.integrity.json`),
      "utf8",
    ),
  ) as { ext: Record<string, { file: string }> };
  const options = {
    azureMonitor: {
      connectionString:
        "InstrumentationKey=00000000-0000-0000-0000-000000000000;" +
        `IngestionEndpoint=${ingestionEndpoint}`,
    },
    instrumentations: [],
    session: { enabled: false },
    userContext: { enabled: false },
    storage: { namePrefix },
    pageView: {
      ...(parameters.get("autoTrackPageVisitTime") === "true" && {
        autoTrackPageVisitTime: true,
      }),
      softNavigationSettleTimeoutMs: 250,
    },
  };
  const application = `(async function () {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (url, init) => url === ${JSON.stringify(SDK_STATS_ENDPOINT)}
    ? Promise.resolve(new Response(null)) : originalFetch(url, init);
  const observedPages = new Set();
  const options = ${JSON.stringify(options).replaceAll("<", "\\u003c")};
  options.pageView.applyCustomLogRecordData = (record) => {
    observedPages.add(record.attributes["browser.page_view.name"]);
  };
  async function waitForPage(name) {
    const deadline = Date.now() + 10000;
    while (!observedPages.has(name)) {
      if (Date.now() >= deadline) throw new Error("Page view did not settle: " + name);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  const telemetry = await window.Microsoft.OpenTelemetry.useMicrosoftOpenTelemetry(options);
  await waitForPage(${JSON.stringify(pageName)});
  await telemetry.forceFlush();
  if (${spa}) {
    for (const [hash, name] of [["products", "SPA products"], ["checkout", "SPA checkout"]]) {
      const route = new URL(location.href);
      route.hash = hash;
      history.pushState(null, "", route.href);
      // Routers update titles after changing the URL, before the page view settles.
      document.title = name;
      await waitForPage(name);
      await telemetry.forceFlush();
    }
  }
  document.body.dataset.ready = "true";
  document.body.dataset.state = "ready";
})().catch((error) => {
  document.body.dataset.state = "failed: " + error.message;
});`;

  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${pageName}</title>
    <script src="${cdnOrigin}/${manifest.ext[artifact].file}" crossorigin="anonymous"></script>
  </head>
  <body>
    <script>${application}</script>
  </body>
</html>
`);
}

async function writeSnippetPage(
  response: ServerResponse,
  cdnOrigin: string,
  parameters: URLSearchParams,
): Promise<void> {
  const ingestionEndpoint = required(parameters, "ingestionEndpoint");
  const runId = required(parameters, "runId");
  const scenario = parameters.get("scenario") ?? "valid";
  const nonceOnly = ["policy-fallback", "nonce-omitted", "nonce-mismatch"].includes(scenario);
  const enforceTypes = ["policy-fallback", "policy-denied", "policy-omitted"].includes(scenario);
  const nonce = nonceOnly ? randomBytes(16).toString("base64") : undefined;
  const nonceAttribute = nonce ? ` nonce="${nonce}"` : "";

  const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
    version: string;
  };
  // Exercise the built package artifact, not the TypeScript source.
  const { getSdkLoaderScript } = (await import(
    pathToFileURL(resolve(root, "dist/esm/snippet.js")).href
  )) as typeof import("../../src/snippet.js");

  const loader = getSdkLoaderScript({
    ...(scenario === "missing" || scenario === "reported"
      ? { src: `${cdnOrigin}/missing-opentelemetry-browser.${version}.min.js` }
      : {}),
    connectionString:
      "InstrumentationKey=00000000-0000-0000-0000-000000000000;" +
      `IngestionEndpoint=${ingestionEndpoint}`,
    ...(scenario === "reported" && { loadDelay: 10, reportLoadFailure: true }),
    ...(scenario === "policy-fallback" && {
      nonce,
      enableTrustedTypes: true,
      loadDelay: 10,
      cdnFallback: true,
    }),
    ...(scenario === "nonce-mismatch" && { nonce: "wrongNonce" }),
    ...(scenario === "policy-omitted" && { trustedTypesPolicyName: "aiPolicy" }),
    ...(scenario === "policy-denied" && {
      enableTrustedTypes: true,
      trustedTypesPolicyName: "not-permitted",
      reportLoadFailure: true,
    }),
    ...(scenario === "configured" && {
      instrumentationOptions: { errors: { enabled: true } },
      resourceAttributes: { "service.name": "cdn-snippet-service", "service.version": "1.2.3" },
    }),
  });
  // Run in the same parser script as the loader so even a cached bundle cannot win the race.
  const snippet = `window.onerror = () => { window.applicationErrors++; return true; };
window.applicationErrors = 0;
${loader}
const originalNow = Date.now;
const failure = new TypeError("startup failure");
try {
  history.replaceState(null, "", "/checkout");
  Date.now = () => Date.UTC(2026, 0, 1, 0, 0, 1);
  failure.stack = "first startup stack";
  window.dispatchEvent(new ErrorEvent("error", { error: failure }));
  history.replaceState(null, "", "/login");
  Date.now = () => Date.UTC(2026, 0, 1, 0, 0, 21);
  failure.name = "RangeError";
  failure.message = "startup rejection";
  failure.stack = "second startup stack";
  window.dispatchEvent(new PromiseRejectionEvent("unhandledrejection", {
    promise: Promise.resolve(), reason: failure
  }));
  failure.message = "changed after dispatch";
} finally {
  Date.now = originalNow;
}
// Revisit /login without capturing an error on the intervening route.
history.replaceState(null, "", "/checkout");
history.replaceState(null, "", "/login");
for (let i = 0; i < 19; i++) {
  window.dispatchEvent(new ErrorEvent("error", { message: "startup message " + i }));
  if (i === 0) history.pushState({ step: 1 }, "");
  if (i === 1) history.replaceState({ step: 2 }, "");
}`;
  // Reported only when the snippet enabled the opt-in errors instrumentation.
  const reportError =
    scenario === "configured"
      ? `window.dispatchEvent(new ErrorEvent("error", { error: new Error("cdn snippet failure"), message: "cdn snippet failure" }));\n  `
      : "";
  // Application requests the snippet's default fetch and XHR instrumentations must report.
  const dependencyUrl = (runId: string) =>
    `${new URL(ingestionEndpoint).origin}/captured?runId=${runId}`;
  const application = `window.microsoftOpenTelemetry.then(function (handle) {
  if (window.applicationErrors !== 20) throw new Error("Startup error handler was replaced or called twice");
  window.Microsoft.OpenTelemetry.trace
    .getTracer("cdn-snippet-test")
    .startSpan("cdn-snippet-span", { attributes: { "test.run_id": ${JSON.stringify(runId)} } })
    .end();
  ${reportError}return fetch(${JSON.stringify(dependencyUrl("snippet-fetch"))}).then(function () {
    return new Promise(function (resolve) {
      var xhr = new XMLHttpRequest();
      xhr.addEventListener("loadend", function () { resolve(handle); });
      xhr.open("GET", ${JSON.stringify(dependencyUrl("snippet-xhr"))});
      xhr.send();
    });
  });
}).then(function (handle) {
  // The page view ends in a macrotask after load, so flush only after that task has run.
  return new Promise(function (resolve) {
    function settle() { setTimeout(resolve, 0); }
    if (document.readyState === "complete") settle();
    else window.addEventListener("load", settle, { once: true });
  }).then(function () {
    return handle.forceFlush();
  });
}).then(function () {
  document.body.dataset.state = "ready";
}, function (error) {
  document.body.dataset.state = "failed: " + (error instanceof TypeError ? "TypeError: " : "") + error.message;
});`;

  const hash = (script: string): string =>
    `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": [
      "default-src 'none'",
      nonce
        ? `script-src 'nonce-${nonce}'`
        : `script-src ${hash(snippet)} ${hash(application)} ${cdnOrigin} https://js.monitor.azure.com`,
      ...(enforceTypes ? ["require-trusted-types-for 'script'", "trusted-types aiPolicy"] : []),
      `connect-src ${new URL(ingestionEndpoint).origin} ${new URL(SDK_STATS_ENDPOINT).origin}`,
    ].join("; "),
  });
  response.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>CDN snippet test</title>
    <script${nonceAttribute}>${snippet}</script>
  </head>
  <body>
    <script${nonceAttribute}>${application}</script>
  </body>
</html>
`);
}

function required(parameters: URLSearchParams, name: string): string {
  const value = parameters.get(name);
  if (!value) throw new Error(`Missing ${name} parameter.`);
  return value;
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("CDN test server did not bind to a TCP port."));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}
