// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { DiagLogLevel } from "@opentelemetry/api";
import { OPENTELEMETRY_BROWSER_VERSION } from "./shared/constants.js";
import { resolveCookieNames } from "./storage/cookieNaming.js";

declare const DEFAULT_CDN_INTEGRITY: string;

/**
 * Configuration for {@link getSdkLoaderScript}.
 *
 * @public
 */
export interface SdkLoaderConfig {
  /**
   * URL of a classic script that exposes
   * `Microsoft.OpenTelemetry.useMicrosoftOpenTelemetry` on `window`, such as the package's
   * `opentelemetry-browser.iife.min.js` bundle.
   *
   * @remarks
   * Defaults to this package version's immutable CDN bundle,
   * `https://js.monitor.azure.com/next/otel/opentelemetry-browser.<version>.min.js`,
   * retaining the full version, including any prerelease suffix. The package's ESM output is not
   * compatible with this loader. A UMD bundle only sets the global when no AMD loader is present.
   */
  readonly src?: string;
  /** Azure Monitor connection string passed to the distribution initializer. */
  readonly connectionString: string;
  /** `crossorigin` value applied to the injected script. Defaults to `anonymous`. */
  readonly crossOrigin?: string;
  /** Overrides the built-in integrity hash for the default URL, or supplies one for a custom URL. */
  readonly integrity?: string;
  /** CSP nonce value applied to the injected bundle script, including CDN retries. */
  readonly nonce?: string;
  /**
   * Enables the loader's Trusted Types policy when the browser supports it. The policy accepts
   * only the configured absolute HTTPS bundle URL and its enabled CDN fallback URLs.
   */
  readonly enableTrustedTypes?: boolean;
  /** Policy name to allow in `trusted-types` when `enableTrustedTypes` is true. Defaults to `aiPolicy`. */
  readonly trustedTypesPolicyName?: string;
  /**
   * Milliseconds to wait before adding the bundle's script element, like the Application
   * Insights loader's `ld`. Omit to add it immediately.
   */
  readonly loadDelay?: number;
  /**
   * Retries a bundle that fails to load from each backup Azure Monitor CDN host in turn, like the
   * Application Insights loader's `cr`. Requires `src` on an Azure Monitor CDN host, which
   * includes the default. Allow the backup hosts in a Content Security Policy's `script-src`.
   */
  readonly cdnFallback?: boolean;
  /**
   * Sends an `SDKLoadFailed` exception to the connection string's ingestion endpoint when the
   * bundle fails to load, after any CDN fallback, so missing telemetry is visible in Azure Monitor.
   * The reported URL omits credentials, query and fragment.
   */
  readonly reportLoadFailure?: boolean;
  /**
   * Fixed percentage of traces and Azure Monitor log records retained, from 0 through 100.
   * Same as `MicrosoftOpenTelemetryBrowserOptions.samplingPercentage`.
   */
  readonly samplingPercentage?: number;
  /** Azure Monitor export settings other than the connection string. */
  readonly azureMonitor?: {
    /** Same as `AzureMonitorOptions.disableBeacon`. */
    readonly disableBeacon?: boolean;
  };
  /** Page-wide SDK diagnostics. Telemetry settings require direct SDK initialization. */
  readonly diagnostics?: {
    /** OpenTelemetry diagnostic console threshold. Defaults to INFO; NONE disables output. */
    readonly consoleLogLevel?: DiagLogLevel;
  };
  /** Same as `MicrosoftOpenTelemetryBrowserOptions.session`. */
  readonly session?: {
    readonly enabled?: boolean;
    readonly persist?: boolean;
    readonly inactivityTimeout?: number;
    readonly maxDuration?: number;
  };
  /** Same as `MicrosoftOpenTelemetryBrowserOptions.userContext`. */
  readonly userContext?: { readonly enabled?: boolean };
  /** Same as `MicrosoftOpenTelemetryBrowserOptions.storage`. */
  readonly storage?: { readonly enabled?: boolean; readonly namePrefix?: string };
  /** Application Insights session-cookie suffix fallback, as in the distribution initializer. */
  readonly namePrefix?: string;
  /** Application Insights anonymous-user cookie suffix. */
  readonly userCookiePostfix?: string;
  /** Application Insights session-cookie suffix; empty falls back to namePrefix. */
  readonly sessionCookiePostfix?: string;
  /** Data-only cookie settings. Hooks require direct SDK initialization. */
  readonly cookieCfg?: {
    readonly enabled?: boolean;
    readonly domain?: string;
    readonly path?: string;
    readonly ignoreCookies?: readonly string[];
    readonly blockedCookies?: readonly string[];
    readonly disableCookieDefer?: boolean;
  };
  /** The data-only settings of `MicrosoftOpenTelemetryBrowserOptions.pageView`. */
  readonly pageView?: {
    readonly enabled?: boolean;
    readonly autoTrackPageVisitTime?: boolean;
    readonly redactedQueryParams?: readonly string[];
    readonly softNavigationSettleTimeoutMs?: number;
    readonly useNavigationApiIfAvailable?: boolean;
  };
  /**
   * Options the loader passes to the bundle's `getInstrumentations`, keyed by instrumentation
   * name, such as `{ errors: { enabled: true } }`. Omit to enable the defaults, `fetch` and `xhr`.
   *
   * @remarks
   * Named after `instrumentationOptions` in the Node.js distribution, because
   * `MicrosoftOpenTelemetryBrowserOptions.instrumentations` holds constructed instances. Only
   * JSON-serializable settings are accepted, so hooks and regular expressions are unavailable.
   * Click Analytics is npm-only and cannot be configured by the loader.
   */
  readonly instrumentationOptions?: {
    readonly [name in SdkLoaderInstrumentationName]?: SdkLoaderJsonObject & {
      readonly enabled?: boolean;
    };
  };
  /**
   * Resource attributes, such as `service.name`, merged over the SDK defaults. The bundle builds
   * the resource with its `resourceFromAttributes`.
   */
  readonly resourceAttributes?: { readonly [key: string]: string | number | boolean };
  /** Additional parameters to redact on fetch/XHR and page-view URLs/referrers. */
  readonly redactQueryParams?: readonly string[];
}

/**
 * Instrumentations the bundle's `getInstrumentations` can configure.
 *
 * @public
 */
export type SdkLoaderInstrumentationName =
  | "console"
  | "errors"
  | "fetch"
  | "navigation"
  | "navigationTiming"
  | "resourceTiming"
  | "userAction"
  | "webVitals"
  | "xhr";

const instrumentationNames: readonly string[] = [
  "console",
  "errors",
  "fetch",
  "navigation",
  "navigationTiming",
  "resourceTiming",
  "userAction",
  "webVitals",
  "xhr",
] satisfies readonly SdkLoaderInstrumentationName[];

/**
 * A JSON value the loader inlines into its configuration.
 *
 * @public
 */
export type SdkLoaderJsonValue =
  string | number | boolean | null | readonly SdkLoaderJsonValue[] | SdkLoaderJsonObject;

/**
 * A JSON object the loader inlines into its configuration.
 *
 * @public
 */
export interface SdkLoaderJsonObject {
  /** A JSON value; undefined members are omitted. */
  readonly [key: string]: SdkLoaderJsonValue | undefined;
}

/** Hosts that serve the same CDN files, primary first. */
const cdnHosts = [
  "js.monitor.azure.com",
  "js.cdn.applicationinsights.io",
  "js.cdn.monitor.azure.com",
  "js0.cdn.applicationinsights.io",
  "js0.cdn.monitor.azure.com",
  "js2.cdn.applicationinsights.io",
  "js2.cdn.monitor.azure.com",
];

/** Accepts HTTPS, or HTTP only for loopback hosts, like the exporter's connection string parser. */
const trustedEndpoint = (endpoint: string | undefined): string | undefined => {
  try {
    const { hostname, protocol, href } = new URL(endpoint ?? "");
    if (
      protocol === "https:" ||
      (protocol === "http:" &&
        /^(localhost\.?|\[::1\]|127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.test(hostname))
    )
      return href;
  } catch {
    // Use the fallback endpoint.
  }
  return undefined;
};

/** Resolves the ingestion endpoint the way the exporter's connection string parser does. */
const getTrackUrl = (connectionString: string): { url: string; iKey?: string } => {
  const fields: Record<string, string> = {};
  for (const field of connectionString.split(";")) {
    const separator = field.indexOf("=");
    fields[field.slice(0, separator).trim().toLowerCase()] = field.slice(separator + 1).trim();
  }
  const suffix = fields.endpointsuffix;
  const endpoint =
    trustedEndpoint(fields.ingestionendpoint) ??
    (suffix
      ? trustedEndpoint(`https://${fields.location ? `${fields.location}.` : ""}dc.${suffix}`)
      : undefined) ??
    "https://dc.services.visualstudio.com";
  return { url: `${endpoint.replace(/\/+$/, "")}/v2/track`, iKey: fields.instrumentationkey };
};

type FieldKind = "boolean" | "number" | "string" | "strings" | "text";

const fieldKinds: Record<FieldKind, [(value: unknown) => boolean, string]> = {
  boolean: [(value) => typeof value === "boolean", "a boolean"],
  string: [(value) => isNonEmptyString(value), "a non-empty string"],
  text: [(value) => typeof value === "string", "a string"],
  number: [(value) => Number.isFinite(value) && (value as number) >= 0, "a nonnegative number"],
  strings: [
    (value) => Array.isArray(value) && value.every((item) => typeof item === "string"),
    "an array of strings",
  ],
};

/** Typed fields of the nested options, validated so mistakes fail at generation time. */
const optionFields: Record<string, Record<string, FieldKind>> = {
  azureMonitor: { disableBeacon: "boolean" },
  session: {
    enabled: "boolean",
    persist: "boolean",
    inactivityTimeout: "number",
    maxDuration: "number",
  },
  userContext: { enabled: "boolean" },
  storage: { enabled: "boolean", namePrefix: "text" },
  cookieCfg: {
    enabled: "boolean",
    domain: "text",
    path: "text",
    ignoreCookies: "strings",
    blockedCookies: "strings",
    disableCookieDefer: "boolean",
  },
  pageView: {
    enabled: "boolean",
    autoTrackPageVisitTime: "boolean",
    redactedQueryParams: "strings",
    softNavigationSettleTimeoutMs: "number",
    useNavigationApiIfAvailable: "boolean",
  },
};

const loadFailure = "OpenTelemetry browser bundle failed to load: ";

const defaultSrc = `https://js.monitor.azure.com/next/otel/opentelemetry-browser.${OPENTELEMETRY_BROWSER_VERSION}.min.js`;

const inlineJson = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[<>\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const isObject = (value: unknown): value is object => {
  const prototype: unknown =
    typeof value === "object" && value ? Object.getPrototypeOf(value) : undefined;
  return prototype === Object.prototype || prototype === null;
};

const isPrimitive = (value: unknown): boolean =>
  typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);

/**
 * Rejects values `JSON.stringify` would drop or alter, such as functions, regular expressions,
 * array holes and cycles, and `__proto__` keys, which an inlined object literal would treat as
 * a prototype instead of a property.
 */
const isJson = (value: unknown, ancestors: readonly unknown[] = []): boolean => {
  if (value === null || isPrimitive(value)) return true;
  if (ancestors.includes(value)) return false;
  const path = [...ancestors, value];
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!isJson(value[index], path)) return false;
    }
    return true;
  }
  return (
    isObject(value) &&
    Object.entries(value).every(
      ([key, item]) => key !== "__proto__" && (item === undefined || isJson(item, path)),
    )
  );
};

const check = (valid: unknown, name: string, expected: string): void => {
  if (!valid) throw new TypeError(`SdkLoaderConfig.${name} must be ${expected}.`);
};

/** Checks an optional value against a field kind. */
const checkField = (value: unknown, name: string, kind: FieldKind): void => {
  const [valid, expected] = fieldKinds[kind];
  check(value === undefined || valid(value), name, `${expected} when provided`);
};

const isNonEmptyString = (value: unknown): boolean =>
  typeof value === "string" && value.trim() !== "";

/**
 * Creates an inline loader that downloads the browser bundle and starts Azure Monitor telemetry.
 *
 * @remarks
 * The generated script exposes initialization as `window.microsoftOpenTelemetry`, a promise that
 * resolves to the distribution lifecycle handle and rejects when the bundle fails to load or
 * initialize. The default CDN URL uses this package version's embedded integrity hash without
 * fetching a manifest. Other URLs, including major-version aliases, use only caller-supplied
 * `integrity` metadata.
 *
 * When the loaded bundle exposes `getInstrumentations`, as the package's browser bundles do, the
 * loader passes it `instrumentationOptions`, which by default enables `fetch` and `xhr` alongside
 * page views. The other options are inlined as JSON and passed to `useMicrosoftOpenTelemetry`
 * unchanged, except `resourceAttributes`, which the bundle's `resourceFromAttributes` turns into
 * the `resource` option.
 *
 * @throws TypeError when an option has the wrong type or is not JSON-serializable.
 *
 * @public
 */
export function getSdkLoaderScript(config: SdkLoaderConfig): string {
  const src = config?.src === undefined ? defaultSrc : config.src;
  const optional = "when provided";
  checkField(src, "src", "string");
  check(isNonEmptyString(config?.connectionString), "connectionString", "a non-empty string");
  const { samplingPercentage, azureMonitor, instrumentationOptions, resourceAttributes, storage } =
    config;
  checkField(config.integrity, "integrity", "string");
  checkField(config.redactQueryParams, "redactQueryParams", "strings");
  check(
    config.redactQueryParams === undefined || isJson(config.redactQueryParams),
    "redactQueryParams",
    "a JSON array of strings when provided",
  );
  check(
    config.crossOrigin === undefined || typeof config.crossOrigin === "string",
    "crossOrigin",
    `a string ${optional}`,
  );
  check(
    samplingPercentage === undefined ||
      (typeof samplingPercentage === "number" &&
        samplingPercentage >= 0 &&
        samplingPercentage <= 100),
    "samplingPercentage",
    `a number from 0 through 100 ${optional}`,
  );
  for (const name of [
    ...Object.keys(optionFields),
    "diagnostics",
    "instrumentationOptions",
    "resourceAttributes",
  ]) {
    const value = name === "storage" ? storage : config[name as keyof SdkLoaderConfig];
    check(
      value === undefined || (isObject(value) && isJson(value)),
      name,
      `a JSON object ${optional}`,
    );
  }
  const storageSnapshot =
    storage === undefined
      ? undefined
      : { enabled: storage.enabled, namePrefix: storage.namePrefix };
  for (const [name, fields] of Object.entries(optionFields)) {
    const value = (name === "storage" ? storageSnapshot : config[name as keyof SdkLoaderConfig]) as
      Record<string, unknown> | undefined;
    for (const [field, kind] of Object.entries(fields)) {
      checkField(value?.[field], `${name}.${field}`, kind);
    }
  }
  const { namePrefix, userCookiePostfix, sessionCookiePostfix } = config;
  resolveCookieNames(
    { namePrefix, userCookiePostfix, sessionCookiePostfix },
    storageSnapshot?.namePrefix,
  );
  check(
    !azureMonitor || !("sdkStats" in azureMonitor),
    "azureMonitor.sdkStats",
    "omitted (npm-only)",
  );
  const { diagnostics } = config;
  check(
    diagnostics === undefined ||
      Reflect.ownKeys(diagnostics).every((key) => key === "consoleLogLevel"),
    "diagnostics",
    "an object containing only consoleLogLevel",
  );
  const consoleLogLevel = diagnostics?.consoleLogLevel;
  check(
    consoleLogLevel === undefined || [0, 30, 50, 60, 70, 80, 9999].includes(consoleLogLevel),
    "diagnostics.consoleLogLevel",
    "a DiagLogLevel (0, 30, 50, 60, 70, 80 or 9999) when provided",
  );
  for (const [name, value] of Object.entries(instrumentationOptions ?? {})) {
    if (value === undefined) continue;
    const path = `instrumentationOptions.${name}`;
    check(instrumentationNames.includes(name), path, "a supported instrumentation");
    check(isObject(value), path, `a JSON object ${optional}`);
    checkField((value as { enabled?: boolean }).enabled, `${path}.enabled`, "boolean");
  }
  const {
    loadDelay,
    cdnFallback,
    reportLoadFailure,
    nonce,
    enableTrustedTypes,
    trustedTypesPolicyName,
  } = config;
  checkField(loadDelay, "loadDelay", "number");
  checkField(cdnFallback, "cdnFallback", "boolean");
  checkField(reportLoadFailure, "reportLoadFailure", "boolean");
  checkField(nonce, "nonce", "string");
  checkField(enableTrustedTypes, "enableTrustedTypes", "boolean");
  check(!enableTrustedTypes || !("ttp" in config) || config.ttp === undefined, "ttp", "omitted");
  check(
    trustedTypesPolicyName === undefined ||
      (typeof trustedTypesPolicyName === "string" &&
        trustedTypesPolicyName !== "default" &&
        /^[a-zA-Z0-9#=_/@.%-]+$/.test(trustedTypesPolicyName)),
    "trustedTypesPolicyName",
    "a valid non-default policy name",
  );
  let url: URL | undefined;
  try {
    url = new URL(src);
  } catch {
    // Not an absolute URL, so not a CDN host.
  }
  const host = url?.protocol === "https:" ? url.hostname.replace(/\.$/, "") : "";
  check(
    !enableTrustedTypes || (url?.protocol === "https:" && !url.username && !url.password),
    "src",
    "an absolute HTTPS URL without credentials when Trusted Types is enabled",
  );
  check(
    !cdnFallback || cdnHosts.includes(host),
    "src",
    "on an Azure Monitor CDN host for cdnFallback",
  );
  const report = reportLoadFailure ? getTrackUrl(config.connectionString) : undefined;
  check(
    Object.values(resourceAttributes ?? {}).every(isPrimitive),
    "resourceAttributes",
    "an object of strings, numbers and booleans",
  );

  // `cfg` is passed to `useMicrosoftOpenTelemetry` as is; undefined options are dropped.
  const serialized = inlineJson({
    // Fallback rewrites the authority of the canonical URL the browser would request.
    src: (cdnFallback || enableTrustedTypes) && url ? url.href : src,
    nt: nonce,
    pn: enableTrustedTypes ? (trustedTypesPolicyName ?? "aiPolicy") : undefined,
    crossOrigin: config.crossOrigin ?? "anonymous",
    integrity: config.integrity ?? (src === defaultSrc ? DEFAULT_CDN_INTEGRITY : undefined),
    cfg: {
      azureMonitor: { ...azureMonitor, connectionString: config.connectionString },
      samplingPercentage,
      diagnostics: diagnostics === undefined ? undefined : { consoleLogLevel },
      redactQueryParams: config.redactQueryParams,
      session: config.session,
      userContext: config.userContext,
      namePrefix,
      userCookiePostfix,
      sessionCookiePostfix,
      cookieCfg:
        config.cookieCfg === undefined
          ? undefined
          : {
              enabled: config.cookieCfg.enabled,
              domain: config.cookieCfg.domain,
              path: config.cookieCfg.path,
              ignoreCookies: config.cookieCfg.ignoreCookies,
              blockedCookies: config.cookieCfg.blockedCookies,
              disableCookieDefer: config.cookieCfg.disableCookieDefer,
            },
      storage: storageSnapshot,
      pageView: config.pageView,
    },
    instrumentationOptions,
    resourceAttributes,
    loadDelay,
    fallbackHosts: cdnFallback ? cdnHosts.filter((candidate) => candidate !== host) : undefined,
    loadFailureReport: report && {
      url: report.url,
      envelope: {
        name: "Microsoft.ApplicationInsights.Exception",
        iKey: report.iKey,
        tags: { "ai.internal.sdkVersion": `browser:snippet:mot${OPENTELEMETRY_BROWSER_VERSION}` },
        data: {
          baseType: "ExceptionData",
          baseData: {
            ver: 2,
            exceptions: [{ typeName: "SDKLoadFailed", message: loadFailure, hasFullStack: false }],
          },
        },
      },
    },
  });
  // Optional loader steps are emitted only when configured, keeping the default snippet small.
  const withBackupHost = (url: string) => `${url}.replace(/\\/\\/[^/]+/,"//"+h)`;
  const fallback = cdnFallback
    ? `var h=c.fallbackHosts.shift();if(h){try{l(${withBackupHost("u")})}catch(x){reject(x)}return}`
    : "";
  const reportFailure = report
    ? 'try{var r=c.loadFailureReport,e=r.envelope;e.time=new Date().toISOString();try{var p=new URL(u,d.baseURI);p.username=p.password=p.search=p.hash="";e.data.baseData.exceptions[0].message+=p.href}catch(x){}fetch(r.url,{method:"POST",keepalive:true,headers:{"Content-Type":"application/json"},body:JSON.stringify([e])}).catch(function(){})}catch(x){}'
    : "";
  const applyNonce = nonce ? "s.nonce=c.nt;" : "";
  const allowedBackups = cdnFallback
    ? `,...c.fallbackHosts.map(h=>${withBackupHost("c.src")})`
    : "";
  const policySetup = enableTrustedTypes
    ? `var policy,urls=[c.src${allowedBackups}];function fail(u,reason){${reportFailure}reject(reason)}`
    : "";
  const setSource = enableTrustedTypes
    ? 'try{policy??=w.trustedTypes?.createPolicy(c.pn,{createScriptURL(v){if(!urls.includes(v))throw new TypeError("Unexpected bundle URL");return v}});s.src=policy?policy.createScriptURL(u):u}catch(e){fail(u,e);return}'
    : "s.src=u;";
  const loadError = `new Error("${loadFailure}"+u)`;
  const rejectLoad = enableTrustedTypes
    ? `fail(u,${loadError})`
    : `${reportFailure}reject(${loadError})`;
  const start =
    loadDelay === undefined
      ? "l(c.src)"
      : "setTimeout(function(){try{l(c.src)}catch(e){reject(e)}},c.loadDelay)";
  // Use the settings the bundle actually receives (JSON omits non-enumerable properties).
  const early =
    instrumentationOptions !== undefined &&
    (JSON.parse(serialized) as SdkLoaderConfig).instrumentationOptions?.errors?.enabled === true;
  // Count observed URL changes, not history entries. A return to a URL is a new visit,
  // but a state-only history update is not. Only the same-page decision reaches the bundle.
  const buffer = early
    ? 'var q=[],emit,url,id=0;function warn(s){w.console.warn("OpenTelemetry "+s)}function page(){var u=w.location.href;if(url!==u){url=u;id++}return id}function text(v,k){try{var s=v[k];if(typeof s==="string")return s}catch{}}' +
      'function capture(e){if(q.length>=20)return;var v="reason" in e?e.reason:e.error??(e.message||null);' +
      'if(v!=null&&q.length<20){var a=[Date.now()],ctx;q.push([a,page()]);try{ctx=w[Symbol.for("opentelemetry.js.api.1")]?.context?.active()}catch{warn("startup context unavailable")}' +
      'a.push(text(v,"name"),typeof v==="string"?v:text(v,"message"),text(v,"stack"),ctx)}}' +
      'function listen(m,trackPage){for(var e of ["error","unhandledrejection"])w[m](e,capture);if(trackPage)w.navigation?.[m]("currententrychange",page)}'
    : "";
  const listen = early ? 'listen("addEventListener",true);' : "";
  const handoff = early ? ',send=>{listen("removeEventListener");emit=send}' : "";
  const finish = early
    ? '.then(h=>{if(q.length){if(!emit)warn("bundle does not support startup error replay");' +
      'else for(var [item,p] of q)try{emit(item,p===page())}catch{warn("startup error replay failed")}}return h})' +
      '.finally(()=>{listen("removeEventListener",true);q.length=0;emit=null})'
    : "";
  return `!(function(w,d,c){${buffer}w.microsoftOpenTelemetry=new Promise(function(resolve,reject){${policySetup}function l(u){var s=d.createElement("script");${applyNonce}${setSource}s.crossOrigin=c.crossOrigin;if(c.integrity)s.integrity=c.integrity;s.onload=function(){var sdk=w.Microsoft&&w.Microsoft.OpenTelemetry;if(!sdk||typeof sdk.useMicrosoftOpenTelemetry!=="function"){reject(new Error("OpenTelemetry browser bundle did not expose Microsoft.OpenTelemetry"));return}Promise.resolve().then(function(){return typeof sdk.getInstrumentations==="function"?sdk.getInstrumentations(c.instrumentationOptions${handoff}):[]}).then(function(i){var o=c.cfg;o.instrumentations=i;if(c.resourceAttributes)o.resource=sdk.resourceFromAttributes(c.resourceAttributes);return sdk.useMicrosoftOpenTelemetry(o)}).then(resolve,reject)};s.onerror=function(){${fallback}${rejectLoad}};d.head.appendChild(s)}${listen}${start}})${finish}})(window,document,${serialized});`;
}
