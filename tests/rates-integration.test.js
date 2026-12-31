import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import rates from "../api/rates.js";

const require = createRequire(import.meta.url);
const parser = require.resolve("pdf-parse/lib/pdf-parse.js");
async function update(t, type, fail = [], quota = false, niborBody, tableConfirmed = false, checkEnv) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T17:12Z") });
  const env = {
    NIBOR_SB1_CONFIRMED_TABLE: String(tableConfirmed),
    ...(checkEnv ? { VERCEL_ENV: checkEnv } : {}),
    SUPABASE_URL: "https://fixture.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "fixture",
  };
  for (const [k, v] of Object.entries(env)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    });
  }
  const original = require.cache[parser];
  require.cache[parser] = {
    loaded: true,
    exports: async (_pdf, options) => {
      assert.equal(options.max, 1);
      assert.equal(typeof options.pagerender, "function");
      const body = niborBody ?? "3 mnd NIBOR var uendret på 4.55 %";
      return { text: "Morgenrapport Renter og Valuta\nmandag 21. desember 2026\n" + body };
    },
  };
  t.after(() => {
    if (original) require.cache[parser] = original;
    else delete require.cache[parser];
  });
  const calls = [], writes = [], sources = [];
  t.mock.method(globalThis, "fetch", async (input, options = {}) => {
    const u = new URL(input);
    if (u.hostname === "fixture.invalid") {
      calls.push(options.method);
      if (options.method === "POST") {
        const [row] = JSON.parse(options.body);
        writes.push({ row, select: u.searchParams.get("select") });
      }
      if (quota)
        return Response.json(
          { code: "exceed_egress_quota", message: "Quota exceeded" },
          { status: 402 },
        );
      if (options.method === "POST")
        return Response.json(JSON.parse(options.body), { status: 201 });
      return Response.json([{ value: 4.1 }]);
    }
    const key = u.hostname === "www.sparebank1.no" ? "nibor" : "stibor";
    sources.push(key);
    if (fail.includes(key)) return new Response("", { status: 502 });
    if (key === "nibor") return new Response("%PDF-fixture");
    return new Response("Interbank Rate 2.02 2.01 percent");
  });
  const res = {
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      this.body = body;
    },
  };
  const action = checkEnv ? "check-nibor" : "update";
  await rates({ query: { action, type } }, res);
  return { ...res, calls, writes, sources };
}
for (const [fail, code, status] of [
  [[], 200, "ok"],
  [["nibor"], 207, "partial"],
  [["stibor"], 207, "partial"],
  [["nibor", "stibor"], 500, "error"],
]) {
  test("rates API failures: " + (fail.join(", ") || "none"), async (t) => {
    const r = await update(t, "all", fail);
    assert.equal(r.code, code, JSON.stringify(r.body));
    assert.equal(r.body.status, status);
    assert.equal(r.calls.filter((m) => m === "POST").length, 2);
    for (const item of r.body.results) {
      const failed = fail.includes(item.key.split("_")[0]);
      assert.equal(item.httpStatus, failed ? 500 : 200);
      if (failed) {
        assert.match(item.message, /502/);
        assert.equal(item.latestGood.value, 4.1);
      } else assert.equal(item.saved.status, "ok");
    }
  });
}
for (const type of ["nibor", "stibor"])
  test(type + " single failure", async (t) => {
    const r = await update(t, type, [type]);
    assert.equal(r.code, 500);
    assert.equal(r.body.status, "error");
  });
test("quota stops after one attempted write per rate", async (t) => {
  const r = await update(t, "all", [], true);
  assert.equal(r.code, 503, JSON.stringify(r.body));
  assert.deepEqual(r.calls, ["POST", "POST"]);
  for (const item of r.body.results)
    assert.match(item.message, /exceed_egress_quota/);
});
test("workflow checks exit status with offline curl", () => {
  const yaml = readFileSync(
    new URL("../.github/workflows/update-rates.yml", import.meta.url),
    "utf8",
  );
  const shell = yaml.split("run: |\n")[1].replace(/^          /gm, "");
  const results = ["nibor_3m", "stibor_3m"].map((key) => ({
    key,
    httpStatus: 200,
    status: "ok",
  }));
  const ok = { status: "ok", results };
  const incident = {
    status: "partial",
    results: results.map(({ key }) => ({
      key,
      httpStatus: 500,
      status: "error",
      message: "[object Object]",
    })),
  };
  for (const [code, body, exit] of [
    [200, ok, 0],
    [207, incident, 1],
    [207, ok, 1],
    [500, ok, 1],
    [200, { ...ok, status: "partial" }, 1],
    [
      200,
      { ...ok, results: [results[0], { ...results[1], status: "error" }] },
      1,
    ],
    [
      200,
      { ...ok, results: [results[0], { ...results[1], httpStatus: 500 }] },
      1,
    ],
    [200, null, 1],
    [0, null, 1],
  ]) {
    const run = spawnSync(
      "bash",
      [
        "-eo",
        "pipefail",
        "-c",
        `curl(){ [[ "$CODE" != 0 ]] || return 7; printf '%s' "$BODY" > "$body"; printf '%s' "$CODE"; }\n` +
          shell,
      ],
      {
        env: {
          PATH: process.env.PATH,
          CODE: String(code),
          BODY: JSON.stringify(body),
        },
        encoding: "utf8",
      },
    );
    assert.equal(run.status, exit, run.stdout + run.stderr);
    if (body === incident) assert.match(run.stdout, /NIBOR/i);
  }
});

test("NIBOR success uses one source, one compact write and no history read", async (t) => {
  const r = await update(t, "nibor");
  assert.equal(r.code, 200);
  assert.deepEqual(r.sources, ["nibor"]);
  assert.deepEqual(r.calls, ["POST"]);
  const [{ row, select }] = r.writes;
  assert.equal(select, "id,created_at");
  assert.equal(row.observed_date, "2026-12-18");
  assert.equal(row.value, 4.55);
  assert.deepEqual(row.raw, {
    method: "sb1_comment", report_date: "2026-12-21", date_basis: "previous_nok_business_day",
  });
});

test("missing NIBOR level preserves PR 23 partial status and STIBOR success", async (t) => {
  const r = await update(t, "all", [], false, "Markedets forventning til 3m Nibor 5.00 %");
  assert.equal(r.code, 207);
  assert.equal(r.body.status, "partial");
  const [nibor, stibor] = r.body.results;
  assert.equal(nibor.httpStatus, 500);
  assert.match(nibor.message, /3M NIBOR/);
  assert.equal(stibor.httpStatus, 200);
  assert.deepEqual(r.sources.sort(), ["nibor", "stibor"]);
  assert.equal(r.calls.filter(x => x === "GET").length, 2);
  assert.equal(r.writes.length, 2);
  const { row, select } = r.writes.find(x => x.row.metric_key === "nibor_3m");
  assert.equal(select, "id,created_at");
  assert.equal(row.status, "error");
  assert.equal(row.value, null);
  assert.equal(row.observed_date, null);
});

for (const confirmed of [false, true]) {
  test("SB1 table confirmation setting " + confirmed, async (t) => {
    const body = [
      "Korte og lange renter (swap)",
      "Valuta 3 mnd 1 år 3 år 5 år 7 år 10 år",
      "NOK 4,51 4,66 4,77 4,33 4,28 4,17",
      "Markedets forventning til 3m NIBOR",
    ].join("\n");
    const r = await update(t, "nibor", [], false, body, confirmed);
    assert.equal(r.code, confirmed ? 200 : 500);
    assert.deepEqual(r.sources, ["nibor"]);
    assert.equal(r.writes.length, 1);
    const [{ row }] = r.writes;
    assert.equal(row.value, confirmed ? 4.51 : null);
    assert.equal(row.status, confirmed ? "ok" : "error");
    if (confirmed) assert.equal(row.raw.method, "sb1_nok_3m");
    else {
      assert.match(row.message, /NOK 3 mnd 4,51 %.*ikke bekreftet/);
      assert.equal(row.observed_date, null);
    }
  });
}

for (const [environment, body, code] of [
  ["preview", "3 mnd NIBOR på 4,55 %", 200],
  ["preview", "Markedets forventning til 3m Nibor", 422],
  ["production", "3 mnd NIBOR på 4,55 %", 404],
]) {
  test("check-nibor never uses Supabase, HTTP " + code, async t => {
    const r = await update(t, "nibor", [], false, body, false, environment);
    assert.equal(r.code, code);
    assert.deepEqual(r.calls, []);
    assert.deepEqual(r.sources, code === 404 ? [] : ["nibor"]);
    if (code !== 404) assert.equal(r.body.dryRun, true);
    if (code === 200) assert.equal(r.body.result.value, 4.55);
  });
}
