// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { SpanKind, SpanStatusCode, type SpanContext } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beginUnloading, endUnloading } from "../../../src/exporter/common.js";
import {
  MAX_BATCH_SIZE_IN_BYTES,
  MAX_BEACON_BODY_SIZE,
  MAX_PENDING_KEEPALIVE_BODY_SIZE,
} from "../../../src/exporter/constants.js";
import { AzureMonitorSpanExporter } from "../../../src/exporter/trace.js";
import { createMockIngestionEndpoint } from "../../fixtures/azureMonitor.js";
import { installFakeClock } from "../../fixtures/clock.js";

const connectionString =
  "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://example.test";
const spanContext: SpanContext = {
  traceId: "0123456789abcdef0123456789abcdef",
  spanId: "0123456789abcdef",
  traceFlags: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeSpan(name = "checkout"): ReadableSpan {
  return {
    name,
    kind: SpanKind.CLIENT,
    spanContext: () => spanContext,
    startTime: [1_735_689_600, 0],
    duration: [0, 1_000_000],
    status: { code: SpanStatusCode.OK },
    attributes: {},
    links: [],
    events: [],
    resource: { attributes: {} },
    instrumentationScope: { name: "test" },
  } as unknown as ReadableSpan;
}

function makePayloadAttributes(totalLength: number): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (let remaining = totalLength, index = 0; remaining > 0; index++) {
    const length = Math.min(8 * 1024, remaining);
    attributes[`payload.${index}`] = "x".repeat(length);
    remaining -= length;
  }
  return attributes;
}

function exportSpan(exporter: AzureMonitorSpanExporter) {
  return exportSpans(exporter, [makeSpan()]);
}

function exportSpans(exporter: AzureMonitorSpanExporter, spans: ReadableSpan[]) {
  return new Promise<{ code: ExportResultCode; error?: Error }>((resolve) => {
    exporter.export(spans, resolve);
  });
}

async function requestEnvelopes(fetch: ReturnType<typeof vi.fn>, call: number): Promise<unknown[]> {
  return JSON.parse(await requestBody(fetch, call)) as unknown[];
}

async function requestBody(fetch: ReturnType<typeof vi.fn>, call: number): Promise<string> {
  const request = fetch.mock.calls[call][1] as RequestInit;
  const response = new Response(request.body);
  return new Headers(request.headers).get("content-encoding") === "gzip"
    ? new Response(response.body!.pipeThrough(new DecompressionStream("gzip"))).text()
    : response.text();
}

describe("AzureMonitorSpanExporter", () => {
  it.each([SpanKind.CLIENT, SpanKind.SERVER, SpanKind.CONSUMER])(
    "exports a mixed SDK 3 batch with a structured status attribute (kind=%i)",
    async (kind) => {
      const memory = new InMemorySpanExporter();
      const provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter: memory })],
      });
      const ingestion = createMockIngestionEndpoint();
      vi.stubGlobal("fetch", ingestion.fetch);
      const exporter = new AzureMonitorSpanExporter({
        connectionString: ingestion.connectionString,
      });
      try {
        const tracer = provider.getTracer("sdk3-status");
        const status = { toString: "shadowed", valueOf: "shadowed" };
        tracer.startSpan("valid", { kind, attributes: { "http.response.status_code": 200 } }).end();
        tracer
          .startSpan("structured", { kind, attributes: { "http.response.status_code": status } })
          .end();
        const spans = memory.getFinishedSpans();
        expect(spans[1].attributes["http.response.status_code"]).toEqual(status);
        await expect(exportSpans(exporter, spans)).resolves.toEqual({
          code: ExportResultCode.SUCCESS,
        });
        expect(ingestion.fetch).toHaveBeenCalledOnce();
        expect(ingestion.requests[0].envelopes).toHaveLength(2);
        expect(
          ingestion.requests[0].envelopes.map((envelope) => envelope.data.baseData),
        ).toMatchObject([{ name: "valid" }, { name: "structured" }]);
      } finally {
        await exporter.shutdown();
        await provider.shutdown();
      }
    },
  );

  it.each(["fetch", "xhr"])("does not export a structured URL from %s spans", async (kind) => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString: ingestion.connectionString });
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    try {
      provider
        .getTracer(`@opentelemetry/browser-instrumentation/${kind}`)
        .startSpan("request", {
          kind: SpanKind.CLIENT,
          attributes: { "http.request.method": "GET" },
        })
        .setAttribute("url.full", { url: "https://example.test/items?token=private" })
        .end();
      await provider.forceFlush();
      expect(ingestion.requests[0].envelopes).toHaveLength(1);
      expect(ingestion.requests[0].envelopes[0].data.baseData).not.toHaveProperty("data");
      expect(await requestBody(ingestion.fetch, 0)).not.toContain("token=private");
    } finally {
      await provider.shutdown();
    }
  });

  it("rejects a connection string with an invalid instrumentation key", () => {
    expect(
      () =>
        new AzureMonitorSpanExporter({
          connectionString: "InstrumentationKey=not-an-instrumentation-key",
        }),
    ).toThrow("valid InstrumentationKey UUID");
  });

  it("maps spans, posts Breeze envelopes, and reports success", async () => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString: ingestion.connectionString });
    try {
      await expect(exportSpan(exporter)).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(ingestion.fetch).toHaveBeenCalledOnce();
      expect(ingestion.requests[0].request.url).toBe(ingestion.senderOptions.endpoint);
      expect(ingestion.requests[0].envelopes).toEqual([
        expect.objectContaining({
          name: "Microsoft.ApplicationInsights.RemoteDependency",
          iKey: "00000000-0000-0000-0000-000000000000",
        }),
      ]);
    } finally {
      await exporter.shutdown();
    }
  });

  it("exports exception and ordinary span events as correlated envelopes", async () => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString: ingestion.connectionString });
    const span = {
      ...makeSpan(),
      events: [
        {
          name: "exception",
          time: [1_735_689_601, 0],
          attributes: { "exception.type": "Error", "exception.message": "boom" },
          droppedAttributesCount: 0,
        },
        {
          name: "checkout.step",
          time: [1_735_689_602, 0],
          attributes: { phase: "validate" },
          droppedAttributesCount: 0,
        },
      ],
    } as ReadableSpan;

    try {
      await expect(exportSpans(exporter, [span])).resolves.toEqual({
        code: ExportResultCode.SUCCESS,
      });
      expect(ingestion.requests[0].envelopes).toHaveLength(3);
      expect(ingestion.requests[0].envelopes.map((envelope) => envelope.data.baseType)).toEqual([
        "RemoteDependencyData",
        "ExceptionData",
        "MessageData",
      ]);
      expect(ingestion.requests[0].envelopes.slice(1)).toEqual([
        expect.objectContaining({
          tags: expect.objectContaining({ "ai.operation.parentId": spanContext.spanId }),
        }),
        expect.objectContaining({
          tags: expect.objectContaining({ "ai.operation.parentId": spanContext.spanId }),
        }),
      ]);
    } finally {
      await exporter.shutdown();
    }
  });

  it("preserves each maximal span-event exception during normal exports", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    const maximalAttributes = {
      "exception.message": "m".repeat(32 * 1024),
      "exception.stacktrace": "s".repeat(32 * 1024),
    };
    const span = {
      ...makeSpan(),
      events: [1, 2].map((second) => ({
        name: "exception",
        time: [1_735_689_600 + second, 0],
        attributes: maximalAttributes,
        droppedAttributesCount: 0,
      })),
    } as ReadableSpan;

    try {
      await expect(exportSpans(exporter, [span])).resolves.toEqual({
        code: ExportResultCode.SUCCESS,
      });
      const envelopes = (
        await Promise.all(fetch.mock.calls.map((_, call) => requestEnvelopes(fetch, call)))
      ).flat() as Array<{
        data: {
          baseType: string;
          baseData: { exceptions?: Array<{ message: string; stack?: string }> };
        };
      }>;
      const exceptions = envelopes
        .filter((envelope) => envelope.data.baseType === "ExceptionData")
        .map((envelope) => envelope.data.baseData.exceptions?.[0]);
      expect(exceptions).toHaveLength(2);
      expect(exceptions).toEqual([
        expect.objectContaining({ message: expect.any(String), stack: expect.any(String) }),
        expect.objectContaining({ message: expect.any(String), stack: expect.any(String) }),
      ]);
      expect(exceptions[0]!.message.length).toBeGreaterThan(0);
      expect(exceptions[0]!.stack!.length).toBeGreaterThan(0);
      expect(exceptions[1]!.message.length).toBe(exceptions[0]!.message.length);
      expect(exceptions[1]!.stack!.length).toBe(exceptions[0]!.stack!.length);
    } finally {
      await exporter.shutdown();
    }
  });

  it("falls back to HTTPS instead of exporting spans to a non-loopback HTTP endpoint", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const exporter = new AzureMonitorSpanExporter({
      connectionString: connectionString.replace("https:", "http:"),
    });

    try {
      await expect(exportSpan(exporter)).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][0]).toBe("https://dc.services.visualstudio.com/v2/track");
    } finally {
      await exporter.shutdown();
    }
  });

  it("splits envelopes into request-sized batches without rejecting an oversized envelope", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    const first = {
      ...makeSpan(),
      name: "first",
      attributes: makePayloadAttributes(MAX_BATCH_SIZE_IN_BYTES / 2),
    } as ReadableSpan;
    const second = {
      ...makeSpan(),
      name: "second",
      attributes: makePayloadAttributes(MAX_BATCH_SIZE_IN_BYTES / 2),
    } as ReadableSpan;

    await expect(exportSpans(exporter, [first, second])).resolves.toEqual({
      code: ExportResultCode.SUCCESS,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new TextEncoder().encode(await requestBody(fetch, 0)).byteLength).toBeLessThanOrEqual(
      MAX_BATCH_SIZE_IN_BYTES,
    );
    expect(new TextEncoder().encode(await requestBody(fetch, 1)).byteLength).toBeLessThanOrEqual(
      MAX_BATCH_SIZE_IN_BYTES,
    );
    // Batches are compressed concurrently, so fetch call order is not deterministic across engines.
    const batchNames = await Promise.all(
      [0, 1].map(async (call) =>
        (await requestEnvelopes(fetch, call)).map(
          (envelope) => (envelope as { data: { baseData: { name: string } } }).data.baseData.name,
        ),
      ),
    );
    expect(batchNames).toHaveLength(2);
    expect(batchNames).toEqual(expect.arrayContaining([["first"], ["second"]]));

    const oversized = {
      ...makeSpan("oversized"),
      attributes: makePayloadAttributes(MAX_BATCH_SIZE_IN_BYTES),
    } as ReadableSpan;
    await expect(exportSpans(exporter, [oversized])).resolves.toEqual({
      code: ExportResultCode.SUCCESS,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(new TextEncoder().encode(await requestBody(fetch, 2)).byteLength).toBeGreaterThan(
      MAX_BATCH_SIZE_IN_BYTES,
    );
  });

  it("retries only rejected retriable envelopes from a partial response", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            itemsReceived: 2,
            itemsAccepted: 1,
            errors: [{ index: 1, statusCode: 500, message: "Server error" }],
          }),
          { status: 206 },
        ),
      )
      .mockResolvedValueOnce(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString });

    await expect(
      exportSpans(exporter, [makeSpan("accepted"), makeSpan("retried")]),
    ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(requestEnvelopes(fetch, 1)).resolves.toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          baseData: expect.objectContaining({ name: "retried" }),
        }),
      }),
    ]);
  });

  it("reports permanent rejections when retriable envelopes later succeed", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            itemsReceived: 2,
            itemsAccepted: 0,
            errors: [
              { index: 0, statusCode: 400, message: "Invalid envelope" },
              { index: 1, statusCode: 500, message: "Server error" },
            ],
          }),
          { status: 206 },
        ),
      )
      .mockResolvedValueOnce(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString });

    await expect(
      exportSpans(exporter, [makeSpan("rejected"), makeSpan("retried")]),
    ).resolves.toEqual({
      code: ExportResultCode.FAILED,
      error: expect.objectContaining({
        message: expect.stringContaining("permanently rejected 1"),
      }),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports permanent and retry-exhausted partial rejections as failed", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const partialResponse = (statusCode: number) =>
      new Response(
        JSON.stringify({
          itemsReceived: 1,
          itemsAccepted: 0,
          errors: [{ index: 0, statusCode, message: "Rejected" }],
        }),
        { status: 206 },
      );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(partialResponse(400))
      .mockResolvedValue(partialResponse(500));
    vi.stubGlobal("fetch", fetch);

    await expect(exportSpan(new AzureMonitorSpanExporter({ connectionString }))).resolves.toEqual({
      code: ExportResultCode.FAILED,
      error: expect.any(Error),
    });
    await expect(exportSpan(new AzureMonitorSpanExporter({ connectionString }))).resolves.toEqual({
      code: ExportResultCode.FAILED,
      error: expect.any(Error),
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("converts HTTP and transport failures to failed ExportResults", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 503 })),
    );
    const failedResponse = new AzureMonitorSpanExporter({ connectionString });
    await expect(exportSpan(failedResponse)).resolves.toMatchObject({
      code: ExportResultCode.FAILED,
      error: expect.any(Error),
    });

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => {
        throw new Error("offline");
      }),
    );
    const failedFetch = new AzureMonitorSpanExporter({ connectionString });
    await expect(exportSpan(failedFetch)).resolves.toMatchObject({
      code: ExportResultCode.FAILED,
      error: expect.objectContaining({ message: "offline" }),
    });
  });

  it("waits for active exports and rejects exports after shutdown", async () => {
    let resolveFetch!: (response: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(
      () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );
    vi.stubGlobal("fetch", fetch);
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    const result = exportSpan(exporter);
    let flushed = false;
    const flush = exporter.forceFlush().then(() => (flushed = true));

    await vi.waitFor(() => expect(resolveFetch).toBeTypeOf("function"));
    expect(flushed).toBe(false);
    resolveFetch(new Response("", { status: 200 }));
    await flush;
    await expect(result).resolves.toEqual({ code: ExportResultCode.SUCCESS });

    await exporter.shutdown();
    await expect(exportSpan(exporter)).resolves.toMatchObject({
      code: ExportResultCode.FAILED,
    });
  });

  it.each([
    ["forceFlush", 429],
    ["forceFlush", 503],
    ["shutdown", 429],
    ["shutdown", 503],
  ] as const)(
    "settles %s promptly when HTTP %i requests a day-long retry delay",
    async (method, status) => {
      const clock = installFakeClock();
      vi.stubGlobal("CompressionStream", undefined);
      vi.spyOn(Response.prototype, "text").mockResolvedValue("");
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status, headers: { "retry-after": "86400" } }));
      vi.stubGlobal("fetch", fetch);
      const exporter = new AzureMonitorSpanExporter({ connectionString });
      const callback = vi.fn();
      const finished = vi.fn();

      exporter.export([makeSpan()], callback);
      const lifecycle = exporter[method]().then(finished);
      await clock.advance(1_500);

      expect(fetch).toHaveBeenCalledOnce();
      expect(finished).toHaveBeenCalledOnce();
      expect(callback).toHaveBeenCalledExactlyOnceWith({
        code: ExportResultCode.FAILED,
        error: expect.objectContaining({ message: expect.stringContaining("retry-wait budget") }),
      });
      await lifecycle;
      expect(vi.getTimerCount()).toBe(0);
      if (method === "forceFlush") {
        await expect(exportSpan(exporter)).resolves.toMatchObject({
          code: ExportResultCode.FAILED,
          error: expect.objectContaining({ message: expect.stringContaining("retry-wait budget") }),
        });
        expect(fetch).toHaveBeenCalledOnce();
        await clock.advance(86_400_000);
        fetch.mockResolvedValue(new Response(null, { status: 200 }));
        await expect(exportSpan(exporter)).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      }
      await exporter.shutdown();
      await expect(exportSpan(exporter)).resolves.toMatchObject({
        code: ExportResultCode.FAILED,
        error: expect.objectContaining({ message: "Exporter has been shut down." }),
      });
      expect(callback).toHaveBeenCalledOnce();
    },
  );

  it("uses beacon while unloading", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("page unloading");
    });
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    beginUnloading();

    try {
      await expect(exportSpan(exporter)).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][1]).toMatchObject({ keepalive: true });
      expect(sendBeacon).toHaveBeenCalledOnce();
    } finally {
      endUnloading();
    }
  });

  it("fits a maximal span-event exception after preceding spans into the beacon limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("page unloading");
    });
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    const span = {
      ...makeSpan(),
      events: [
        {
          name: "exception",
          time: [1_735_689_601, 0],
          attributes: {
            "exception.message": "m".repeat(32 * 1024),
            "exception.stacktrace": "s".repeat(32 * 1024),
          },
          droppedAttributesCount: 0,
        },
      ],
    } as ReadableSpan;
    beginUnloading();

    try {
      await expect(exportSpans(exporter, [makeSpan("preceding"), span])).resolves.toEqual({
        code: ExportResultCode.SUCCESS,
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = sendBeacon.mock.calls[0][1] as Blob;
      expect(body.size).toBeGreaterThan(MAX_PENDING_KEEPALIVE_BODY_SIZE);
      expect(body.size).toBeLessThanOrEqual(MAX_BEACON_BODY_SIZE);
      expect(JSON.parse(await body.text())).toHaveLength(3);
    } finally {
      endUnloading();
    }
  });

  it("removes optional span properties before truncating unload exception data", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("page unloading");
    });
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    const preceding = {
      ...makeSpan("preceding"),
      attributes: makePayloadAttributes(7 * 8 * 1024),
    } as ReadableSpan;
    const exception = {
      ...makeSpan("exception-parent"),
      events: [
        {
          name: "exception",
          time: [1_735_689_601, 0],
          attributes: {
            "exception.message": "m".repeat(32 * 1024),
            "exception.stacktrace": "s".repeat(32 * 1024),
          },
          droppedAttributesCount: 0,
        },
      ],
    } as ReadableSpan;
    beginUnloading();

    try {
      await expect(exportSpans(exporter, [preceding, exception])).resolves.toEqual({
        code: ExportResultCode.SUCCESS,
      });
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = sendBeacon.mock.calls[0][1] as Blob;
      expect(body.size).toBeLessThanOrEqual(MAX_BEACON_BODY_SIZE);
      const envelopes = JSON.parse(await body.text()) as Array<{
        data: {
          baseData: {
            properties?: Record<string, string>;
            exceptions?: Array<{ message: string; stack?: string }>;
          };
        };
      }>;
      expect(envelopes).toHaveLength(3);
      expect(envelopes[0]?.data.baseData.properties).toBeUndefined();
      const details = envelopes[2]?.data.baseData.exceptions?.[0];
      expect(details?.message.length).toBeGreaterThan(25 * 1024);
      expect(details?.stack?.length).toBeGreaterThan(25 * 1024);
    } finally {
      endUnloading();
    }
  });

  it("fits unload telemetry into the aggregate keepalive limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    const spans = Array.from({ length: 8 }, (_, index) => ({
      ...makeSpan(`span-${index}`),
      attributes: { payload: "x".repeat(10 * 1024) },
    })) as ReadableSpan[];
    beginUnloading();

    try {
      await expect(exportSpans(exporter, spans)).resolves.toEqual({
        code: ExportResultCode.SUCCESS,
      });
      expect(fetch.mock.calls.length + sendBeacon.mock.calls.length).toBe(1);
      const body = fetch.mock.calls.length
        ? ((fetch.mock.calls[0]?.[1] as RequestInit).body as Uint8Array<ArrayBuffer>)
        : new Uint8Array(await (sendBeacon.mock.calls[0]?.[1] as Blob).arrayBuffer());
      expect(body.byteLength).toBeLessThanOrEqual(MAX_BEACON_BODY_SIZE);
      const deliveredNames = (
        JSON.parse(new TextDecoder().decode(body)) as Array<{
          data: { baseData: { name: string } };
        }>
      ).map((envelope) => envelope.data.baseData.name);
      expect(deliveredNames).toEqual(spans.map((span) => span.name));
    } finally {
      endUnloading();
    }
  });

  it("bounds full-batch serialization while fitting one-field unload envelopes", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const stringify = vi.spyOn(JSON, "stringify");
    const exporter = new AzureMonitorSpanExporter({ connectionString });
    const spans = Array.from({ length: 512 }, (_, index) => ({
      ...makeSpan(`span-${index}`),
      attributes: { payload: "x".repeat(1024) },
    })) as ReadableSpan[];
    beginUnloading();

    try {
      await expect(exportSpans(exporter, spans)).resolves.toMatchObject({
        code: ExportResultCode.FAILED,
        error: expect.objectContaining({ message: expect.stringContaining("of 512 envelopes") }),
      });
      const fullBatchSerializations = stringify.mock.calls.filter(
        ([value]) => Array.isArray(value) && value.length === spans.length,
      );
      expect(fullBatchSerializations.length).toBeLessThanOrEqual(3);
    } finally {
      endUnloading();
    }
  });
});
