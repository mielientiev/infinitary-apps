import type { OtlpSignal } from "./usageReportFormats";

/**
 * The OTLP/HTTP JSON bodies `claudeCodeBodies` builds, written as the
 * protobuf messages a collector's gRPC export service takes
 * (opentelemetry-proto collector/{metrics,logs}/v1). Only the fields those
 * bodies hold are written; the field numbers are the proto files'.
 */

type JsonValue = { stringValue: string } | { intValue: string } | { doubleValue: number };
type JsonKeyValue = { key: string; value: JsonValue };
type JsonResource = { attributes: JsonKeyValue[] };
type JsonScope = { name: string; version: string };
type JsonPoint = {
  attributes: JsonKeyValue[];
  startTimeUnixNano: string;
  timeUnixNano: string;
  asDouble?: number;
  asInt?: string;
};
type JsonMetric = {
  name: string;
  unit: string;
  description: string;
  sum: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: JsonPoint[] };
};
type JsonLogRecord = {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  body: JsonValue;
  attributes: JsonKeyValue[];
};
type MetricsBody = {
  resourceMetrics: {
    resource: JsonResource;
    scopeMetrics: { scope: JsonScope; metrics: JsonMetric[] }[];
  }[];
};
type LogsBody = {
  resourceLogs: {
    resource: JsonResource;
    scopeLogs: { scope: JsonScope; logRecords: JsonLogRecord[] }[];
  }[];
};

const VARINT = 0;
const FIXED64 = 1;
const LENGTH_DELIMITED = 2;

function varint(value: bigint): Buffer {
  let rest = BigInt.asUintN(64, value);
  const bytes: number[] = [];
  while (rest >= 0x80n) {
    bytes.push(Number(rest & 0x7fn) | 0x80);
    rest >>= 7n;
  }
  bytes.push(Number(rest));
  return Buffer.from(bytes);
}

const tag = (field: number, wire: number) => varint(BigInt((field << 3) | wire));

function message(field: number, content: Buffer): Buffer {
  return Buffer.concat([tag(field, LENGTH_DELIMITED), varint(BigInt(content.length)), content]);
}

const text = (field: number, value: string) => message(field, Buffer.from(value, "utf8"));

function fixed64(field: number, value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, value));
  return Buffer.concat([tag(field, FIXED64), bytes]);
}

function double(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return Buffer.concat([tag(field, FIXED64), bytes]);
}

const flag = (field: number, value: boolean) =>
  value ? Buffer.concat([tag(field, VARINT), varint(1n)]) : Buffer.alloc(0);

const number = (field: number, value: number) =>
  value === 0 ? Buffer.alloc(0) : Buffer.concat([tag(field, VARINT), varint(BigInt(value))]);

function anyValue(value: JsonValue): Buffer {
  if ("stringValue" in value) return text(1, value.stringValue);
  if ("intValue" in value) return Buffer.concat([tag(3, VARINT), varint(BigInt(value.intValue))]);
  return double(4, value.doubleValue);
}

/** A repeated KeyValue field: one entry per attribute under `field`. */
const keyValues = (field: number, entries: JsonKeyValue[]) =>
  Buffer.concat(
    entries.map((entry) =>
      message(field, Buffer.concat([text(1, entry.key), message(2, anyValue(entry.value))])),
    ),
  );

const resource = (value: JsonResource) => keyValues(1, value.attributes);
const scope = (value: JsonScope) => Buffer.concat([text(1, value.name), text(2, value.version)]);

function point(value: JsonPoint): Buffer {
  return Buffer.concat([
    fixed64(2, BigInt(value.startTimeUnixNano)),
    fixed64(3, BigInt(value.timeUnixNano)),
    ...(value.asDouble !== undefined ? [double(4, value.asDouble)] : []),
    ...(value.asInt !== undefined ? [fixed64(6, BigInt(value.asInt))] : []),
    keyValues(7, value.attributes),
  ]);
}

function metric(value: JsonMetric): Buffer {
  const sum = Buffer.concat([
    ...value.sum.dataPoints.map((each) => message(1, point(each))),
    number(2, value.sum.aggregationTemporality),
    flag(3, value.sum.isMonotonic),
  ]);
  return Buffer.concat([
    text(1, value.name),
    text(2, value.description),
    text(3, value.unit),
    message(7, sum),
  ]);
}

function logRecord(value: JsonLogRecord): Buffer {
  return Buffer.concat([
    fixed64(1, BigInt(value.timeUnixNano)),
    message(5, anyValue(value.body)),
    keyValues(6, value.attributes),
    fixed64(11, BigInt(value.observedTimeUnixNano)),
  ]);
}

/** One signal's JSON body as its gRPC export request; traces have no writer here. */
export function encodeOtlpRequest(signal: Exclude<OtlpSignal, "traces">, body: unknown): Buffer {
  if (signal === "metrics")
    return Buffer.concat(
      (body as MetricsBody).resourceMetrics.map((each) =>
        message(
          1,
          Buffer.concat([
            message(1, resource(each.resource)),
            ...each.scopeMetrics.map((scoped) =>
              message(
                2,
                Buffer.concat([
                  message(1, scope(scoped.scope)),
                  ...scoped.metrics.map((one) => message(2, metric(one))),
                ]),
              ),
            ),
          ]),
        ),
      ),
    );
  return Buffer.concat(
    (body as LogsBody).resourceLogs.map((each) =>
      message(
        1,
        Buffer.concat([
          message(1, resource(each.resource)),
          ...each.scopeLogs.map((scoped) =>
            message(
              2,
              Buffer.concat([
                message(1, scope(scoped.scope)),
                ...scoped.logRecords.map((one) => message(2, logRecord(one))),
              ]),
            ),
          ),
        ]),
      ),
    ),
  );
}
