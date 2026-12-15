import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { marketRows, invalidateMarket, RATE_COLUMNS } from "../lib/market-cache.js";

const t = Date.parse("2026-12-15T12:00:00Z");
const opts = {name:"nibor", keys:["nibor_3m"], columns:RATE_COLUMNS, limit:600};
const revisions = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
function setup() {
  const entries = new Map(), calls = [];
  const tags=new Map(), expired=[];
  const cache = {get:async k=>entries.get(k),set:async(k,v,opts)=>{
    entries.set(k,v); tags.set(k,opts.tags || []);
  },delete:async k=>entries.delete(k),expireTag:async tag=>{
    expired.push(tag);
    for(const [k,v] of tags) if(v.includes(tag)) entries.delete(k);
  }};
  const row = {id:"1",metric_key:"nibor_3m",value:4.2,status:"ok",observed_date:"2026-09-01",
    fetched_at:"2026-09-02T00:00:00Z",created_at:"2026-09-02T00:00:00Z"};
  const db = {revision:revisions[0],rows:[row],blocked:false,hold:null};
  const client = createClient("https://rates-fixture.supabase.co", "mock", {
    auth:{persistSession:false,autoRefreshToken:false},
    global:{fetch:async url=>{
      const u=new URL(url), q=u.searchParams;
      calls.push({path:u.pathname,q});
      if (u.pathname.endsWith("/dash_rate_cache_revisions")) {
        if(db.blocked) return Response.json({message:"quota"},{status:402});
        return Response.json(db.revision ? [{revision:db.revision}] : []);
      }
      assert.ok(u.pathname.endsWith("/market_metrics"));
      const data=db.rows.filter(r=>q.get("metric_key").includes(r.metric_key)
        && (!q.has("created_at") || r.created_at>=q.get("created_at").slice(4)));
      const response=Response.json(data);
      if (db.hold) {const hold=db.hold; db.hold=null; await hold();}
      return response;
    }}
  });
  const read=(ms=0,options=opts,response)=>marketRows(client,options,{cache,now:t+ms,response});
  return {db,read,calls,entries,cache,expired};
}

test("first rate read after direct correction rebuilds; ordinary rate reads stay incremental",async()=>{
  const f=setup();
  assert.equal((await f.read())[0].value,4.2);
  await f.read(300000);
  assert.equal(f.calls.filter(x=>x.path.endsWith("/market_metrics")).at(-1).q.has("created_at"),true);
  f.db.rows[0].value=4.3;
  f.db.rows[0].observed_date="2026-08-31";
  f.db.revision=revisions[1];
  const next=await f.read(600000);
  assert.equal(next[0].value,4.3);
  assert.equal(next[0].observed_date,"2026-08-31");
  assert.equal(f.calls.at(-1).q.has("created_at"),false);
  await f.read(900000);
  assert.equal(f.calls.at(-1).q.has("created_at"),true);
});

test("deletion and status edits cannot survive a revision change",async()=>{
  const f=setup();
  f.db.rows.push({...f.db.rows[0],id:"2",value:4.4});
  await f.read();
  f.db.rows[0].status="error";
  f.db.rows.pop();
  f.db.revision=revisions[1];
  const rows=await f.read(300000);
  assert.equal(rows.length,1);
  assert.equal(rows[0].status,"error");
});

test("a read that started before correction cannot repopulate the new cache generation",async()=>{
  const f=setup();
  let release, started;
  const pending=new Promise(r=>{release=r;});
  const entered=new Promise(r=>{started=r;});
  f.db.hold=()=>{started();return pending;};
  const old=f.read();
  await entered;
  f.db.rows[0].value=4.7;
  f.db.revision=revisions[1];
  try {assert.equal((await f.read(300000))[0].value,4.7);}
  finally {release();}
  await old;
  assert.equal((await f.read(600000))[0].value,4.7);
});

test("revision lookup fails closed on 402 or missing marker; unrelated caches need no marker",async()=>{
  const f=setup();
  await f.read();
  f.db.blocked=true;
  await assert.rejects(f.read(300000),{status:402});
  f.db.blocked=false;f.db.revision=null;
  await assert.rejects(f.read(300000),/revision/i);
  const before=f.calls.length;
  await f.read(300000,{...opts,name:"indices"});
  assert.equal(f.calls.length,before+1);
});

test("explicit swap-style invalidation expires only the matching dataset tag",async()=>{
  const f=setup();
  const unrelated={...opts,name:"indices"};
  await f.read();
  await f.read(0,unrelated);
  assert.equal(f.entries.size,2);
  await invalidateMarket(opts,{cache:f.cache});
  assert.equal(f.expired.length,1);
  assert.equal(f.entries.size,1);
  const before=f.calls.length;
  await f.read(300000,unrelated);
  assert.equal(f.calls.length,before+1);
  assert.equal(f.calls.at(-1).q.has("created_at"),true);
  await f.read(300000);
  assert.equal(f.calls.at(-1).q.has("created_at"),false);
});

test("normal warm rate traffic is one small revision read plus the existing empty delta",async()=>{
  const f=setup();
  await f.read();
  const headers={};
  const before=f.calls.length;
  await f.read(300000,opts,{setHeader:(k,v)=>{headers[k]=v;}});
  assert.equal(f.calls.length,before+2);
  assert.equal(f.calls.at(-2).q.get("select"),"revision");
  assert.equal(f.calls.at(-2).q.get("dataset"),"eq.nibor");
  assert.equal(f.calls.at(-1).q.has("created_at"),true);
  assert.equal(headers["X-Dash-Read-Mode"],"delta");
  assert.equal(Number(headers["X-Dash-Read-Bytes"]),JSON.stringify([{revision:revisions[0]}]).length+2);
});
