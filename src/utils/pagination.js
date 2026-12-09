// TiDB rejects prepared placeholders in LIMIT/OFFSET. Keep these values
// numeric, bounded and interpolated into SQL after parsing the request.
export function pagination(reqQuery = {}, { includeOffset = true } = {}) {
  const requestedLimit = Number(reqQuery.limit);
  const limitValue =
    Number.isFinite(requestedLimit) && requestedLimit !== 0 ? Math.trunc(requestedLimit) : 50;
  const limit = Math.min(Math.max(limitValue, 1), 100);

  const requestedOffset = Number(reqQuery.offset);
  const offsetValue = Number.isFinite(requestedOffset) ? Math.trunc(requestedOffset) : 0;
  const offset = Math.min(Math.max(offsetValue, 0), Number.MAX_SAFE_INTEGER);

  return {
    limit,
    offset,
    sql: includeOffset ? `LIMIT ${limit} OFFSET ${offset}` : `LIMIT ${limit}`,
  };
}
