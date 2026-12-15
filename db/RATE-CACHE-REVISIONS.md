# Rate cache revisions — Dash only

Use this on the Dash market-dashboard database only. Do not run against Vatne,
FamilyWeek or another application. Do not rerun historical corrections.

## Deployment order (requires owner approval)

1. Verify the target database and that public.market_metrics has the expected
   metric_key column and rate identifiers. Confirm the Vercel service role and
   that the new metadata table will be exposed to that role by the Data API.
2. Execute db/rate-cache-revisions.sql as the database owner in one transaction.
   It only installs metadata and triggers; it does not update market_metrics.
   Verify three revision rows exist and service_role can select them.
3. Deploy the corresponding JS version. Verify a normal authenticated server
   read of each endpoint and its next warm read (the initial read is full).
   No production rate edits are needed to verify rollout. The automated tests
   exercise correction, deletion, rollback, concurrency and endpoint behavior
   using only isolated synthetic data.
4. Check X-Dash-Read-Mode and X-Dash-Read-Bytes and the market-revision-read log.
   A warm rate read adds one 53-byte JSON revision response before its usual
   delta; HTTP/transport overhead is additional. Other datasets are unaffected.

A correction commits its revision in the same database transaction. Every
subsequent request checks the revision before consulting the cache. Old reads
can finish with their old snapshot but cannot populate the new generation.
Older cache entries expire normally; cleanup also expires their Vercel tag.
A missing/unavailable revision fails closed rather than returning stale rates.
A request already started before a concurrent correction may return its prior
snapshot. If the revision remains unchanged, standard 24-hour reconciliation,
limited delta projections and bulk-load fallback remain unchanged.

## Rollback

Revert the JS deployment first (the previous code ignores the metadata table).
If needed, then remove only dash_rate_cache_update, dash_rate_cache_delete,
dash_rate_cache_truncate from public.market_metrics, the function
dash_cache_private.bump_rate_cache_revision(), and public.dash_rate_cache_revisions.
Do not remove unrelated objects; do not alter observations.
