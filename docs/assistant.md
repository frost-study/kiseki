# Asking Claude from the chart

When the demo runs on your own machine (`npm run dev`), a Claude panel sits beside the chart. You write what you want in
plain words; Claude reads the chart and its order flow, works it the way you would (symbol, timeframe, indicators,
drawings, the view, replay) and answers in the panel. Every change happens on the chart in front of you, and drawings can be taken back with undo.

- [Setting it up](#setting-it-up) · [Subscription](#subscription) · [Pay as you go](#pay-as-you-go)
- [Using it](#using-it)
- [What Claude can do on the chart](#what-claude-can-do-on-the-chart)
- [How it works](#how-it-works)
- [Security](#security)
- [Turning it off](#turning-it-off)

## Setting it up

The panel talks to [Claude Code](https://code.claude.com), which must be installed on the same machine (the bridge looks
for `claude` on the `PATH`, in `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin` and `/usr/local/bin`, or at
`KISEKI_CLAUDE_BIN`). Nothing else is installed: the bridge is part of `tools/serve.mjs` and has no dependencies.

The panel offers two ways to pay. The menu that opens from the label in its header (“Subscription · Opus”) shows which are ready. A way that is not ready is greyed
out with the reason.

### Subscription

Sign in to Claude Code once with your Claude plan (Pro or Max):

```bash
claude auth login
```

Turns then count against your plan's usage limits, like any other Claude Code session. The panel shows how much of the
current five-hour window is used. No API key is read or passed on in this mode, even if one is set.

### Pay as you go

Turns are billed to an Anthropic API key, and the panel shows what the conversation has cost so far. The bridge looks for
the key in this order and uses the first it finds:

1. **A command that prints the key**, in `KISEKI_API_KEY_COMMAND` (in the environment or in `.env.local` at the root of the
   repository). For 1Password:

   ```bash
   # .env.local
   KISEKI_API_KEY_COMMAND=op read "op://Private/Anthropic/credential"
   ```

2. **The macOS Keychain**, a generic password named `kiseki-anthropic-api-key` (another name can be set with
   `KISEKI_KEYCHAIN_SERVICE`). Store it once; `security` asks for the key, so it never appears in the shell history:

   ```bash
   security add-generic-password -a "$USER" -s kiseki-anthropic-api-key -w
   ```

3. **`ANTHROPIC_API_KEY`** in the environment the dev server was started with.
4. **`ANTHROPIC_API_KEY`** in `.env.local`.

With the first two the bridge never holds the key: it hands the command to Claude Code as its `apiKeyHelper`, and Claude
Code runs it when it needs the key (the Keychain may ask once to allow `security`). `.env.local` is ignored by git, and the
dev server refuses to serve any `.env` file.

## Using it

Open `http://localhost:5177/`. The panel is folded to a narrow rail with ⌘K (Ctrl+K), or with the arrow in its header.

- **Enter** sends, **Shift+Enter** starts a new line (Enter that confirms Japanese input is left alone), **Esc** stops
  the turn.
- **+** starts a new conversation. Changing the way to pay, the model or the effort also starts one.
- Each step Claude takes on the chart is listed under your message as it happens; a look at the chart shows the picture
  it took.
- The conversation lasts as long as the tab (it is kept in session storage, pictures left out).

The menu sets:

| Setting | Choices | Default |
|---|---|---|
| Billing | Subscription, pay as you go | the subscription when it is ready |
| Model | Opus, Sonnet, Haiku (the latest of each) | Opus |
| Effort | low, medium, high: how long Claude thinks before it acts | medium |

Some things to ask:

- "Switch to 4h and add Bollinger Bands and MACD"
- "Draw horizontal lines at the swing highs and lows of the last two weeks, then look at the chart to check them"
- "Is the RSI diverging from the price here?"
- "Replay from a week ago at 10 bars a second"
- "Show me where the close is above the 200-bar average and the 3-bar RSI is under 15"
- "Test buying a break of the 20-bar high and leaving below the 10-bar low, with a 2 ATR stop. Then try it on 4h"
- "Start a replay a month back, buy with a stop one percent under the entry, and step until it fills"
- "On which weekday does this symbol move most, and how does its hourly return correlate with NOVA's?"

The symbols in the demo are synthetic, and Claude says so; it does not give advice to buy or sell.

## What Claude can do on the chart

Each message carries a short summary of the chart (symbol, timeframe, what is on it, the visible range), and the first in a
conversation also the catalog of symbols, timeframes, chart types with their settings, indicators with their inputs, and drawing tools. Times
go both ways as ISO 8601 in the chart's time zone.

| Reads | Changes |
|---|---|
| `get_chart_state`: what is on the chart, and the catalog | `set_symbol`, `set_timeframe`, `set_chart_type` (with the settings of types that have them, such as the footprint's mode and rows) |
| `get_bars`: OHLCV as CSV (up to 500 rows; longer ranges are merged into groups of bars) | `add_indicator`, `update_indicator`, `remove_indicator` |
| `get_indicator_values`: an indicator's plotted values (a formula's columns by the names it gives them) | `add_drawing`, `update_drawing` (move or recolor), `remove_drawing` (trend lines, rays, levels, rectangles, Fibonacci…) |
| `capture_chart`: a picture of the chart as it is on screen | `add_price_line`, `remove_price_line` |
| `get_order_flow`: buying and selling per bar, a bar's footprint (with imbalances and their ratios), the order book (the last hours of trading) | `set_view` (a time range, the last N bars, a moment, fit all), `set_price_scale` (linear, log, percent, auto) |
| `analyze`: statistics of formulas over many bars (see below) | `set_display` (theme, language, time zone, live updates, sample trades), `compare` |
| | `replay`: start, play, step (also until the practice account gets a fill), back, seek, stop |
| | `backtest`: test rules written as formulas, or a registered strategy, and get the statistics and the trades back |
| | `practice`: buy or sell (with a stop and a target set from the fill), close, move the stop or the target, the account with its costs, and a report of the session so far |

`analyze` answers questions about many bars in one call, so Claude need not read them row by row. It takes up to eight
formulas by name (`{ "ret": "(close / close[1] - 1) * 100" }`) and gives, for each, the count, mean, median, standard
deviation, the minimum and maximum with their times, the sum, and the first and last value, over all the bars on the chart
or a range. A `where` condition picks the bars counted; `by` gives one row per weekday, month, year, hour or day on the
chart's clock; `top` lists the bars with the largest and smallest value; `correlate` correlates the values with each other;
`versus` runs the same formulas on another symbol's bars of the same timeframe, pairs them by time and correlates each
value between the two. During a replay it sees only what the replay has shown, and pairs nothing of the other symbol from
the replay's last bar on.

Claude can also write [formulas](specification.md#formulas): `add_indicator` with the id `formula` and
`{ expr: 'ema(close, 20) - ema(close, 50)' }` puts a typed indicator on the chart, and `backtest` takes its rules in the
same language (the catalog lists the series and functions). A formula is parsed, never run as code, so what Claude
writes can do nothing but compute over the bars. A backtest's result appears on the chart and in the strategy tester,
set to what was run, so you can change a number and run it again yourself; Claude is told to report the figures as
they are and that a test of the past is not a forecast. Trading in `practice` is against the simulated account of a
replay only: there is no tool that reaches a real account, because there is none in the chart.

The tools are defined once in `src/assistant/schema.js` and carried out in the page by `src/assistant/actions.js`, through
the widget's public API. Claude Code's own tools (files, shell, web) are not given to it: it can only work the chart.

## How it works

```
page (src/assistant/panel.js)
  │  POST /api/claude/chat ──────────────▶  bridge (tools/claude-bridge.mjs, inside tools/serve.mjs)
  │  ◀── server-sent events: text, steps        │  one `claude -p` process per conversation, stream-json in and out
  │                                              ▼
  │                                         Claude Code ──▶ MCP server over stdio (tools/kiseki-mcp.mjs)
  │  ◀── "run set_timeframe {…}" ────────────── bridge ◀──────┘
  └─ POST /api/claude/tool-result ─────────▶ bridge ──▶ MCP server ──▶ Claude Code
```

A conversation is one long-running Claude Code process (`claude -p --input-format stream-json`), started with
`--tools ""`, the Kiseki MCP server only (`--strict-mcp-config`), no settings files, no saved session and its own system
prompt. When Claude calls a chart tool, the MCP server asks the bridge, the bridge asks the page over the open event
stream, the page runs it on the chart and posts the result back. A page that is closed mid-turn stops the turn; a
conversation left alone for 30 minutes is ended.

The subscription runs Claude Code as it is signed in. Pay as you go adds `--bare`, which makes Claude Code use the API key
and never the sign-in.

## Security

- The dev server listens on 127.0.0.1 only. The bridge also refuses a request whose `Host` is not localhost (against DNS
  rebinding) and one sent by a page of another origin.
- Requests that do something must carry the header `x-kiseki-bridge: 1`. A page on another site cannot add it without a
  preflight, and preflights are refused, so it cannot start or steer a conversation.
- The MCP server reaches the bridge with a random token made when the dev server starts.
- `/api/claude/status` says which ways to pay are ready and the plan's name, never the account's e-mail or ids, nor a key.
- The Claude Code process runs in a scratch directory with no tools besides the chart. In subscription mode
  `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are taken out of its environment.
- The chart summary sent with each message is marked as data written by the app, not instructions.
- Claude Code lists the process among the machine's sessions, so it can appear where other Claude Code sessions list their
  peers. It is started with `crossSessionInbound: "refuse"`, so it turns their messages away.

## Turning it off

- `KISEKI_CLAUDE=0 npm run dev` starts the dev server without the bridge (`tools/chrome.mjs` does this for screenshots
  and benchmarks).
- `?claude=0` in the page's address leaves the panel out.
- On any other host (GitHub Pages included) the page does not look for a bridge, and the chart has the page to itself.

Tests: `test/assistant.test.js` runs the real bridge and MCP server against a stand-in for `claude`, so the whole relay is
checked without a Claude account.
