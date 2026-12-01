// Stage 5: API wiring tests - boots the real app on an ephemeral port.
//
// No database, no API key, no tokens: every assertion stops at routing,
// express.json, or the auth middleware, so this file runs anywhere -
// even with placeholder DB credentials.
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

async function call(method, path, body) {
  const options = { method };
  if (body !== undefined) {
    options.headers = { 'content-type': 'application/json' };
    options.body = body;
  }
  const res = await fetch(base + path, options);
  const json = await res.json().catch(() => null);
  return { res, json };
}

test('health check responds (and helmet headers are on)', async () => {
  const { res, json } = await call('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.equal(json.status, 'ok');
  assert.ok(typeof json.time === 'string');
  // helmet default: nosniff on every response
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('every Stage 5 route is mounted behind protect (401 without token)', async () => {
  const routes = [
    ['GET', '/api/maintenance'],
    ['POST', '/api/maintenance'],
    ['GET', '/api/maintenance/1'],
    ['POST', '/api/maintenance/1/quote-dispatch'],
    ['POST', '/api/maintenance/1/assign'],
    ['PATCH', '/api/maintenance/1/status'],
    ['POST', '/api/maintenance/1/confirm'],
    ['POST', '/api/maintenance/1/reopen'],
    ['GET', '/api/notices'],
    ['POST', '/api/notices'],
    ['GET', '/api/notices/1'],
    ['POST', '/api/notices/1/acknowledge'],
    ['GET', '/api/notices/1/acknowledgements'],
    ['POST', '/api/notices/1/resend'],
    ['GET', '/api/notifications'],
    ['PATCH', '/api/notifications'],
    ['GET', '/api/conversations'],
    ['POST', '/api/conversations'],
    ['GET', '/api/conversations/1/messages'],
    ['POST', '/api/conversations/1/messages'],
    ['POST', '/api/conversations/1/messages/read'],
    ['GET', '/api/reminders/settings'],
    ['PATCH', '/api/reminders/settings'],
  ];

  for (const [method, path] of routes) {
    const body = method === 'GET' ? undefined : '{}';
    const { res, json } = await call(method, path, body);
    assert.equal(res.status, 401, `${method} ${path} must be mounted and protected`);
    assert.equal(json.success, false, `${method} ${path} payload shape`);
    assert.equal(
      json.message,
      'Authentication token is missing or malformed',
      `${method} ${path} message`,
    );
    assert.equal(json.data, null, `${method} ${path} data field`);
  }
});

test('malformed JSON body -> 400 from the shared error handler', async () => {
  const { res, json } = await call('POST', '/api/maintenance', '{not valid json');
  assert.equal(res.status, 400);
  assert.equal(json.status, 'error');
  assert.equal(json.message, 'Your JSON is not valid');
  assert.equal(json.data, null);
});

test('unknown NON-api route -> 404 notFound shape', async () => {
  const { res, json } = await call('GET', '/definitely-not-a-route');
  assert.equal(res.status, 404);
  assert.equal(json.error, 'Route not found: GET /definitely-not-a-route');
});

// Pre-existing team behaviour: paymentRoutes/managementRoutes mount at
// bare '/api' with router.use(protect), so an unauthenticated request
// to ANY /api/* path - mounted or not - is rejected with 401 by the
// auth gate before notFound ever sees it.
test('unauthenticated /api path, mounted method -> 401 (protect wins over 404)', async () => {
  const { res, json } = await call('DELETE', '/api/notifications', '{}');
  assert.equal(res.status, 401);
  assert.equal(json.message, 'Authentication token is missing or malformed');
});
