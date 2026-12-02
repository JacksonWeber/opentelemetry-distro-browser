// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Attributes, LogRecord, Span } from "@opentelemetry/api";

/** Network failure details passed to the fetch span hook when no response is available. @public */
export interface FetchInstrumentationError {
  status?: number;
  message: string;
  /** Exception name, when available. */
  name?: string;
}

/** Options for the fetch preset. @public */
export interface FetchInstrumentationOptions {
  /** Selects fetch instrumentation. Defaults to true. */
  enabled?: boolean;
  /** Cross-origin URLs that may receive trace headers. */
  propagateTraceHeaderCorsUrls?: (string | RegExp)[];
  /** URLs to exclude from tracing. Strings match exactly; regular expressions may match partly. */
  ignoreUrls?: (string | RegExp)[];
  /** Adds attributes after a response or network failure. */
  applyCustomAttributesOnSpan?: (
    span: Span,
    request: Request | RequestInit,
    result: Response | FetchInstrumentationError,
  ) => void;
  /** Adds attributes or headers before the request is sent. */
  requestHook?: (span: Span, request: Request | RequestInit) => void;
  /** Measures outgoing request size. */
  measureRequestSize?: boolean;
  /** Sanitizes the URL before it is recorded. */
  sanitizeUrl?: (url: string) => string;
}

/** Options for the XMLHttpRequest preset. @public */
export interface XhrInstrumentationOptions {
  /** Selects XHR instrumentation. Defaults to true. */
  enabled?: boolean;
  /** Cross-origin URLs that may receive trace headers. */
  propagateTraceHeaderCorsUrls?: (string | RegExp)[];
  /** URLs to exclude from tracing. Strings match exactly; regular expressions may match partly. */
  ignoreUrls?: (string | RegExp)[];
  /** Adds attributes to the completed request span. */
  applyCustomAttributesOnSpan?: (span: Span, xhr: XMLHttpRequest) => void;
  /** Adds attributes or headers before the request is sent. */
  requestHook?: (span: Span, xhr: XMLHttpRequest) => void;
  /** Measures outgoing request size. */
  measureRequestSize?: boolean;
  /** Sanitizes the URL before it is recorded. */
  sanitizeUrl?: (url: string) => string;
}

/** Options for the console preset. @public */
export interface ConsoleInstrumentationOptions {
  /** Selects console instrumentation. Defaults to false. */
  enabled?: boolean;
  /** Methods to capture. Defaults to all five supported methods. */
  logMethods?: ("log" | "warn" | "error" | "info" | "debug")[];
  /** Formats the captured call's arguments as the log message. */
  messageSerializer?: (args: unknown[]) => string;
}

/** Options for the browser errors preset. @public */
export interface ErrorsInstrumentationOptions {
  /** Selects error instrumentation. Defaults to false. */
  enabled?: boolean;
  /** Adds or overrides attributes on captured errors and unhandled rejections. */
  applyCustomAttributes?: (error: Error | string) => Attributes;
}

/** Options for the navigation preset. @public */
export interface NavigationInstrumentationOptions {
  /** Selects navigation instrumentation. Defaults to false. */
  enabled?: boolean;
  /**
   * Modifies the navigation log record before emission.
   * @deprecated Use a custom `LogRecordProcessor` instead.
   */
  applyCustomLogRecordData?: (logRecord: LogRecord) => void;
  /** Uses Navigation API events when available. Defaults to false. */
  useNavigationApiIfAvailable?: boolean;
  /** Sanitizes the URL before it is recorded. */
  sanitizeUrl?: (url: string) => string;
}

/** Options for the navigation timing preset. @public */
export interface NavigationTimingInstrumentationOptions {
  /** Selects navigation timing instrumentation. Defaults to false. */
  enabled?: boolean;
}

/** Options for the resource timing preset. @public */
export interface ResourceTimingInstrumentationOptions {
  /** Selects resource timing instrumentation. Defaults to false. */
  enabled?: boolean;
  /** Entries processed per batch. Defaults to 50. */
  batchSize?: number;
  /** Milliseconds to wait for an idle callback before processing. Defaults to 1000. */
  forceProcessingAfter?: number;
  /** Milliseconds spent processing per idle callback. Defaults to 50. */
  maxProcessingTime?: number;
  /** Queued entries before an immediate flush. The preset defaults to 256. */
  maxQueueSize?: number;
  /** Initiator types to capture. The preset defaults to `script`, `link`, and `css`. */
  initiatorTypes?: string[];
  /** Excludes matching URLs. String matching is exact and case-sensitive, without normalization. */
  ignoreUrls?: (string | RegExp)[];
}

/** Options for the user action preset. @public */
export interface UserActionInstrumentationOptions {
  /** Selects user action instrumentation. Defaults to false. */
  enabled?: boolean;
  /** Actions to capture automatically. */
  autoCapturedActions?: "click"[];
  /**
   * Modifies the user action log record before emission.
   * @deprecated Use a custom `LogRecordProcessor` instead.
   */
  applyCustomLogRecordData?: (logRecord: LogRecord) => void;
}

/** Options for the Web Vitals preset. @public */
export interface WebVitalsInstrumentationOptions {
  /** Selects Web Vitals instrumentation. Defaults to false. */
  enabled?: boolean;
  /** Includes serialized Web Vitals attribution in the log body before the log hook runs. */
  includeRawAttribution?: boolean;
  /**
   * Modifies the Web Vitals log record before emission.
   * @deprecated Use a custom `LogRecordProcessor` instead.
   */
  applyCustomLogRecordData?: (logRecord: LogRecord) => void;
  /** Reports changes to CLS, INP and LCP before their final values. Defaults to false. */
  reportAllChanges?: boolean;
  /** Reports metrics for soft navigations when supported by the browser. Defaults to false. */
  reportSoftNavs?: boolean;
  /** Sanitizes the Web Vitals navigation URL before it is recorded. */
  sanitizeUrl?: (url: string) => string;
}
