/**
 * An independent reader of the OTLP export requests a gRPC collector takes
 * (opentelemetry-proto collector/{metrics,logs}/v1), written from the proto
 * files and sharing nothing with the writer under test. It answers the
 * OTLP/JSON shape `claudeCodeBodies` builds, so a body read back can be
 * compared with the body written.
 */

type Kind =
  | "string"
  | "fixed64"
  | "sfixed64"
  | "int64"
  | "double"
  | "bool"
  | "uint"
  | { message: string };
type Field = { name: string; kind: Kind; repeated?: true };

const m = (message: string): Kind => ({ message });

const SCHEMA: Record<string, Record<number, Field>> = {
  MetricsRequest: { 1: { name: "resourceMetrics", kind: m("ResourceMetrics"), repeated: true } },
  ResourceMetrics: {
    1: { name: "resource", kind: m("Resource") },
    2: { name: "scopeMetrics", kind: m("ScopeMetrics"), repeated: true },
  },
  ScopeMetrics: {
    1: { name: "scope", kind: m("Scope") },
    2: { name: "metrics", kind: m("Metric"), repeated: true },
  },
  Metric: {
    1: { name: "name", kind: "string" },
    2: { name: "description", kind: "string" },
    3: { name: "unit", kind: "string" },
    7: { name: "sum", kind: m("Sum") },
  },
  Sum: {
    1: { name: "dataPoints", kind: m("Point"), repeated: true },
    2: { name: "aggregationTemporality", kind: "uint" },
    3: { name: "isMonotonic", kind: "bool" },
  },
  Point: {
    2: { name: "startTimeUnixNano", kind: "fixed64" },
    3: { name: "timeUnixNano", kind: "fixed64" },
    4: { name: "asDouble", kind: "double" },
    6: { name: "asInt", kind: "sfixed64" },
    7: { name: "attributes", kind: m("KeyValue"), repeated: true },
  },
  LogsRequest: { 1: { name: "resourceLogs", kind: m("ResourceLogs"), repeated: true } },
  ResourceLogs: {
    1: { name: "resource", kind: m("Resource") },
    2: { name: "scopeLogs", kind: m("ScopeLogs"), repeated: true },
  },
  ScopeLogs: {
    1: { name: "scope", kind: m("Scope") },
    2: { name: "logRecords", kind: m("LogRecord"), repeated: true },
  },
  LogRecord: {
    1: { name: "timeUnixNano", kind: "fixed64" },
    5: { name: "body", kind: m("AnyValue") },
    6: { name: "attributes", kind: m("KeyValue"), repeated: true },
    11: { name: "observedTimeUnixNano", kind: "fixed64" },
  },
  Resource: { 1: { name: "attributes", kind: m("KeyValue"), repeated: true } },
  Scope: { 1: { name: "name", kind: "string" }, 2: { name: "version", kind: "string" } },
  KeyValue: { 1: { name: "key", kind: "string" }, 2: { name: "value", kind: m("AnyValue") } },
  AnyValue: {
    1: { name: "stringValue", kind: "string" },
    3: { name: "intValue", kind: "int64" },
    4: { name: "doubleValue", kind: "double" },
  },
};

function readVarint(buffer: Buffer, at: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  for (let index = at; index < buffer.length; index += 1) {
    const byte = buffer[index] as number;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [value, index + 1];
    shift += 7n;
  }
  throw new Error("a varint runs past the end");
}

function decode(message: string, buffer: Buffer): Record<string, unknown> {
  const fields = SCHEMA[message];
  if (!fields) throw new Error(`no schema for ${message}`);
  const out: Record<string, unknown> = {};
  let at = 0;
  while (at < buffer.length) {
    const [key, afterKey] = readVarint(buffer, at);
    const number = Number(key >> 3n);
    const wire = Number(key & 7n);
    const field = fields[number];
    let raw: bigint | Buffer;
    if (wire === 0) {
      [raw, at] = readVarint(buffer, afterKey);
    } else if (wire === 1) {
      raw = buffer.subarray(afterKey, afterKey + 8);
      at = afterKey + 8;
    } else if (wire === 2) {
      const [length, start] = readVarint(buffer, afterKey);
      raw = buffer.subarray(start, start + Number(length));
      at = start + Number(length);
    } else {
      throw new Error(`wire type ${wire} of ${message} field ${number}`);
    }
    if (!field) throw new Error(`${message} has no field ${number}`);
    const value = readValue(field.kind, raw);
    if (field.repeated)
      out[field.name] = [...((out[field.name] as unknown[] | undefined) ?? []), value];
    else out[field.name] = value;
  }
  return out;
}

function readValue(kind: Kind, raw: bigint | Buffer): unknown {
  if (typeof kind === "object") return decode(kind.message, raw as Buffer);
  if (kind === "string") return (raw as Buffer).toString("utf8");
  if (kind === "fixed64") return (raw as Buffer).readBigUInt64LE().toString();
  if (kind === "sfixed64") return (raw as Buffer).readBigInt64LE().toString();
  if (kind === "double") return (raw as Buffer).readDoubleLE();
  if (kind === "int64") return BigInt.asIntN(64, raw as bigint).toString();
  if (kind === "bool") return raw === 1n;
  return Number(raw);
}

export function readOtlpRequest(signal: "metrics" | "logs", bytes: Buffer): any {
  return decode(signal === "metrics" ? "MetricsRequest" : "LogsRequest", bytes);
}
