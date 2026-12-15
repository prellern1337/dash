import test from "node:test";
import assert from "node:assert/strict";
import insider from "../api/insider-trades.js";
import yields from "../api/yields.js";
import { insertMetric } from "../lib/supabase.js";

// Exercise the handlers through supabase-js. No external requests or credentials.
function mockDatabase(t) {
  const oldUrl = process.env.SUPABASE_URL;
  const oldKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = "https://dash-fixture.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "example";
  t.after(() => {
    if (oldUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = oldUrl;
    if (oldKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = oldKey;
  });
  const db = { rows: [], calls: [], blocked: false };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.hostname, "dash-fixture.supabase.co");
    const q = url.searchParams;
    db.calls.push(q);
    if (db.blocked) return Response.json({message:"restricted"}, {status:402});
    const rows = init.method === "POST"
      ? JSON.parse(init.body).map(row => ({...row,id:"stored",created_at:"2026-01-01"}))
      : db.rows.filter(row => q.get("metric_key").includes(row.metric_key)
        && (!q.has("status") || q.get("status").includes(row.status))
        && (!q.has("created_at") || row.created_at >= q.get("created_at").slice(4)))
        .sort((a,b) => b.fetched_at.localeCompare(a.fetched_at)).slice(0,Number(q.get("limit")));
    const select = q.get("select");
    if (select === "*") return Response.json(rows);
    return Response.json(rows.map(row => Object.fromEntries(select.split(",").map(field => {
      const match = field.match(/^(\w+):raw->(\w+)$/);
      return match ? [match[1],row.raw?.[match[2]] ?? null] : [field,row[field]];
    }))));
  });
  return db;
}

async function request(handler) {
  const res = {headers:{},setHeader(k,v){this.headers[k]=v;},
    status(code){this.code=code;return this;},json(body){this.body=body;}};
  await handler({url:"/api/test"},res);
  return res;
}

const today = new Date().toISOString().slice(0,10);
const yesterday = new Date(Date.now()-86400000).toISOString();
test("insider read retains numbers, source links, partial rows, deduplication and late inserts", async t=>{
  const db = mockDatabase(t);
  const row = {id:"a", metric_key:"insider_trade",status:"ok",created_at:yesterday,
    fetched_at:yesterday,observed_date:today,source_url:"https://example.org/12",
    source_document:"Example ASA",raw:{messageId:"12",issuerId:"ABC",issuerName:"Example ASA",
      messageDate:today,type:"Kjøp",personRole:"CEO",shares:2500,pricePerShare:12.75,
      rowText:"X".repeat(8000),rawSnippet:"unnecessary"}};
  db.rows.push(row,{...row,id:"b"},{...row,id:"bad",status:"error",raw:{issuerId:"ERR"}});
  const first=await request(insider);
  assert.equal(first.code,200);
  assert.equal(first.body.week.length,1);
  const [trade]=first.body.latest;
  assert.equal(trade.pricePerShare,12.75);
  assert.equal(trade.shares,2500);
  assert.equal(trade.companyDisplay,"ABC");
  assert.equal(trade.messageUrl,row.source_url);
  assert.equal(trade.title,row.source_document);
  assert.equal(trade.personRole,"CEO");
  assert.equal(first.headers["X-Dash-Read-Mode"],"full");
  assert.ok(Number(first.headers["X-Dash-Read-Bytes"])<2000);
  const warm=await request(insider);
  assert.deepEqual(warm.body.week,first.body.week);
  assert.equal(warm.headers["X-Dash-Read-Bytes"],"2");
  db.rows.push({...row,id:"new",created_at:new Date().toISOString(),status:"partial",
    raw:{...row.raw,messageId:"13",pricePerShare:null}});
  const update=await request(insider);
  assert.equal(update.body.week.length,2);
  assert.equal(update.body.latest[0].status,"partial");
  assert.equal(update.body.latest[0].pricePerShare,null);
  assert.ok(db.calls.every(q=>q.get("status")==="in.(ok,partial)"));
  assert.ok(db.calls.every(q=>!/(^|,)(raw|\*)(,|$)|rowText|rawSnippet/.test(q.get("select"))));
  db.blocked=true;
  assert.equal((await request(insider)).code,402);
});

test("yield read keeps the combined cap, report period and newer error state", async t=>{
  const db=mockDatabase(t);
  const base={id:"y1",metric_key:"yield_union_office",value:4.75,raw:{period:"Q3 2026"},
    status:"ok",source_url:"https://example.org/q3",created_at:yesterday,fetched_at:yesterday};
  db.rows.push(base,{...base,id:"y2",metric_key:"yield_newsec_office",value:4.25,
    raw:{},source_document:"Rapport Q2 2026"});
  const first=await request(yields);
  assert.equal(first.body.data.office.average,4.5);
  assert.equal(first.body.data.office.sources.union.period,"Q3 2026");
  assert.equal(first.body.data.office.sources.newsec.period,"Q2 2026");
  assert.equal(db.calls.length,1);
  assert.equal(db.calls[0].get("limit"),"200");
  const same=await request(yields);
  assert.deepEqual(same.body.data,first.body.data);
  assert.equal(same.headers["X-Dash-Read-Mode"],"delta");
  assert.equal(same.headers["X-Dash-Read-Bytes"],"2");
  const now=new Date().toISOString();
  db.rows.push({...base,id:"y3",created_at:now,fetched_at:now,status:"error",message:"Unavailable"});
  const changed=await request(yields);
  assert.equal(changed.body.data.office.sources.union.status,"error");
  assert.equal(changed.body.data.office.average,4.25);
  db.blocked=true;
  assert.equal((await request(yields)).code,402);
});

test("compact inserts retain original data without requesting it back",async t=>{
  const db=mockDatabase(t);
  const input={metric_key:"insider_trade",raw:{shares:430,pricePerShare:70,rowText:"sample"}};
  const row=await insertMetric(input,{compact:true});
  assert.deepEqual(row,{...input,id:"stored",created_at:"2026-01-01"});
  assert.equal(db.calls[0].get("select"),"id,created_at");
});
