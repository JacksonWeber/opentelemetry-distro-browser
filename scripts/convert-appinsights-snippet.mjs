// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { getSdkLoaderScript } from "@microsoft/opentelemetry-browser/snippet";
import {
  hasValidIngestionEndpoint,
  isValidInstrumentationKey,
  parseConnectionStringFields,
} from "../src/exporter/connectionStringParser.ts";

function checkKeys(value, path, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path || "Snippet"} must be a JSON object.`);
  }
  const unsupported = Object.keys(value)
    .filter((key) => !allowed.includes(key))
    .map((key) => (path ? `${path}.${key}` : key));
  if (unsupported.length) {
    throw new TypeError(
      `Review unsupported settings before converting: ${unsupported.join(", ")}.`,
    );
  }
}

function invert(value, path) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new TypeError(`${path} must be a boolean.`);
  return !value;
}

function enabledUnlessDisabled(cfg, key) {
  const enabled = invert(cfg[key], `cfg.${key}`);
  return enabled === undefined ? undefined : { enabled };
}

function seconds(ms, path) {
  // A zero legacy timeout restores the default. A zero loader timeout disables expiry.
  if (ms === undefined || ms === 0) return undefined;
  if (!Number.isFinite(ms) || ms / 1000 <= 0) {
    throw new TypeError(`${path} must be a nonnegative number of milliseconds.`);
  }
  return ms / 1000;
}

function destination({ connectionString, instrumentationKey }) {
  if (typeof connectionString === "string") {
    const fields = parseConnectionStringFields(connectionString);
    if (fields?.instrumentationkey && isValidInstrumentationKey(fields.instrumentationkey)) {
      if (!hasValidIngestionEndpoint(fields)) {
        throw new TypeError(
          "Invalid ingestion endpoint in cfg.connectionString. Check IngestionEndpoint, EndpointSuffix and Location. Use HTTPS or loopback HTTP.",
        );
      }
      return connectionString;
    }
  } else if (
    connectionString === undefined &&
    typeof instrumentationKey === "string" &&
    isValidInstrumentationKey(instrumentationKey)
  ) {
    return `InstrumentationKey=${instrumentationKey}`;
  }
  throw new TypeError(
    "Provide cfg.connectionString with a valid InstrumentationKey UUID or cfg.instrumentationKey.",
  );
}

function convertCookies(cfg) {
  const { cookieCfg = {} } = cfg;
  checkKeys(cookieCfg, "cfg.cookieCfg", [
    "enabled",
    "domain",
    "path",
    "ignoreCookies",
    "blockedCookies",
    "disableCookieDefer",
  ]);
  const cookies = [
    cookieCfg.enabled,
    invert(cfg.disableCookiesUsage, "cfg.disableCookiesUsage"),
    invert(cfg.isCookieUseDisabled, "cfg.isCookieUseDisabled"),
  ];
  if (cookies.includes(true) && cookies.includes(false)) {
    throw new TypeError("Resolve conflicting cookie enablement settings before converting.");
  }
  const enabled = cookies.find((value) => value !== undefined);
  const { domain = cfg.cookieDomain, path = cfg.cookiePath } = cookieCfg;
  if (!cfg.cookieCfg && enabled === undefined && domain === undefined && path === undefined)
    return undefined;
  return { ...cookieCfg, enabled, domain, path };
}

function validateIntegrity(integrity) {
  const hashes = integrity.split(/[\t\n\f\r ]+/).filter(Boolean);
  const sriHash =
    /^(?:sha256-[A-Za-z0-9+/]{43}=?|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}(?:==)?)$/;
  if (!hashes.length || !hashes.every((hash) => sriHash.test(hash))) {
    throw new TypeError(
      "--integrity must contain valid sha256, sha384, or sha512 SRI hashes for --src.",
    );
  }
}

function convert(snippet, { src, integrity }) {
  checkKeys(snippet, "", [
    "cfg",
    "src",
    "name",
    "crossOrigin",
    "ld",
    "cr",
    "dle",
    "sri",
    "nt",
    "pl",
    "pn",
    "useXhr",
  ]);
  const { cfg, ld = 0, cr = src === undefined, dle = false, sri = false, useXhr = false } = snippet;
  checkKeys(cfg, "cfg", [
    "connectionString",
    "instrumentationKey",
    "samplingPercentage",
    "onunloadDisableBeacon",
    "disableFetchTracking",
    "disableAjaxTracking",
    "disableExceptionTracking",
    "enableUnhandledPromiseRejectionTracking",
    "autoTrackPageVisitTime",
    "sessionRenewalMs",
    "sessionExpirationMs",
    "isStorageUseDisabled",
    "cookieCfg",
    "cookieDomain",
    "cookiePath",
    "disableCookiesUsage",
    "isCookieUseDisabled",
    "namePrefix",
    "userCookiePostfix",
    "sessionCookiePostfix",
  ]);
  if (!Number.isFinite(ld)) throw new TypeError("ld must be a finite number.");
  if (useXhr !== false)
    throw new TypeError("useXhr must be false or omitted. The loader uses fetch.");
  if (typeof sri !== "boolean") throw new TypeError("sri must be a boolean.");
  if (integrity !== undefined && src === undefined) {
    throw new TypeError("--integrity requires --src. The default CDN URL uses its built-in hash.");
  }
  if (integrity !== undefined) validateIntegrity(integrity);
  else if (sri && src !== undefined) throw new TypeError("Pass --integrity with --src for sri.");

  const exceptions = invert(cfg.disableExceptionTracking, "cfg.disableExceptionTracking");
  const { enableUnhandledPromiseRejectionTracking: rejections } = cfg;
  if (rejections !== undefined && typeof rejections !== "boolean") {
    throw new TypeError("cfg.enableUnhandledPromiseRejectionTracking must be a boolean.");
  }
  if (exceptions === false && rejections) {
    throw new TypeError("The loader cannot collect only promise rejections.");
  }
  const inactivityTimeout = seconds(cfg.sessionRenewalMs, "cfg.sessionRenewalMs");
  const maxDuration = seconds(cfg.sessionExpirationMs, "cfg.sessionExpirationMs");
  return {
    // The old src and global name refer to a different SDK, not the distribution.
    src,
    integrity,
    connectionString: destination(cfg),
    crossOrigin: snippet.crossOrigin,
    loadDelay: ld < 0 ? undefined : ld,
    cdnFallback: cr,
    reportLoadFailure: invert(dle, "dle"),
    nonce: snippet.nt,
    enableTrustedTypes: snippet.pl,
    trustedTypesPolicyName: snippet.pn,
    // The legacy sender defaults zero to 100%. The browser SDK samples nothing at zero.
    samplingPercentage: cfg.samplingPercentage === 0 ? 100 : cfg.samplingPercentage,
    azureMonitor:
      cfg.onunloadDisableBeacon === undefined
        ? undefined
        : { disableBeacon: cfg.onunloadDisableBeacon },
    session: inactivityTimeout || maxDuration ? { inactivityTimeout, maxDuration } : undefined,
    storage: enabledUnlessDisabled(cfg, "isStorageUseDisabled"),
    namePrefix: cfg.namePrefix,
    userCookiePostfix: cfg.userCookiePostfix,
    sessionCookiePostfix: cfg.sessionCookiePostfix,
    cookieCfg: convertCookies(cfg),
    pageView:
      cfg.autoTrackPageVisitTime === undefined
        ? undefined
        : { autoTrackPageVisitTime: cfg.autoTrackPageVisitTime },
    instrumentationOptions: {
      fetch: enabledUnlessDisabled(cfg, "disableFetchTracking"),
      xhr: enabledUnlessDisabled(cfg, "disableAjaxTracking"),
      // The distribution collects errors and rejections together. Never opt into extra collection.
      errors: { enabled: rejections === true },
    },
  };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "boolean" },
      src: { type: "string" },
      integrity: { type: "string" },
    },
  });
  if (positionals.length !== 1) {
    throw new Error(
      "Usage: node convert-appinsights-snippet.mjs settings.json [--config] [--src URL [--integrity HASH]]",
    );
  }
  const input = JSON.parse(await readFile(positionals[0], "utf8"));
  const config = convert(input, values);
  const script = getSdkLoaderScript(config);
  if (config.nonce !== undefined && !/^[a-zA-Z0-9+/_-]+={0,2}$/.test(config.nonce)) {
    throw new TypeError("nt must be a base64 nonce.");
  }
  if (!input.cfg.disableExceptionTracking && !input.cfg.enableUnhandledPromiseRejectionTracking) {
    console.error(
      "Exception collection left off. The loader cannot capture errors without also capturing unhandled rejections.",
    );
  }
  const nonce = config.nonce ? ` nonce="${config.nonce}"` : "";
  console.log(
    values.config ? JSON.stringify(config, null, 2) : `<script${nonce}>\n${script}\n</script>`,
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
