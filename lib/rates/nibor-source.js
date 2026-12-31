import { createRequire } from "node:module";
import { parseMorningReport, renderRatePage } from "./nibor-sb1.js";
import { describeError, isQuotaError } from "./update-status.js";

const require = createRequire(import.meta.url);
export const primaryUrl = "https://www.sparebank1.no/content/dam/SB1/bank/sor-norge/markedsrapporter/markets/daglig_oppdatering/morgenmelding_valuta.pdf";
const reportsUrl = "https://www.sparebank1.no/nb/nord-norge/privat/sparing/investering/rapporter.html";

// Only accept the bank's own published report link. PDF filenames change and
// sometimes disagree with the date printed inside the document.
function mirrorUrl(html) {
  const links = new Set();
  for (const [, attrs, title] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const label = title.replace(/<[^>]*>|&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
    if (!/Morgenrapport (?:SB1|SpareBank 1) Markets\b/i.test(label)) continue;
    const href = attrs.match(/(?:^|\s)href\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    const url = new URL(href, reportsUrl);
    if (url.origin !== new URL(reportsUrl).origin || url.username || url.password) continue;
    if (!/^\/(?:content\/sites\/sb1\/)?nb\/nord-norge\/privat\/sparing\/investering\/rapporter\/_jcr_content\/[\w./-]+\.pdf$/i.test(url.pathname)) continue;
    links.add(url.origin + url.pathname);
  }
  if (links.size !== 1) throw new Error("Ingen entydig morgenrapport hos SB1 Nord-Norge.");
  return [...links][0];
}

async function get(url, accept, signal) {
  const response = await fetch(url, {
    signal,
    headers: {
      Accept: accept,
      "User-Agent": "Mozilla/5.0 (compatible; MarketDashboardPWA/1.0)",
      "Cache-Control": "no-cache",
    },
  });
  if (!response.ok) {
    const error = new Error("SB1 svarte med HTTP " + response.status + ".");
    error.status = response.status;
    throw error;
  }
  if (response.url && new URL(response.url).origin !== new URL(primaryUrl).origin)
    throw new Error("Uventet domene for SB1-rapporten.");
  return response;
}

async function readReport(url, signal) {
  const response = await get(url, "application/pdf", signal);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-")
    throw new Error("SB1 leverte ikke PDF.");
  const parse = require("pdf-parse/lib/pdf-parse.js");
  const { text } = await parse(bytes, { max: 1, pagerender: renderRatePage });
  if (!text?.trim()) throw new Error("Tom PDF fra SB1.");
  return text;
}

export async function fetchNibor(now) {
  const options = { confirmedSb1Table: process.env.NIBOR_SB1_CONFIRMED_TABLE === "true" };
  let primaryError, text;
  try {
    text = await readReport(primaryUrl, AbortSignal.timeout(8000));
  } catch (error) {
    if (isQuotaError(error) || error.status === 429 || error.status === 403) throw error;
    primaryError = error;
  }
  if (!primaryError) {
    try {
      return { ...parseMorningReport(text, now, options), url: primaryUrl };
    } catch (error) {
      // The mirror distributes the same research. It cannot resolve a
      // disputed fixing, an ambiguous tenor or an unconfirmed table.
      if (!error.staleReport) throw error;
      primaryError = error;
    }
  }

  try {
    const signal = AbortSignal.timeout(10000);
    const index = await get(reportsUrl, "text/html", signal);
    const url = mirrorUrl(await index.text());
    const backup = await readReport(url, signal);
    return { ...parseMorningReport(backup, now, options), url };
  } catch (error) {
    const failure = new Error("SB1 Sør-Norge – " + describeError(primaryError).slice(0, 110) +
      " SB1 Nord-Norge – " + describeError(error).slice(0, 140));
    if (isQuotaError(error)) failure.status = 402;
    throw failure;
  }
}
