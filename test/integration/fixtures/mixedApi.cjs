// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const { trace, logs } = require("@opentelemetry/api");

exports.getEarlyHandles = () => ({
  tracer: trace.getTracer("commonjs-browser-consumer"),
  logger: logs.getLogger("commonjs-browser-consumer"),
});
