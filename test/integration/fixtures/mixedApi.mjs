// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useMicrosoftOpenTelemetry } from "@microsoft/opentelemetry-browser";
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { getEarlyHandles } from "./mixedApi.cjs";

export async function collect() {
  const { tracer, logger } = getEarlyHandles();
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const handle = await useMicrosoftOpenTelemetry({
    pageView: { enabled: false },
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logs })],
  });
  try {
    tracer.startSpan("early browser span").end();
    logger.emit({ eventName: "early browser log" });
    await handle.forceFlush();
    return {
      spans: spans.getFinishedSpans().map((span) => span.name),
      logs: logs.getFinishedLogRecords().map((log) => log.eventName),
    };
  } finally {
    await handle.shutdown();
  }
}
