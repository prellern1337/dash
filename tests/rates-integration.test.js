import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import rates from "../api/rates.js";

const require = createRequire(import.meta.url);
const parser = require.resolve("pdf-parse/lib/pdf-parse.js");
async function update(t, type, fail = [], quota = false) {
  const env = {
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
    exports: async () => ({ text: "3 mnd NIBOR var uendret på 4.55 %" }),
  };
  t.after(() => {
    if (original) require.cache[parser] = original;
    else delete require.cache[parser];
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, options = {}) => {
    const u = new URL(input);
    if (u.hostname === "fixture.invalid") {
      calls.push(options.method);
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
    if (fail.includes(key)) return new Response("", { status: 502 });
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
  await rates({ query: { action: "update", type } }, res);
  return { ...res, calls };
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
