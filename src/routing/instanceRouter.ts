// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  createNoopLogger,
  context,
  createContextKey,
  diag,
  logs,
  ProxyTracerProvider,
  trace,
  type LoggerProvider,
  type TracerProvider,
} from "@opentelemetry/api";
import type * as OpenTelemetryApi from "@opentelemetry/api";
import { NODE_API_BRIDGE_ENABLED } from "../shared/buildFeatures.js";
import {
  deferGlobalRollback,
  getRegisteredGlobal,
  getSharedRegistry,
  reportError,
} from "../shared/globalOwnership.js";

/** Instance-owned providers. Omitted signals never fall back to another instance. */
export interface InstancePipelines {
  readonly tracerProvider?: TracerProvider;
  readonly loggerProvider?: LoggerProvider;
}

export interface RouterState {
  running: InstancePipelines[];
  selection: symbol;
  reportedDrops: Set<keyof InstancePipelines>;
  tracerRouter: TracerProvider;
  loggerRouter: LoggerProvider;
  traceRegistration?: unknown;
  logsRegistration?: unknown;
  foreignTracerProvider?: unknown;
  foreignLoggerProvider?: unknown;
}

function getRouter(): RouterState {
  const registry = getSharedRegistry();
  return (registry.router ??= {
    running: [],
    selection: createContextKey("@microsoft/opentelemetry-browser instance"),
    reportedDrops: new Set(),
    tracerRouter: {
      getTracer: (name, version, options) =>
        (selectProvider("tracerProvider") ?? noopTracerProvider).getTracer(name, version, options),
    },
    loggerRouter: {
      getLogger: (name, version, options) =>
        (selectProvider("loggerProvider") ?? noopLoggerProvider).getLogger(name, version, options),
    },
  });
}

/** Hands out no-op tracers: a proxy without a delegate never records. */
export const noopTracerProvider: TracerProvider = /* @__PURE__ */ new ProxyTracerProvider();
/** Hands out no-op loggers. */
export const noopLoggerProvider: LoggerProvider = { getLogger: () => createNoopLogger() };

/** Uses the selected instance, or defaults to the first running owner of this signal. */
function selectProvider<K extends keyof InstancePipelines>(
  signal: K,
): InstancePipelines[K] | undefined {
  const { running, selection, reportedDrops } = getRouter();
  const selected = context.active().getValue(selection) as InstancePipelines | undefined;
  const instance = selected
    ? running.includes(selected)
      ? selected
      : undefined
    : running.find((candidate) => candidate[signal]);
  if (!instance && !reportedDrops.has(signal)) {
    reportedDrops.add(signal);
    diag.warn("No running @microsoft/opentelemetry-browser instance; its telemetry is dropped");
  }
  return instance?.[signal];
}

/**
 * Adds an instance without replacing foreign providers.
 * Returns a removal callback. Acquired tracers and loggers stay bound to their instance.
 */
export function addInstance(
  instance: InstancePipelines,
  alternateApi?: Pick<typeof OpenTelemetryApi, "trace" | "logs" | "ProxyTracerProvider">,
): () => void {
  const state = getRouter();
  let installedTrace: unknown;
  let installedLogs: unknown;
  const rollback = (signal: "trace" | "logs", registration: unknown): void => {
    if (registration && getRegisteredGlobal(signal) === registration) {
      if (signal === "trace") trace.disable();
      else logs.disable();
    }
  };
  let connectTrace: (() => void) | undefined;
  let connectLogs: (() => void) | undefined;
  try {
    const traceRegistration = getRegisteredGlobal("trace");
    if (
      instance.tracerProvider &&
      (!traceRegistration || traceRegistration !== state.traceRegistration)
    ) {
      // The API installs its local proxy before calling diagnostic callbacks.
      if (!traceRegistration) {
        installedTrace = trace.getTracerProvider();
        if (NODE_API_BRIDGE_ENABLED && alternateApi && alternateApi.trace !== trace) {
          const proxy = alternateApi.trace.getTracerProvider();
          if (proxy instanceof alternateApi.ProxyTracerProvider) {
            connectTrace = () => {
              if (getRegisteredGlobal("trace") === installedTrace) {
                proxy.setDelegate(state.tracerRouter);
              }
            };
          }
        }
      }
      if (!traceRegistration && trace.setGlobalTracerProvider(state.tracerRouter)) {
        state.traceRegistration = getRegisteredGlobal("trace");
      } else if (!traceRegistration || traceRegistration !== state.foreignTracerProvider) {
        state.foreignTracerProvider = traceRegistration;
        diag.error("[tracer-provider-conflict] Global traces owned by another installation.");
      }
    }
    const logsRegistration = getRegisteredGlobal("logs");
    if (
      instance.loggerProvider &&
      (!logsRegistration || logsRegistration !== state.logsRegistration)
    ) {
      if (!logsRegistration) {
        installedLogs = state.loggerRouter;
        if (NODE_API_BRIDGE_ENABLED && alternateApi && alternateApi.logs !== logs) {
          // API 1.10 has no public setter for a second copy's local logger proxy.
          const proxy = alternateApi.logs.getLoggerProvider() as LoggerProvider & {
            _setDelegate?(provider: LoggerProvider): void;
          };
          connectLogs = () => {
            if (getRegisteredGlobal("logs") === installedLogs) {
              proxy._setDelegate?.(state.loggerRouter);
            }
          };
        }
      }
      if (!logsRegistration && logs.setGlobalLoggerProvider(state.loggerRouter)) {
        state.logsRegistration = getRegisteredGlobal("logs");
      } else if (!logsRegistration || logsRegistration !== state.foreignLoggerProvider) {
        state.foreignLoggerProvider = logsRegistration;
        diag.warn("[logger-provider-conflict] Global logs owned by another installation.");
      }
    }
    state.reportedDrops.clear();
    state.running.push(instance);
    if (installedTrace)
      deferGlobalRollback("trace", () => rollback("trace", installedTrace), connectTrace);
    if (installedLogs)
      deferGlobalRollback("logs", () => rollback("logs", installedLogs), connectLogs);
  } catch (error) {
    for (const [signal, registration] of [
      ["logs", installedLogs],
      ["trace", installedTrace],
    ] as const) {
      try {
        rollback(signal, registration);
      } catch (cleanupError) {
        reportError("Telemetry router rollback failed", cleanupError);
      }
    }
    throw error;
  }
  return () => {
    const index = state.running.indexOf(instance);
    if (index >= 0) state.running.splice(index, 1);
  };
}

/**
 * Routes tracers and loggers acquired inside `callback` to `instance` instead of the default.
 *
 * @internal Application-facing instance selection is follow-up work.
 */
export function withInstance<T>(instance: InstancePipelines, callback: () => T): T {
  return context.with(context.active().setValue(getRouter().selection, instance), callback);
}
