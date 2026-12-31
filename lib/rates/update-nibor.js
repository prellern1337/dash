import { fetchNibor, primaryUrl } from "./nibor-source.js";
import { describeError, reportUpdateFailure } from "./update-status.js";
import { getLatestMetric, insertMetric } from "../supabase.js";

const METRIC_KEY = "nibor_3m";
const source = {
  metric_key: METRIC_KEY,
  unit: "%",
  source_name: "SpareBank 1 Markets Morgenrapport",
  source_document: "Morgenrapport Renter og Valuta",
};

export default async function handler(request, response) {
  const fetchedAt = new Date().toISOString();

  try {
    const result = await fetchNibor(new Date(fetchedAt));

    const saved = await insertMetric({
      ...source,
      value: result.value,
      source_url: result.url,
      observed_date: result.observedDate,
      fetched_at: fetchedAt,
      status: "ok",
      message: null,
      raw: {
        method: result.method,
        report_date: result.reportDate,
        date_basis: result.dateBasis,
      },
    }, { compact: true });

    response.status(200).json({
      status: "ok",
      metricKey: METRIC_KEY,
      saved,
    });
  } catch (error) {
    const message = describeError(error);
    const row = {
      ...source,
      value: null,
      source_url: primaryUrl,
      observed_date: null,
      fetched_at: fetchedAt,
      status: "error",
      message,
      raw: {
        stage: "update-nibor-sb1-markets",
      },
    };
    return reportUpdateFailure({
      error, response, metricKey: METRIC_KEY, getLatestMetric, row,
      insertMetric: data => insertMetric(data, { compact: true }),
    });
  }
}
