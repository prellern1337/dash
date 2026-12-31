// pdf-parse's default renderer joins adjacent cells on the same baseline.
// Keep the first page's row boundaries, including gaps between numeric cells.
export async function renderRatePage(page) {
  const { items } = await page.getTextContent({ normalizeWhitespace: true });
  const rows = [];
  for (const item of items.sort((a, b) => b.transform[5] - a.transform[5])) {
    if (!item.str.trim()) continue;
    const y = item.transform[5];
    if (!rows.length || rows.at(-1).y - y > 1.5) rows.push({ y, cells: [] });
    rows.at(-1).cells.push(item);
  }
  return rows.map(({ cells }) => {
    let line = "", end = -Infinity;
    for (const { str, width, transform } of cells.sort((a, b) => a.transform[4] - b.transform[4])) {
      const x = transform[4];
      if (x - end > 1) line += " ";
      line += str;
      end = x + width;
    }
    return line.trim();
  }).join("\n");
}

const months = "januar februar mars april mai juni juli august september oktober november desember".split(" ");
const weekdays = "søndag mandag tirsdag onsdag torsdag fredag lørdag".split(" ");
const oslo = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" });
const dayMs = 86_400_000;
const iso = ms => new Date(ms).toISOString().slice(0, 10);

// Norwegian settlement calendar. Easter Sunday by the Gregorian computus.
function bankingDay(ms) {
  const d = new Date(ms);
  if ([0, 6].includes(d.getUTCDay())) return false;
  if (["01-01", "05-01", "05-17", "12-24", "12-25", "12-26"].includes(iso(ms).slice(5))) return false;
  const year = d.getUTCFullYear();
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19*a + b - Math.floor(b/4) - Math.floor((b - Math.floor((b+8)/25) + 1)/3) + 15) % 30;
  const correction = (32 + 2*(b%4) + 2*Math.floor(c/4) - h - c%4) % 7;
  const easter = Date.UTC(year, 2, 22 + h + correction - 7*Math.floor((a + 11*h + 22*correction)/451));
  return ![-3, -2, 1, 39, 50].includes((ms - easter) / dayMs);
}

function numericDate([, day, month, year]) {
  const ms = Date.UTC(+year, +month - 1, +day);
  if (new Date(ms).getUTCDate() !== +day || +month < 1 || +month > 12)
    throw new Error("Ugyldig NIBOR-dato.");
  return ms;
}

function dates(text, now) {
  const reports = new Set();
  const reportText = text.replace(/\b(?:fiksing|fixing|observasjons)\s*dato\b/gi, "");
  for (const [, weekday, day, month, year] of text.matchAll(/\b(mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag)\s+(\d{1,2})\.\s*([a-z]+)\s+(20\d\d)\b/gi)) {
    const ms = numericDate([null, day, months.indexOf(month.toLowerCase()) + 1, year]);
    if (weekdays[new Date(ms).getUTCDay()] !== weekday.toLowerCase())
      throw new Error("Feil ukedag for NIBOR-rapporten.");
    reports.add(ms);
  }
  for (const match of reportText.matchAll(/\b(?:rapport)?dato[:\s]+(\d{1,2})[./-](\d{1,2})[./-](20\d\d)\b/gi))
    reports.add(numericDate(match));
  const [report] = reports;
  if (reports.size !== 1 || !bankingDay(report))
    throw new Error("Mangler entydig bankdag for NIBOR-rapporten.");
  if (iso(report) !== oslo.format(now)) {
    const error = new Error("NIBOR-rapporten er ikke fra i dag i Oslo (" + iso(report) + ").");
    error.staleReport = iso(report) < oslo.format(now);
    throw error;
  }

  // A morning report precedes the normal noon fixing. Keep this assumption
  // visible, and reject an explicit fixing date if it contradicts it.
  let previous = report - dayMs;
  while (!bankingDay(previous)) previous -= dayMs;
  const labels = [...text.matchAll(/\b(?:fiksing|fixing|observasjons)\s*dato\b/gi)];
  const fixes = [...text.matchAll(/\b(?:fiksing|fixing|observasjons)\s*dato[:\s]+(\d{1,2})[./-](\d{1,2})[./-](20\d\d)\b/gi)];
  if (labels.length !== fixes.length || fixes.some(m => numericDate(m) !== previous))
    throw new Error("Uventet eller ugyldig fiksingsdato for 3M NIBOR.");
  return { reportDate: iso(report), observedDate: iso(previous),
    dateBasis: fixes.length ? "explicit" : "previous_nok_business_day" };
}

function rate(token) {
  if (!/^\d{1,2}[,.]\d{2}$/.test(token)) throw new Error("Ugyldig tallformat for 3M NIBOR.");
  const value = Number(token.replace(",", "."));
  if (!(value > 0 && value < 20)) throw new Error("3M NIBOR utenfor gyldig intervall.");
  return value;
}

function comments(text) {
  // Match a reported level, never search ahead for the next percentage.
  const quotes = [];
  const pattern = /(?<![\w.,])(?:3\s*m(?:nd\.?)?\s+NIBOR|NIBOR\s+3\s*m(?:nd\.?)?)(?!\w)\s*(?:(?:var|er|ble)\s+)?(?:(?:(?:opp|ned|steg|falt)\s+\d+\s*(?:bp|basispunkt(?:er)?)|u?endret|stabil|fikset|satt)\s+)?(?:på|til|=|:)?\s*(\d{1,2}[.,]\d{2})\s*%/gi;
  for (const m of text.matchAll(pattern)) {
    const before = text.slice(Math.max(0, m.index - 90), m.index).split(/[.!?;]|\bKommentar\b/i).at(-1);
    if (/forvent|prognos|anslag|estimat|termin|fremtid|framover|swap|venter|mål|spår|historisk|snitt/i.test(before)) continue;
    const after = text.slice(m.index + m[0].length);
    if (/^\s*(?:i morgen|neste|innen|ved utgangen|om \d|i fjor|forrige|(?:per |den )?\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/i.test(after))
      throw new Error("Uavklart periode for 3M NIBOR.");
    quotes.push(rate(m[1]));
  }
  return quotes;
}

function labelledRows(lines) {
  const values = [];
  for (const [i, line] of lines.entries()) {
    if (!/^NIBOR\s*\(NO\)\s/i.test(line)) continue;
    const headings = (lines[i - 1] || "").replace(/^(?:valuta|løpetid|tenor)\s+/i, "");
    const tenor = /\b(\d+)\s*(mnd|m|år|uker?)\b\.?/gi;
    const tenors = [...headings.matchAll(tenor)];
    const cells = line.replace(/^NIBOR\s*\(NO\)\s+/i, "").split(" ");
    const targets = tenors.flatMap((m, j) => m[1] === "3" && /^m/i.test(m[2]) ? [j] : []);
    if (targets.length !== 1 || cells.length !== tenors.length ||
        headings.replace(tenor, "").trim())
      throw new Error("Uklart kolonneoppsett for NIBOR (NO).");
    if (!cells.every(cell => /^(-|\d{1,2}[,.]\d{2})$/.test(cell)))
      throw new Error("Ugyldig NIBOR-rad.");
    values.push(rate(cells[targets[0]]));
  }
  return values;
}

function nokColumn(lines) {
  const values = [];
  for (const [i, line] of lines.entries()) {
    if (!/^Korte og lange renter\s*\(swap\)(?: Aksjeindekser)?$/i.test(line)) continue;
    const header = lines[i + 1] || "";
    const row = lines[i + 2] || "";
    // Reject shifted columns, missing cells and a different currency.
    const h = header.match(/^Valuta 3 mnd 1 år 3 år 5 år( 7 år 10 år)?(?: Land Indeks\b.*)?$/i);
    if (!h || !/^NOK /.test(row)) continue;
    const cells = row.replace(/ Norge OSEBX\b.*/i, "").split(" ").slice(1);
    if (cells.length !== (h[1] ? 6 : 4) || !cells.every(s => /^\d{1,2}[,.]\d{2}$/.test(s))) continue;
    values.push(rate(cells[0]));
  }
  if (values.length > 1) throw new Error("Flere NOK-tabeller i NIBOR-rapporten.");
  return values[0];
}

export function parseMorningReport(pdfText, now, { confirmedSb1Table = false } = {}) {
  const lines = String(pdfText || "").replace(/\0/g, " ").replace(/N1BOR/gi, "NIBOR")
    .split(/\r?\n/).map(s => s.trim().replace(/\s+/g, " ")).filter(Boolean);
  const text = lines.join("\n");
  if (!/\bMorgenrapport\b/i.test(text) || !/Renter og Valuta/i.test(text))
    throw new Error("Ukjent rapport for 3M NIBOR.");
  const timing = dates(text, now);
  const levels = comments(text);
  const named = labelledRows(lines);
  const nok = nokColumn(lines);
  const quotes = new Set([...levels, ...named, nok].filter(v => v !== undefined));
  if (quotes.size > 1) throw new Error("Motstridende verdier for 3M NIBOR.");
  if (!quotes.size) throw new Error("Fant ikke 3M NIBOR med sikker løpetid i SB1-rapporten.");
  let method = nok == null ? "sb1_comment" : "sb1_comment_checked";
  if (named.length) method = "sb1_nibor_row";
  if (!levels.length && !named.length) {
    if (confirmedSb1Table !== true)
      throw new Error("SB1 viser NOK 3 mnd " + nok.toFixed(2).replace(".", ",") +
        " % i rapporten " + timing.reportDate + ". Tallet er ikke bekreftet som 3M NIBOR.");
    method = "sb1_nok_3m";
  }
  return { ...timing, value: [...quotes][0], method };
}
