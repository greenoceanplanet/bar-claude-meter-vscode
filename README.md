# Claude/Codex Bar Meter (VS Code)

![Status bar](https://raw.githubusercontent.com/greenoceanplanet/bar-claude-meter-vscode/master/assets/screenshot.png)

Claude (orange) and Codex / ChatGPT (blue) 5-hour and weekly usage limits as stacked bars on the right of the VS Code status bar.
VS Code counterpart of [bar-claude-meter](https://github.com/greenoceanplanet/bar-claude-meter).

```
5h█████▀▀⠀▏7d██▀▀▀⠀⠀⠀▏C62%   5h██████▀⠀▏7d█████▀▀▏C6%
└──────── Claude ────────┘   └──────── Codex ────────┘
```

- Each bar: top half = quota left, bottom half = time left in the window (`█` both, `▀` quota only, `▄` time only).
- `C62%` right after a bar: context window used by the latest Claude Code / Codex session (shown once the session replies while this window is open).
- Hover for the two-color bars, % left and reset time. Click to refresh.
- Background turns yellow at 80% used, red at 90%. Right-click the status bar to hide either meter.

## How it gets the numbers

- Claude usage: reads Claude Code's own login (`~/.claude/.credentials.json`, or the macOS Keychain) and calls
  `api.anthropic.com/api/oauth/usage`. No separate login. The token is only read, never refreshed or stored.
  This endpoint is undocumented and rate-limited, so it is called only when a window opens, when a
  Claude Code turn starts and ends (seen from its transcript file), and on click. Readings are shared
  across windows for 30 s, and a 429 pauses all requests for 5 minutes.
- Claude context: the last main-loop request's input + cache tokens in `~/.claude/projects/<workspace>/*.jsonl`.
- Codex: no request and no login. Codex CLI writes its limits and token counts into its session logs
  (`~/.codex/sessions/**/rollout-*.jsonl`, or `$CODEX_HOME`); the latest entry is read every 15 s.
  The numbers are as of Codex's last activity, and a window whose reset time has passed shows 0% used.

## Settings

| Setting | Default | |
|---|---|---|
| `barClaudeMeter.barWidth` | 8 | Cells per bar |
| `barClaudeMeter.showNumbers` | false | Show % left and time left next to bars |
| `barClaudeMeter.showContext` | true | Show `C%` (Claude, and Codex in blue) |
| `barClaudeMeter.showClaude` | true | Show the Claude limits bar |
| `barClaudeMeter.showCodex` | true | Show the Codex (ChatGPT) bar, read from `~/.codex/sessions` |

## Install

From the [Marketplace](https://marketplace.visualstudio.com/items?itemName=greenoceanplanet.bar-claude-meter-vscode), or search "Claude/Codex Bar Meter" in the Extensions view.

## Windows tray app

A standalone tray version without VS Code: [bar-claude-meter-tray](https://github.com/greenoceanplanet/bar-claude-meter-tray) ([download the exe](https://github.com/greenoceanplanet/bar-claude-meter-vscode/releases/tag/desktop-v0.1.1)).

## License

MIT
