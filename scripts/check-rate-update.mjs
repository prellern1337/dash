import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
export function checkRateUpdate(code, body, log = console.log) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    log(`Rate update: HTTP ${code}; invalid JSON`);
    return false;
  }
  if (!data || typeof data !== "object") {
    log("Invalid rate response");
    return false;
  }
  const results = Array.isArray(data.results) ? data.results : [];
  const safe = (value) =>
    typeof value === "string"
      ? value.replace(/[\r\n\t]/g, " ").slice(0, 300)
      : "";
  const expected = ["nibor_3m", "stibor_3m"];
  let success =
    String(code) === "200" &&
    data.status === "ok" &&
    results.length === expected.length;
  log(`Rate update HTTP ${code} — ${safe(data.status) || "unknown status"}`);
  for (const key of expected) {
    const matches = results.filter((r) => r?.key === key);
    const name = key.split("_")[0].toUpperCase();
    if (matches.length !== 1) {
      log(`${name} — expected one result, received ${matches.length}`);
      success = false;
      continue;
    }
    const [r] = matches;
    const ok = r.httpStatus === 200 && r.status === "ok";
    if (!ok) success = false;
    const message = safe(r.message);
    const detail =
      message === "[object Object]"
        ? "API did not provide an error description"
        : message;
    log(
      [
        name,
        ok ? "OK" : "FAILED",
        `HTTP ${Number.isInteger(r.httpStatus) ? r.httpStatus : "unknown"}`,
        safe(r.errorCode),
        detail,
        r.historyError && "History: " + safe(r.historyError),
      ]
        .filter(Boolean)
        .join(" — "),
    );
  }
  return success;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = checkRateUpdate(
    process.argv[2],
    readFileSync(process.argv[3], "utf8"),
  )
    ? 0
    : 1;
}
