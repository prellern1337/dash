// Only used for the public market series. No user, portfolio or auth data.
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { getCache } from "@vercel/functions";

const DAY = 86_400_000;
const OVERLAP = 120_000;
const PAGE = 500;
const inflight = new Map();
const RATE_DATASETS = new Set(["nibor", "stibor", "swaps"]);

export const SERIES_COLUMNS = "id,metric_key,value,observed_date,fetched_at,unit,source_name,source_url";
export const RATE_COLUMNS = SERIES_COLUMNS + ",source_document,status,message";
export const SWAP_COLUMNS = "id,metric_key,value,observed_date,fetched_at,source_name,source_url,status,message,method:raw->>method,build:raw->>build";
export const NEWS_COLUMNS = "id,metric_key,value,observed_date,fetched_at,source_name,source_url,source_document,raw";

function runtimeCache() {
  try { return getCache({ namespace: "dash-series-v1" }); }
  catch { return null; }
}

function identity(options) {
  const {name, keys, columns, source, ok, limit, daily} = options;
  const hash = createHash("sha256").update(JSON.stringify([
    process.env.SUPABASE_URL, keys, columns, source, ok, limit, daily,
    ...(options.statuses || options.sharedLimit ? [options.statuses, options.sharedLimit] : [])
  ])).digest("hex");
  return name + "-" + hash;
}

async function restore(cache, key) {
  try {
    const packed = await cache?.get(key);
    if (packed) return JSON.parse(gunzipSync(Buffer.from(packed, "base64")));
  } catch { console.warn('market-cache-read', key.split('-')[0]); }
  return null;
}

async function save(cache, key, snapshot, tag) {
  const packed = gzipSync(JSON.stringify(snapshot), {level: 3}).toString("base64");
  if (packed.length >= 1_950_000) {
    console.warn("market-cache-size", key.split("-")[0], packed.length);
    return;
  }
  try { await cache?.set(key, packed, { ttl: 86400, ...(tag ? { tags: [tag] } : {}) }); }
  catch { console.warn("market-cache-write", key.split("-")[0]); }
}

function query(client, opts, keys) {
  let q = client.from("market_metrics").select(opts.columns);
  q = keys.length === 1 ? q.eq("metric_key", keys[0]) : q.in("metric_key", keys);
  if (opts.ok) q = q.eq("status", "ok");
  if (opts.statuses) q = q.in("status", opts.statuses);
  if (opts.source) q = q.eq("source_name", opts.source);
  if (opts.cutoff) q = q.gte("observed_date", opts.cutoff);
  return q;
}

async function read(q, stats) {
  const { data, error, status } = await q;
  if (error) {
    if (status === 402) throw Object.assign(new Error("Datatjenesten er midlertidig sperret."), {status:402});
    throw error;
  }
  if (!Array.isArray(data)) throw new Error("Ugyldig markedssvar");
  stats.calls++;
  stats.bytes += Buffer.byteLength(JSON.stringify(data));
  return data;
}

async function loadFull(client, opts, stats) {
  const load = keys => {
    const q = query(client, opts, keys);
    if (opts.daily) q.order("observed_date", { ascending: false });
    return read(q.order("fetched_at", { ascending: false })
      .order("id", { ascending: false }).limit(opts.limit), stats);
  };
  // Yields share one window across sources. Price histories need one per symbol.
  if (opts.sharedLimit) return load(opts.keys);
  // Fail before fanning out if the service has refused access.
  const first = await load([opts.keys[0]]);
  const rest = await Promise.all(opts.keys.slice(1).map(key => load([key])));
  return [first, ...rest].flat();
}

async function changes(client, opts, since, stats) {
  // created_at is the insertion time, including for late historical backfills.
  const rows = [];
  for (let from = 0; from < PAGE * 4; from += PAGE) {
    const page = await read(query(client, opts, opts.keys)
      .gte("created_at", new Date(since - OVERLAP).toISOString())
      .order("created_at").order("id").range(from, from + PAGE - 1), stats);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
  // An exceptional bulk load is cheaper and safer to rebuild in full.
  return null;
}

function combine(opts, old, added) {
  const unique = new Map();
  for (const row of [...old, ...added]) {
    if (!opts.cutoff || row.observed_date >= opts.cutoff) unique.set(row.id, row);
  }
  const field = opts.daily ? "observed_date" : "fetched_at";
  const newestFirst = (a,b) => Date.parse(b[field]) - Date.parse(a[field]) ||
    Date.parse(b.fetched_at) - Date.parse(a.fetched_at) || b.id.localeCompare(a.id);
  if (opts.sharedLimit) return [...unique.values()].sort(newestFirst).slice(0,opts.limit);
  const groups = new Map(opts.keys.map(k => [k, []]));
  for (const row of unique.values()) groups.get(row.metric_key)?.push(row);
  return [...groups.values()].flatMap(rows => rows.sort(newestFirst).slice(0,opts.limit));
}

async function sync(client, opts, key, cache, now, tag) {
  const stats = { dataset: opts.name, mode: "full", calls: 0, bytes: 0 };
  const prior = await restore(cache, key);
  let rows;
  if (prior && now >= prior.checked && now - prior.rebuilt < DAY) {
    const delta = await changes(client, opts, prior.checked, stats);
    if (delta) {
      stats.mode = "delta";
      rows = combine(opts, prior.rows, delta);
      if (delta.length) await save(cache, key, { ...prior, checked: now, rows }, tag);
    }
  }
  if (!rows) {
    rows = await loadFull(client, opts, stats);
    await save(cache, key, { checked: now, rebuilt: now, rows }, tag);
  }
  if (process.env.VERCEL) console.info("market-read", JSON.stringify(stats));
  return {rows, stats};
}

// The revision is read from the primary database, not from the regional cache.
// A correction and its new revision commit atomically. Old in-flight reads can
// only write the old generation, even if a cache invalidation races their save.
async function rateRevision(client, dataset, stats) {
  const rows = await read(client.from("dash_rate_cache_revisions")
    .select("revision").eq("dataset", dataset).limit(1), stats);
  const revision = rows[0]?.revision;
  if (typeof revision !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(revision)) {
    throw new Error("Missing or invalid rate cache revision");
  }
  return revision;
}

export async function marketRows(client, opts, {cache=runtimeCache(), now=Date.now(), response}={}) {
  const baseKey = identity(opts);
  const rate = RATE_DATASETS.has(opts.name);
  const probe = {calls: 0, bytes: 0};
  const key = rate ? baseKey + "-" + await rateRevision(client, opts.name, probe) : baseKey;
  const tag = rate ? baseKey : undefined;
  if (!inflight.has(key)) {
    const task = sync(client, opts, key, cache, now, tag).finally(() => inflight.delete(key));
    inflight.set(key, task);
  }
  const {rows, stats} = await inflight.get(key);
  response?.setHeader?.("X-Dash-Read-Bytes", String(stats.bytes + probe.bytes));
  response?.setHeader?.("X-Dash-Read-Mode", stats.mode);
  if (rate && process.env.VERCEL) console.info("market-revision-read", JSON.stringify({dataset: opts.name, ...probe}));
  return rows;
}

export async function invalidateMarket(opts, {cache=runtimeCache()}={}) {
  const key = identity(opts);
  if (!cache) return;
  // The database generation guarantees freshness; tag expiry additionally
  // reclaims obsolete snapshots across regions. Remove the pre-upgrade key too.
  if (RATE_DATASETS.has(opts.name)) await cache.expireTag(key);
  await cache.delete(key);
}
