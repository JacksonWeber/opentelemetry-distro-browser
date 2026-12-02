// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export { getInstrumentations, createClickAnalyticsInstrumentation } from "./getInstrumentations.js";
export type {
  BrowserInstrumentation,
  BrowserNativeInstrumentation,
  DependencyInstrumentationOptions,
  InstrumentationOptions,
} from "../../types.js";
export type {
  ConsoleInstrumentationOptions,
  ErrorsInstrumentationOptions,
  FetchInstrumentationError,
  FetchInstrumentationOptions,
  NavigationInstrumentationOptions,
  NavigationTimingInstrumentationOptions,
  ResourceTimingInstrumentationOptions,
  UserActionInstrumentationOptions,
  WebVitalsInstrumentationOptions,
  XhrInstrumentationOptions,
} from "./options.js";
export {
  BehaviorMapValidator,
  BehaviorValueValidator,
  BehaviorEnumValidator,
} from "../clickAnalytics/validators.js";
export type {
  ClickAnalyticsInstrumentation,
  ClickAnalyticsInstrumentationConfig,
  ClickAnalyticsPageAction,
  ClickAnalyticsPageActionOverrides,
  ClickAnalyticsProperties,
} from "../clickAnalytics/types.js";
