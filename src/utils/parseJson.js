// mysql2 returns MySQL JSON columns ALREADY PARSED (as JS arrays or
// objects), while the same value may arrive as a string from views,
// other drivers, or a value we stringified ourselves. Accept both and
// fall back when the value is missing or not valid JSON at all.
export function parseJsonColumn(value, fallback = null) {
  if (value === null || value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
