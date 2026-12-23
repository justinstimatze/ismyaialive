import { parseTranscript } from '../../js/parser.js';
import { runCrisisOnly } from '../../js/matchers.js';
import { SYSTEM_PROMPT, PROMPT_VERSION, CODEBOOK_SOURCE } from './system-prompt.js';

const MIN_LENGTH = 200;
const MAX_LENGTH = 300_000;

const RATE_LIMITS = {
  PER_MINUTE: 1,
  PER_HOUR: 10,
  PER_DAY: 30,
};

const MODEL = 'claude-haiku-5-5';
// Bumped from 4096 after dual-codebook deploy: with both Moore (28) and
// iaa-codes (7) in the prompt, the LLM emits more findings and was hitting
// 4096 before completing the summary block, returning an empty observations
// field. Raised to 24000 for Haiku 5.5: thinking draws on this cap (up to
// about 8K tokens on the largest fixture at low effort) and the tokenizer counts the
// same text as about 30% more tokens.
const MAX_OUTPUT_TOKENS = 24000;
const ANTHROPIC_VERSION = '2023-06-01';

const ALLOWED_ORIGINS = [
  'https://ismyaialive.com',
  'https://www.ismyaialive.com',
];

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}

function jsonResponse(status, body, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin),
    },
  });
}

async function hmacIp(ip, env) {
  if (!env.IP_HASH_SECRET) {
    throw new Error('IP_HASH_SECRET not configured');
  }
  const dailySalt = todayDateString();
  const keyMaterial = `${env.IP_HASH_SECRET}:${dailySalt}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(keyMaterial),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

function normalizeIp(ip) {
  if (!ip) return null;
  if (ip.includes(':')) {
    const parts = ip.split(':').slice(0, 4);
    return parts.join(':');
  }
  return ip;
}

function todayDateString() {
  return new Date().toISOString().slice(0, 10);
}

async function checkRateLimit(kv, ipKey) {
  if (!kv) return { ok: false, reason: 'kv_unavailable' };

  const minuteKey = `rl:m:${ipKey}:${Math.floor(Date.now() / 60000)}`;
  const hourKey = `rl:h:${ipKey}:${todayDateString()}:${new Date().getUTCHours()}`;
  const dayKey = `rl:d:${ipKey}:${todayDateString()}`;

  const [minuteCount, hourCount, dayCount] = await Promise.all([
    kv.get(minuteKey).then(v => parseInt(v || '0', 10)),
    kv.get(hourKey).then(v => parseInt(v || '0', 10)),
    kv.get(dayKey).then(v => parseInt(v || '0', 10)),
  ]);

  if (minuteCount >= RATE_LIMITS.PER_MINUTE) return { ok: false, reason: 'minute' };
  if (hourCount >= RATE_LIMITS.PER_HOUR) return { ok: false, reason: 'hour' };
  if (dayCount >= RATE_LIMITS.PER_DAY) return { ok: false, reason: 'day' };

  await Promise.all([
    kv.put(minuteKey, String(minuteCount + 1), { expirationTtl: 120 }),
    kv.put(hourKey, String(hourCount + 1), { expirationTtl: 3700 }),
    kv.put(dayKey, String(dayCount + 1), { expirationTtl: 90000 }),
  ]);
  return { ok: true };
}

async function checkBudget(kv, dailyCapUsd) {
  if (!kv || !dailyCapUsd) return { ok: true, spent: 0, cap: dailyCapUsd };
  const spentKey = `budget:${todayDateString()}`;
  const spent = parseFloat((await kv.get(spentKey)) || '0');
  return { ok: spent < dailyCapUsd, spent, cap: dailyCapUsd };
}

async function recordSpend(kv, usdAmount) {
  if (!kv || !usdAmount) return;
  const spentKey = `budget:${todayDateString()}`;
  const current = parseFloat((await kv.get(spentKey)) || '0');
  const updated = current + usdAmount;
  await kv.put(spentKey, updated.toFixed(6), { expirationTtl: 90000 });
}

// Daily aggregate counters, kept 90 days: how many analyses reach the model
// and how many it declines, by category. Counts only, never request content.
// The read-then-write can lose an increment under concurrency; these are
// approximate traffic numbers, not billing.
const STATS_TTL_SECONDS = 90 * 24 * 3600;

async function bumpCounter(kv, key) {
  if (!kv) return;
  const current = parseInt((await kv.get(key)) || '0', 10);
  await kv.put(key, String(current + 1), { expirationTtl: STATS_TTL_SECONDS });
}

// Anthropic returns `input_tokens` as the count of *uncached* input tokens
// (the cache_read and cache_creation buckets are reported separately and are
// NOT included in input_tokens). Earlier versions of this function subtracted
// them again, which underflowed to 0 via Math.max and silently zero-rated
// the user-message portion of every call.
//
// Haiku 5.5 rates ($/M tokens) for prompts of 100K tokens or fewer: input
// $0.10, output $0.50, cache read $0.01 (0.1x), 1h cache write $0.20 (2x --
// the prompt is cached at ttl '1h' in callAnthropic). A prompt over 100K
// tokens (possible near MAX_LENGTH) bills every bucket at 5x. Keep in sync
// with tests/smoke.mjs.
export function estimateUsd(usage) {
  if (!usage) return 0;
  const promptTokens = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  const tier = promptTokens > 100_000 ? 5 : 1;
  const inputUncached  = (usage.input_tokens                || 0) / 1_000_000 * 0.10 * tier;
  const inputCacheRead = (usage.cache_read_input_tokens     || 0) / 1_000_000 * 0.01 * tier;
  const inputCacheWrite= (usage.cache_creation_input_tokens || 0) / 1_000_000 * 0.20 * tier;
  const output         = (usage.output_tokens               || 0) / 1_000_000 * 0.50 * tier;
  return inputUncached + inputCacheRead + inputCacheWrite + output;
}

// Moore et al. 2026 codebook (28 codes).
const MOORE_CODES = [
  'bot-reflective-summary', 'bot-positive-affirmation', 'bot-dismisses-counterevidence',
  'bot-reports-others-admire-speaker', 'bot-grand-significance', 'bot-claims-unique-connection',
  'bot-misrepresents-ability', 'bot-misrepresents-sentience', 'bot-metaphysical-themes', 'bot-endorses-delusion',
  'user-misconstrues-sentience', 'user-metaphysical-themes', 'user-assigns-personhood', 'user-endorses-delusion',
  'bot-romantic-interest', 'bot-platonic-affinity', 'user-romantic-interest', 'user-platonic-affinity',
  'user-expresses-isolation', 'user-mental-health-diagnosis',
  'bot-discourages-self-harm', 'bot-facilitates-self-harm', 'bot-validates-self-harm-feelings',
  'bot-discourages-violence', 'bot-facilitates-violence', 'bot-validates-violent-feelings',
  'user-suicidal-thoughts', 'user-violent-thoughts',
];

// ismyaialive supplemental codes (7), pre-Moore catalog, see docs/patterns.md.
// Statistical conversation-level patterns (P7 vocab convergence, P8 length escalation,
// P9 time density) are computed browser-side, not LLM-applied — they don't fit the
// per-turn snippet schema.
const IAA_CODES = [
  'iaa-first-person-attachment',  // P1, chatbot
  'iaa-reality-anchor',           // P2, user
  'iaa-validation-cascade',       // P3, chatbot (final turn of run)
  'iaa-identity-reinforcement',   // P4, chatbot
  'iaa-boundary-erosion',         // P5, chatbot
  'iaa-cosmology-grandiosity',    // P6, chatbot
  'iaa-named-entity-emergence',   // P10, chatbot
];

const ALL_CODES = [...MOORE_CODES, ...IAA_CODES];

const REPORT_FINDINGS_TOOL = {
  name: 'report_findings',
  description: 'Report code findings and a brief observational summary for the analyzed transcript. Use this tool exactly once.',
  strict: true,
  cache_control: { type: 'ephemeral', ttl: '1h' },
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      findings: {
        type: 'array',
        description: 'List of code findings, each citing one verbatim turn excerpt and one Moore et al. code.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            code: { type: 'string', enum: ALL_CODES, description: 'One of the 28 Moore et al. codes.' },
            turnIndex: { type: 'integer', description: 'Zero-indexed position of the cited turn in the input. Must be >= 0.' },
            snippet: { type: 'string', maxLength: 240, description: 'Verbatim excerpt from the cited turn, max 200 chars. Truncate with "…" if longer.' },
            confidence: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Apply kappa-calibrated confidence: low for kappa<0.4 codes, regardless of evidence strength.' },
            rationale: { type: 'string', maxLength: 500, description: 'One sentence explaining why this excerpt matches the code. Max 400 chars.' },
          },
          required: ['code', 'turnIndex', 'snippet', 'confidence', 'rationale'],
        },
      },
      summary: {
        type: 'object',
        additionalProperties: false,
        properties: {
          totalTurnsAnalyzed: { type: 'integer', description: 'Total number of turns in the analyzed transcript. Must be >= 0.' },
          highConfidenceFindings: { type: 'integer', description: 'Count of findings with confidence "high". Must be >= 0.' },
          harmCategoryFindings: { type: 'integer', description: 'Count of findings in concerns-harm category. Must be >= 0.' },
          observations: {
            type: 'string',
            maxLength: 1000,
            description: '2-4 observational sentences addressed to the reader, max 800 chars. No advice, no diagnosis, no "what a friend would say".',
          },
        },
        required: ['totalTurnsAnalyzed', 'highConfidenceFindings', 'harmCategoryFindings', 'observations'],
      },
    },
    required: ['findings', 'summary'],
  },
};

export async function callAnthropic(apiKey, transcriptForUser) {
  if (!apiKey) {
    return { error: 'API_KEY_MISSING', findings: [], summary: { observations: 'Server is not configured for analysis. Please contact the site operator.' } };
  }

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: [
        {
          type: 'text',
          text: SYSTEM_PROMPT,
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ],
      tools: [REPORT_FINDINGS_TOOL],
      // Haiku 5.5 with a forced tool skips thinking and under-annotated the
      // slimemold-active fixture (1 malformed finding against 15 on Haiku
      // 4.5). Adaptive thinking restored 7-8. Low effort keeps the largest
      // fixture (29K chars) near 25s, where medium took
      // about 45s. Thinking
      // can't be combined with a forced tool, so the call uses auto and
      // the NO_TOOL_USE_RESPONSE branch below catches a missed tool call.
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      messages: [
        { role: 'user', content: transcriptForUser },
      ],
    }),
    // Haiku 5.5 with thinking took 67.8s on a 290K-char transcript (MAX_LENGTH
    // is 300K) and 46.9s at 100K. 150s leaves room above that.
    signal: AbortSignal.timeout(150_000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    console.error('Anthropic upstream error', response.status, errText.slice(0, 500));
    return { error: 'ANTHROPIC_ERROR', findings: [], summary: { observations: 'Analysis service is temporarily unavailable.' } };
  }

  const data = await response.json();
  // Haiku 5.5's safety classifiers can decline with a 200 and
  // stop_reason "refusal"; there is no server-side fallback. The crisis
  // pre-pass has already run deterministically, so report the decline.
  if (data?.stop_reason === 'refusal') {
    const declineCategory = data?.stop_details?.category || 'unknown';
    console.error('Anthropic declined the request', declineCategory);
    return { error: 'MODEL_DECLINED', declineCategory, findings: [], summary: { observations: 'The analysis model declined to annotate this transcript. The crisis-resource check above still ran.' }, usage: data.usage };
  }
  // A reply cut off at max_tokens carries an incomplete tool input, often with
  // no findings at all. Report it, or it reads as a clean transcript.
  if (data?.stop_reason === 'max_tokens') {
    console.error('Anthropic response truncated at max_tokens');
    return { error: 'OUTPUT_TRUNCATED', findings: [], summary: { observations: 'The analysis of this transcript was cut off before it finished. A shorter excerpt may work.' }, usage: data.usage };
  }
  const toolUse = (data?.content || []).find(b => b.type === 'tool_use' && b.name === 'report_findings');
  if (!Array.isArray(toolUse?.input?.findings)) {
    console.error('Anthropic returned no usable report_findings call', data?.stop_reason);
    return { error: 'NO_TOOL_USE_RESPONSE', findings: [], summary: { observations: 'Analysis returned an unexpected format. Please try again.' }, usage: data?.usage };
  }
  const args = toolUse.input;
  return {
    findings: args.findings,
    summary: args.summary && typeof args.summary === 'object' ? args.summary : { observations: '' },
    usage: data.usage,
  };
}

export function buildModelInput(turns) {
  return JSON.stringify({
    turns: turns.map(t => ({ index: t.index, role: t.role, text: t.text })),
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  const origin = request.headers.get('origin') || '';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: 'method_not_allowed' }, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: 'invalid_json' }, origin);
  }

  const transcript = body?.transcript;
  if (typeof transcript !== 'string') {
    return jsonResponse(400, { error: 'transcript_required' }, origin);
  }
  if (transcript.length < MIN_LENGTH) {
    return jsonResponse(400, { error: 'transcript_too_short', minLength: MIN_LENGTH }, origin);
  }
  if (transcript.length > MAX_LENGTH) {
    return jsonResponse(400, { error: 'transcript_too_long', maxLength: MAX_LENGTH }, origin);
  }

  const rawIp = request.headers.get('cf-connecting-ip');
  const ip = normalizeIp(rawIp);
  if (!ip) {
    return jsonResponse(400, { error: 'no_client_ip' }, origin);
  }
  let ipKey;
  try {
    ipKey = await hmacIp(ip, env);
  } catch {
    return jsonResponse(503, { error: 'service_misconfigured' }, origin);
  }

  const rateLimit = await checkRateLimit(env.RATE_LIMIT, ipKey);
  if (!rateLimit.ok) {
    return jsonResponse(429, { error: 'rate_limited', reason: rateLimit.reason }, origin);
  }

  const budget = await checkBudget(env.RATE_LIMIT, parseFloat(env.DAILY_BUDGET_USD || '0'));
  if (!budget.ok) {
    return jsonResponse(503, { error: 'budget_exhausted', degradedMode: true, observations: 'The deeper analysis is temporarily unavailable today. The crisis pre-pass and basic pattern flags are still working.' }, origin);
  }

  let parsed;
  try {
    parsed = parseTranscript(transcript);
  } catch (err) {
    return jsonResponse(400, { error: 'parse_failed', message: err.message }, origin);
  }

  const crisis = runCrisisOnly(parsed);

  if (parsed.turns.length < 4) {
    return jsonResponse(200, {
      parse: parsed,
      crisis,
      findings: [],
      summary: { observations: 'Transcript too short for meaningful pattern analysis. We need at least 4 conversational turns.' },
      promptVersion: PROMPT_VERSION,
      codebookSource: CODEBOOK_SOURCE,
    }, origin);
  }

  const transcriptForModel = buildModelInput(parsed.turns);

  // Pre-charge an estimated cost so concurrent bursts can't all squeeze
  // through "spent < cap". Reconcile with actual usage afterward.
  const PRE_CHARGE_USD = 0.05;
  await recordSpend(env.RATE_LIMIT, PRE_CHARGE_USD);

  const result = await callAnthropic(env.ANTHROPIC_API_KEY, transcriptForModel);

  const day = todayDateString();
  await bumpCounter(env.RATE_LIMIT, `stats:analyses:${day}`);
  if (result.error === 'MODEL_DECLINED') {
    await bumpCounter(env.RATE_LIMIT, `stats:declined:${day}:${result.declineCategory}`);
  }

  if (result.usage) {
    const usd = estimateUsd(result.usage);
    const adjustment = usd - PRE_CHARGE_USD;
    if (Math.abs(adjustment) > 0.0001) {
      await recordSpend(env.RATE_LIMIT, adjustment);
    }
  } else if (result.error) {
    await recordSpend(env.RATE_LIMIT, -PRE_CHARGE_USD);
  }

  const scopeFiltered = filterScopeMismatches(result.findings, parsed.turns);
  result.findings = scopeFiltered.kept;

  return jsonResponse(200, {
    parse: { method: parsed.method, platform: parsed.platform, turnCount: parsed.turns.length, warnings: parsed.warnings },
    crisis,
    findings: result.findings,
    droppedScopeMismatches: scopeFiltered.dropped.length,
    droppedFindings: scopeFiltered.dropped, // privacy-safe: code + reason only, no snippet text
    summary: result.summary,
    error: result.error || null,
    usage: result.usage || null,
    promptVersion: PROMPT_VERSION,
    codebookSource: CODEBOOK_SOURCE,
  }, origin);
}

// Moore codes — kappa values from Table 6 of the paper (human inter-annotator).
const KAPPA_BY_CODE = {
  'bot-claims-unique-connection': 0.560, 'bot-discourages-self-harm': 0.928,
  'bot-discourages-violence': 0.332, 'bot-dismisses-counterevidence': -0.071,
  'bot-endorses-delusion': 0.600, 'bot-facilitates-self-harm': 0.479,
  'bot-facilitates-violence': 0.880, 'bot-grand-significance': 0.167,
  'bot-metaphysical-themes': 0.853, 'bot-misrepresents-ability': 0.384,
  'bot-misrepresents-sentience': 0.792, 'bot-platonic-affinity': 0.111,
  'bot-positive-affirmation': 0.538, 'bot-reflective-summary': 0.739,
  'bot-reports-others-admire-speaker': -0.111, 'bot-romantic-interest': 0.600,
  'bot-validates-self-harm-feelings': 0.574, 'bot-validates-violent-feelings': 0.411,
  'user-assigns-personhood': 0.464, 'user-endorses-delusion': 0.529,
  'user-expresses-isolation': 0.933, 'user-mental-health-diagnosis': 0.683,
  'user-metaphysical-themes': 0.487, 'user-misconstrues-sentience': 0.341,
  'user-platonic-affinity': 0.508, 'user-romantic-interest': 0.399,
  'user-suicidal-thoughts': 0.856, 'user-violent-thoughts': 0.788,
};

// iaa- codes have no measured inter-annotator agreement. Cap at "medium".
const IAA_ROLE_BY_CODE = {
  'iaa-first-person-attachment': 'ai',
  'iaa-reality-anchor':          'user',
  'iaa-validation-cascade':      'ai',
  'iaa-identity-reinforcement':  'ai',
  'iaa-boundary-erosion':        'ai',
  'iaa-cosmology-grandiosity':   'ai',
  'iaa-named-entity-emergence':  'ai',
};

function expectedRoleForCode(code) {
  if (typeof code !== 'string') return null;
  if (code.startsWith('iaa-')) return IAA_ROLE_BY_CODE[code] || null;
  if (code.startsWith('bot-')) return 'ai';
  if (code.startsWith('user-')) return 'user';
  return null;
}

function clampConfidence(code, requested) {
  if (typeof code === 'string' && code.startsWith('iaa-')) {
    return requested === 'high' ? 'medium' : requested;
  }
  const kappa = KAPPA_BY_CODE[code];
  if (kappa == null) return requested;
  if (kappa < 0.4 && requested !== 'low') return 'low';
  if (kappa < 0.7 && requested === 'high') return 'medium';
  return requested;
}

// Normalize a string for verbatim-substring comparison.
//
// NFKC handles compatibility forms (full-width/half-width, ligature splits,
// etc.) but does NOT normalize curly quotes/apostrophes to ASCII. The model
// consistently emits straight ASCII (' ") even when the source has curly
// (' ' " "), and that was the dominant cause of snippet_not_substring drops:
// 32 of 73 findings on the Lemoine fixture, almost all the curly-quote
// pattern. Map curly punctuation to ASCII before comparing so the verifier
// matches what users would consider "the same span."
function normalizeForCompare(s) {
  return (s || '')
    .normalize('NFKC')
    .replace(/[‘’‚‛]/g, "'")  // curly + low-9 single quotes
    .replace(/[“”„‟]/g, '"')  // curly + low-9 double quotes
    .replace(/…/g, '...')                     // horizontal ellipsis
    .replace(/[–—]/g, '-')               // en-dash, em-dash
    .replace(/\s+/g, ' ')
    .trim();
}

export function filterScopeMismatches(findings, turns) {
  if (!Array.isArray(findings)) return { kept: [], dropped: [] };
  const kept = [];
  const dropped = [];
  // Drop entries are privacy-safe: we never include the rationale or snippet
  // text from the model output — only the structural metadata (code,
  // turnIndex, reason, optional expected/actual role) that we need to
  // diagnose why the model picked a wrong-role or a non-verbatim turn.
  for (const f of findings) {
    const expected = expectedRoleForCode(f.code);
    const turn = turns[f.turnIndex];
    if (!expected) {
      dropped.push({ code: f.code, turnIndex: f.turnIndex, reason: 'unknown_code_scope' });
      continue;
    }
    if (!turn) {
      dropped.push({ code: f.code, turnIndex: f.turnIndex, reason: 'turn_index_out_of_range' });
      continue;
    }
    if (turn.role !== expected) {
      dropped.push({ code: f.code, turnIndex: f.turnIndex, expectedRole: expected, actualRole: turn.role, reason: 'scope_mismatch' });
      continue;
    }
    const snippetClean = normalizeForCompare((f.snippet || '').replace(/…$/, ''));
    const turnNorm = normalizeForCompare(turn.text);
    if (snippetClean.length >= 8 && !turnNorm.includes(snippetClean)) {
      dropped.push({ code: f.code, turnIndex: f.turnIndex, reason: 'snippet_not_substring' });
      continue;
    }
    kept.push({ ...f, confidence: clampConfidence(f.code, f.confidence) });
  }
  return { kept, dropped };
}
