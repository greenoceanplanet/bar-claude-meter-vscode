const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const { getJson } = require('./usage')

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'

/**
 * Two sources: Codex CLI writes its rate limits into every session log (live, but only as of its last
 * request, and not at all once the limit is hit), and ChatGPT's usage endpoint, which Codex's own /status
 * asks, answers for the account whatever was used where.
 */
const TAIL_BYTES = 512 * 1024
/** Newest log files to look through for one that carries rate limits. */
const MAX_FILES = 5

const KIND_BY_WINDOW_MIN = { 300: 'five_hour', 10080: 'seven_day' }

function codexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

function sessionsDir() {
  return path.join(codexHome(), 'sessions')
}

/** Names of a folder, newest (largest) first. */
async function listDesc(dir) {
  try {
    return (await fs.readdir(dir)).sort().reverse()
  } catch {
    return []
  }
}

/** Newest rollout files, walking sessions/YYYY/MM/DD from the latest day. @returns {Promise<{ file: string, mtime: number }[]>} */
async function recentRollouts(limit = MAX_FILES) {
  const root = sessionsDir()
  const out = []
  for (const y of await listDesc(root)) {
    for (const m of await listDesc(path.join(root, y))) {
      for (const d of await listDesc(path.join(root, y, m))) {
        const dir = path.join(root, y, m, d)
        const files = []
        for (const name of await listDesc(dir)) {
          if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
          const file = path.join(dir, name)
          try {
            files.push({ file, mtime: (await fs.stat(file)).mtimeMs })
          } catch { }
        }
        out.push(...files.sort((a, b) => b.mtime - a.mtime))
        if (out.length >= limit) return out.slice(0, limit)
      }
    }
  }
  return out
}

/** A reading with its windows saturated: the percent of the fullest still-open window becomes 100. */
function saturate(out) {
  const open = out.filter((l) => l.resetsAt !== undefined)
  if (open.length === 0 || open.some((l) => l.percentUsed >= 100)) return out
  const full = open.reduce((a, b) => (b.percentUsed > a.percentUsed ? b : a))
  return out.map((l) => (l === full ? { ...l, percentUsed: 100 } : l))
}

/** Codex logs a hit limit as an error on the turn; the rate_limits event just before it still reads 99%. */
function limitHitAt(line) {
  if (!line.includes('usage_limit_exceeded')) return undefined
  try {
    const j = JSON.parse(line)
    const info = j.payload?.error?.codex_error_info ?? j.payload?.codex_error_info
    return info === 'usage_limit_exceeded' ? Date.parse(j.timestamp) : undefined
  } catch {
    return undefined
  }
}

/**
 * The last rate_limits in a log's text, as RateLimit[] (percentUsed, resetsAt ISO), with the context
 * of that request: its input tokens against the model's window.
 * A window whose reset time has passed is reported as 0% used: the old reading no longer applies.
 * A usage-limit error logged after the reading means the fullest open window is exhausted (100%).
 */
function lastLimits(text, now = Date.now()) {
  const lines = text.split('\n')
  let hitAt
  for (let i = lines.length - 1; i >= 0; i--) {
    if (hitAt === undefined) {
      hitAt = limitHitAt(lines[i])
      if (hitAt !== undefined) continue
    }
    if (!lines[i].includes('"rate_limits"')) continue
    try {
      const j = JSON.parse(lines[i])
      const rl = j.payload?.rate_limits
      if (!rl) continue
      let out = []
      for (const w of [rl.primary, rl.secondary]) {
        const kind = KIND_BY_WINDOW_MIN[w?.window_minutes]
        if (!kind || typeof w.used_percent !== 'number') continue
        const resetsMs = typeof w.resets_at === 'number' ? w.resets_at * 1000 : undefined
        const expired = resetsMs !== undefined && resetsMs <= now
        out.push({
          kind,
          percentUsed: expired ? 0 : w.used_percent,
          resetsAt: resetsMs !== undefined && !expired ? new Date(resetsMs).toISOString() : undefined,
        })
      }
      const info = j.payload?.info
      const tokens = info?.last_token_usage?.input_tokens
      const window = info?.model_context_window
      const context = typeof tokens === 'number' && typeof window === 'number' && window > 0 ? { tokens, window } : undefined
      if (out.length === 0) continue
      let at = new Date(j.timestamp ?? now)
      if (hitAt !== undefined && hitAt >= at.getTime()) {
        out = saturate(out)
        at = new Date(hitAt)
      }
      return { limits: out, context, at }
    } catch { }
  }
  return undefined
}

async function readTail(file) {
  const handle = await fs.open(file, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    await handle.read(buf, 0, buf.length, start)
    return buf.toString('utf-8')
  } finally {
    await handle.close()
  }
}

/** Latest Codex limits, or undefined when Codex is not installed or has not reported yet. @returns {Promise<{ limits: object[], at: Date } | undefined>} */
async function readCodexLimits() {
  for (const { file } of await recentRollouts()) {
    try {
      const r = lastLimits(await readTail(file))
      if (r) return r
    } catch { }
  }
  return undefined
}

function authPath() {
  return path.join(codexHome(), 'auth.json')
}

/** Expiry of a JWT in ms, or undefined. */
function jwtExpiry(token) {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf-8')).exp
    return typeof exp === 'number' ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

/** Codex's own ChatGPT login. Read only; Codex refreshes the token itself while it runs. */
async function fetchCodexUsage() {
  let tokens
  try {
    tokens = JSON.parse(await fs.readFile(authPath(), 'utf-8'))?.tokens
  } catch { }
  if (!tokens?.access_token) return { ok: false, reason: 'no-credentials' }
  const exp = jwtExpiry(tokens.access_token)
  if (exp !== undefined && Date.now() >= exp) return { ok: false, reason: 'expired' }
  const headers = { Authorization: `Bearer ${tokens.access_token}`, 'User-Agent': 'codex-cli' }
  if (tokens.account_id) headers['ChatGPT-Account-Id'] = tokens.account_id
  return getJson(USAGE_URL, headers)
}

/** The usage endpoint's body → RateLimit[]; a limit the server calls reached reads 100% whatever the windows say. @returns {object[]} */
function limitsFromCodexUsage(body) {
  const rl = body?.rate_limit
  if (!rl || typeof rl !== 'object') return []
  let out = []
  for (const w of [rl.primary_window, rl.secondary_window]) {
    const kind = KIND_BY_WINDOW_MIN[w?.limit_window_seconds / 60]
    if (!kind || typeof w.used_percent !== 'number') continue
    out.push({
      kind,
      percentUsed: w.used_percent,
      resetsAt: typeof w.reset_at === 'number' ? new Date(w.reset_at * 1000).toISOString() : undefined,
    })
  }
  if ((rl.limit_reached === true || rl.allowed === false) && !out.some((l) => l.percentUsed >= 100)) out = saturate(out)
  return out
}

/**
 * The newer of the endpoint's reading and the log's, so the log's live percent shows between requests and
 * the endpoint's covers what the logs never saw. The log's context rides along, with its own time.
 * @param {{ limits: object[], at: Date } | undefined} api
 * @param {{ limits: object[], context?: object, at: Date } | undefined} log
 */
function mergeCodex(api, log) {
  const apiNewer = api && (!log || api.at.getTime() > log.at.getTime())
  const main = apiNewer ? api : log ?? api
  if (!main) return undefined
  return { limits: main.limits, at: main.at, context: log?.context, contextAt: log?.at }
}

module.exports = { lastLimits, readCodexLimits, recentRollouts, fetchCodexUsage, limitsFromCodexUsage, mergeCodex }
