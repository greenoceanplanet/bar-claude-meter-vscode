const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

/** Codex CLI writes its rate limits into every session log; nothing is requested over the network. */
const TAIL_BYTES = 512 * 1024
/** Newest log files to look through for one that carries rate limits. */
const MAX_FILES = 5

const KIND_BY_WINDOW_MIN = { 300: 'five_hour', 10080: 'seven_day' }

function sessionsDir() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')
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

/**
 * The last rate_limits in a log's text, as RateLimit[] (percentUsed, resetsAt ISO), with the context
 * of that request: its input tokens against the model's window.
 * A window whose reset time has passed is reported as 0% used: the old reading no longer applies.
 */
function lastLimits(text, now = Date.now()) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue
    try {
      const j = JSON.parse(lines[i])
      const rl = j.payload?.rate_limits
      if (!rl) continue
      const out = []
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
      if (out.length > 0) return { limits: out, context, at: new Date(j.timestamp ?? now) }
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

module.exports = { lastLimits, readCodexLimits, recentRollouts }
