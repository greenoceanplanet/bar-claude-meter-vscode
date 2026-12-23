const { test } = require('node:test')
const assert = require('node:assert/strict')
const { lastContext } = require('../src/context')
const { contextText, contextWindowFor, formatLeft, limitsFromUsage, meters, meterText } = require('../src/meter')

const NOW = new Date('2026-10-21T12:00:00Z')

test('limitsFromUsage keeps 5h and 7d in order', () => {
  const body = {
    seven_day: { utilization: 41, resets_at: '2026-10-24T12:00:00Z' },
    five_hour: { utilization: 30, resets_at: '2026-10-21T14:30:00Z' },
    seven_day_opus: null,
  }
  assert.deepEqual(limitsFromUsage(body).map((l) => l.kind), ['five_hour', 'seven_day'])
  assert.deepEqual(limitsFromUsage(null), [])
})

test('meterText draws stacked bar', () => {
  // 70% quota left, 50% of 5h left → 4 cells, top 3 (rounded from 2.8), bottom 2
  const [m] = meters([{ kind: 'five_hour', percentUsed: 30, resetsAt: '2026-10-21T14:30:00Z' }], NOW, 4)
  assert.equal(meterText(m, true), '5h██▀⠀▏70% 2h30m')
  assert.equal(meterText(m, false), '5h██▀⠀▏')
  assert.equal(meterText(m, false, true), '5h$(bcm-full)$(bcm-full)$(bcm-top)$(bcm-empty)$(bcm-end)')
})

test('contextText', () => {
  assert.equal(contextText(196_000, 200_000), 'C98%')
  assert.equal(contextWindowFor(250_000, 'claude-haiku-5-5'), 1_000_000)
  assert.equal(contextWindowFor(150_000, undefined), 200_000)
  assert.equal(contextWindowFor(51_000, 'claude-opus-5-5'), 1_000_000)
  assert.equal(contextWindowFor(51_000, 'claude-sonnet-4-6'), 1_000_000)
  assert.equal(contextWindowFor(51_000, 'claude-opus-4-5'), 200_000)
  assert.equal(contextWindowFor(51_000, 'claude-haiku-5-5'), 1_000_000)
  assert.equal(contextWindowFor(51_000, 'claude-haiku-4-5'), 200_000)
})

test('lastContext takes the last main-loop assistant usage', () => {
  const line = (o) => JSON.stringify(o)
  const text = [
    line({ type: 'assistant', isSidechain: false, message: { model: 'm', usage: { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } }),
    line({ type: 'assistant', isSidechain: true, message: { usage: { input_tokens: 999 } } }),
    line({ type: 'user' }),
    '',
  ].join('\n')
  assert.equal(lastContext(text)?.tokens, 16)
})

test('formatLeft', () => {
  assert.equal(formatLeft(45 * 60_000), '45m')
  assert.equal(formatLeft((3 * 24 + 4) * 3600_000), '3d4h')
})

test('cachedUsage reuses a fresh reading and honors a cooldown without calling the API', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const { cachedUsage } = require('../src/usage')
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bcm-')), 'usage.json')
  const body = { five_hour: { utilization: 10 } }
  fs.writeFileSync(file, JSON.stringify({ body, fetchedAt: Date.now() }))
  assert.deepEqual(await cachedUsage(file, 60_000), { body, fetchedAt: JSON.parse(fs.readFileSync(file)).fetchedAt })
  fs.writeFileSync(file, JSON.stringify({ body, fetchedAt: 0, cooldownUntil: Date.now() + 60_000 }))
  const r = await cachedUsage(file, 60_000, true)
  assert.equal(r.error.reason, 'rate-limited')
  assert.deepEqual(r.body, body)
})

test('lastLimits reads Codex rate limits and zeroes expired windows', () => {
  const { lastLimits } = require('../src/codex')
  const now = Date.parse('2026-10-21T12:00:00Z')
  const line = JSON.stringify({
    timestamp: '2026-10-21T11:59:00Z',
    payload: {
      rate_limits: {
        primary: { used_percent: 46, window_minutes: 300, resets_at: now / 1000 + 3600 },
        secondary: { used_percent: 21, window_minutes: 10080, resets_at: now / 1000 - 10 },
      },
    },
  })
  const r = lastLimits(`{"x":1}\n${line}\n`, now)
  assert.deepEqual(r.limits.map((l) => [l.kind, l.percentUsed]), [['five_hour', 46], ['seven_day', 0]])
  assert.equal(r.limits[1].resetsAt, undefined)
  assert.equal(lastLimits('{"a":1}\n', now), undefined)
})

test('lastLimits returns Codex context from the same event', () => {
  const { lastLimits } = require('../src/codex')
  const line = JSON.stringify({
    payload: {
      info: { last_token_usage: { input_tokens: 51_680 }, model_context_window: 258_400 },
      rate_limits: { primary: { used_percent: 5, window_minutes: 300, resets_at: 4_000_000_000 } },
    },
  })
  assert.deepEqual(lastLimits(line, 0).context, { tokens: 51_680, window: 258_400 })
})

test('lastLimits reads a usage-limit error after the last reading as 100% on the fullest window', () => {
  const { lastLimits } = require('../src/codex')
  const now = Date.parse('2026-10-21T12:00:00Z')
  const reading = JSON.stringify({
    timestamp: '2026-10-21T11:50:00Z',
    payload: {
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 99, window_minutes: 300, resets_at: now / 1000 + 3600 },
        secondary: { used_percent: 19, window_minutes: 10080, resets_at: now / 1000 + 86400 },
      },
    },
  })
  // Codex then logs an empty "premium" reading and the error itself.
  const premium = JSON.stringify({ timestamp: '2026-10-21T11:55:00Z', payload: { rate_limits: { limit_id: 'premium', primary: null, secondary: null } } })
  const hit = JSON.stringify({
    timestamp: '2026-10-21T11:55:01Z',
    payload: { type: 'task_complete', error: { message: 'You hit your usage limit', codex_error_info: 'usage_limit_exceeded' } },
  })
  const r = lastLimits([reading, premium, hit].join('\n'), now)
  assert.deepEqual(r.limits.map((l) => [l.kind, l.percentUsed]), [['five_hour', 100], ['seven_day', 19]])
  assert.equal(r.at.toISOString(), '2026-10-21T11:55:01.000Z')
  // The same error before a newer reading changes nothing, and after the reset the window is back to 0%.
  assert.equal(lastLimits([hit, reading].join('\n'), now).limits[0].percentUsed, 99)
  assert.equal(lastLimits([reading, hit].join('\n'), now + 7200_000).limits[0].percentUsed, 0)
})

test('limitsFromCodexUsage maps the usage endpoint and honours limit_reached', () => {
  const { limitsFromCodexUsage } = require('../src/codex')
  const body = {
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 39, limit_window_seconds: 18000, reset_at: 1_800_000_000 },
      secondary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: 1_800_100_000 },
    },
  }
  assert.deepEqual(limitsFromCodexUsage(body).map((l) => [l.kind, l.percentUsed]), [['five_hour', 39], ['seven_day', 25]])
  assert.equal(limitsFromCodexUsage(body)[0].resetsAt, '2027-01-15T08:00:00.000Z')
  body.rate_limit.limit_reached = true
  assert.deepEqual(limitsFromCodexUsage(body).map((l) => l.percentUsed), [100, 25])
  assert.deepEqual(limitsFromCodexUsage({ rate_limit: null }), [])
})

test('mergeCodex takes the newer reading and keeps the log context', () => {
  const { mergeCodex } = require('../src/codex')
  const api = { limits: [{ kind: 'five_hour', percentUsed: 40 }], at: new Date(2000) }
  const log = { limits: [{ kind: 'five_hour', percentUsed: 30 }], context: { tokens: 1, window: 2 }, at: new Date(1000) }
  assert.equal(mergeCodex(api, log).limits[0].percentUsed, 40)
  assert.deepEqual(mergeCodex(api, log).context, { tokens: 1, window: 2 })
  assert.equal(mergeCodex(api, { ...log, at: new Date(3000) }).limits[0].percentUsed, 30)
  assert.equal(mergeCodex(undefined, log).limits[0].percentUsed, 30)
  assert.equal(mergeCodex(undefined, undefined), undefined)
})
