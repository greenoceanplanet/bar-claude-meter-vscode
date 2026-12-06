const path = require('node:path')
const vscode = require('vscode')
const { latestTranscript, readContext } = require('./context')
const { contextText, contextWindowFor, formatTokens, limitsFromUsage, meters, meterSvg, meterText } = require('./meter')
const { cachedUsage } = require('./usage')

const QUOTA_COLOR = '#db724f'
const TIME_COLOR = '#888888'
/** How often to look at the latest transcript (context size, and whether Claude is working). */
const TRANSCRIPT_POLL_MS = 5_000
/** A transcript quiet this long after writes means the turn ended. */
const TURN_IDLE_MS = 15_000
/** Readings younger than this are reused, so windows and back-to-back triggers share one request. */
const MIN_FETCH_GAP_MS = 30_000
/** Reset time in the hover, weekday included: "Sat, 10/24, 09:00 PM" / "10. 24. (토) 오후 09:00". */
const RESET_FORMAT = { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' }
/** % used from which the item gets the warning / error background. */
const WARN_AT = 80
const ERROR_AT = 90

/** UI strings are English; l10n/bundle.l10n.<lang>.json translates them for VS Code's display language. */
const t = vscode.l10n.t
const locale = () => vscode.env.language

function reasonText(reason) {
  switch (reason) {
    case 'no-credentials': return t('Claude Code sign-in not found (~/.claude/.credentials.json)')
    case 'expired': return t('Token expired. Run Claude Code once to renew it')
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
  /** Last seen transcript write, and whether a turn looks under way. */
  let lastMtime
  let lastChangeAt = 0
  let working = false
  const openedAt = Date.now()

  const config = () => vscode.workspace.getConfiguration('barClaudeMeter')

  function renderContext() {
    if (!config().get('showContext', true) || !ctx) {
      items.get('context')?.hide()
      return
    }
    const window = contextWindowFor(ctx.tokens, ctx.model)
    const percent = Math.round((ctx.tokens / window) * 100)
    const item = itemFor('context', 10)
    item.text = contextText(ctx.tokens, window)
    // Theme foreground, so it reads on any status bar background; warn with the theme's background.
    item.backgroundColor = percent >= WARN_AT ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
    item.tooltip =
      t('Context {0} / {1} ({2}%)', formatTokens(ctx.tokens), formatTokens(window), percent) +
      (ctx.model ? ` · ${ctx.model}` : '') +
      '\n' +
      t('From the latest Claude Code session · {0}', ctx.at.toLocaleTimeString(locale()))
    item.show()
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

  function itemFor(kind, index) {
    let item = items.get(kind)
    if (!item) {
      // Right side: higher priority sits further left, so usage comes before context.
      item = vscode.window.createStatusBarItem(`barClaudeMeter.${kind}`, vscode.StatusBarAlignment.Right, 1000 - index)
      item.name = `Claude ${kind}`
      item.command = 'barClaudeMeter.refresh'
      items.set(kind, item)
      context.subscriptions.push(item)
    }
    return item
  }

  function tooltip(list) {
    const md = new vscode.MarkdownString()
    md.supportHtml = true
    md.appendMarkdown('**Claude usage**\n\n')
    for (const m of list) {
      const svg = Buffer.from(meterSvg(m, QUOTA_COLOR, TIME_COLOR)).toString('base64')
      const left = t('**{0}%** left ({1}% used)', m.percentLeft, m.percentUsed)
      const time = m.timeLeft ? ` · ${t('{0} left', m.timeLeft)}` : ''
      const reset = m.resetsAt ? ` · ${t('resets {0}', m.resetsAt.toLocaleString(locale(), RESET_FORMAT))}` : ''
      md.appendMarkdown(`${m.label} ![bar](data:image/svg+xml;base64,${svg}) ${left}${time}${reset}\n\n`)
    }
    md.appendMarkdown(
      `<span style="color:${QUOTA_COLOR};">${t('top ▀ = tokens left')}</span> · <span style="color:${TIME_COLOR};">${t('bottom ▄ = time left')}</span>\n\n`,
    )
    if (fetchedAt) md.appendMarkdown(t('Updated: {0}', fetchedAt.toLocaleTimeString(locale())))
    if (lastError) md.appendMarkdown(`\n\n$(warning) ${lastError}`)
    md.appendMarkdown(`\n\n${t('Click to refresh')}`)
    md.supportThemeIcons = true
    return md
  }

  function render() {
    const width = config().get('barWidth', 8)
    const showNumbers = config().get('showNumbers', false)
    const list = meters(limits, new Date(), width)
    renderContext()

    // One item for every limit (5h, 7d, …), sharing one tooltip; the worst limit sets the colors.
    const item = itemFor('usage', 0)
    if (list.length === 0) {
      item.text = '$(pulse) Claude'
      item.color = undefined
      item.backgroundColor = undefined
      item.tooltip = lastError ? `Claude Usage Bar Meter: ${lastError}` : `Claude Usage Bar Meter: ${t('Loading…')}`
      item.show()
      return
    }

    const worst = Math.max(...list.map((m) => m.percentUsed))
    item.text = (lastError ? '$(warning) ' : '') + list.map((m) => meterText(m, showNumbers)).join(' ')
    item.color = worst >= WARN_AT ? undefined : QUOTA_COLOR
    item.backgroundColor =
      worst >= ERROR_AT
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : worst >= WARN_AT
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined
    item.tooltip = tooltip(list)
    item.show()
  }

  const cacheFile = path.join(context.globalStorageUri.fsPath, 'usage.json')
  /** force: a click, which skips the cache's freshness (never its 429 cooldown). */
  async function refresh(force = false) {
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
  context.subscriptions.push(
    { dispose: () => { clearInterval(tick); clearInterval(watch) } },
    vscode.commands.registerCommand('barClaudeMeter.refresh', () => refresh(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('barClaudeMeter')) render()
    }),
  )

  // Window opened.
  render()
  void refresh()
  void watchTranscript()
}

function deactivate() { }

module.exports = { activate, deactivate }
