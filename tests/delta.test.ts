import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signRequest } from '../src/broker/delta/DeltaClient.js';
import { parseDdMmYy } from '../src/utils/time.js';

describe('Delta signature', () => {
  it('signs method + timestamp + path + query + body', () => {
    const expected = crypto
      .createHmac('sha256', 'secret')
      .update('GET1700000000/v2/orders?product_id=27&state=open')
      .digest('hex');
    expect(signRequest('secret', 'GET', '1700000000', '/v2/orders', '?product_id=27&state=open', '')).toBe(expected);
  });
});

describe('option symbol expiry', () => {
  it('parses DDMMYY with the settlement time', () => {
    expect(parseDdMmYy('261226', '12:00').toISOString()).toBe('2026-12-26T12:00:00.000Z');
  });
});
