import test from "node:test";
import assert from "node:assert/strict";
import { parseMorningReport, renderRatePage } from "../lib/rates/nibor-sb1.js";

const date = "tirsdag 22. desember 2026";
const now = new Date("2026-12-22T17:12Z");
const table = [
  "Korte og lange renter (swap) Aksjeindekser",
  "Valuta 3 mnd 1 år 3 år 5 år Land Indeks I dag I går Endring",
  "NOK 4,72 4,99 4,78 4,56 Norge OSEBX 2 121 2 103 0,84 %",
  "USD 4,35 4,74 4,66 4,59",
].join("\n");
const chart = "Markedets forventning til 3m Nibor\nI dag 5,5 %";
const report = (body, day = date) => "Morgenrapport Renter og Valuta\n" + day + "\n" + body;
const parse = (body, options) => parseMorningReport(report(body), now, options);

test("SB1 22 Dec: the anonymous short rate and the chart are insufficient", () => {
  assert.throws(() => parse(table + "\n" + chart), /ikke bekreftet/i);
  assert.throws(() => parse(chart), /3M NIBOR/);
});

for (const [day, iso, observed, value, wording] of [
  ["fredag 29. august 2025", "2025-08-29", "2025-08-28", 4.28, "ned 1 basispunkt til"],
  ["onsdag 8. oktober 2025", "2025-10-08", "2025-10-07", 4.14, "stabil på"],
  ["fredag 24. oktober 2025", "2025-10-24", "2025-10-23", 4.19, "opp 1\nbasispunkt til"],
  ["onsdag 11. februar 2026", "2026-02-11", "2026-02-10", 4.16, "opp 2 basispunkter til"],
  ["torsdag 16. april 2026", "2026-04-16", "2026-04-15", 4.44, "ned 1 basispunkt til"],
  ["mandag 9. november 2026", "2026-11-09", "2026-11-06", 4.77, "endret på"],
]) {
  test("SB1 comment and first NOK column agree on " + iso, () => {
    const body = [table.replace("4,72", String(value).replace(".", ",")), chart,
      "USA 4.26 %. 3 mnd NIBOR " + wording + " " + value + " %."].join("\n");
    const result = parseMorningReport(report(body, day), new Date(iso + "T09:00Z"));
    assert.equal(result.value, value);
    assert.equal(result.reportDate, iso);
    assert.equal(result.observedDate, observed);
    assert.equal(result.dateBasis, "previous_nok_business_day");
    assert.equal(result.method, "sb1_comment_checked");
  });
}
for (const [day, iso, observed, row, value] of [
  ["fredag 18. desember 2026", "2026-12-18", "2026-12-17", "4,73 4,97 4,72 4,50", 4.73],
  [date, "2026-12-22", "2026-12-21", "4,72 4,99 4,78 4,56", 4.72],
]) {
  test("table-only reading is gated on " + iso, () => {
    const pdf = report(table.replace("4,72 4,99 4,78 4,56", row) + "\n" + chart, day);
    const at = new Date(iso + "T12:00Z");
    assert.throws(() => parseMorningReport(pdf, at), /ikke bekreftet/i);
    const r = parseMorningReport(pdf, at, { confirmedSb1Table: true });
    assert.equal(r.value, value);
    assert.equal(r.observedDate, observed);
    assert.equal(r.method, "sb1_nok_3m");
  });
}
test("explicit 3M, reverse notation, OCR, split text and decimal comma", () => {
  for (const s of ["3m N1BOR var uendret på 4,72 %", "NIBOR 3 mnd. = 4.72%",
    "3\u0000mnd.\nNIBOR steg 2 bp til 4,72 %", "3M NIBOR: 4,72 %"]) {
    assert.equal(parse(s).value, 4.72);
  }
});
test("NIBOR (NO) requires matching headings, including when columns move", () => {
  assert.equal(parse("1 mnd 3 mnd 6 mnd 12 mnd\nNIBOR (NO) 4,66 4,73 4,70 -").value, 4.73);
  assert.equal(parse("3 mnd 1 mnd 6 mnd\nNIBOR (NO) 4,73 4,66 4,70").value, 4.73);
  for (const h of ["", "1 mnd 2 mnd 6 mnd", "3 mnd 3 mnd 6 mnd", "1 mnd 3 mnd"]) {
    assert.throws(() => parse(h + "\nNIBOR (NO) 4,66 4,73 4,70"));
  }
});
for (const [index, body] of [
  "Prognose for\n3m NIBOR på 4.70 %", "3m NIBOR på 4.70 % neste år",
  "3m NIBOR på 4.70 % per 01.01.2026", "1,3 mnd NIBOR på 4.70 %",
  "13 mnd NIBOR på 4.70 %", "6 mnd NIBOR 4.77 % 3 mnd STIBOR 2.40 %",
  "3 mnd NIBOR. USA 10 år på 4.70 %", "NIBOR 6 mnd 3 mnd swap 4.20 %",
  "3 mnd NIBOR ventes å stige til 4.72 %", "Prognose for 3m Nibor på 5.00 %",
  "Markedets forventning til 3m Nibor 4,72 %", "3m Nibor opp 0,20 % til 4,72 %",
  "3m NIBOR på 4.722 %", "3m NIBOR på 20.00 %", "3m NIBOR på -1.50 %",
  "3m NIBOR på 4.72 % og 3m NIBOR på 4.73 %", table + "\n3m NIBOR på 4.77 %",
  table.replace("3 mnd", "6 mnd"), table.replace("4,72 ", ""), table.replace("NOK", "SEK"),
  table.replace("4,72", "-"), table.replace("4,72", "4,7"), table.replace("4,72", "4,72%"),
  table.replace("3 mnd 1 år", "1 år 3 mnd"), table.replace("Korte og lange renter (swap)", "Prognose"),
  table + "\n" + table.replace("4,72", "4,73"),
].entries()) {
  test("reject #" + index + " " + body.replace(/\s+/g, " ").slice(-72), () => {
    assert.throws(() => parse(body, { confirmedSb1Table: true }), /NIBOR/);
  });
}
test("Oslo clock, Norwegian holidays, explicit fixing date and calendar checks", () => {
  const text = "3m NIBOR på 4,72 %";
  const later = (day, stamp) => parseMorningReport(report(text, day), new Date(stamp));
  assert.equal(later(date, "2026-12-21T23:05Z").reportDate, "2026-12-22");
  assert.equal(later("mandag 28. desember 2026", "2026-12-28T08:00Z").observedDate, "2026-12-23");
  assert.equal(later("tirsdag 7. april 2026", "2026-04-07T08:00Z").observedDate, "2026-04-01");
  assert.equal(later("mandag 4. januar 2027", "2027-01-04T08:00Z").observedDate, "2026-12-31");
  assert.equal(parse("NIBOR fixingdato: 21.12.2026\n" + text).dateBasis, "explicit");
  assert.equal(parse("NIBOR fixing dato: 21.12.2026\n" + text).dateBasis, "explicit");
  assert.throws(() => parse("NIBOR fixingdato: 18.12.2026\n" + text));
  for (const bad of ["", "01.01.2020", "onsdag 22. desember 2026", "tirsdag 32. desember 2026",
    "onsdag 23. desember 2026", "mandag 21. desember 2026", date + "\nDato: 21.12.2026"]) {
    assert.throws(() => later(bad, now));
  }
  assert.throws(() => later("torsdag 24. desember 2026", "2026-12-24T12:00Z"));
  assert.equal(later("Dato: 22.12.2026", now).observedDate, "2026-12-21");
  assert.throws(() => parseMorningReport(date + "\n" + text, now));
});
test("PDF rows sorted by position and cell gaps preserved", async () => {
  const cell = (str, x, y, width) => ({ str, width, transform: [10,0,0,10,x,y] });
  const items = [cell("4,99",90,90,19), cell("NO",10,90,13), cell("K",23,90,7),
    cell("4,72",50,90.1,19), cell("3 mnd",50,105,28), cell("Valuta",10,105,28)];
  const rendered = await renderRatePage({ getTextContent: async () => ({items}) });
  assert.equal(rendered, "Valuta 3 mnd\nNOK 4,72 4,99");
});
