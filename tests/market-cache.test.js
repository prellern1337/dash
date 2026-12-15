import test from "node:test";
import assert from "node:assert/strict";
import { marketRows, SERIES_COLUMNS } from "../lib/market-cache.js";
import { createClient } from "@supabase/supabase-js";

const t0 = Date.parse("2026-11-08T12:00:00Z");
const stamp = ms => new Date(t0 + ms).toISOString();
function fixture(name) {
  const entries = new Map(), calls = [];
  const cache = { get: async key => entries.get(key), set: async (k, v) => entries.set(k, v) };
  const opts = {name, keys:["watch_a","watch_b"], columns: SERIES_COLUMNS, daily:true,
    cutoff:"2026-01-01", ok:true, limit:1000};
  const rows = [];
  let blocked = false;
  function add(id, name, value, date, created, fetched=created) {
    rows.push({id:String(id), metric_key:name, value, status:"ok", raw:{}, observed_date:date,
      created_at:stamp(created),fetched_at:stamp(fetched)});
  }
  const client = createClient("https://mock.supabase.co", "mock", {
    auth:{persistSession:false, autoRefreshToken:false},
    global:{fetch:async url => {
      const params = new URL(url).searchParams;
      calls.push(params);
      if (blocked) return Response.json({message:"restricted"}, {status:402});
      const data = rows.filter(x => params.get("metric_key").includes(x.metric_key)
        && x.observed_date >= params.get("observed_date").slice(4)
        && x.created_at >= (params.get("created_at")?.slice(4) || "")
        && x.status==="ok");
      const from = Number(params.get("offset") || 0);
      const fields = params.get("select").split(",");
      return Response.json(data.slice(from,from+Number(params.get("limit"))).map(x =>
        Object.fromEntries(fields.map(k => [k,x[k]]))));
    }}
  });
  const read = (time, options=opts) => marketRows(client,options,{cache,now:t0+time});
  return { calls,rows,entries,opts,read,add,block: v=>{blocked=v;} };
}

test("a warm read makes one delta request, late backfills use created_at and duplicates are merged", async()=>{
  const f=fixture("late");
  f.add(1,"watch_a",10,"2026-03-12",-500000);
  f.add(2,"watch_b",11,"2026-04-01",-1000);
  const start = await f.read(0);
  assert.equal(start.length,2);
  assert.ok(f.calls.every(q=>!q.get("select").includes("*") && !q.get("select").includes("raw")));
  f.add(3,"watch_a",20,"2026-02-10",1000,-7000000);
  const rows=await f.read(1800000);
  assert.equal(f.calls.length,3);
  assert.equal(f.calls[2].get("created_at"),"gte."+stamp(-120000));
  assert.deepEqual(rows.map(r=>r.value),[10,20,11]);
  assert.equal((await f.read(3600000,{...f.opts,cutoff:"2026-04-01"})).length,1);
  assert.equal(f.calls.length,4);
});

test("a failed probe stops cold fan-out and a rejected delta never replaces good rows",async()=>{
  const f=fixture("quota");
  f.add(1,"watch_a",10,"2026-03-12",-500000);
  f.block(true);
  await assert.rejects(f.read(0),{status:402});
  assert.equal(f.calls.length,1);
  assert.equal(f.entries.size,0);
  f.block(false);
  const [a,b]=await Promise.all([f.read(1000),f.read(1000)]);
  assert.deepEqual(a,b);
  assert.equal(f.calls.length,3);
  const saved=[...f.entries.values()][0];
  f.block(true);
  await assert.rejects(f.read(1800000),{status:402});
  assert.equal([...f.entries.values()][0],saved);
  f.block(false);
  assert.equal((await f.read(3600000))[0].value,10);
});

test("daily reconciliation picks up edits and deletions, even with continuous inserts",async()=>{
  const f=fixture("correct");
  f.add(1,"watch_a",10,"2026-03-12",-500000);
  f.add(2,"watch_b",20,"2026-03-12",-500000);
  await f.read(0);
  f.rows[0].value=12;
  f.rows.splice(1,1);
  f.add(3,"watch_a",16,"2026-03-13",300000);
  await f.read(1800000);
  assert.deepEqual((await f.read(86400000)).map(r=>r.value),[12,16]);
  assert.ok(!f.calls.at(-1).has("created_at"));
});

test("large backfills are paged; results are capped per instrument",async()=>{
  const f=fixture("pages");
  await f.read(0);
  for(let i=0;i<1005;i++) f.add(i,"watch_a",i,"2026-03-10",i*1000);
  f.add(1051,"watch_b",4,"2026-03-10",1300000);
  const rows=await f.read(1800000);
  assert.equal(rows.length,1001);
  assert.equal(rows[0].value,1004);
  assert.equal(rows.at(-1).value,4);
  assert.equal(f.calls.at(-1).get("offset"),"1000");
});

test("one shared window evicts the oldest observation across keys on late inserts", async()=>{
  const f=fixture("global");
  const opts={...f.opts,sharedLimit:true,daily:false,limit:2};
  f.add(1,"watch_a",1,"2026-02-02",-500000);
  f.add(2,"watch_b",2,"2026-02-03",-400000);
  await f.read(0,opts);
  assert.equal(f.calls.length,1);
  f.add(3,"watch_b",3,"2026-02-04",1000);
  assert.deepEqual((await f.read(1800000,opts)).map(r=>r.value),[3,2]);
  assert.equal(f.calls.length,2);
  // The normal per-instrument read must not reuse the shared window.
  await f.read(1801000,{...opts,sharedLimit:false});
  assert.equal(f.calls.length,4);
});
