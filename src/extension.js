const path = require('node:path')
const vscode = require('vscode')
const { fetchCodexUsage, limitsFromCodexUsage, mergeCodex, readCodexLimits } = require('./codex')
const { latestTranscript, readContext } = require('./context')
const { contextText, contextWindowFor, formatTokens, limitsFromUsage, meters, meterLabel, meterSvg, meterText } = require('./meter')
const { cachedUsage } = require('./usage')

// The block characters line up in Windows' fonts only; elsewhere the bars come from our icon font.
const BAR_ICONS = process.platform !== 'win32'
const QUOTA_COLOR = '#db724f'
const CODEX_COLOR = '#5B9DFF'
const TIME_COLOR = '#888888'
/** How often to look at the latest transcript (context size, and whether Claude is working). */
const TRANSCRIPT_POLL_MS = 5_000
/** A transcript quiet this long after writes means the turn ended. */
const TURN_IDLE_MS = 15_000
/** Readings younger than this are reused, so windows and back-to-back triggers share one request. */
const MIN_FETCH_GAP_MS = 30_000
/** How often to look at Codex's session logs (a local read, no request). */
const CODEX_POLL_MS = 15_000
/** Codex's usage endpoint is also asked this often, to catch what the logs never saw (other devices, a hit limit). */
const CODEX_FETCH_MS = 5 * 60_000
/** Reset time in the hover, weekday included: "Sat, 10/24, 09:00 PM" / "10. 24. (토) 오후 09:00". */
const RESET_FORMAT = { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' }
/** % used from which the item gets the warning / error background. */
const WARN_AT = 80
const ERROR_AT = 90

/** UI strings are English; l10n/bundle.l10n.<lang>.json translates them for VS Code's display language. */
const t = vscode.l10n.t
const locale = () => vscode.env.language

function reasonText(reason, codex = false) {
  switch (reason) {
    case 'no-credentials': return t('Claude Code sign-in not found (~/.claude/.credentials.json)')
    case 'expired': return codex ? t('Token expired. Run Codex once to renew it') : t('Token expired. Run Claude Code once to renew it')
    case 'rate-limited': return t('Too many requests, waiting a moment (429)')
    case 'http': return t('API error')
    case 'network': return t('Network error')
    default: return reason
  }
}

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  /** @type {Map<string, vscode.StatusBarItem>} */
  const items = new Map()
  let limits = []
  let fetchedAt
  let lastError
  let ctx
  /** What shows for Codex: the newer of the endpoint's reading and the log's. */
  let codex
  let codexApi
  let codexLog
  let codexError
  /** Latest log reading's time, when it last moved, and whether a Codex turn looks under way. */
  let codexLogAt
  let codexChangeAt = 0
  let codexWorking = false
  /** Last seen transcript write, and whether a turn looks under way. */
  let lastMtime
  let lastChangeAt = 0
  let working = false
  const openedAt = Date.now()

  const config = () => vscode.workspace.getConfiguration('barClaudeMeter')

  /** Context of the latest Claude Code session, for the end of the bar: text, percent and tooltip line. */
  function claudeContext() {
    if (!config().get('showContext', true) || !ctx) return undefined
    const window = contextWindowFor(ctx.tokens, ctx.model)
    const percent = Math.round((ctx.tokens / window) * 100)
    const line =
      t('Context {0} / {1} ({2}%)', formatTokens(ctx.tokens), formatTokens(window), percent) +
      (ctx.model ? ` · ${ctx.model}` : '') +
      ' · ' +
      t('From the latest Claude Code session · {0}', ctx.at.toLocaleTimeString(locale()))
    return { text: contextText(ctx.tokens, window), percent, line }
  }

  /** The same for Codex. Like Claude's, only a reply since this window opened counts. */
  function codexContext() {
    const c = codex?.context
    if (!config().get('showContext', true) || !c || !codex.contextAt || codex.contextAt.getTime() < openedAt) return undefined
    const percent = Math.round((c.tokens / c.window) * 100)
    const line =
      t('Context {0} / {1} ({2}%)', formatTokens(c.tokens), formatTokens(c.window), percent) +
      ' · ' +
      t('From the latest Codex session · {0}', codex.contextAt.toLocaleTimeString(locale()))
    return { text: contextText(c.tokens, c.window), percent, line }
  }

  /** Colors: the brand color, the theme's warning/error background from 80%/90% (context only warns). */
  function paint(item, color, worst, contextPercent = 0) {
    const warn = Math.max(worst, contextPercent) >= WARN_AT
    item.color = warn ? undefined : color
    item.backgroundColor =
      worst >= ERROR_AT
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : warn
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined
  }

  /**
   * Usage is fetched when a turn starts (the transcript starts changing) and when it ends
   * (quiet for TURN_IDLE_MS), not on a timer. The context reading rides along.
   */
  async function watchTranscript() {
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? []
    const t = await latestTranscript(folders)
    if (!t) return
    const now = Date.now()
    if (t.mtime !== lastMtime) {
      const first = lastMtime === undefined
      lastMtime = t.mtime
      lastChangeAt = now
      // A transcript already there when the window opened belongs to an earlier session.
      if (first) return
      let next = await readContext(t.file)
      // Resuming a session rewrites its transcript without a new request; only replies since opening count.
      if (next && next.at.getTime() < openedAt) next = undefined
      if (next?.tokens !== ctx?.tokens || next?.at.getTime() !== ctx?.at.getTime()) {
        ctx = next
        render()
      }
      if (!working) {
        working = true
        void refresh()
      }
    } else if (working && now - lastChangeAt >= TURN_IDLE_MS) {
      working = false
      void refresh()
    }
  }

  const NAMES = { usage: 'Claude Bar Meter', codex: 'Codex Bar Meter' }

  function itemFor(kind, index) {
    let item = items.get(kind)
    if (!item) {
      // Right side: higher priority sits further left, so Claude comes before Codex.
      item = vscode.window.createStatusBarItem(`barClaudeMeter.${kind}`, vscode.StatusBarAlignment.Right, 1000 - index)
      item.name = NAMES[kind] ?? kind
      item.command = 'barClaudeMeter.refresh'
      items.set(kind, item)
      context.subscriptions.push(item)
    }
    return item
  }

  function tooltip(list, title, color, updated, error, extra) {
    const md = new vscode.MarkdownString()
    md.supportHtml = true
    md.appendMarkdown(`**${title}**\n\n`)
    for (const m of list) {
      const svg = Buffer.from(meterSvg(m, color, TIME_COLOR)).toString('base64')
      const left = t('**{0}%** left ({1}% used)', m.percentLeft, m.percentUsed)
      const time = m.timeLeft ? ` · ${t('{0} left', m.timeLeft)}` : ''
      const reset = m.resetsAt ? ` · ${t('resets {0}', m.resetsAt.toLocaleString(locale(), RESET_FORMAT))}` : ''
      md.appendMarkdown(`${m.label} ![bar](data:image/svg+xml;base64,${svg}) ${left}${time}${reset}\n\n`)
    }
    md.appendMarkdown(
      `<span style="color:${color};">${t('top ▀ = tokens left')}</span> · <span style="color:${TIME_COLOR};">${t('bottom ▄ = time left')}</span>\n\n`,
    )
    if (extra) md.appendMarkdown(`${extra}\n\n`)
    if (updated) md.appendMarkdown(t('Updated: {0}', updated.toLocaleTimeString(locale())))
    if (error) md.appendMarkdown(`\n\n$(warning) ${error}`)
    md.appendMarkdown(`\n\n${t('Click to refresh')}`)
    md.supportThemeIcons = true
    return md
  }

  function render() {
    renderClaude()
    renderCodex()
  }

  /** One item for every limit (5h, 7d, …) plus the context, sharing one tooltip; the worst limit sets the colors. */
  function renderClaude() {
    if (!config().get('showClaude', true)) {
      items.get('usage')?.hide()
      return
    }
    const list = meters(limits, new Date(), config().get('barWidth', 8))
    const item = itemFor('usage', 0)
    if (list.length === 0) {
      item.text = '$(pulse) Claude'
      item.accessibilityInformation = undefined
      item.color = undefined
      item.backgroundColor = undefined
      item.tooltip = lastError ? `Claude Bar Meter: ${lastError}` : `Claude Bar Meter: ${t('Loading…')}`
      item.show()
      return
    }
    const c = claudeContext()
    const showNumbers = config().get('showNumbers', false)
    // The context follows the last bar after a space.
    item.text = (lastError ? '$(warning) ' : '') + list.map((m) => meterText(m, showNumbers, BAR_ICONS)).join(' ') + (c ? ` ${c.text}` : '')
    item.accessibilityInformation = { label: `Claude ${meterLabel(list)}${c ? ` ${c.text}` : ''}` }
    paint(item, QUOTA_COLOR, Math.max(...list.map((m) => m.percentUsed)), c?.percent)
    item.tooltip = tooltip(list, 'Claude usage', QUOTA_COLOR, fetchedAt, lastError, c?.line)
    item.show()
  }

  /** Codex (ChatGPT) limits and context, from its local session logs; hidden when there are none. */
  function renderCodex() {
    const list = config().get('showCodex', true) && codex ? meters(codex.limits, new Date(), config().get('barWidth', 8)) : []
    if (list.length === 0) {
      items.get('codex')?.hide()
      return
    }
    const c = codexContext()
    const item = itemFor('codex', 10)
    item.text = list.map((m) => meterText(m, config().get('showNumbers', false), BAR_ICONS)).join(' ') + (c ? ` ${c.text}` : '')
    item.accessibilityInformation = { label: `Codex ${meterLabel(list)}${c ? ` ${c.text}` : ''}` }
    paint(item, CODEX_COLOR, Math.max(...list.map((m) => m.percentUsed)), c?.percent)
    item.tooltip = tooltip(list, 'Codex (ChatGPT) usage', CODEX_COLOR, codex.at, codexError, c?.line)
    item.show()
  }

  /** The log is a local read: live percent while Codex runs. A turn that just ended also asks the endpoint. */
  async function refreshCodexLog() {
    codexLog = await readCodexLimits()
    const at = codexLog?.at.getTime()
    const now = Date.now()
    let turnEnded = false
    if (at !== codexLogAt) {
      const first = codexLogAt === undefined
      codexLogAt = at
      codexChangeAt = now
      codexWorking = !first
    } else if (codexWorking && now - codexChangeAt >= TURN_IDLE_MS) {
      codexWorking = false
      turnEnded = true
    }
    mergeCodexState()
    if (turnEnded) void refreshCodexApi()
  }

  function mergeCodexState() {
    const next = mergeCodex(codexApi, codexLog)
    if (JSON.stringify(next) !== JSON.stringify(codex)) {
      codex = next
      renderCodex()
    }
  }

  /** Codex's usage endpoint, through its own cache file (shared by windows, with a 429 cooldown). */
  async function refreshCodexApi(force = false) {
    const r = await cachedUsage(codexCacheFile, MIN_FETCH_GAP_MS, force === true, fetchCodexUsage)
    const limitsNow = r.body ? limitsFromCodexUsage(r.body) : []
    codexApi = limitsNow.length > 0 && r.fetchedAt ? { limits: limitsNow, at: new Date(r.fetchedAt) } : codexApi
    // Without a ChatGPT login (API-key sign-in) the logs alone are fine, so that is no error.
    codexError = r.error && r.error.reason !== 'no-credentials' ? reasonText(r.error.reason, true) + (r.error.detail ? ` (${r.error.detail})` : '') : undefined
    mergeCodexState()
    renderCodex()
  }

  const cacheFile = path.join(context.globalStorageUri.fsPath, 'usage.json')
  const codexCacheFile = path.join(context.globalStorageUri.fsPath, 'codex-usage.json')
  /** force: a click, which skips the cache's freshness (never its 429 cooldown). */
  async function refresh(force = false) {
    if (force === true) void refreshCodexApi(true)
    const r = await cachedUsage(cacheFile, MIN_FETCH_GAP_MS, force === true)
    if (r.body) {
      const next = limitsFromUsage(r.body)
      if (next.length > 0) limits = next
    }
    if (r.fetchedAt) fetchedAt = new Date(r.fetchedAt)
    lastError = r.error ? reasonText(r.error.reason) + (r.error.detail ? ` (${r.error.detail})` : '') : undefined
    render()
  }

  // Keep the time bar moving between fetches.
  const tick = setInterval(render, 60_000)
  const watch = setInterval(watchTranscript, TRANSCRIPT_POLL_MS)
  const watchCodex = setInterval(refreshCodexLog, CODEX_POLL_MS)
  const fetchCodex = setInterval(refreshCodexApi, CODEX_FETCH_MS)
  context.subscriptions.push(
    { dispose: () => { clearInterval(tick); clearInterval(watch); clearInterval(watchCodex); clearInterval(fetchCodex) } },
    vscode.commands.registerCommand('barClaudeMeter.refresh', () => refresh(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('barClaudeMeter')) render()
    }),
  )

  // Window opened.
  render()
  void refresh()
  void watchTranscript()
  void refreshCodexLog()
  void refreshCodexApi()
}

function deactivate() { }

module.exports = { activate, deactivate }
