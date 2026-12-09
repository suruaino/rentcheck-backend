import { test } from 'node:test';
import assert from 'node:assert/strict';

import { pagination } from '../src/utils/pagination.js';

test('pagination defaults and bounds values before building SQL', () => {
  assert.deepEqual(pagination({}), {
    limit: 50,
    offset: 0,
    sql: 'LIMIT 50 OFFSET 0',
  });
  assert.deepEqual(pagination({ limit: '250', offset: '-4' }), {
    limit: 100,
    offset: 0,
    sql: 'LIMIT 100 OFFSET 0',
  });
  assert.deepEqual(pagination({ limit: '7.8', offset: '12.9' }), {
    limit: 7,
    offset: 12,
    sql: 'LIMIT 7 OFFSET 12',
  });
  assert.deepEqual(pagination({ limit: '1; DROP TABLE users', offset: 'NaN' }), {
    limit: 50,
    offset: 0,
    sql: 'LIMIT 50 OFFSET 0',
  });
});

test('cursor pagination emits only the bounded LIMIT clause', () => {
  assert.deepEqual(pagination({ limit: '25', offset: '100' }, { includeOffset: false }), {
    limit: 25,
    offset: 100,
    sql: 'LIMIT 25',
  });
});
