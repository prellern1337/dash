import test from "node:test";
import assert from "node:assert/strict";
import {
  callApiHandler,
  summarizeRates,
  reportUpdateFailure,
} from "../lib/rates/update-status.js";
import { checkRateUpdate } from "../scripts/check-rate-update.mjs";
const keys = ["nibor_3m", "stibor_3m"];
const ok = async (_, res) => res.status(200).json({ status: "ok" });
const bad = async (_, res) =>
  res.status(200).json({ status: "error", message: "source failed" });
async function run(a, b) {
  const results = await Promise.all([
    callApiHandler(a, keys[0]),
    callApiHandler(b, keys[1]),
  ]);
  const summary = summarizeRates(results);
  return { ...summary, results };
}
for (const [name, a, b, code, status] of [
  ["full success", ok, ok, 200, "ok"],
  ["partial success", ok, bad, 207, "partial"],
  ["total failure", bad, bad, 500, "error"],
  [
    "quota failure",
    async () => {
      throw { code: "exceed_egress_quota", message: "quota exceeded" };
    },
    bad,
    503,
    "error",
  ],
]) {
  test(name, async () => {
    const result = await run(a, b);
    assert.equal(result.httpStatus, code);
    assert.equal(result.status, status);
    assert.equal(
      checkRateUpdate(code, JSON.stringify(result), () => {}),
      code === 200,
    );
  });
}
test("quota skips all additional database calls", async () => {
  let calls = 0;
  const result = await callApiHandler(
    (_, response) =>
      reportUpdateFailure({
        error: { message: "exceed_egress_quota" },
        response,
        metricKey: keys[0],
        insertMetric: () => {
          calls++;
        },
        getLatestMetric: () => {
          calls++;
        },
        row: {},
      }),
    keys[0],
  );
  assert.equal(calls, 0);
  assert.equal(result.httpStatus, 503);
  assert.match(result.message, /quota/);
});
test("failed error write preserves original error", async () => {
  let reads = 0;
  const result = await callApiHandler(
    (_, response) =>
      reportUpdateFailure({
        error: new Error("source failed"),
        response,
        metricKey: keys[0],
        insertMetric: async () => {
          throw { message: "exceed_egress_quota" };
        },
        getLatestMetric: () => {
          reads++;
        },
        row: {},
      }),
    keys[0],
  );
  assert.equal(reads, 0);
  assert.equal(result.message, "source failed");
  assert.match(result.historyError, /quota/);
  assert.equal(result.httpStatus, 503);
});
test("normal failure preserves history write and latest good", async () => {
  let writes = 0;
  const result = await callApiHandler(
    (_, response) =>
      reportUpdateFailure({
        error: new Error("source failed"),
        response,
        metricKey: keys[0],
        insertMetric: async () => {
          writes++;
        },
        getLatestMetric: async () => ({ latestGood: { value: 4.5 } }),
        row: {},
      }),
    keys[0],
  );
  assert.equal(writes, 1);
  assert.equal(result.latestGood.value, 4.5);
  assert.equal(result.httpStatus, 500);
});
test("malformed, legacy partial and duplicate results fail closed", () => {
  for (const [code, body] of [
    [200, "not json"],
    [207, '{"status":"partial"}'],
    [
      200,
      JSON.stringify({
        status: "ok",
        results: [
          { key: keys[0], httpStatus: 200, status: "ok" },
          { key: keys[0], httpStatus: 200, status: "ok" },
        ],
      }),
    ],
  ])
    assert.equal(
      checkRateUpdate(code, body, () => {}),
      false,
    );
});
test("failed latest-good read retains source failure", async () => {
  const result = await callApiHandler(
    (_, response) =>
      reportUpdateFailure({
        error: new Error("source failed"),
        response,
        metricKey: keys[0],
        insertMetric: async () => {},
        getLatestMetric: async () => {
          throw { code: "PGRST001", message: "read failed" };
        },
        row: {},
      }),
    keys[0],
  );
  assert.equal(result.message, "source failed");
  assert.match(result.historyError, /PGRST001.*read failed/);
  assert.equal(result.httpStatus, 500);
});
