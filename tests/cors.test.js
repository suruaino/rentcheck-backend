// CORS allowlist: boots the real app and checks the Access-Control-Allow-Origin
// header for the deployed frontend/mobile origins and an unknown origin.
// Also unit-tests the origin parsing helper used by configurable deployments.
// No database: CORS runs before any route or auth.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

// Must be set before app.js is imported (dynamic import in before()).
process.env.CRON_ENABLED = 'false';

let server;
let base;

before(async () => {
  const { default: app } = await import('../src/app.js');
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function preflight(origin) {
  return fetch(base + '/api/health', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'GET',
    },
  });
}

test('deployed Vercel frontend origin is allowed', async () => {
  const res = await preflight('https://rent-check-phi.vercel.app');
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://rent-check-phi.vercel.app');
});

test('deployed Surge mobile origin is allowed', async () => {
  const res = await preflight('https://rentcheck-mayowa-demo.surge.sh');
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    'https://rentcheck-mayowa-demo.surge.sh',
  );
});

test('unknown origin gets no CORS allowance', async () => {
  const res = await preflight('https://evil.example.com');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('simple (non-preflight) request from allowed origin gets the header', async () => {
  const res = await fetch(base + '/api/health', {
    headers: { Origin: 'https://rent-check-phi.vercel.app' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://rent-check-phi.vercel.app');
});

// --- unit tests for the parser -------------------------------------

test('parser: CLIENT_URLS wins, trims, strips trailing slashes', async () => {
  const { corsOrigins } = await import('../src/utils/corsOrigins.js');
  const origins = corsOrigins({
    CLIENT_URLS: ' https://a.example.com/ , https://b.example.com ',
  });
  assert.deepEqual(origins, ['https://a.example.com', 'https://b.example.com']);
});

test('parser: falls back to single CLIENT_URL, then to localhost', async () => {
  const { corsOrigins } = await import('../src/utils/corsOrigins.js');
  assert.deepEqual(corsOrigins({ CLIENT_URL: 'https://only.example.com/' }), [
    'https://only.example.com',
  ]);
  assert.deepEqual(corsOrigins({}), ['http://localhost:3000']);
});
