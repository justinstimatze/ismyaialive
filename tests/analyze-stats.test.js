import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequest } from '../functions/api/analyze.js';

const TRANSCRIPT = readFileSync(new URL('./fixtures/neutral-control.txt', import.meta.url), 'utf-8');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function fakeKv() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, v); },
  };
}

function mockAnthropic(body) {
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 200 });
}

async function post(kv) {
  const request = new Request('https://ismyaialive.com/api/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
    body: JSON.stringify({ transcript: TRANSCRIPT }),
  });
  const env = { RATE_LIMIT: kv, IP_HASH_SECRET: 'test', ANTHROPIC_API_KEY: 'test', DAILY_BUDGET_USD: '5' };
  return (await onRequest({ request, env })).json();
}

const day = new Date().toISOString().slice(0, 10);

test('a refusal counts one analysis and one decline under its category', async () => {
  const kv = fakeKv();
  mockAnthropic({ stop_reason: 'refusal', stop_details: { category: 'general_harms' }, content: [], usage: { input_tokens: 10, output_tokens: 0 } });
  const res = await post(kv);
  assert.equal(res.error, 'MODEL_DECLINED');
  assert.ok(res.crisis, 'crisis pre-pass result still returned');
  assert.equal(kv.store.get(`stats:analyses:${day}`), '1');
  assert.equal(kv.store.get(`stats:declined:${day}:general_harms`), '1');
});

test('a reply cut off at max_tokens is an error, not an empty result', async () => {
  mockAnthropic({
    stop_reason: 'max_tokens',
    content: [{ type: 'tool_use', name: 'report_findings', input: {} }],
    usage: { input_tokens: 10, output_tokens: 24000 },
  });
  const res = await post(fakeKv());
  assert.equal(res.error, 'OUTPUT_TRUNCATED');
  assert.ok(res.crisis, 'crisis pre-pass result still returned');
});

test('a tool call without a findings list is an error, not an empty result', async () => {
  mockAnthropic({
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', name: 'report_findings', input: {} }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  assert.equal((await post(fakeKv())).error, 'NO_TOOL_USE_RESPONSE');
});

test('a normal analysis counts an analysis and no decline', async () => {
  const kv = fakeKv();
  mockAnthropic({
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: '', signature: 'x' },
      { type: 'tool_use', name: 'report_findings', input: { findings: [], summary: { totalTurnsAnalyzed: 4, highConfidenceFindings: 0, harmCategoryFindings: 0, observations: 'ok' } } },
    ],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const res = await post(kv);
  assert.equal(res.error ?? null, null);
  assert.equal(res.summary.observations, 'ok');
  assert.equal(kv.store.get(`stats:analyses:${day}`), '1');
  assert.deepEqual([...kv.store.keys()].filter(k => k.startsWith('stats:declined:')), []);
});
