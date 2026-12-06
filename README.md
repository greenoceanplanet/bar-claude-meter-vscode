# Claude Usage Bar Meter (VS Code)

![Status bar](https://raw.githubusercontent.com/greenoceanplanet/bar-claude-meter-vscode/master/assets/screenshot.png)

Claude 5-hour / weekly usage limits as stacked bars on the right of the VS Code status bar.
VS Code counterpart of [bar-claude-meter](https://github.com/greenoceanplanet/bar-claude-meter).

```
5h█████▀▀⠀▏  7d██▀▀▀⠀⠀⠀▏  C62%
```

- Each bar: top half = quota left, bottom half = time left in the window (`█` both, `▀` quota only, `▄` time only).
- `C62%`: context window used by the latest Claude Code session in this workspace.
- Hover for the two-color bars, % left and reset time. Click to refresh.
- Background turns yellow at 80% used, red at 90%.

## How it gets the numbers

- Usage: reads Claude Code's own login (`~/.claude/.credentials.json`, or the macOS Keychain) and calls
  `api.anthropic.com/api/oauth/usage`. No separate login. The token is only read, never refreshed or stored.
  This endpoint is undocumented and rate-limited, so it is called only when a window opens, when a
  Claude Code turn starts and ends (seen from its transcript file), and on click. Readings are shared
  across windows for 30 s, and a 429 pauses all requests for 5 minutes.
- Context: the last main-loop request's input + cache tokens in `~/.claude/projects/<workspace>/*.jsonl`.

## Settings

| Setting | Default | |
|---|---|---|
| `barClaudeMeter.barWidth` | 8 | Cells per bar |
| `barClaudeMeter.showNumbers` | false | Show % left and time left next to bars |
| `barClaudeMeter.showContext` | true | Show `C%` |

## Install

From the [Marketplace](https://marketplace.visualstudio.com/items?itemName=greenoceanplanet.bar-claude-meter-vscode), or search "Claude Usage Bar Meter" in the Extensions view.

## Windows tray app

A standalone tray version without VS Code: [download the exe](https://github.com/greenoceanplanet/bar-claude-meter-vscode/releases/tag/desktop-v0.1.1) (source in [`desktop/`](desktop/)).

- Click the tray icon to fetch and show both bars (orange = quota left, gray = time left) with % left and reset time. Nothing is fetched until you click. The endpoint is rate-limited, so clicking too often may show "Too many requests"; just try again a little later.
- The icon itself shows the last 5h reading.
- Same login as above (`~/.claude/.credentials.json`); run Claude Code once if the token has expired.
- Lightweight: a single ~270 KB exe using about 3 MB of private memory. One instance at a time. Unsigned, so SmartScreen may warn on first run (More info → Run anyway).
- To start with Windows: press `Win+R`, type `shell:startup`, press Enter, and put a shortcut to the exe in the folder that opens (right-drag the exe there → Create shortcuts here). Delete the shortcut to stop.

## License

MIT
