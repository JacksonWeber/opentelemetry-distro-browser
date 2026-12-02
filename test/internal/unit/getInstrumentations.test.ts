// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, expectTypeOf, it } from "vitest";
import {
  createClickAnalyticsInstrumentation,
  getInstrumentations,
  type ClickAnalyticsInstrumentation,
  type WebVitalsInstrumentationOptions,
} from "../../../src/instrumentation/browserInstrumentation/index.js";
import { adaptNativeInstrumentation } from "../../../src/instrumentation/browserInstrumentation/nativeInstrumentation.js";
import type {
  BrowserInstrumentation,
  BrowserNativeInstrumentation,
  InstrumentationOptions,
} from "../../../src/types.js";

/** Every key of {@link InstrumentationOptions}, paired with the name upstream reports. */
const ALL: ReadonlyArray<[keyof InstrumentationOptions, string]> = [
  ["errors", "@opentelemetry/browser-instrumentation/errors"],
  ["fetch", "@opentelemetry/browser-instrumentation/fetch"],
  ["xhr", "@opentelemetry/browser-instrumentation/xhr"],
  ["navigation", "@opentelemetry/browser-instrumentation/navigation"],
  ["navigationTiming", "@opentelemetry/browser-instrumentation/navigation-timing"],
  ["resourceTiming", "@opentelemetry/browser-instrumentation/resource-timing"],
  ["userAction", "@opentelemetry/browser-instrumentation/user-action"],
  ["webVitals", "@opentelemetry/browser-instrumentation/web-vitals"],
  ["console", "@opentelemetry/browser-instrumentation/console"],
  ["clickAnalytics", "@microsoft/opentelemetry-browser/click-analytics"],
];

const NATIVE_NAMES = ALL.filter(([key]) => key !== "clickAnalytics").map(([, name]) => name);

type NativeFixture = {
  instrumentationName: string;
  instrumentationVersion: "0.12.1";
  _state: "new" | "enabled" | "disabled" | "failed";
  _config: Record<string, unknown>;
  enabledWith?: object;
  failOnEnable?: boolean;
  enable(deps: object): void;
  disable(): void;
  isEnabled(): boolean;
};

function nativeFixture(
  instrumentationName: string,
  config: Record<string, unknown> = {},
): NativeFixture {
  return {
    instrumentationName,
    instrumentationVersion: "0.12.1",
    _state: "new",
    _config: { ...config },
    enable(deps) {
      this.enabledWith = deps;
      this._state = this.failOnEnable ? "failed" : "enabled";
    },
    disable() {
      this._state = "disabled";
    },
    isEnabled() {
      return this._state === "enabled";
    },
  };
}

function adaptFixture(fixture: NativeFixture): BrowserInstrumentation {
  return adaptNativeInstrumentation(fixture as unknown as BrowserNativeInstrumentation);
}

/** The instrumentations that collect unless they are turned off. */
const DEFAULT_ON = ALL.filter(([key]) => key === "fetch" || key === "xhr");

/** The instrumentations that collect nothing until they are turned on. */
const DEFAULT_OFF = ALL.filter(([key]) => key !== "fetch" && key !== "xhr");

/** Silences the default-on instrumentations, so a test can assert on an empty result. */
const OFF = { fetch: { enabled: false }, xhr: { enabled: false } } as const;

function names(instrumentations: readonly BrowserInstrumentation[]): string[] {
  return instrumentations.map(
    (instrumentation) =>
      (instrumentation as unknown as { instrumentationName: string }).instrumentationName,
  );
}

function configOf<T>(instrumentations: readonly BrowserInstrumentation[], name: string): T {
  const match = instrumentations.find(
    (instrumentation) =>
      (instrumentation as unknown as { instrumentationName: string }).instrumentationName === name,
  );
  if (match === undefined) {
    throw new Error(`${name} was not constructed`);
  }
  return match.getConfig() as T;
}

/** Builds options that enable exactly one instrumentation. */
function only(
  key: keyof InstrumentationOptions,
  settings: Record<string, unknown> = {},
): InstrumentationOptions {
  return { ...OFF, [key]: { enabled: true, ...settings } } as InstrumentationOptions;
}

describe("createClickAnalyticsInstrumentation", () => {
  it("returns a deferred instance with typed manual capture APIs by default", async () => {
    const pending = createClickAnalyticsInstrumentation();
    expectTypeOf(pending).toEqualTypeOf<Promise<ClickAnalyticsInstrumentation>>();
    const instrumentation = await pending;

    expectTypeOf(instrumentation).toExtend<BrowserInstrumentation>();
    expect(instrumentation.getConfig().enabled).toBe(false);
    expect(instrumentation.capturePageAction).toBeTypeOf("function");
    expect(instrumentation.trackPageAction).toBeTypeOf("function");
  });

  it.each([undefined, false, true])(
    "returns fresh deferred instances and configurations without mutating enabled=%s options",
    async (enabled) => {
      const settings = Object.freeze({
        enabled,
        autoCapture: false,
        dataTags: { customDataPrefix: "data-factory-" },
        pageTags: { owner: "factory" },
        callback: { pageName: () => "factory page" },
      });
      const first = await createClickAnalyticsInstrumentation(settings);
      const second = await createClickAnalyticsInstrumentation(settings);

      expect(first).not.toBe(second);
      expect(first.getConfig()).not.toBe(settings);
      expect(first.getConfig()).not.toBe(second.getConfig());
      expect(first.getConfig()).toEqual({ ...settings, enabled: false });
      expect(second.getConfig()).toEqual({ ...settings, enabled: false });
      expect(settings.enabled).toBe(enabled);
      first.setConfig({ enabled: false, pageTags: { owner: "changed" } });
      expect(second.getConfig()).toEqual({ ...settings, enabled: false });
    },
  );
});

describe("adaptNativeInstrumentation", () => {
  it("adapts all nine pinned upstream names without replacing their identity", () => {
    expect(NATIVE_NAMES).toHaveLength(9);
    for (const name of NATIVE_NAMES) {
      const fixture = nativeFixture(name);
      const instrumentation = adaptFixture(fixture);

      expect(instrumentation).toBe(fixture);
      expect(
        (instrumentation as unknown as { instrumentationName: string }).instrumentationName,
      ).toBe(name);
      expect(instrumentation.getConfig).toBeTypeOf("function");
      expect(instrumentation.setTracerProvider).toBeTypeOf("function");
      expect(instrumentation.setLoggerProvider).toBeTypeOf("function");
      expect(
        (instrumentation as BrowserInstrumentation & { setConfig?: unknown }).setConfig,
      ).toBeTypeOf("function");
    }
  });

  it("returns disabled configuration snapshots without mutating native configuration", () => {
    const fixture = nativeFixture(NATIVE_NAMES[0]!, { enabled: true, marker: "native" });
    const instrumentation = adaptFixture(fixture);
    const first = instrumentation.getConfig() as Record<string, unknown>;
    const second = instrumentation.getConfig() as Record<string, unknown>;

    expect(first).toEqual({ enabled: false, marker: "native" });
    expect(first).not.toBe(second);
    expect(fixture._config).toEqual({ enabled: true, marker: "native" });
    first.marker = "changed snapshot";
    expect(instrumentation.getConfig()).toEqual({ enabled: false, marker: "native" });
  });

  it("accepts providers and configuration only before the first enable", () => {
    const fixture = nativeFixture(NATIVE_NAMES[0]!, { marker: "initial" });
    const instrumentation = adaptFixture(fixture) as BrowserInstrumentation & {
      setConfig(config: Record<string, unknown>): void;
    };
    const tracerProvider = {} as Parameters<BrowserInstrumentation["setTracerProvider"]>[0];
    const loggerProvider = {} as Parameters<
      NonNullable<BrowserInstrumentation["setLoggerProvider"]>
    >[0];
    const replacementTracerProvider = {} as typeof tracerProvider;
    const replacementLoggerProvider = {} as typeof loggerProvider;
    const next = Object.freeze({ enabled: true, marker: "configured" });

    instrumentation.setConfig(next);
    instrumentation.setTracerProvider(tracerProvider);
    instrumentation.setLoggerProvider?.(loggerProvider);
    expect(next).toEqual({ enabled: true, marker: "configured" });
    expect(instrumentation.getConfig()).toEqual({ enabled: false, marker: "configured" });

    instrumentation.enable();
    expect(fixture.enabledWith).toEqual({ tracerProvider, loggerProvider });
    instrumentation.disable();
    expect(() => instrumentation.setTracerProvider(replacementTracerProvider)).toThrow(
      "already initialized",
    );
    expect(() => instrumentation.setLoggerProvider?.(replacementLoggerProvider)).toThrow(
      "already initialized",
    );
    expect(() => instrumentation.setConfig({ marker: "rebound" })).toThrow("already initialized");
  });

  it("preserves a native failed state and locks the instance after failed enable", () => {
    const fixture = nativeFixture(NATIVE_NAMES[0]!);
    fixture.failOnEnable = true;
    const instrumentation = adaptFixture(fixture);
    const tracerProvider = {} as Parameters<BrowserInstrumentation["setTracerProvider"]>[0];

    expect(() => instrumentation.enable()).toThrow("failed to initialize");
    expect(fixture._state).toBe("failed");
    expect(() => instrumentation.setTracerProvider(tracerProvider)).toThrow("already initialized");
  });
});

describe("getInstrumentations", () => {
  it("accepts navigation timing selection separately from its empty native configuration", async () => {
    expectTypeOf<InstrumentationOptions["navigationTiming"]>().toEqualTypeOf<
      { enabled?: boolean } | undefined
    >();
    const selection = Object.freeze({ enabled: true });
    const [instrumentation] = await getInstrumentations({ ...OFF, navigationTiming: selection });

    expect(names([instrumentation])).toEqual([
      "@opentelemetry/browser-instrumentation/navigation-timing",
    ]);
    expect(Reflect.get(instrumentation, "_config")).toEqual({});
    expect(instrumentation.getConfig()).toEqual({ enabled: false });
    expect((instrumentation as unknown as { isEnabled(): boolean }).isEnabled()).toBe(false);
    expect(selection).toEqual({ enabled: true });
    expect(await getInstrumentations({ ...OFF, navigationTiming: { enabled: false } })).toEqual([]);
    expect(await getInstrumentations({ ...OFF, navigationTiming: {} })).toEqual([]);
  });

  describe("enabling", () => {
    it("captures outgoing requests when called with no options at all", async () => {
      // Matches the Application Insights JavaScript SDK, where `disableAjaxTracking` and
      // `disableFetchTracking` both default to false.
      expect(names(await getInstrumentations()).sort()).toEqual([
        "@opentelemetry/browser-instrumentation/fetch",
        "@opentelemetry/browser-instrumentation/xhr",
      ]);
    });

    it("captures outgoing requests when instrumentationOptions is empty", async () => {
      expect(names(await getInstrumentations({})).sort()).toEqual([
        "@opentelemetry/browser-instrumentation/fetch",
        "@opentelemetry/browser-instrumentation/xhr",
      ]);
    });

    it.each(DEFAULT_ON)("constructs %s without being asked", async (key, expected) => {
      expect(names(await getInstrumentations())).toContain(expected);
      expect(names(await getInstrumentations({ [key]: {} }))).toContain(expected);
    });

    it.each(DEFAULT_ON)("does not construct %s once it is disabled", async (key, expected) => {
      const options = { [key]: { enabled: false } } as InstrumentationOptions;

      expect(names(await getInstrumentations(options))).not.toContain(expected);
    });

    it("returns nothing when the defaults are turned off and nothing else is enabled", async () => {
      expect(
        await getInstrumentations({ fetch: { enabled: false }, xhr: { enabled: false } }),
      ).toEqual([]);
    });

    it.each(DEFAULT_OFF)("does not construct %s unless it is enabled", async (key, expected) => {
      expect(names(await getInstrumentations())).not.toContain(expected);
      expect(names(await getInstrumentations({ [key]: {} }))).not.toContain(expected);
    });

    it.each(DEFAULT_OFF)("constructs %s once it is enabled", async (key, expected) => {
      expect(names(await getInstrumentations(only(key)))).toEqual([expected]);
    });

    it.each(DEFAULT_OFF)("does not construct %s when it is disabled explicitly", async (key) => {
      const options = { ...OFF, [key]: { enabled: false } } as InstrumentationOptions;

      expect(await getInstrumentations(options)).toEqual([]);
    });

    it.each(ALL)("treats a non-true enabled on %s as disabled", async (key, expected) => {
      // Guards the `=== true` check against a truthy-but-not-true value arriving from
      // configuration that was parsed rather than written in TypeScript.
      const options = { ...OFF, [key]: { enabled: "yes" } } as unknown as InstrumentationOptions;

      expect(names(await getInstrumentations(options))).not.toContain(expected);
    });

    it("constructs every instrumentation when all are enabled", async () => {
      const instrumentationOptions = Object.fromEntries(
        ALL.map(([key]) => [key, { enabled: true }]),
      ) as InstrumentationOptions;

      expect(names(await getInstrumentations(instrumentationOptions)).sort()).toEqual(
        ALL.map(([, name]) => name).sort(),
      );
    });

    it("returns every instrumentation inert, for registration to enable", async () => {
      const instrumentationOptions = Object.fromEntries(
        ALL.map(([key]) => [key, { enabled: true }]),
      ) as InstrumentationOptions;

      for (const instrumentation of await getInstrumentations(instrumentationOptions)) {
        expect(instrumentation.getConfig().enabled).toBe(false);
      }
    });

    it("returns a fresh array and fresh instances on each call", async () => {
      const first = await getInstrumentations();
      const second = await getInstrumentations();

      expect(first).not.toBe(second);
      expect(first[0]).not.toBe(second[0]);
    });
  });
  describe("resource timing volume bounds", () => {
    it("bounds initiator types and queue size by default", async () => {
      const config = configOf<{ initiatorTypes?: string[]; maxQueueSize?: number }>(
        await getInstrumentations(only("resourceTiming")),
        "@opentelemetry/browser-instrumentation/resource-timing",
      );

      expect(config.initiatorTypes).toEqual(["script", "link", "css"]);
      expect(config.maxQueueSize).toBe(256);
    });

    it("lets the caller replace the bounds", async () => {
      const config = configOf<{
        initiatorTypes?: string[];
        maxQueueSize?: number;
        batchSize?: number;
      }>(
        await getInstrumentations(
          only("resourceTiming", { initiatorTypes: ["img"], maxQueueSize: 10, batchSize: 5 }),
        ),
        "@opentelemetry/browser-instrumentation/resource-timing",
      );

      expect(config.initiatorTypes).toEqual(["img"]);
      expect(config.maxQueueSize).toBe(10);
      expect(config.batchSize).toBe(5);
    });

    it("lets the caller widen capture to every initiator type", async () => {
      const config = configOf<{ initiatorTypes?: string[] }>(
        await getInstrumentations(only("resourceTiming", { initiatorTypes: [] })),
        "@opentelemetry/browser-instrumentation/resource-timing",
      );

      expect(config.initiatorTypes).toEqual([]);
    });

    it("does not share the default array between calls", async () => {
      const first = configOf<{ initiatorTypes?: string[] }>(
        await getInstrumentations(only("resourceTiming")),
        "@opentelemetry/browser-instrumentation/resource-timing",
      );
      first.initiatorTypes?.push("img");

      const second = configOf<{ initiatorTypes?: string[] }>(
        await getInstrumentations(only("resourceTiming")),
        "@opentelemetry/browser-instrumentation/resource-timing",
      );

      expect(second.initiatorTypes).toEqual(["script", "link", "css"]);
    });
  });

  describe("upstream settings pass through", () => {
    it("forwards click analytics settings without enabling capture or mutating options", async () => {
      const behaviorValidator = (value: string | number): string | number => value;
      const contentName = (): string => "custom content";
      const settings = {
        enabled: true,
        autoCapture: false,
        behaviorValidator,
        callback: { contentName },
        dataTags: { customDataPrefix: "data-test-", parentDataTag: "boundary" },
        pageTags: { source: "factory" },
      } as const;
      const options: InstrumentationOptions = { ...OFF, clickAnalytics: settings };
      const instrumentations = await getInstrumentations(options);

      expect(names(instrumentations)).toEqual(["@microsoft/opentelemetry-browser/click-analytics"]);
      expect(
        configOf<typeof settings>(
          instrumentations,
          "@microsoft/opentelemetry-browser/click-analytics",
        ),
      ).toEqual({ ...settings, enabled: false });
      expect(options.clickAnalytics).toBe(settings);
      expect(settings.enabled).toBe(true);
    });

    it("forwards fetch settings", async () => {
      const requestHook = (): void => {};
      const sanitizeUrl = (url: string): string => url;
      const corsUrls = [/^https:\/\/api\.example\.test/];
      const config = configOf<{
        propagateTraceHeaderCorsUrls?: (string | RegExp)[];
        measureRequestSize?: boolean;
        requestHook?: unknown;
        sanitizeUrl?: unknown;
      }>(
        await getInstrumentations(
          only("fetch", {
            propagateTraceHeaderCorsUrls: corsUrls,
            measureRequestSize: true,
            requestHook,
            sanitizeUrl,
          }),
        ),
        "@opentelemetry/browser-instrumentation/fetch",
      );

      expect(config.propagateTraceHeaderCorsUrls).toEqual(corsUrls);
      expect(config.measureRequestSize).toBe(true);
      expect(config.requestHook).toBe(requestHook);
      expect(config.sanitizeUrl).toBe(sanitizeUrl);
    });

    it("forwards xhr settings", async () => {
      const applyCustomAttributesOnSpan = (): void => {};
      const config = configOf<{
        propagateTraceHeaderCorsUrls?: (string | RegExp)[];
        applyCustomAttributesOnSpan?: unknown;
      }>(
        await getInstrumentations(
          only("xhr", {
            propagateTraceHeaderCorsUrls: ["https://api.example.test"],
            applyCustomAttributesOnSpan,
          }),
        ),
        "@opentelemetry/browser-instrumentation/xhr",
      );

      expect(config.propagateTraceHeaderCorsUrls).toEqual(["https://api.example.test"]);
      expect(config.applyCustomAttributesOnSpan).toBe(applyCustomAttributesOnSpan);
    });

    it("forwards console settings", async () => {
      const messageSerializer = (): string => "";
      const config = configOf<{ logMethods?: string[]; messageSerializer?: unknown }>(
        await getInstrumentations(only("console", { logMethods: ["error"], messageSerializer })),
        "@opentelemetry/browser-instrumentation/console",
      );

      expect(config.logMethods).toEqual(["error"]);
      expect(config.messageSerializer).toBe(messageSerializer);
    });

    it("forwards navigation, user action, web vitals and errors settings", async () => {
      const applyCustomLogRecordData = (): void => {};
      const applyCustomAttributes = (): Record<string, never> => ({});
      const webVitals: WebVitalsInstrumentationOptions = {
        enabled: true,
        includeRawAttribution: true,
        reportAllChanges: true,
        reportSoftNavs: true,
        applyCustomLogRecordData,
        sanitizeUrl: (url) => url.split("?")[0]!,
      };
      const instrumentations = await getInstrumentations({
        navigation: { enabled: true, useNavigationApiIfAvailable: true },
        userAction: { enabled: true, autoCapturedActions: ["click"], applyCustomLogRecordData },
        webVitals,
        errors: { enabled: true, applyCustomAttributes },
      });

      expect(
        configOf<{ useNavigationApiIfAvailable?: boolean }>(
          instrumentations,
          "@opentelemetry/browser-instrumentation/navigation",
        ).useNavigationApiIfAvailable,
      ).toBe(true);
      expect(
        configOf<{ autoCapturedActions?: string[]; applyCustomLogRecordData?: unknown }>(
          instrumentations,
          "@opentelemetry/browser-instrumentation/user-action",
        ),
      ).toMatchObject({ autoCapturedActions: ["click"], applyCustomLogRecordData });
      expect(
        configOf<WebVitalsInstrumentationOptions>(
          instrumentations,
          "@opentelemetry/browser-instrumentation/web-vitals",
        ),
      ).toMatchObject({ ...webVitals, enabled: false });
      expect(
        configOf<{ applyCustomAttributes?: unknown }>(
          instrumentations,
          "@opentelemetry/browser-instrumentation/errors",
        ).applyCustomAttributes,
      ).toBe(applyCustomAttributes);
    });

    it("does not let a caller pre-enable an instrumentation it asked for", async () => {
      // `enabled` is applied after the spread, so a constructed instrumentation is always inert and
      // is enabled only once registration has bound its providers.
      const instrumentations = await getInstrumentations(only("fetch"));

      expect(instrumentations[0]?.getConfig().enabled).toBe(false);
    });

    it("does not mutate the caller's options", async () => {
      const instrumentationOptions: InstrumentationOptions = {
        resourceTiming: { enabled: true },
        fetch: { enabled: true },
      };
      const snapshot = structuredClone(instrumentationOptions);
      await getInstrumentations(instrumentationOptions);

      expect(instrumentationOptions).toEqual(snapshot);
    });
  });
});
