# Migrating from ApplicationInsights-JS

`@microsoft/opentelemetry-browser` can send telemetry to the same Azure Monitor resource, but it is
not a drop-in replacement. Applications must migrate their APIs, configuration and queries.

This guide covers the repository's `0.1.0-beta.2` implementation, using ApplicationInsights-JS 3.4.5
as the planning reference. Check your deployed version's declarations and the
[configuration reference](docs/configuration-reference.md).

## Intentional exclusions

These features are outside the migration scope, not deferred work.

| ApplicationInsights-JS capability          | Migration path                                                                                                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Request-Id` and `Request-Context` headers | Use W3C Trace Context. No built-in legacy propagation, `distributedTracingMode` or `appId` compatibility options are planned.                                                                                                             |
| `track*` APIs                              | Use OpenTelemetry Trace and Logs APIs. No `track*` compatibility package is planned.                                                                                                                                                      |
| `addTelemetryInitializer`                  | Use resources, processors and instrumentation hooks. Filter at the source or in your exporter branch. A processor cannot veto delivery to sibling branches.                                                                               |
| `getPlugin` and existing plugins/channels  | Use the handle's supported instrumentation controls and OpenTelemetry processors/exporters. Existing Application Insights plugin objects are not interchangeable. Multiple processors replace `tee-channel-js` for multiple destinations. |
| React Native, 1DS and the Light SKU        | Outside this browser distribution's scope. Browser React/Angular integrations remain planned.                                                                                                                                             |
| Internet Explorer and ES5 builds           | Target the [supported browsers](README.md#browser-support).                                                                                                                                                                               |

### Correlation

Default propagation uses W3C Trace Context and Baggage. Automatic fetch/XHR headers require
available context and an allowed URL. Backends that read only legacy headers need W3C support
before end-to-end correlation will work. W3C does not reproduce `Request-Context` app-ID exchange.

For cross-origin requests, configure `fetch.propagateTraceHeaderCorsUrls` and
`xhr.propagateTraceHeaderCorsUrls` through `getInstrumentations()`, and allow the headers in the
server's CORS policy. Same-origin requests need no allow-list entry. There is no
`enableCorsCorrelation` switch.

Custom `traces.propagators` remain supported, but are not a built-in legacy compatibility layer.
Propagation is registered for the page lifetime, not independently per instance.

## API replacements

Configure `azureMonitor` or custom processors/exporters and await `useMicrosoftOpenTelemetry()`.
Without a destination, nothing exports. These mappings are not field-for-field equivalents.
Azure Monitor mappings apply only when using its exporters.

| Existing API                                                    | Replacement                                                                                                           |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `trackEvent`                                                    | Emit a log with top-level `eventName` and `attributes`. Ordinary named application logs become custom events.         |
| `trackTrace`                                                    | Emit a log with `body`, `severityNumber` and optional attributes, without `eventName`.                                |
| `trackException`                                                | Emit an `exception` log with `exception.type`, `exception.message` and `exception.stacktrace` attributes.             |
| `trackDependencyData`                                           | Use automatic fetch/XHR spans or a CLIENT span with appropriate HTTP attributes and status.                           |
| `startTrackEvent` / `stopTrackEvent`                            | Use a span for duration. This is operation telemetry, not a timed custom event.                                       |
| `trackPageView` / `trackPageViewPerformance`                    | Prefer automatic page views. Manual `browser.page_view` logs must follow the [event schema](docs/event-catalogue.md). |
| `setAuthenticatedUserContext` / `clearAuthenticatedUserContext` | Use `telemetry.userContext`. Review the persistence differences below.                                                |
| `flush` / `unload`                                              | Await `telemetry.forceFlush()` / `telemetry.shutdown()`. Both can reject.                                             |
| `trackMetric`                                                   | No general metrics pipeline yet. Metrics export remains planned, but the `trackMetric` API does not.                  |

Manual page-view logs do not start a page operation or drive page-visit tracking, and can duplicate
automatic collection. The additional page-view performance record requires all five performance
duration attributes to be finite numbers. No public `startTrackPage` / `stopTrackPage` helper exists.

Log `eventName` is not a span event or an `event.name` attribute. Avoid reserved browser event names
unless following their schema, and exclude credentials and personal data from telemetry.

## Configuration differences

Do not pass the old ApplicationInsights-JS configuration object to the new initializer.

| Area                | What to review                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Collection defaults | npm requires `instrumentations: await getInstrumentations()` for fetch/XHR. The CDN loader enables them by default. `errors` and `console` are opt-in. Application errors before instrumentation starts are not buffered.                                                                                                                                                 |
| Page views          | Initial and SPA page views are on by default. Enabling raw `navigation` too can duplicate Azure Monitor page views.                                                                                                                                                                                                                                                       |
| Identity            | Cookie-first. Valid default `ai_user` and unexpired `ai_session` cookies retain their IDs in the same domain/path. Authenticated identity is memory-only unless the setter's third argument is `true`, matching ApplicationInsights-JS. See cookie naming below.                                                                                                          |
| Consent             | Web Storage and cookies have separate controls. `storage.enabled: false` blocks only Web Storage. Also disable `cookieCfg.enabled` and set `cookieCfg.disableCookieDefer: true` when cookie access and queued writes are prohibited. Neither control stops collection/export or erases existing data.                                                                     |
| Session lifetimes   | Native timeouts use seconds, with zero disabling expiry. `sessionRenewalMs` and `sessionExpirationMs` use milliseconds, with zero restoring defaults.                                                                                                                                                                                                                     |
| Runtime updates     | `updateCfg` accepts only supported fields. Destinations, resources, propagators and processors remain startup-only. Use supported handle controls for instrumentation changes.                                                                                                                                                                                            |
| Configuration sync  | In `0.1.0-beta.2`, `extensionConfig.AppInsightsCfgSyncPlugin` supports broadcast-only or receive-only modes for sampling and fetch/XHR gates in one realm. Publishing requires `configSync.sync()`. HTTP downloads are an unreleased addition. Neither mode provides automatic broadcast or cross-tab/frame sync, and the generated loader does not accept these options. |
| Async context       | The default manager is synchronous. Pass explicit context across asynchronous boundaries.                                                                                                                                                                                                                                                                                 |
| Exception context   | Opt-in `expCfg.inclScripts`, `expCfg.expLog` and `expCfg.maxLogs` attach script info and application callback logs to exception logs and span events. Each attachment is capped at 8 KiB UTF-8. Script URLs are redacted; log text is not. See [exception attachments](docs/configuration-reference.md#exception-attachments).                                            |
| Loader              | Await `window.microsoftOpenTelemetry`. There is no `window.appInsights` object or `track*` queue.                                                                                                                                                                                                                                                                         |

### Convert an Application Insights snippet

To try the distribution without changing your application's build, copy the **last settings
object** from your existing loader into `settings.json`. Keep `cfg` nested. Use JSON with quoted
keys, no comments and no JavaScript. Replace the example key with your connection string.

```json
{
  "src": "https://js.monitor.azure.com/scripts/b/ai.3.gbl.min.js",
  "crossOrigin": "anonymous",
  "cfg": {
    "connectionString": "InstrumentationKey=00000000-0000-0000-0000-000000000000",
    "samplingPercentage": 25,
    "disableAjaxTracking": true,
    "sessionRenewalMs": 60000
  }
}
```

Run the [converter](scripts/convert-appinsights-snippet.mjs) locally from this repository with
a [supported Node.js version](package.json). Build once with `npm ci` and `npm run build`.
The tool reads data only. It does not run your old snippet or send settings to a service.

```sh
node scripts/convert-appinsights-snippet.mjs settings.json --config
node scripts/convert-appinsights-snippet.mjs settings.json
```

`--config` prints the JSON for `getSdkLoaderScript()`. In this example, sampling stays at 25%,
`instrumentationOptions.xhr.enabled` becomes `false` and `session.inactivityTimeout` becomes `60`
seconds. Without `--config`, the tool prints a complete `<script>` tag. Replace the old loader in
`<head>` rather than running both. Await `window.microsoftOpenTelemetry` instead of calling
`window.appInsights`. Migrate any [API calls](#api-replacements) separately.

The default CDN URL uses the built-in integrity hash for that version. The converter accepts
`--integrity` only with `--src`. Pass a base64-encoded `sha256-`, `sha384-`, or `sha512-` hash of
the exact bundle you serve. Multiple hashes can be separated by spaces. The converter checks
the hash format, not the contents of the hosted file. To host the bundle yourself, deploy
`cdn/opentelemetry-browser.<version>.min.js` and pass its URL with `--src`:

```sh
node scripts/convert-appinsights-snippet.mjs settings.json --src /assets/opentelemetry-browser.min.js
```

| ApplicationInsights-JS input                                                     | Conversion                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cfg.connectionString`, `cfg.instrumentationKey`                                 | Use the connection string, including its endpoint. Only when absent, build one from the instrumentation key.                                                                                                                   |
| `cfg.samplingPercentage`                                                         | Convert `0` to `100` to preserve the legacy default. The browser SDK treats `0` as sampling nothing. Keep positive percentages unchanged.                                                                                      |
| `cfg.disableFetchTracking`, `cfg.disableAjaxTracking`                            | Invert into `instrumentationOptions.fetch.enabled` and `xhr.enabled`. Both default to on.                                                                                                                                      |
| `cfg.disableExceptionTracking`, `cfg.enableUnhandledPromiseRejectionTracking`    | The loader collects errors and rejections together. Enable both only when rejections are explicitly enabled and exceptions are allowed. Warn and leave both off for errors alone.                                              |
| `cfg.sessionRenewalMs`, `cfg.sessionExpirationMs`                                | Convert milliseconds to `session.inactivityTimeout` and `session.maxDuration` in seconds. Zero restores the default.                                                                                                           |
| `cfg.onunloadDisableBeacon`, `cfg.autoTrackPageVisitTime`                        | Set `azureMonitor.disableBeacon` and `pageView.autoTrackPageVisitTime`. Initial and SPA page views remain on by default.                                                                                                       |
| `cfg.isStorageUseDisabled`, `cfg.disableCookiesUsage`, `cfg.isCookieUseDisabled` | Invert into `storage.enabled` for Web Storage and `cookieCfg.enabled` for cookies. Conflicting cookie switches stop conversion.                                                                                                |
| `cfg.cookieCfg`, `cfg.cookieDomain`, `cfg.cookiePath`                            | Keep [data-only cookie settings](docs/configuration-reference.md#cookie-configuration-and-controls). Nested domain and path take precedence. Keep the three [cookie naming](#cookie-naming-and-continuity) fields at the root. |
| `src`, `name`, `crossOrigin`, `sri`                                              | Replace the old SDK URL and global name. Preserve `crossOrigin`. The default distribution URL always uses integrity. For `--src`, pass the matching `--integrity` hash, required if `sri` is true.                             |
| `ld`, `cr`, `dle`                                                                | Delay by `ld` milliseconds (default `0`, negative means immediate), retry CDN hosts unless `cr` is false, and report load failures unless `dle` is true. Custom `--src` defaults to no retries.                                |
| `nt`, `pl`, `pn`                                                                 | Set the nonce on both scripts, `enableTrustedTypes` and `trustedTypesPolicyName`. Generate a fresh nonce for every response. Never reuse a nonce from a static snippet.                                                        |

Conversion stops if the loader would fall back to a different ingestion endpoint. Check
`IngestionEndpoint` or the URL derived from `EndpointSuffix` and `Location`. Use HTTPS except
for HTTP on localhost or a loopback IP address.

Unsupported settings stop conversion instead of being silently dropped. Review those settings
before proceeding, especially consent controls, custom endpoints, plugins, `onInit`, `ttp` and
`useXhr: true`. See [loader options and CSP](docs/packaging.md#cdn-and-loader-snippet) and verify
collection and storage behavior before cutover.

### Cookie naming and continuity

With default names, initialization reuses valid ApplicationInsights-JS cookie IDs directly; it
does not require a separate import API. Session acquisition time is preserved, and configured
inactivity and maximum lifetimes still apply. Missing or invalid values create fresh state.
The browser enforces anonymous-cookie expiry; acquisition age is not a second user-ID expiry rule.

**Unreleased custom naming:** pass ApplicationInsights-JS's root `namePrefix`, `userCookiePostfix`
and `sessionCookiePostfix` unchanged to npm initialization or the generated loader. The session
postfix wins over `namePrefix`; neither changes `ai_authUser`. Do not translate root `namePrefix`
into `storage.namePrefix`: the latter is the distro's existing literal-prefix convention, and
mixing nonempty naming styles is rejected. See [cookie naming](docs/configuration-reference.md#application-insights-cookie-naming).

This continues reads and writes under the selected names, not a one-time copy. No alternate
names or ApplicationInsights-JS localStorage session backups are imported. Existing distro session
backup behavior remains available under its own JSON key. For cutover, grant cookie access before
initialization, or defer initialization until consent; do not assume enabling deferred writes
later will recover the old IDs. Match the previous cookie domain/path for renewal and cleanup.

Script info uses the ApplicationInsights-JS object shape (`url`, optional `crossOrigin`, `async`,
`defer` and `referrerPolicy`). Unlike the legacy SDK, `expCfg` is startup-only, existing application
attributes win, and script URLs are resolved, filtered to HTTP(S) and redacted.

See the configuration reference for [identity](docs/configuration-reference.md#session-and-identity),
[runtime updates](docs/configuration-reference.md#runtime-configuration-updates),
[instrumentation controls](docs/configuration-reference.md#runtime-instrumentation-controls) and
[configuration sync](docs/configuration-reference.md#optional-configuration-synchronization).

## Planned gaps, not permanent exclusions

These remain roadmap work, with no release commitment:

| Gap                                       | Current limitation                                                                                                                                                                                                                                                                                                                                                  | Plan                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Metrics                                   | No meter provider. The specific `PageVisitTime` metric is not a general metrics pipeline.                                                                                                                                                                                                                                                                           | [M3](planning/M3_PLANNING.md)                                |
| Cookies and identity continuity           | Default cookie continuity and domain/path controls exist. AI-style customized naming is an unreleased addition. AI-JS localStorage backup import and delayed-consent continuity are not provided.                                                                                                                                                                   | [M3](planning/M3_PLANNING.md), [M4](planning/M4_PLANNING.md) |
| Server-rooted page traces                 | No automatic W3C extraction from document meta tags or `Server-Timing`. Application-supplied context is honored.                                                                                                                                                                                                                                                    | [M1](planning/M1_PLANNING.md)                                |
| Coexistence                               | Shared patches coordinate this distribution's instances, not guaranteed duplicate-free operation with ApplicationInsights-JS. Data comparisons remain outstanding.                                                                                                                                                                                                  | [M4](planning/M4_PLANNING.md)                                |
| React/Angular and Click Analytics         | Integrations and migration paths remain planned. User-action click logs are not full Click Analytics parity.                                                                                                                                                                                                                                                        | [M3](planning/M3_PLANNING.md), [M4](planning/M4_PLANNING.md) |
| Transport, enrichment and offline storage | Full transport tuning, built-in header capture and durable offline storage remain planned. Hooks support custom enrichment. The same-tab `sessionStorage` buffer is not durable offline storage.                                                                                                                                                                    | [M3](planning/M3_PLANNING.md)                                |
| Loader and remote configuration           | Automatic SRI and nonce/Trusted Types controls and early error capture remain planned. Major CDN aliases are implemented; HTTP configuration sync is available in unreleased source, not `0.1.0-beta.2`. See [CDN aliases](docs/packaging.md#major-version-aliases-and-promotion) and [HTTP sync](docs/configuration-reference.md#http-synchronization-unreleased). | [M3](planning/M3_PLANNING.md), [M4](planning/M4_PLANNING.md) |

Before cutover, verify page views, dependencies, events, exceptions and backend correlation at the
destination. Review identity continuity, consent and queries. Remove or explicitly coordinate the
old SDK's collectors to avoid duplicate telemetry and conflicting headers.

This guide does not announce ApplicationInsights-JS retirement or GA support for this beta.
