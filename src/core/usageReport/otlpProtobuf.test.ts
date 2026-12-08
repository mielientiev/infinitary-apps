import { describe, expect, it } from "vitest";
import { readOtlpRequest } from "../../../tests/helpers/otlpProtobufReader";
import { encodeOtlpRequest } from "./otlpProtobuf";
import { claudeCodeBodies, type ReportedRow } from "./usageReportFormats";

/**
 * The usage report's gRPC writer (docs/usage-report.md, "gRPC"): a company
 * collector reads the bodies `claudeCodeBodies` builds as protobuf, and a
 * value must come back as it went in. Rule: reading an export request gives
 * back exactly the JSON body it was written from.
 */

const AT = Date.parse("2026-12-07T21:30:00.123Z");

const ROW: ReportedRow = {
  taskId: "task-1",
  accountId: "acct-custom",
  provider: "Example Anthropic",
  model: "claude-opus-4-5",
  modelSource: null,
  input: 1200,
  output: 340,
  cacheRead: 8000,
  cacheWrite: null,
  cost: 0.0123,
  at: AT,
  role: "crewmate",
  workKind: "fix",
};

describe("the OTLP protobuf writer", () => {
  it("writes a logs request as the proto files lay it out", () => {
    const body = {
      resourceLogs: [
        {
          resource: { attributes: [{ key: "a", value: { stringValue: "b" } }] },
          scopeLogs: [
            {
              scope: { name: "s", version: "1" },
              logRecords: [
                {
                  timeUnixNano: "1",
                  observedTimeUnixNano: "2",
                  body: { stringValue: "x" },
                  attributes: [],
                },
              ],
            },
          ],
        },
      ],
    };
    // Worked out by hand from the proto files: request, resource, scope and record lengths in turn.
    const expected = [
      "0a2f", // resource_logs, 47 bytes
      "0a0a", // resource, 10 bytes
      "0a08" + "0a0161" + "1203" + "0a0162", // attribute a = "b"
      "1221", // scope_logs, 33 bytes
      "0a06" + "0a0173" + "120131", // scope s version 1
      "1217", // log record, 23 bytes
      "09" + "0100000000000000", // time_unix_nano 1
      "2a03" + "0a0178", // body "x"
      "59" + "0200000000000000", // observed_time_unix_nano 2
    ].join("");
    expect(encodeOtlpRequest("logs", body).toString("hex")).toBe(expected);
  });

  it("gives back the cost and event bodies a custom connection's call makes", () => {
    const bodies = claudeCodeBodies([ROW], { "user.email": "dev@example.com" }, AT - 5_000, {
      "user.email": "dev@example.com",
    });
    expect(readOtlpRequest("metrics", encodeOtlpRequest("metrics", bodies.metrics))).toEqual(
      bodies.metrics,
    );
    expect(readOtlpRequest("logs", encodeOtlpRequest("logs", bodies.logs))).toEqual(bodies.logs);
  });

  it("sends a row's model, provider and cost as the collector reads them", () => {
    const { metrics } = claudeCodeBodies([ROW], {}, AT - 5_000);
    const read = readOtlpRequest("metrics", encodeOtlpRequest("metrics", metrics));
    const cost = read.resourceMetrics[0].scopeMetrics[0].metrics[0];
    expect(cost.name).toBe("claude_code.cost.usage");
    expect(cost.sum.dataPoints[0].asDouble).toBe(0.0123);
    const labels = Object.fromEntries(
      cost.sum.dataPoints[0].attributes.map((entry: any) => [entry.key, entry.value.stringValue]),
    );
    expect(labels.model).toBe("claude-opus-4-5");
    expect(labels.provider).toBe("Example Anthropic");
  });
});

/** A small seeded generator (mulberry32), so every run tries the same cases. */
function seeded(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)] as T;
  return { next, below, pick };
}

const WORDS = [
  "",
  "model",
  "Example Anthropic",
  "日本語のモデル",
  "emoji 🚀 ok",
  'quote " and \\ slash',
];
const BIG = 2n ** 64n;

describe("the OTLP protobuf writer over many bodies", () => {
  it("reads back every value of 400 generated requests", () => {
    const random = seeded(20261207);
    const text = () => {
      const kind = random.below(10);
      // Lengths either side of 127 and 16,383 cross the length prefix's byte count.
      if (kind === 0) return "x".repeat(random.pick([126, 127, 128, 16_383, 16_384, 20_000]));
      return random.pick(WORDS);
    };
    const value = () => {
      const kind = random.below(3);
      if (kind === 0) return { stringValue: text() };
      if (kind === 1) {
        const signed = BigInt(random.below(2 ** 30)) * BigInt(random.below(2 ** 30)) * 8n;
        return { intValue: String(random.next() < 0.5 ? -signed : signed) };
      }
      return { doubleValue: random.pick([0, -0.5, 1e-300, 1.7976931348623157e308, random.next()]) };
    };
    const attributes = () =>
      Array.from({ length: random.below(5) }, () => ({ key: text(), value: value() }));
    const nanos = () =>
      String((BigInt(random.below(2 ** 32)) * BigInt(random.below(2 ** 32))) % BIG);
    const resource = () => ({ attributes: attributes() });
    const scope = () => ({ name: text(), version: text() });
    for (let round = 0; round < 400; round += 1) {
      const metrics = {
        resourceMetrics: Array.from({ length: random.below(3) }, () => ({
          resource: resource(),
          scopeMetrics: Array.from({ length: random.below(3) }, () => ({
            scope: scope(),
            metrics: Array.from({ length: random.below(3) }, () => ({
              name: text(),
              unit: text(),
              description: text(),
              sum: {
                aggregationTemporality: 1,
                isMonotonic: true,
                dataPoints: Array.from({ length: random.below(4) }, () => ({
                  attributes: attributes(),
                  startTimeUnixNano: nanos(),
                  timeUnixNano: nanos(),
                  ...(random.next() < 0.5
                    ? { asDouble: random.pick([0, -2.5, random.next() * 1e6]) }
                    : {
                        asInt: String(
                          BigInt(random.below(2 ** 31)) *
                            BigInt(random.pick([-1, 1, 4_294_967_296])),
                        ),
                      }),
                })),
              },
            })),
          })),
        })),
      };
      const logs = {
        resourceLogs: Array.from({ length: random.below(3) }, () => ({
          resource: resource(),
          scopeLogs: Array.from({ length: random.below(3) }, () => ({
            scope: scope(),
            logRecords: Array.from({ length: random.below(4) }, () => ({
              timeUnixNano: nanos(),
              observedTimeUnixNano: nanos(),
              body: { stringValue: text() },
              attributes: attributes(),
            })),
          })),
        })),
      };
      expect(readOtlpRequest("metrics", encodeOtlpRequest("metrics", metrics))).toEqual(
        stripEmpty(metrics),
      );
      expect(readOtlpRequest("logs", encodeOtlpRequest("logs", logs))).toEqual(stripEmpty(logs));
    }
  });
});

/**
 * What a reader gives for a body with empty lists: a repeated field with no
 * entries is not on the wire, so its key is absent rather than `[]`.
 */
function stripEmpty(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(stripEmpty);
  if (typeof body !== "object" || body === null) return body;
  return Object.fromEntries(
    Object.entries(body).flatMap(([key, value]) =>
      Array.isArray(value) && value.length === 0 ? [] : [[key, stripEmpty(value)]],
    ),
  );
}
