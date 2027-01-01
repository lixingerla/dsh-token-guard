# Token 守卫 / Token guard

This DSH bundle watches every assistant call's `usage`, attributes tokens and estimated cost to the behavior that triggered it, and gates the agent at its next step when consumption is unusually large.

## Install in DSH

Install this directory as a local bundle: **Plugins** → **Add plugin** (or use `plugin_manager` with `install_bundle` and this directory as the target). The bundle patch inserts the `token-guard` row and the plugin activates immediately. Data and reports stay in each session project under `.dsh-token-guard/`.

## Trigger behavior and purpose

- **Trigger behavior**: alerts are based only on actual estimated cost since the current user question. In the current turn, when the cost added since the last allowed gate reaches the active alert amount (`alertAmount` / `alertCurrency`, multiplied after consecutive allows), the next reasoning step is held and the userQuestions card opens. Single-call token thresholds and session totals never trigger. Calls with no configured price are excluded from cost and cannot create a false breach. The card shows the active alert amount, actual costs, current multiplier, most consuming behavior and purpose; the same data is stored in the trigger log and report.
- **Trigger purpose**: stop runaway token consumption. The agent's next reasoning step is held in `agent/pre-step`; the userQuestions question card opens. Only an explicit allow resumes that step. Reject, cancel, a closed page or an unavailable answerer ends the turn.
- **Full permissions still trigger**: the main-session gate uses `ctx.userQuestions.ask`, not `ctx.approval`, so approval policy `never` / full access does not suppress the page. Subagents cannot call `userQuestions.ask` directly; they fall back to `ctx.approval`, which fails closed under `never`.
- **Escalation**: every consecutive allow doubles the next cost threshold and restarts the cost baseline from the current turn's actual cost. For example, after two allows the next additional threshold is 4× the alert amount. Reject/cancel/unavailable resets the streak, and a new task (`turn/start`) resets the alert settings to the defaults.
- **Custom amount input**: the warning card also accepts an amount (default display currency, optional currency code such as `50 USD`). Submitting an amount allows this step, sets the current task's alert amount to that value, resets the multiplier and uses the current actual cost as the new baseline.
- On first activation, history is read for accounting and charts but does not retroactively pause an open turn; counting toward a gate starts from the current totals. A plugin reload keeps persisted baselines, streak and pending gate.
- No administrator privileges are requested and no data is sent elsewhere.

## Thresholds and pricing (editable in the plugin entry)

| Config | Default | Meaning |
|---|---:|---|
| `alertAmount` | `0.5` | Default alert amount in `alertCurrency`; `0` disables automatic alerts |
| `alertCurrency` | `CNY` | Currency of the default alert amount |
| `requestTokenThreshold` | 1000000 | Legacy compatibility only; no longer used for triggering |
| `turnTokenThreshold` | 2500000 | Legacy compatibility only; no longer used for triggering |
| `sessionTokenThreshold` | 25000000 | Legacy compatibility only; no longer used for triggering |
| `dataDir` | `.dsh-token-guard` | Store and report directory inside the session project |
| `pricing` | built-in reference table | Per-model prices per 1,000,000 tokens |
| `pricingCurrency` | `CNY` | Currency for price entries that omit `currency` |
| `fxBaseCurrency` | `USD` | Base of `fxRates` |
| `fxRates` | built-in reference rates | Units of each currency per 1 `fxBaseCurrency` |
| `displayCurrencies` | `["CNY","USD","EUR","JPY"]` | Currencies shown in reports |

Example override for a model:

```yaml
- id: token-guard
  name: '@local/dsh-token-guard'
  config:
    alertAmount: 0.5
    alertCurrency: CNY
    requestTokenThreshold: 1000000
    turnTokenThreshold: 2500000
    sessionTokenThreshold: 25000000
    displayCurrencies: [CNY, USD, EUR, JPY]
    fxBaseCurrency: USD
    fxRates:
      USD: 1
      CNY: 7.1
      EUR: 0.92
      JPY: 155
    pricing:
      "deepseek-account/deepseek-flash":
        input: 1
        output: 2
        cacheRead: 0.02
        cacheWrite: 1
        currency: CNY
      "openai/gpt-4o":
        input: 2.5
        output: 10
        cacheRead: 1.25
        cacheWrite: 2.5
        currency: USD
```

Pricing keys may be `provider/model`, `model`, `provider/*` or `*`; the first matching key in that order wins. A `null` entry removes a built-in price. Missing prices are never guessed: those calls are listed as unpriced and excluded from cost. Built-in prices and FX rates are reference values and should be checked against the provider's current price page. Reasoning tokens are treated as part of output tokens and are not charged twice.

Cost formula: `(inputTokens × input + cacheReadTokens × cacheRead + cacheWriteTokens × cacheWrite + outputTokens × output) / 1,000,000`. Currency conversion: `amount[target] = amount[source] / fxRates[source] × fxRates[target]`.

## Actual-cost alerting and cost display

- The warning card shows cost in the primary display currency: the last model answer, the current turn before this trigger (since the user's request, including elapsed time when known), and the current turn including the triggering answer. The report also has a per-turn table for each user request/answer and session totals; those totals are informational and never trigger.
- Only estimated cost from priced calls counts toward the alert. Prices and FX rates are computed as above. Unpriced calls are excluded and flagged; the plugin never guesses their cost and never falls back to a token threshold.
- The default alert amount comes from `alertAmount` and `alertCurrency`. A manual amount entered on the card overrides it only for the current task. Changing the configured alert amount or currency clears legacy custom thresholds when the plugin next loads.
- Selecting "允许一次 / Allow once" keeps the current alert amount, continues once, restarts the baseline from the current actual cost and doubles the next additional threshold. Selecting "停止本轮 / Stop turn" ends the turn. A new task (`turn/start`) restores the configured defaults.
- An invalid amount re-prompts up to three times; skipping or closing never grants permission. The fallback `ctx.approval` page used by subagents does not support the amount input.

## Output

After each turn and when a session is disposed, the bundle writes in `<project>/.dsh-token-guard/`:

- `token-report.html` — human report with token and cost charts, currency conversion, per-model costs, per-turn request/answer costs, trigger records and top steps.
- `token-report.svg` — top token-consuming behaviors.
- `cost-report.svg` — top cost behaviors.
- `token-report.md` — compact text summary.
- `token-report.json` — aggregate tokens, costs, models, per-turn costs, pricing/FX snapshot and triggers.
- `sessions/*.json` — per-session incremental state, model token totals and trigger log.

Manual regeneration: `node token-guard/scripts/report.mjs <project-dir>`.

## Method and limits

- Attribution: a call made after a user message is charged to “用户消息”; a call made after tool results is charged to `工具: <name>` (parallel tools are joined). A request directly following another assistant message without new user/tool input is “模型续写”.
- `totalTokens` is used for token totals when present, otherwise input + output; it includes cache-read tokens. Cost uses the separate input, cache and output token counts.
- The pause happens at the next reasoning step boundary; it does not abort a model stream already in progress.
- Approval pages follow the session policy only on the subagent fallback path. The main-session gate is independent of it.
