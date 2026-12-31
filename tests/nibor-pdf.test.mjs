// Build a small two-page PDF locally, without embedding any bank document.
import test from "node:test";
import assert from "node:assert/strict";
import parsePdf from "pdf-parse/lib/pdf-parse.js";
import { parseMorningReport, renderRatePage } from "../lib/rates/nibor-sb1.js";

import { fetchNibor, primaryUrl } from "../lib/rates/nibor-source.js";

function fixture(comment, date = "tirsdag 22. desember 2026") {
  const row = (y, ...cells) => cells.map((cell, i) =>
    'BT /F 9 Tf ' + (20 + i * 65) + ' ' + y + ' Td (' + cell + ') Tj ET\n'
  ).join("");
  const page = id => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 820] ' +
    '/Resources << /Font << /F 5 0 R >> >> /Contents ' + id + ' 0 R >>';
  const stream = data => '<< /Length ' + data.length + ' >>\nstream\n' + data + 'endstream';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>', page(6), page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    stream(row(740, "Morgenrapport Renter og Valuta") + row(720, date) +
      row(690, "Korte og lange renter (swap)") +
      row(660, "Valuta", "3 mnd", "1 år", "3 år", "5 år", "7 år", "10 år") +
      row(640, "NOK", "4,72", "4,99", "4,78", "4,56", "4,43", "4,33") +
      row(610, "Markedets forventning til 3m Nibor") + row(580, "Kommentar") +
      row(550, comment)),
    stream(row(700, "3m NIBOR på 5,99 %")),
  ];
  let pdf = "%PDF-1.4\n", offsets = "0000000000 65535 f \n";
  objects.forEach((object, i) => {
    offsets += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += (i + 1) + " 0 obj\n" + object + "\nendobj\n";
  });
  const count = objects.length + 1;
  const xref = pdf.length;
  pdf += "xref\n0 " + count + "\n" + offsets + "trailer\n<< /Size " + count +
    " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}

for (const [comment, expected] of [
  ["3 mnd NIBOR opp 1 basispunkt til 4.72 %", "sb1_comment_checked"],
  ["", /ikke bekreftet/],
  ["3 mnd NIBOR på 4,70 %", /Motstridende/],
]) {
  test("PDF cell positions and page boundary: " + (comment || "no comment"), async () => {
    const parsed = await parsePdf(fixture(comment), { max: 1, pagerender: renderRatePage });
    assert.equal(parsed.numpages, 2);
    assert.equal(parsed.numrender, 1);
    assert.doesNotMatch(parsed.text, /5,99/);
    const read = () => parseMorningReport(parsed.text, new Date("2026-12-22T11:15Z"));
    if (expected instanceof RegExp) assert.throws(read, expected);
    else {
      assert.equal(read().value, 4.72);
      assert.equal(read().method, expected);
    }
  });
}

const now = new Date("2026-12-22T13:12Z");
const mirrorPath = "/nb/nord-norge/privat/sparing/investering/rapporter/_jcr_content/par/background_container/bg-container/columns_grid_8628/column1content/download_617f/file.res/20261218.pdf";
const html = '<a href="' + mirrorPath + '"><span>Morgenrapport SB1 Markets (PDF)</span></a>';
const ok = () => fixture("3 mnd NIBOR på 4,72 %");
const old = () => fixture("3 mnd NIBOR på 4,72 %", "fredag 18. desember 2026");

function bank(t, replies) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.ok(opts.signal);
    calls.push(url);
    const reply = replies[calls.length - 1];
    assert.ok(reply, "unexpected source fetch");
    return typeof reply === "number" ? new Response("", { status: reply }) : new Response(reply);
  });
  return calls;
}
for (const [name, value] of [
  ["HTTP 502", 502], ["old report", old()], ["non-PDF", "web page"],
]) {
  test("SB1 mirror after " + name + " uses the date inside the PDF", async t => {
    const calls = bank(t, [value, html, ok()]);
    const result = await fetchNibor(now);
    assert.equal(result.value, 4.72);
    assert.equal(result.reportDate, "2026-12-22");
    assert.equal(result.observedDate, "2026-12-21");
    assert.equal(result.url, "https://www.sparebank1.no" + mirrorPath);
    assert.equal(calls.length, 3);
  });
}
test("stale mirror cannot repair a missing primary", async t => {
  const calls = bank(t, [502, html, old()]);
  await assert.rejects(fetchNibor(now), /502.*2026-12-18/);
  assert.equal(calls.length, 3);
});
test("mirror cannot override conflicting numbers", async t => {
  const calls = bank(t, [fixture("3 mnd NIBOR på 4,70 %")]);
  await assert.rejects(fetchNibor(now), /Motstridende/);
  assert.deepEqual(calls, [primaryUrl]);
});
test("reject links to other domains", async t => {
  const calls = bank(t, [503, html.replace(mirrorPath, "https://fixture.invalid" + mirrorPath)]);
  await assert.rejects(fetchNibor(now), /Ingen entydig/);
  assert.equal(calls.length, 2);
});
for (const status of [402, 403, 429]) {
  test("stop on HTTP " + status, async t => {
    const calls = bank(t, [status]);
    await assert.rejects(fetchNibor(now), new RegExp(String(status)));
    assert.deepEqual(calls, [primaryUrl]);
  });
}
