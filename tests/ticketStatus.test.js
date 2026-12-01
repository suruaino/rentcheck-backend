import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TICKET_STATUSES, TICKET_TRANSITIONS, canTransition } from '../src/utils/ticketStatus.js';

test('every transition target is a known status', () => {
  for (const [from, targets] of Object.entries(TICKET_TRANSITIONS)) {
    assert.ok(TICKET_STATUSES.includes(from), `unknown source status: ${from}`);
    for (const to of targets) {
      assert.ok(TICKET_STATUSES.includes(to), `unknown target status: ${to}`);
    }
  }
});

test('happy path: open -> acknowledged -> in_progress -> resolved', () => {
  assert.equal(canTransition('open', 'acknowledged'), true);
  assert.equal(canTransition('acknowledged', 'in_progress'), true);
  assert.equal(canTransition('in_progress', 'resolved'), true);
});

test('tenant loop: resolved -> reopened -> in_progress', () => {
  assert.equal(canTransition('resolved', 'reopened'), true);
  assert.equal(canTransition('reopened', 'in_progress'), true);
});

test('skipping steps is rejected', () => {
  assert.equal(canTransition('open', 'in_progress'), false);
  assert.equal(canTransition('open', 'resolved'), false);
  assert.equal(canTransition('acknowledged', 'resolved'), false);
});

test('terminal states cannot be forced backwards', () => {
  assert.equal(canTransition('resolved', 'open'), false);
  assert.equal(canTransition('resolved', 'acknowledged'), false);
  assert.equal(canTransition('reopened', 'resolved'), false);
});

test('unknown statuses never transition', () => {
  assert.equal(canTransition('open', 'scheduled'), false);
  assert.equal(canTransition('nonsense', 'open'), false);
  assert.equal(canTransition(undefined, 'open'), false);
});
