import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const sql = await readFile(new URL("../db/rate-cache-revisions.sql",import.meta.url),"utf8");

test("database revisions change transactionally only for affected rate datasets",async t=>{
  const db=new PGlite();t.after(()=>db.close());
  await db.exec(`create role anon; create role authenticated;
    create role service_role bypassrls;
    create table public.market_metrics(id int primary key, metric_key text, value numeric, observed_date date, status text);
    grant select,insert,update,delete on public.market_metrics to service_role;`);
  await db.exec(sql);
  const revisions=async()=>Object.fromEntries((await db.query("select dataset,revision from public.dash_rate_cache_revisions")).rows.map(r=>[r.dataset,r.revision]));
  const initial=await revisions();
  await db.exec(sql);
  assert.deepEqual(await revisions(),initial,"reinstall is idempotent");
  await db.exec(`insert into market_metrics values
    (1,'nibor_3m',4.2,'2026-09-01','ok'),
    (2,'swap_nok_3y',4.1,'2026-09-01','ok'),
    (3,'stibor_3m',2.1,'2026-09-01','ok'),
    (4,'watch_a',100,'2026-09-01','ok'),
    (5,'swap_sek_10y',3.1,'2026-09-01','ok');`);
  assert.deepEqual(await revisions(),initial,"ordinary inserts use delta");
  await db.exec("update market_metrics set value=101 where id=4");
  assert.deepEqual(await revisions(),initial,"unrelated datasets unaffected");
  await db.exec("update market_metrics set value=4.3,observed_date='2026-08-31' where id=1");
  const a=await revisions();
  assert.notEqual(a.nibor,initial.nibor);assert.equal(a.swaps,initial.swaps);assert.equal(a.stibor,initial.stibor);
  await db.exec("update market_metrics set status='error' where id in (2,5)");
  const b=await revisions();
  assert.notEqual(b.swaps,a.swaps);assert.equal(b.nibor,a.nibor);assert.equal(b.stibor,a.stibor);
  await db.exec("begin; delete from market_metrics where id=3; rollback;");
  assert.deepEqual(await revisions(),b,"rollback does not invalidate");
  await db.exec("set role service_role; delete from market_metrics where id=3; reset role;");
  const c=await revisions();
  assert.notEqual(c.stibor,b.stibor);assert.equal(c.swaps,b.swaps);
  await db.exec("update market_metrics set metric_key='stibor_3m' where id=1");
  const d=await revisions();
  assert.notEqual(d.nibor,c.nibor);assert.notEqual(d.stibor,c.stibor);assert.equal(d.swaps,c.swaps);
  await db.exec("set role service_role");
  assert.equal((await db.query("select revision from public.dash_rate_cache_revisions")).rows.length,3);
  await assert.rejects(db.exec("update public.dash_rate_cache_revisions set revision=gen_random_uuid()"),/permission denied/);
  await db.exec("reset role; set role anon");
  await assert.rejects(db.query("select * from public.dash_rate_cache_revisions"),/permission denied/);
  await db.exec("reset role; truncate market_metrics");
  const e=await revisions();
  for(const k of Object.keys(e)) assert.notEqual(e[k],d[k]);
});

test("actual Dash rate handlers return corrected history on the very next read",async t=>{
  const db=new PGlite();t.after(()=>db.close());
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create table market_metrics(id text primary key, metric_key text, value numeric,
      observed_date date, fetched_at timestamptz, created_at timestamptz, status text, source_name text);`);
  await db.exec(sql);
  const now=new Date(), wrong=now.toISOString().slice(0,10);
  const corrected=new Date(now.getTime()-86400000).toISOString().slice(0,10);
  const created=new Date(now.getTime()-86400000*10).toISOString();
  await db.query(`insert into market_metrics values
    ('1','nibor_3m',4.2,$1,$2,$2,'ok','Test'),
    ('2','stibor_3m',2.2,$1,$2,$2,'ok','Trading Economics Sweden Interbank Rate'),
    ('3','swap_nok_3y',4.1,$1,$2,$2,'ok','Test')`,[wrong,created]);
  const oldUrl=process.env.SUPABASE_URL, oldKey=process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL="https://rate-integration.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY="fixture";
  t.after(()=>{
    if(oldUrl===undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL=oldUrl;
    if(oldKey===undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY=oldKey;
  });
  t.mock.method(globalThis,"fetch",async input=>{
    const u=new URL(input);
    assert.equal(u.hostname,"rate-integration.supabase.co");
    const q=u.searchParams;
    if(u.pathname.endsWith("/dash_rate_cache_revisions")){
      return Response.json((await db.query("select revision from public.dash_rate_cache_revisions where dataset=$1",[q.get("dataset").slice(3)])).rows);
    }
    assert.ok(u.pathname.endsWith("/market_metrics"));
    const rows=(await db.query("select * from market_metrics")).rows.map(r=>({...r,
      observed_date:r.observed_date.toISOString().slice(0,10),fetched_at:r.fetched_at.toISOString(),created_at:r.created_at.toISOString(),value:Number(r.value)}));
    return Response.json(rows.filter(r=>q.get("metric_key").includes(r.metric_key)
      && (!q.has("source_name")||r.source_name===q.get("source_name").slice(3))
      && (!q.has("created_at")||r.created_at>=q.get("created_at").slice(4))));
  });
  const {default:rates}=await import("../api/rates.js");
  const {default:swaps}=await import("../api/swaps.js");
  async function read(handler,url){
    const res={headers:{},setHeader(k,v){this.headers[k]=v;},status(code){this.code=code;return this;},json(body){this.body=body;}};
    await handler({url,method:"GET"},res);assert.equal(res.code,200,JSON.stringify(res.body));return res;
  }
  const nibor=()=>read(rates,"/api/rates?type=nibor");
  const stibor=()=>read(rates,"/api/rates?type=stibor");
  const swap=()=>read(swaps,"/api/swaps");
  assert.equal((await nibor()).body.history[0].date,wrong);
  assert.equal((await stibor()).body.history[0].date,wrong);
  assert.equal((await swap()).body.history.NOK["3 Yr"][0].date,wrong);
  await db.query("update market_metrics set observed_date=$1,value=value+0.1 where id in ('1','3')",[corrected]);
  const n=await nibor(), s=await swap(), st=await stibor();
  assert.deepEqual(n.body.history,[{date:corrected,value:4.3}]);
  assert.deepEqual(s.body.history.NOK["3 Yr"],[{date:corrected,value:4.2}]);
  assert.equal(n.headers["X-Dash-Read-Mode"],"full");
  assert.equal(s.headers["X-Dash-Read-Mode"],"full");
  assert.equal(st.headers["X-Dash-Read-Mode"],"delta");
  assert.equal(st.body.history[0].date,wrong);
  assert.equal((await nibor()).headers["X-Dash-Read-Mode"],"delta");
});
