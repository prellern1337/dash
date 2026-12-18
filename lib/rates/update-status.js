function clean(message) {
  const text = message.replace(/\s+/g, " ").trim();
  if (!text || text === "[object Object]")
    return "Unknown error (no message supplied)";
  if (/<html|<!doctype/i.test(text)) return "Unexpected HTML error response";
  return text
    .replace(/Bearer\s+\S+|(?:sb_secret_|eyJ)[\w.-]+/gi, "[redacted]")
    .slice(0, 300);
}

export function describeError(error) {
  if (typeof error === "string") return clean(error);
  if (!error || typeof error !== "object")
    return String(error ?? "Unknown error");
  const parts = ["code", "message", "error", "error_description"]
    .map((k) => (typeof error[k] === "string" ? error[k] : ""))
    .filter(Boolean);
  return clean([...new Set(parts)].join(" — "));
}
export function isQuotaError(error) {
  return (
    Number(error?.status) === 402 ||
    /exceed_egress_quota|egress.{0,30}quota|quota.{0,30}exceed|quota exceeded/i.test(
      describeError(error),
    )
  );
}
export async function reportUpdateFailure({
  error,
  response,
  metricKey,
  insertMetric,
  getLatestMetric,
  row,
}) {
  const message = describeError(error);
  let quota = isQuotaError(error),
    latestGood,
    historyError;
  if (!quota) {
    try {
      await insertMetric(row);
    } catch (e) {
      historyError = describeError(e);
      quota = isQuotaError(e);
    }
    if (!quota && !historyError) {
      try {
        ({ latestGood } = await getLatestMetric(metricKey));
      } catch (e) {
        historyError = describeError(e);
        quota = isQuotaError(e);
      }
    }
  }
  return response
    .status(quota ? 503 : 500)
    .json({
      status: "error",
      metricKey,
      message,
      ...(quota ? { errorCode: "quota_exceeded" } : {}),
      ...(historyError ? { historyError } : {}),
      ...(latestGood !== undefined ? { latestGood } : {}),
    });
}
export async function callApiHandler(handler, key) {
  const response = {
    statusCode: 200,
    setHeader() {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
  try {
    await handler(
      {
        headers: {},
        method: "GET",
        query: {},
        url: "https://local/api/rates?action=update",
      },
      response,
    );
    const payload = response.payload;
    if (!payload || typeof payload !== "object")
      throw new Error("Missing JSON response");
    const ok = response.statusCode === 200 && payload.status === "ok";
    return {
      ...payload,
      key,
      httpStatus: response.statusCode,
      status: ok ? "ok" : "error",
      ...(!ok
        ? {
            message:
              payload.message ||
              `Unexpected rate response: HTTP ${response.statusCode}`,
          }
        : {}),
    };
  } catch (error) {
    return {
      key,
      httpStatus: isQuotaError(error) ? 503 : 500,
      status: "error",
      message: describeError(error),
      ...(isQuotaError(error) ? { errorCode: "quota_exceeded" } : {}),
    };
  }
}
export function summarizeRates(results) {
  const count = results.filter(
    (r) => r.httpStatus === 200 && r.status === "ok",
  ).length;
  if (count === results.length && count > 0)
    return { httpStatus: 200, status: "ok" };
  if (count > 0) return { httpStatus: 207, status: "partial" };
  return {
    httpStatus: results.some((r) => r.errorCode === "quota_exceeded")
      ? 503
      : 500,
    status: "error",
  };
}
