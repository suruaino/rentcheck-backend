// CORS allowlist resolution. One helper so app.js (CORS) and the email
// templates (links) agree on which frontends exist.
//
//   CLIENT_URLS  comma-separated list of origins (web app, admin,
//                localhost dev, preview URLs) - preferred
//   CLIENT_URL   single origin, kept for backwards compatibility
//   default      http://localhost:3000
//
// Origins are normalised (trimmed, trailing slashes removed) because
// browsers send Origin without a trailing slash.

export function corsOrigins(env = process.env) {
  const raw = env.CLIENT_URLS || env.CLIENT_URL || 'http://localhost:3000';
  return raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}
