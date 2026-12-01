// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";
import type {
  MicrosoftOpenTelemetryBrowserCookieConfig,
  MicrosoftOpenTelemetryBrowserCookieManager,
} from "../types.js";

export type CookieReadResult = { success: true; value: string } | { success: false };

type CookieOperation = { value: string; formatted: string; remove: boolean; scope: string };
type CookieReplay = {
  scope: string;
  cleanup?: () => boolean;
  cancelledValue?: string;
  replacement?: CookieOperation;
};

/**
 * Creates an instance-owned cookie manager without accessing cookies during construction.
 * Settings (including inherited/non-enumerable members and lists) are snapshotted.
 * Unlike AI JS, values cannot contain attribute suffixes: raw semicolons and control
 * characters are rejected to prevent cookie-header injection. Encode such values first.
 * Disabled writes/deletes are deferred by default; this is not a consent buffer for telemetry.
 */
export function createCookieManager(
  config?: MicrosoftOpenTelemetryBrowserCookieConfig,
): MicrosoftOpenTelemetryBrowserCookieManager & {
  read(name: string, requireStable?: boolean): CookieReadResult;
  isAccessEnabled(): boolean;
  cancelPending(name: string, value: string): void;
  removeIfValue(name: string, value: string): boolean;
  canRead(name: string): boolean;
  setReplayFailureHandler(
    handler: ((name: string, removeSuperseded: () => boolean) => void) | undefined,
  ): void;
  shutdown(): void;
} {
  if (
    config !== undefined &&
    (config === null || typeof config !== "object" || Array.isArray(config))
  ) {
    throw new TypeError("cookieCfg must be a non-null, non-array object.");
  }
  const settings = {
    enabled: config?.enabled,
    domain: config?.domain,
    path: config?.path,
    ignoreCookies: config?.ignoreCookies,
    blockedCookies: config?.blockedCookies,
    disableCookieDefer: config?.disableCookieDefer,
    getCookie: config?.getCookie,
    setCookie: config?.setCookie,
    delCookie: config?.delCookie,
  };
  for (const key of ["enabled", "disableCookieDefer"] as const) {
    if (settings[key] !== undefined && typeof settings[key] !== "boolean") {
      throw new TypeError(`cookieCfg.${key} must be a boolean.`);
    }
  }
  for (const key of ["domain", "path"] as const) {
    const value = settings[key];
    if (value !== undefined && (typeof value !== "string" || !safeAttribute(value))) {
      throw new TypeError(`cookieCfg.${key} must be a safe cookie attribute string.`);
    }
  }
  for (const key of ["ignoreCookies", "blockedCookies"] as const) {
    const value = settings[key];
    if (
      value !== undefined &&
      (!Array.isArray(value) || Array.from(value).some((name) => typeof name !== "string"))
    ) {
      throw new TypeError(`cookieCfg.${key} must be an array of strings.`);
    }
  }
  for (const key of ["getCookie", "setCookie", "delCookie"] as const) {
    if (settings[key] !== undefined && typeof settings[key] !== "function") {
      throw new TypeError(`cookieCfg.${key} must be a function.`);
    }
  }

  const ignored = new Set(settings.ignoreCookies);
  const blocked = new Set(settings.blockedCookies);
  const pending = new Map<string, CookieOperation>();
  const pendingCleanup = new Map<string, CookieReplay>();
  let enabled = settings.enabled !== false;
  let everEnabled = enabled;
  let stopped = false;
  let replaying = false;
  const observations = new Map<string, boolean>();
  const inFlightReplays = new Map<string, CookieReplay>();
  let correctionDepth = 0;
  let replayRequested = false;
  let replayFailureHandler: ((name: string, removeSuperseded: () => boolean) => void) | undefined;

  function attempt<T>(operation: () => T, fallback: T): T {
    try {
      return operation();
    } catch {
      // Hooks and browser privacy restrictions must never interrupt telemetry. Do not log values.
      try {
        diag.warn("Cookie operation failed or cookies are unavailable.");
      } catch {
        // A consumer-provided diagnostic logger must not turn persistence into a failure.
      }
      return fallback;
    }
  }

  function write(name: string, formatted: string, remove: boolean): boolean {
    invalidateRead(name);
    return attempt(() => {
      const hook = remove ? settings.delCookie : settings.setCookie;
      if (hook) hook(name, formatted);
      else document.cookie = `${name}=${formatted}`;
      return true;
    }, false);
  }

  function invalidateRead(name: string): void {
    if (observations.has(name)) observations.set(name, false);
  }

  function attributes(domain: string | undefined, path: string): string {
    return `${domain ? `; domain=${domain}` : ""}; path=${path}`;
  }

  const defaultScope = attributes(settings.domain, settings.path || "/");

  function secureAttributes(): string {
    return globalThis.location?.protocol === "https:" ? "; secure; SameSite=None" : "";
  }

  function deletion(scope: string): string {
    return `; expires=Thu, 01 Jan 1970 00:00:01 GMT; max-age=0${secureAttributes()}${scope}`;
  }

  function canObserve(scope: string): boolean {
    const path = scope.slice(scope.indexOf("; path=") + 7).trim();
    const url = globalThis.location?.pathname;
    return (
      !!settings.getCookie ||
      !path.startsWith("/") ||
      !url ||
      url === path ||
      url.startsWith(path.endsWith("/") ? path : `${path}/`)
    );
  }

  function validName(name: string): boolean {
    return typeof name === "string" && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name);
  }

  function validScope(name: string, path?: string, domain?: string): boolean {
    return (
      validName(name) &&
      (path === undefined || (typeof path === "string" && safeAttribute(path))) &&
      (domain === undefined || (typeof domain === "string" && safeAttribute(domain))) &&
      (!name.startsWith("__Host-") ||
        (!(domain || settings.domain) && (path || settings.path || "/") === "/"))
    );
  }

  function supersedeCleanup(name: string, cleanup: CookieReplay | undefined, scope: string): void {
    if (sameScope(cleanup?.scope, scope) && pendingCleanup.get(name) === cleanup) {
      pendingCleanup.delete(name);
    }
  }

  function store(
    name: string,
    value: string,
    formatted: string,
    remove: boolean,
    scope: string,
  ): boolean {
    invalidateRead(name);
    if (!enabled && settings.disableCookieDefer) return false;
    const operation = { value, formatted, remove, scope };
    const pendingRemoval = pendingCleanup.get(name);
    const replay = inFlightReplays.get(name);
    // Delete before re-inserting so flush order reflects the latest operation per name.
    pending.delete(name);
    if (enabled) {
      const cleanup = replay?.cleanup;
      const replacement = replay?.replacement;
      const accepted = write(name, formatted, remove);
      if (accepted) supersedeCleanup(name, pendingRemoval, scope);
      if (
        accepted &&
        replay?.cancelledValue !== undefined &&
        replay.replacement === replacement &&
        sameScope(replay.scope, scope)
      ) {
        // If the outer hook later writes the cancelled value, replay the newest accepted operation.
        replay.replacement = operation;
      }
      if (accepted && !remove && replay && replay.cleanup === cleanup) {
        replay.cleanup = undefined;
      }
      return accepted;
    }
    if (!remove && replay) replay.cleanup = undefined;
    pending.set(name, operation);
    return true;
  }

  function read(name: string, requireStable?: boolean): CookieReadResult {
    if (stopped || !validName(name) || ignored.has(name)) return { success: true, value: "" };
    if (!enabled) return { success: true, value: pending.get(name)?.value ?? "" };
    if (requireStable && observations.has(name)) return { success: false };
    if (requireStable) observations.set(name, true);
    try {
      const value = attempt(() => {
        if (settings.getCookie) return settings.getCookie(name);
        for (const part of document.cookie.split(";")) {
          const cookie = part.trim();
          const separator = cookie.indexOf("=");
          if (cookie.slice(0, separator) === name) return cookie.slice(separator + 1);
        }
        return "";
      }, undefined);
      return (!requireStable || observations.get(name)) && typeof value === "string"
        ? { success: true, value }
        : { success: false };
    } finally {
      if (requireStable) observations.delete(name);
    }
  }

  function removeIfValue(name: string, value: string): boolean {
    try {
      return correctValue(name, value);
    } finally {
      // A nested opt-in must flush deferred writes after the outermost correction unwinds.
      if (enabled && replayRequested && !inFlightReplays.size && !replaying) setEnabled(true);
    }
  }

  function correctValue(name: string, value: string): boolean {
    // One correction and one follow-up per call; further re-entry is retained for a later retry.
    for (let pass = 0; pass < 2; pass++) {
      if (!enabled || stopped || inFlightReplays.has(name)) return false;
      const retained = pendingCleanup.get(name);
      const cleanup = retained?.cancelledValue === value ? retained : undefined;
      const scope = cleanup?.scope ?? defaultScope;
      // Only a tracked replay may be corrected without observing its value. Name-only reads
      // cannot see off-path browser cookies or distinguish scopes among visible duplicates.
      let matches = true;
      if (!cleanup || canObserve(scope)) {
        const current = read(name, true);
        if (!enabled || stopped || !current.success) return false;
        matches = current.value === value;
      }
      const operation = cleanup?.replacement ?? {
        value: "",
        formatted: deletion(scope),
        remove: true,
        scope,
      };
      const correction: CookieReplay = {
        scope,
        cancelledValue: operation.value,
      };
      let success = true;
      if (matches) {
        inFlightReplays.set(name, correction);
        correctionDepth++;
        try {
          success = write(name, operation.formatted, operation.remove);
          correction.cleanup?.();
        } finally {
          correctionDepth--;
          inFlightReplays.delete(name);
        }
      }
      if (correction.replacement) {
        value = operation.value;
        if (stopped || sameScope(pending.get(name)?.scope, scope)) return false;
        correction.cleanup = undefined;
        pendingCleanup.set(name, correction);
      } else {
        if (success && cleanup && pendingCleanup.get(name) === cleanup) {
          pendingCleanup.delete(name);
        }
        return success;
      }
    }
    return false;
  }

  function setEnabled(value: boolean): void {
    if (stopped || typeof value !== "boolean") return;
    if (enabled !== value) for (const name of observations.keys()) invalidateRead(name);
    if (!value) replayRequested = false;
    if (value && correctionDepth) replayRequested = true;
    enabled = value;
    everEnabled ||= value;
    if (enabled && !replaying && !inFlightReplays.size) {
      replayRequested = false;
      replaying = true;
      try {
        // Retry interrupted conditional cleanup before replaying newer deferred operations.
        for (const [name, cleanup] of Array.from(pendingCleanup)) {
          if (stopped || !enabled) break;
          if (pendingCleanup.get(name) === cleanup && cleanup.cancelledValue !== undefined) {
            removeIfValue(name, cleanup.cancelledValue);
          }
        }
        // Snapshot for a bounded pass; keep failures and unattempted operations for recovery.
        const attempted = new Set<CookieOperation>();
        for (let pass = 0; pass < 2; pass++) {
          for (const [name, operation] of Array.from(pending)) {
            if (stopped || !enabled) break;
            if (pending.get(name) !== operation || attempted.has(operation)) continue;
            attempted.add(operation);
            const replay: CookieReplay | undefined = operation.remove
              ? undefined
              : { scope: operation.scope };
            const cleanup = pendingCleanup.get(name);
            if (replay) inFlightReplays.set(name, replay);
            const success = write(name, operation.formatted, operation.remove);
            if (success) supersedeCleanup(name, cleanup, operation.scope);
            // A hook may finish writing after a nested purge. Honor that purge once more,
            // unless a newer same-name write superseded it while the hook was running.
            replay?.cleanup?.();
            inFlightReplays.delete(name);
            if (replay?.cancelledValue !== undefined) {
              replay.cleanup = undefined;
              if (!stopped) pendingCleanup.set(name, replay);
              removeIfValue(name, replay.cancelledValue);
            }
            // Hooks (including diagnostics) can re-enter, replace, purge, or stop the manager.
            if (pending.get(name) !== operation) continue;
            if (success) pending.delete(name);
            else if (!operation.remove && !stopped && enabled) {
              attempt(() => {
                replayFailureHandler?.(name, () => {
                  if (stopped || !enabled || pending.get(name) !== operation) return false;
                  return write(name, deletion(operation.scope), true);
                });
                return true;
              }, false);
            }
          }
          // Honor nested opt-in once more, without retrying an operation already attempted.
          if (!replayRequested || !enabled || stopped) break;
          replayRequested = false;
        }
      } finally {
        replaying = false;
        replayRequested = false;
      }
    }
  }

  return {
    read,
    // Policy only: unlike isEnabled(), this does not probe browser cookie availability.
    isAccessEnabled: () => enabled && !stopped,
    // Cancel only a matching deferred write, never a newer operation or a browser cookie.
    cancelPending(name, value) {
      const operation = pending.get(name);
      if (operation && !operation.remove && operation.value === value) {
        invalidateRead(name);
        pending.delete(name);
        const replay = inFlightReplays.get(name);
        if (replay) replay.cancelledValue = value;
      }
    },
    removeIfValue,
    // Internal policy query: availability is checked separately, without re-reading caller config.
    canRead: (name) => !ignored.has(name),
    // Internal coordination only: generic cookie failures do not authorize destructive cleanup.
    // Identity may opt in using an exact-scope delete that preserves the pending replacement.
    setReplayFailureHandler(handler) {
      if (!stopped) replayFailureHandler = handler;
    },
    isEnabled: () =>
      enabled &&
      !stopped &&
      attempt(
        () =>
          !!(settings.getCookie || settings.setCookie || settings.delCookie) ||
          typeof document.cookie === "string",
        false,
      ),
    setEnabled,
    get(name) {
      const result = read(name);
      return result.success ? result.value : "";
    },
    set(name, value, maxAgeSec, domain, path) {
      if (
        stopped ||
        !validScope(name, path, domain) ||
        typeof value !== "string" ||
        !safeAttribute(value) ||
        ignored.has(name) ||
        blocked.has(name) ||
        (maxAgeSec !== undefined && (typeof maxAgeSec !== "number" || !Number.isFinite(maxAgeSec)))
      ) {
        return false;
      }
      return attempt(() => {
        let formatted = value.trim();
        if (maxAgeSec !== undefined) {
          const expiry = new Date(Date.now() + maxAgeSec * 1000);
          if (!Number.isFinite(expiry.getTime())) return false;
          formatted += `; expires=${expiry.toUTCString()}; max-age=${Math.floor(maxAgeSec)}`;
        }
        const scope = attributes(domain || settings.domain, path || settings.path || "/");
        formatted += secureAttributes() + scope;
        // Browsers silently reject oversized cookies. Report failure before accepting/deferring
        // one so identity replacement can remove a previously persisted login.
        if (new TextEncoder().encode(`${name}=${formatted}`).byteLength > 4096) return false;
        return store(name, value.trim(), formatted, false, scope);
      }, false);
    },
    del(name, path) {
      if (stopped && !everEnabled) return false;
      if (!validScope(name, path)) return false;
      // Shutdown discards deferred operations, but explicit cleanup must remain available.
      const scope = path ? attributes(settings.domain, path) : defaultScope;
      const formatted = deletion(scope);
      if (stopped) return write(name, formatted, true);
      return store(name, "", formatted, true, scope);
    },
    purge(name, path) {
      // Cleanup bypasses enabled, ignored/blocked lists and shutdown, and cannot resurrect a write.
      invalidateRead(name);
      pending.delete(name);
      if (!validScope(name, path)) return false;
      const scope = path ? attributes(settings.domain, path) : defaultScope;
      if (sameScope(pendingCleanup.get(name)?.scope, scope)) pendingCleanup.delete(name);
      const formatted = deletion(scope);
      const replay = inFlightReplays.get(name);
      if (replay) {
        // Purge supersedes prior replacement writes; remove a cancelled replay at its own scope.
        const cancelledDeletion = deletion(replay.scope);
        replay.replacement = {
          value: "",
          formatted: cancelledDeletion,
          remove: true,
          scope: replay.scope,
        };
        replay.cleanup = () => write(name, formatted, true);
      }
      return write(name, formatted, true);
    },
    shutdown() {
      for (const name of observations.keys()) invalidateRead(name);
      stopped = true;
      enabled = false;
      pending.clear();
      pendingCleanup.clear();
      replayFailureHandler = undefined;
    },
  };
}

function sameScope(first: string | undefined, second: string): boolean {
  return first === second || (first !== undefined && normalize(first) === normalize(second));
}

function normalize(scope: string): string {
  return scope.replace(/^; domain=\.?[^;]*/, (domain) => domain.toLowerCase().replace("=.", "="));
}

function safeAttribute(value: string): boolean {
  // Intentionally reject cookie-header control characters, not just line breaks.
  // eslint-disable-next-line no-control-regex
  return !/[;\x00-\x1f\x7f]/.test(value);
}
