// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type * as OpenTelemetryApi from "@opentelemetry/api";

/** Replaced with false when building the self-contained CDN bundles. */
export const CUSTOMER_SDK_STATS_ENABLED = true;

/** Replaced with false when building the self-contained CDN bundles. */
export const CLICK_ANALYTICS_ENABLED = true;

/** Enables mixed-format startup in the Node npm initializers. */
export const NODE_API_BRIDGE_ENABLED = false;

/** Replaced with a loader for the other API format in the npm root builds. */
type AlternateApi = typeof OpenTelemetryApi;
export const loadAlternateApi = (): AlternateApi | Promise<AlternateApi> | undefined => undefined;
