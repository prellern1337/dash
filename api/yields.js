export const config = { maxDuration: 60 };
import { getSupabaseAdmin } from "../lib/supabase.js";
import { marketRows } from "../lib/market-cache.js";
import updateYieldsHandler from "../lib/update-yields.js";
import { buildYieldView } from "../lib/yield-view.js";

const SOURCES = [
  { key: "union", label: "UNION" },
  { key: "newsec", label: "Newsec" },
  { key: "akershus", label: "Akershus" },
];

const SEGMENTS = [
  { key: "office", label: "Kontor" },
  { key: "retail", label: "Handel" },
  { key: "logistics", label: "Logistikk" },
];

function metricKey(source, segment) {
  return `yield_${source}_${segment}`;
}

async function fetchRows(response) {
  const keys = SOURCES.flatMap((source) => SEGMENTS.map((segment) => metricKey(source.key, segment.key)));

  const rows = await marketRows(getSupabaseAdmin(), {
    name: "yields", keys, sharedLimit: true, limit: 200,
    columns: "id,metric_key,fetched_at,value,status,message,source_name,source_url,source_document,period:raw->period",
  }, {response});
  return rows.map(({period, ...row}) => ({...row, raw:{period}}));
}

async function readYieldsHandler(request, response) {
  try {
    const rows = await fetchRows(response);

    const view = buildYieldView(rows);

    response.setHeader("Cache-Control", "no-store, max-age=0");
    response.status(200).json({
      ...view,
      sourceName: "Prime yield",
      fetchedAt: new Date().toISOString(),
    });
  } catch (error) {
    response.status(error?.status === 402 ? 402 : 500).json({
      status: "error",
      sourceName: "Prime yield",
      fetchedAt: new Date().toISOString(),
      message: error instanceof Error ? error.message : "Ukjent feil ved lesing av prime yield.",
    });
  }
}


export default async function handler(request, response) {
  const action =
    request.query?.action ||
    new URL(request.url || "https://local/api/yields", "https://local").searchParams.get("action");

  if (action === "update") {
    return updateYieldsHandler(request, response);
  }

  return readYieldsHandler(request, response);
}

