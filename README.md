# Token 守卫 / Token guard

This DSH bundle watches every assistant call's `usage`, attributes tokens and estimated cost to the behavior that triggered it, and gates the agent at its next step when consumption is unusually large.

## Install in DSH

Install this directory as a local bundle: **Plugins** → **Add plugin** (or use `plugin_manager` with `install_bundle` and this directory as the target). The bundle patch inserts the `token-guard` row and the plugin activates immediately. Data and reports stay in each session project under `.dsh-token-guard/`.

## Trigger behavior and purpose

- **Trigger behavior**: a single request, the cumulative consumption of one turn, or the cumulative consumption of one session exceeds its threshold. The confirmation card shows the concrete numbers, current multiplier, most consuming behavior, cost of the last answer, cost accumulated in the current turn since the user's request before the trigger, and purpose; the same data is stored in the trigger log and report.
- **Trigger purpose**: stop runaway token consumption. The agent's next reasoning step is held in `agent/pre-step`; the userQuestions question card opens. Only an explicit allow resumes that step. Reject, cancel, a closed page or an unavailable answerer ends the turn.
- **Full permissions still trigger**: the main-session gate uses `ctx.userQuestions.ask`, not `ctx.approval`, so approval policy `never` / full access does not suppress the page. Subagents cannot call `userQuestions.ask` directly; they fall back to `ctx.approval`, which fails closed under `never`.
- **Escalation**: every consecutive allow multiplies the next trigger threshold by 2 (request, turn and session thresholds). For example, after two allows the next trigger uses 4× the base thresholds. Reject/cancel/unavailable resets the streak, and a new task (`turn/start`) resets it to the defaults.
- **Custom amount input**: the warning card also accepts an amount (default display currency, optional currency code such as `50 USD`). Submitting an amount allows this step and converts the amount into a token threshold using the pre-trigger consumption ratio, as described below.
- On first activation, history is read for accounting and charts but does not retroactively pause an open turn; counting toward a gate starts from the current totals. A plugin reload keeps persisted baselines, streak and pending gate.
- No administrator privileges are requested and no data is sent elsewhere.

## Thresholds and pricing (editable in the plugin entry)

| Config | Default | Meaning |
|---|---:|---|
| `requestTokenThreshold` | 1000000 | One model call's `usage.totalTokens` |
| `turnTokenThreshold` | 2500000 | Token increase within one turn after the last allowed gate |
| `sessionTokenThreshold` | 25000000 | Token increase in one session after the last allowed gate |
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

## Cost display and amount-based threshold

- The warning card shows cost in the primary display currency: the last model answer, the current turn before this trigger (since the user's request, including elapsed time when known), the current turn including the triggering answer, and the session total. The report has a per-turn table for each user request/answer.
- If the user enters an amount and submits it, the card treats it as an allow and sets a custom threshold for the current task. The threshold token count is:

  `tokens = amount in primary currency × pricedTokens / estimatedCost`

  The ratio prefers the current turn's usage before this trigger; if that has no priced history, it falls back to the pre-trigger session history, then to the trigger-inclusive cumulative ratio. The card always displays the ratio and its source.
- All three thresholds (request, turn, session) are set to that token count. The consecutive-allow multiplier resets to 1 (no multiplier), the turn/session baselines restart at the current consumption, and the custom threshold applies for the rest of the current task. A new task (`turn/start`) restores the configured defaults.
- Unpriced models are excluded from the ratio and flagged. If no priced usage exists, the card says conversion is unavailable and asks the user to choose allow or stop. An invalid amount re-prompts up to three times; skipping or closing never grants permission.
- Selecting "允许一次 / Allow once" keeps the current thresholds and continues once. Selecting "停止本轮 / Stop turn" ends the turn. The fallback `ctx.approval` page used by subagents does not support the amount input.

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
