import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const inject = ['userQuestions']

// Reference prices per 1,000,000 tokens. Override or add any model in config.pricing.
// A key may be "provider/model", "model", "provider/*" or "*"; exact provider/model wins.
export const DEFAULT_PRICING = {
  'deepseek-account/deepseek-flash': { input: 1, output: 2, cacheRead: 0.02, cacheWrite: 1, currency: 'CNY' },
  'deepseek-flash': { input: 1, output: 2, cacheRead: 0.02, cacheWrite: 1, currency: 'CNY' },
  'deepseek-v4-flash': { input: 1, output: 2, cacheRead: 0.02, cacheWrite: 1, currency: 'CNY' },
  'deepseek-account/deepseek-pro': { input: 3, output: 6, cacheRead: 0.025, cacheWrite: 3, currency: 'CNY' },
  'deepseek-v4-pro': { input: 3, output: 6, cacheRead: 0.025, cacheWrite: 3, currency: 'CNY' },
  'deepseek-chat': { input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2, currency: 'CNY' },
  'deepseek-reasoner': { input: 4, output: 16, cacheRead: 1, cacheWrite: 4, currency: 'CNY' },
  'openai/gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5, currency: 'USD' },
  'openai/gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15, currency: 'USD' },
  'anthropic/claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' },
  'google/gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25, currency: 'USD' },
  'google/gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3, currency: 'USD' },
}

// Units of each currency per 1 fxBaseCurrency. These are reference values; update them in config.
export const DEFAULT_FX_RATES = { USD: 1, CNY: 7.1, EUR: 0.92, JPY: 155, GBP: 0.79, HKD: 7.8 }

export const DEFAULT_CONFIG = {
  requestTokenThreshold: 200000,
  turnTokenThreshold: 500000,
  sessionTokenThreshold: 5000000,
  dataDir: '.dsh-token-guard',
  pricingCurrency: 'CNY',
  pricing: DEFAULT_PRICING,
  fxBaseCurrency: 'USD',
  fxRates: DEFAULT_FX_RATES,
  displayCurrencies: ['CNY', 'USD', 'EUR', 'JPY'],
}

export const PURPOSE = '防止智能体失控消耗 token：在下一步思考前暂停，必须经用户明确允许后才继续；拒绝则终止当前轮次。'
const PURPOSE_EN = 'Prevent runaway token use: pause before the next reasoning step and continue only after explicit user approval; denial ends the current turn.'
const VERSION = 1
const MODEL_VERSION = 1
const MAX_STEPS = 2000
const MAX_TRIGGERS = 300

const finite = (n) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0)
const nonNeg = (n) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined)
const fmt = (n) => Math.round(finite(n)).toLocaleString('en-US')
const emptyTokenBucket = () => ({
  calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
})
const emptyBucket = () => ({ ...emptyTokenBucket(), models: {} })

export function normalizeUsage(raw) {
  const inputTokens = finite(raw?.inputTokens)
  const outputTokens = finite(raw?.outputTokens)
  const totalTokens = finite(raw?.totalTokens) || inputTokens + outputTokens
  return {
    inputTokens, outputTokens, totalTokens,
    cacheReadTokens: finite(raw?.cacheReadTokens),
    cacheWriteTokens: finite(raw?.cacheWriteTokens),
    reasoningTokens: finite(raw?.reasoningTokens),
  }
}

function addTokenUsage(bucket, usage) {
  bucket.calls += 1
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    bucket[key] += finite(usage[key])
  }
}

function mergeTokenBucket(target, source) {
  for (const key of ['calls', 'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    target[key] = finite(target[key]) + finite(source?.[key])
  }
}

function modelKeyOf(provider, model) {
  return JSON.stringify([String(provider || ''), String(model || '')])
}

function parseModelKey(key) {
  try {
    const value = JSON.parse(key)
    if (Array.isArray(value)) return { provider: String(value[0] || ''), model: String(value[1] || '') }
  } catch {}
  return { provider: '', model: String(key || '') }
}

function addModelUsage(bucket, modelKey, usage) {
  bucket.models ||= {}
  bucket.models[modelKey] ||= emptyTokenBucket()
  addTokenUsage(bucket.models[modelKey], usage)
}

function addUsage(bucket, usage, modelKey) {
  addTokenUsage(bucket, usage)
  if (modelKey) addModelUsage(bucket, modelKey, usage)
}

function normalizePriceEntry(raw, defaultCurrency) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = nonNeg(raw.input)
  const output = nonNeg(raw.output)
  if (input === undefined || output === undefined) return null
  const cacheRead = nonNeg(raw.cacheRead)
  const cacheWrite = nonNeg(raw.cacheWrite)
  return {
    input,
    output,
    cacheRead: cacheRead === undefined ? input : cacheRead,
    cacheWrite: cacheWrite === undefined ? input : cacheWrite,
    currency: String(raw.currency || defaultCurrency || 'CNY').trim().toUpperCase() || 'CNY',
  }
}

function mergePricing(userPricing, defaultCurrency) {
  const pricing = {}
  for (const [key, raw] of Object.entries(DEFAULT_PRICING)) {
    const entry = normalizePriceEntry(raw, defaultCurrency)
    if (entry) pricing[key] = entry
  }
  if (userPricing && typeof userPricing === 'object' && !Array.isArray(userPricing)) {
    for (const [rawKey, raw] of Object.entries(userPricing)) {
      const key = String(rawKey).trim()
      if (!key) continue
      if (raw === null) {
        delete pricing[key]
        continue
      }
      const entry = normalizePriceEntry(raw, pricing[key]?.currency || defaultCurrency)
      if (entry) pricing[key] = entry
    }
  }
  return pricing
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) }
  for (const key of ['requestTokenThreshold', 'turnTokenThreshold', 'sessionTokenThreshold']) {
    if (!(Number.isFinite(config[key]) && config[key] > 0)) config[key] = DEFAULT_CONFIG[key]
  }
  if (typeof config.dataDir !== 'string' || !config.dataDir.trim()) config.dataDir = DEFAULT_CONFIG.dataDir
  config.pricingCurrency = String(input.pricingCurrency || DEFAULT_CONFIG.pricingCurrency).trim().toUpperCase() || 'CNY'
  config.pricing = mergePricing(input.pricing, config.pricingCurrency)
  config.fxBaseCurrency = String(input.fxBaseCurrency || DEFAULT_CONFIG.fxBaseCurrency).trim().toUpperCase() || 'USD'
  const rates = { ...DEFAULT_FX_RATES }
  if (input.fxRates && typeof input.fxRates === 'object' && !Array.isArray(input.fxRates)) {
    for (const [rawCurrency, rawRate] of Object.entries(input.fxRates)) {
      const currency = String(rawCurrency).trim().toUpperCase()
      const rate = nonNeg(rawRate)
      if (currency && rate !== undefined && rate > 0) rates[currency] = rate
    }
  }
  if (!(rates[config.fxBaseCurrency] > 0)) rates[config.fxBaseCurrency] = 1
  config.fxRates = rates
  const display = Array.isArray(input.displayCurrencies)
    ? input.displayCurrencies.map((item) => String(item).trim().toUpperCase()).filter(Boolean)
    : [...DEFAULT_CONFIG.displayCurrencies]
  const unique = [...new Set(display)]
  config.displayCurrencies = unique.length ? unique : [...DEFAULT_CONFIG.displayCurrencies]
  return config
}

export function resolvePrice(provider, model, config) {
  const pricing = config?.pricing || DEFAULT_PRICING
  const candidates = []
  if (provider && model) candidates.push(`${provider}/${model}`)
  if (model) candidates.push(model)
  if (provider) candidates.push(`${provider}/*`)
  candidates.push('*')
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(pricing, key)) {
      const entry = pricing[key]
      if (entry) return { key, currency: entry.currency, ...entry }
    }
  }
  return null
}

export function priceUsage(usage, provider, model, config) {
  const price = resolvePrice(provider, model, config)
  if (!price) return { priced: false, currency: null, amount: 0, key: null }
  const amount = (
    finite(usage?.inputTokens) * price.input +
    finite(usage?.outputTokens) * price.output +
    finite(usage?.cacheReadTokens) * price.cacheRead +
    finite(usage?.cacheWriteTokens) * price.cacheWrite
  ) / 1_000_000
  return { priced: true, currency: price.currency, amount, key: price.key }
}

function costsFromModels(models, config) {
  const byCurrency = {}
  let unpricedCalls = 0
  let unpricedTokens = 0
  for (const [key, bucket] of Object.entries(models || {})) {
    const { provider, model } = parseModelKey(key)
    const priced = priceUsage(bucket, provider, model, config)
    if (!priced.priced) {
      unpricedCalls += finite(bucket?.calls)
      unpricedTokens += finite(bucket?.totalTokens)
      continue
    }
    byCurrency[priced.currency] = (byCurrency[priced.currency] || 0) + priced.amount
  }
  return { byCurrency, unpricedCalls, unpricedTokens }
}

export function convertCosts(byCurrency, toCurrency, config) {
  const target = String(toCurrency || 'CNY').toUpperCase()
  const rates = config?.fxRates || DEFAULT_FX_RATES
  let amount = 0
  const missing = new Set()
  for (const [rawCurrency, rawAmount] of Object.entries(byCurrency || {})) {
    const currency = String(rawCurrency || '').toUpperCase()
    const value = finite(rawAmount)
    if (currency === target) {
      amount += value
      continue
    }
    const fromRate = finite(rates[currency])
    const toRate = finite(rates[target])
    if (fromRate > 0 && toRate > 0) amount += (value / fromRate) * toRate
    else missing.add(currency)
  }
  return { amount, complete: missing.size === 0, missingCurrencies: [...missing] }
}

export function formatMoney(amount, currency) {
  const value = Number.isFinite(amount) ? amount : 0
  const code = String(currency || '').toUpperCase()
  const digits = ['JPY', 'KRW'].includes(code) ? 0 : value < 0.01 ? 6 : value < 1 ? 4 : 2
  return `${code} ${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
}

export function createState(sessionId, cwd, now = Date.now()) {
  return {
    version: VERSION,
    sessionId: String(sessionId),
    cwd,
    createdAt: now,
    updatedAt: now,
    lastSeq: -1,
    turn: 0,
    step: 0,
    turnOpen: false,
    turnTotal: 0,
    turnBaseline: 0,
    sessionBaseline: 0,
    suppressTurn: null,
    behavior: '系统/初始请求',
    pendingTools: [],
    totals: emptyBucket(),
    byBehavior: {},
    steps: [],
    triggers: [],
    pending: [],
    modelVersion: MODEL_VERSION,
    allowStreak: 0,
  }
}

function topBehavior(byBehavior) {
  let label = ''
  let tokens = 0
  for (const [name, bucket] of Object.entries(byBehavior || {})) {
    if (finite(bucket?.totalTokens) > tokens) {
      label = name
      tokens = finite(bucket.totalTokens)
    }
  }
  return { label, tokens }
}

function triggerBehaviorText(types, details, config) {
  const parts = []
  if (types.includes('request')) parts.push(`单次模型调用 ${fmt(details.requestTokens)} tokens（阈值 ${fmt(details.thresholds.request)}）`)
  if (types.includes('turn')) parts.push(`本轮累计 ${fmt(details.turnTotal)} tokens（自上次放行后新增 ${fmt(details.turnIncrease)}，阈值 ${fmt(details.thresholds.turn)}）`)
  if (types.includes('session')) parts.push(`会话累计 ${fmt(details.sessionTotal)} tokens（自上次放行后新增 ${fmt(details.sessionIncrease)}，阈值 ${fmt(details.thresholds.session)}）`)
  parts.push(`主要消耗行为：${details.topBehavior || '暂无数据'}（${fmt(details.topBehaviorTokens)} tokens）`)
  if (details.multiplier > 1) parts.push(`连续允许 ${details.allowStreak} 次后，本次阈值已放大 ${details.multiplier} 倍`)
  if (details.cost && details.cost.amount > 0) {
    parts.push(`估算费用（会话累计）：${formatMoney(details.cost.amount, details.cost.currency)}${details.cost.complete ? '' : '（部分汇率缺失）'}`)
  }
  return parts.join('；')
}

function triggerBehaviorTextEn(types, details, config) {
  const parts = []
  if (types.includes('request')) parts.push(`single request ${fmt(details.requestTokens)} tokens (threshold ${fmt(details.thresholds.request)})`)
  if (types.includes('turn')) parts.push(`turn total ${fmt(details.turnTotal)} tokens (${fmt(details.turnIncrease)} since last allow, threshold ${fmt(details.thresholds.turn)})`)
  if (types.includes('session')) parts.push(`session total ${fmt(details.sessionTotal)} tokens (${fmt(details.sessionIncrease)} since last allow, threshold ${fmt(details.thresholds.session)})`)
  parts.push(`top behavior: ${details.topBehavior || 'none'} (${fmt(details.topBehaviorTokens)} tokens)`)
  if (details.multiplier > 1) parts.push(`after ${details.allowStreak} consecutive allows the threshold is multiplied by ${details.multiplier}`)
  if (details.cost && details.cost.amount > 0) {
    parts.push(`estimated session cost: ${formatMoney(details.cost.amount, details.cost.currency)}${details.cost.complete ? '' : ' (partial FX rates)'}`)
  }
  return parts.join('; ')
}

function evaluateTriggers(state, event, usage, config, now) {
  if (state.suppressTurn === state.turn) return
  const pendingTypes = new Set()
  for (const id of state.pending) {
    const t = state.triggers.find((x) => x.id === id)
    for (const type of t?.details?.types || []) pendingTypes.add(type)
  }
  const checks = []
  const multiplier = 2 ** Math.max(0, finite(state.allowStreak))
  const thresholds = {
    request: config.requestTokenThreshold * multiplier,
    turn: config.turnTokenThreshold * multiplier,
    session: config.sessionTokenThreshold * multiplier,
  }
  if (usage.totalTokens >= thresholds.request) checks.push('request')
  if (state.turnTotal - state.turnBaseline >= thresholds.turn) checks.push('turn')
  if (state.totals.totalTokens - state.sessionBaseline >= thresholds.session) checks.push('session')
  const types = checks.filter((type) => !pendingTypes.has(type))
  if (types.length === 0) return

  const top = topBehavior(state.byBehavior)
  const primaryCurrency = config.displayCurrencies?.[0] || 'CNY'
  const totalCost = costsFromModels(state.totals.models, config)
  const convertedCost = convertCosts(totalCost.byCurrency, primaryCurrency, config)
  const details = {
    types,
    requestTokens: usage.totalTokens,
    turnTotal: state.turnTotal,
    turnIncrease: Math.max(0, state.turnTotal - state.turnBaseline),
    sessionTotal: state.totals.totalTokens,
    sessionIncrease: Math.max(0, state.totals.totalTokens - state.sessionBaseline),
    turnBaseline: state.turnBaseline,
    sessionBaseline: state.sessionBaseline,
    thresholds,
    baseThresholds: {
      request: config.requestTokenThreshold,
      turn: config.turnTokenThreshold,
      session: config.sessionTokenThreshold,
    },
    multiplier,
    allowStreak: finite(state.allowStreak),
    topBehavior: top.label,
    topBehaviorTokens: top.tokens,
    cost: {
      currency: primaryCurrency,
      amount: convertedCost.amount,
      complete: convertedCost.complete,
      unpricedCalls: totalCost.unpricedCalls,
      unpricedTokens: totalCost.unpricedTokens,
    },
  }
  const behavior = triggerBehaviorText(types, details, config)
  const trigger = {
    id: `t${Number(event.seq)}-${now}`,
    sessionId: state.sessionId,
    time: now,
    turn: state.turn,
    step: state.step,
    behavior,
    behaviorEn: triggerBehaviorTextEn(types, details, config),
    purpose: PURPOSE,
    purposeEn: PURPOSE_EN,
    details,
    decision: null,
    decisionAt: null,
  }
  state.triggers.push(trigger)
  state.pending.push(trigger.id)
  if (state.triggers.length > MAX_TRIGGERS) {
    const undecided = state.triggers.filter((t) => t.decision === null)
    const decided = state.triggers.filter((t) => t.decision !== null).slice(-(MAX_TRIGGERS - undecided.length))
    state.triggers = [...decided, ...undecided].sort((a, b) => a.time - b.time)
  }
}

// Adds the usage of one committed assistant message; evaluates gates only for live events.
export function foldEvent(state, event, config = DEFAULT_CONFIG, now = Date.now(), options = {}) {
  const seq = Number(event?.seq)
  if (!Number.isFinite(seq) || seq <= state.lastSeq) return false
  const type = event.type
  const data = event.data || {}
  const evaluate = options.evaluate !== false

  if (type === 'turn/start') {
    state.turn = finite(data.turn) || state.turn
    state.turnTotal = 0
    state.turnBaseline = 0
    state.turnOpen = true
    state.suppressTurn = null
    state.pendingTools = []
    state.allowStreak = 0
  } else if (type === 'turn/end') {
    state.turnOpen = false
  } else if (type === 'user/message') {
    state.behavior = '用户消息'
    state.pendingTools = []
  } else if (type === 'tool/call') {
    const name = String(data.name || 'tool')
    if (!state.pendingTools.includes(name)) state.pendingTools.push(name)
  } else if (type === 'assistant/message') {
    state.turn = finite(data.turn) || state.turn
    state.step = finite(data.step) || state.step
    const usage = normalizeUsage(data.usage)
    if (usage.totalTokens > 0) {
      const label = state.pendingTools.length
        ? `工具: ${[...new Set(state.pendingTools)].sort().join(' + ')}`
        : (state.behavior || '模型续写')
      const provider = String(data.message?.source?.provider || '')
      const model = String(data.message?.source?.model || '')
      const modelKey = modelKeyOf(provider, model)
      addUsage(state.totals, usage, modelKey)
      state.turnTotal += usage.totalTokens
      state.byBehavior[label] ||= emptyBucket()
      addUsage(state.byBehavior[label], usage, modelKey)
      state.steps.push({
        seq,
        time: now,
        turn: state.turn,
        step: state.step,
        behavior: label,
        provider,
        model,
        usage,
      })
      if (state.steps.length > MAX_STEPS) state.steps = state.steps.slice(-MAX_STEPS)
      if (evaluate) evaluateTriggers(state, event, usage, config, now)
    }
    state.pendingTools = []
    state.behavior = '模型续写'
  }
  state.lastSeq = seq
  return true
}

export function finalizeApproval(state, outcome, now = Date.now()) {
  const decided = []
  for (const trigger of state.triggers) {
    if (!state.pending.includes(trigger.id) || trigger.decision !== null) continue
    trigger.decision = outcome
    trigger.decisionAt = now
    decided.push(trigger)
    if (outcome === 'allowed-once') {
      if (trigger.details.types.includes('turn')) state.turnBaseline = Math.max(state.turnBaseline, state.turnTotal)
      if (trigger.details.types.includes('session')) state.sessionBaseline = Math.max(state.sessionBaseline, state.totals.totalTokens)
    }
  }
  if (decided.length > 0) {
    state.allowStreak = outcome === 'allowed-once' ? finite(state.allowStreak) + 1 : 0
  }
  state.pending = []
  return decided
}

function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, '_')
}

function sessionFile(state, config) {
  return path.join(path.resolve(state.cwd, config.dataDir), 'sessions', `${safeId(state.sessionId)}.json`)
}

function saveState(state, config) {
  state.updatedAt = Date.now()
  const file = sessionFile(state, config)
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(state))
  renameSync(tmp, file)
}

function hydrateLoaded(raw, sessionId, cwd) {
  const base = createState(sessionId, cwd, finite(raw?.createdAt) || Date.now())
  const state = { ...base, ...raw, version: VERSION, sessionId, cwd }
  state.totals = { ...emptyBucket(), ...(raw?.totals || {}) }
  state.byBehavior = raw?.byBehavior && typeof raw.byBehavior === 'object' ? raw.byBehavior : {}
  state.steps = Array.isArray(raw?.steps) ? raw.steps : []
  state.triggers = Array.isArray(raw?.triggers) ? raw.triggers : []
  state.pending = Array.isArray(raw?.pending) ? raw.pending : []
  state.pendingTools = Array.isArray(raw?.pendingTools) ? raw.pendingTools : []
  state.modelVersion = raw?.modelVersion === undefined ? 0 : finite(raw.modelVersion)
  return state
}

// Older files did not keep token totals per model. Rebuild them from retained steps once.
function ensureModels(state) {
  let changed = false
  if (!state.totals || typeof state.totals !== 'object') {
    state.totals = emptyBucket()
    changed = true
  }
  if (!state.byBehavior || typeof state.byBehavior !== 'object') {
    state.byBehavior = {}
    changed = true
  }
  if (state.modelVersion !== MODEL_VERSION) {
    state.totals.models = {}
    for (const bucket of Object.values(state.byBehavior)) {
      if (bucket && typeof bucket === 'object') bucket.models = {}
    }
    for (const step of Array.isArray(state.steps) ? state.steps : []) {
      if (!step || !step.usage) continue
      const usage = normalizeUsage(step.usage)
      const key = modelKeyOf(step.provider, step.model)
      addModelUsage(state.totals, key, usage)
      const bucket = state.byBehavior[step.behavior]
      if (bucket && typeof bucket === 'object') addModelUsage(bucket, key, usage)
    }
    state.modelVersion = MODEL_VERSION
    changed = true
  } else {
    if (!state.totals.models || typeof state.totals.models !== 'object') {
      state.totals.models = {}
      changed = true
    }
    for (const bucket of Object.values(state.byBehavior)) {
      if (!bucket || typeof bucket !== 'object') continue
      if (!bucket.models || typeof bucket.models !== 'object') {
        bucket.models = {}
        changed = true
      }
    }
  }
  return changed
}

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const COLORS = ['#2f6f8f', '#4b8f8c', '#7a8f3f', '#b07a3c', '#8b5e9e', '#b05a6b', '#5c7fa8', '#8a8f4b', '#6e6e9e', '#a06a5c']

export function renderBarChart(byBehavior) {
  const width = 920
  const left = 210
  const right = 110
  const rowHeight = 36
  const top = 70
  const entries = Object.entries(byBehavior || {})
    .map(([label, bucket]) => ({ label, tokens: finite(bucket?.totalTokens), calls: finite(bucket?.calls) }))
    .filter((e) => e.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label))
    .slice(0, 10)
  const total = entries.reduce((sum, e) => sum + e.tokens, 0)
  const height = Math.max(190, top + entries.length * rowHeight + 36)
  const barWidth = width - left - right
  const max = Math.max(1, ...entries.map((e) => e.tokens))
  const rows = entries.map((entry, index) => {
    const y = top + index * rowHeight
    const value = Math.max(2, (entry.tokens / max) * barWidth)
    const label = entry.label.length > 26 ? `${entry.label.slice(0, 25)}…` : entry.label
    const share = total > 0 ? ((entry.tokens / total) * 100).toFixed(1) : '0.0'
    return `<g>
      <title>${escapeHtml(entry.label)}: ${fmt(entry.tokens)} tokens over ${entry.calls} calls</title>
      <text x="${left - 12}" y="${y + 19}" text-anchor="end" font-size="13" fill="#26343d">${escapeHtml(label)}</text>
      <rect x="${left}" y="${y + 5}" width="${barWidth}" height="20" rx="5" fill="#e7eef3"/>
      <rect x="${left}" y="${y + 5}" width="${value.toFixed(1)}" height="20" rx="5" fill="${COLORS[index % COLORS.length]}"/>
      <text x="${left + value + 8}" y="${y + 20}" font-size="12" fill="#26343d">${fmt(entry.tokens)} (${share}%)</text>
    </g>`
  }).join('')
  const body = rows || `<text x="${left}" y="${top + 28}" font-size="14" fill="#5b6b76">暂无 token 消耗数据 / No token usage yet</text>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="最消耗 token 的行为">
    <rect width="${width}" height="${height}" fill="#fbfdfe"/>
    <text x="${left}" y="30" font-size="20" font-weight="600" fill="#1d2c35">最消耗 token 的行为 / Top token-consuming behaviors</text>
    <text x="${left}" y="50" font-size="12" fill="#5b6b76">按模型调用触发行为归因，仅显示前 10 项 / Attributed by the behavior that triggered each model call, top 10</text>
    ${body}
  </svg>`
}

const COST_COLORS = ['#b07a3c', '#2f6f8f', '#4b8f8c', '#7a8f3f', '#8b5e9e', '#b05a6b', '#5c7fa8', '#8a8f4b', '#6e6e9e', '#a06a5c']

export function renderCostBarChart(entries, currency, options = {}) {
  const width = 920
  const left = 210
  const right = 165
  const rowHeight = 36
  const top = 70
  const rowsData = (Array.isArray(entries) ? entries : [])
    .filter((entry) => finite(entry?.amount) > 0)
    .sort((a, b) => finite(b.amount) - finite(a.amount) || String(a.label).localeCompare(String(b.label)))
    .slice(0, 10)
  const total = rowsData.reduce((sum, entry) => sum + finite(entry.amount), 0)
  const height = Math.max(190, top + rowsData.length * rowHeight + 36)
  const barWidth = width - left - right
  const max = Math.max(1e-9, ...rowsData.map((entry) => finite(entry.amount)))
  const rows = rowsData.map((entry, index) => {
    const y = top + index * rowHeight
    const value = Math.max(2, (finite(entry.amount) / max) * barWidth)
    const label = String(entry.label || '').length > 26 ? `${String(entry.label).slice(0, 25)}…` : String(entry.label || '')
    const share = total > 0 ? ((finite(entry.amount) / total) * 100).toFixed(1) : '0.0'
    const unpriced = finite(entry.unpricedCalls) > 0 ? `; ${entry.unpricedCalls} unpriced calls excluded` : ''
    return `<g>
      <title>${escapeHtml(entry.label)}: ${formatMoney(entry.amount, currency)}; ${fmt(entry.tokens)} tokens${unpriced}</title>
      <text x="${left - 12}" y="${y + 19}" text-anchor="end" font-size="13" fill="#26343d">${escapeHtml(label)}</text>
      <rect x="${left}" y="${y + 5}" width="${barWidth}" height="20" rx="5" fill="#eee9e2"/>
      <rect x="${left}" y="${y + 5}" width="${value.toFixed(1)}" height="20" rx="5" fill="${COST_COLORS[index % COST_COLORS.length]}"/>
      <text x="${left + value + 8}" y="${y + 20}" font-size="12" fill="#26343d">${formatMoney(entry.amount, currency)} (${share}%)</text>
    </g>`
  }).join('')
  const unpricedNote = finite(options.unpricedCalls) > 0
    ? ` · 未定价 ${fmt(options.unpricedCalls)} 次 / ${fmt(options.unpricedTokens)} tokens 未计入 · ${fmt(options.unpricedCalls)} calls unpriced`
    : ''
  const body = rows || `<text x="${left}" y="${top + 28}" font-size="14" fill="#5b6b76">没有可计价的费用数据 / No priced cost data</text>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="最花钱的行为">
    <rect width="${width}" height="${height}" fill="#fbfdfe"/>
    <text x="${left}" y="30" font-size="20" font-weight="600" fill="#1d2c35">最花钱的行为 / Top cost behaviors</text>
    <text x="${left}" y="50" font-size="12" fill="#5b6b76">按触发行为归因，仅显示前 10 项 / Attributed by trigger behavior, top 10${escapeHtml(unpricedNote)}</text>
    ${body}
  </svg>`
}

export function generateReport(cwd, rawConfig = DEFAULT_CONFIG, now = Date.now()) {
  const config = normalizeConfig(rawConfig)
  const storeDir = path.resolve(cwd, config.dataDir)
  const sessionsDir = path.join(storeDir, 'sessions')
  const byBehavior = {}
  const totals = emptyBucket()
  const totalModels = {}
  const sessions = []
  const triggers = []
  const steps = []
  mkdirSync(sessionsDir, { recursive: true })
  for (const name of readdirSync(sessionsDir)) {
    if (!name.endsWith('.json')) continue
    let state
    try { state = JSON.parse(readFileSync(path.join(sessionsDir, name), 'utf8')) } catch { continue }
    if (!state || typeof state !== 'object') continue
    ensureModels(state)
    const stateTotals = { ...emptyTokenBucket(), ...(state.totals || {}) }
    mergeTokenBucket(totals, stateTotals)
    for (const [modelKey, modelBucket] of Object.entries(state.totals?.models || {})) {
      totalModels[modelKey] ||= emptyTokenBucket()
      mergeTokenBucket(totalModels[modelKey], modelBucket)
    }
    for (const [label, bucket] of Object.entries(state.byBehavior || {})) {
      const target = byBehavior[label] ||= emptyBucket()
      mergeTokenBucket(target, bucket)
      for (const [modelKey, modelBucket] of Object.entries(bucket?.models || {})) {
        target.models[modelKey] ||= emptyTokenBucket()
        mergeTokenBucket(target.models[modelKey], modelBucket)
      }
    }
    for (const trigger of state.triggers || []) triggers.push({ ...trigger, sessionId: state.sessionId })
    for (const step of state.steps || []) steps.push({ ...step, sessionId: state.sessionId })
    sessions.push({
      sessionId: state.sessionId,
      cwd: state.cwd,
      updatedAt: state.updatedAt,
      totalTokens: finite(stateTotals.totalTokens),
      calls: finite(stateTotals.calls),
      steps: (state.steps || []).length,
      triggers: (state.triggers || []).length,
    })
  }
  sessions.sort((a, b) => b.totalTokens - a.totalTokens)
  triggers.sort((a, b) => (b.time || 0) - (a.time || 0))
  steps.sort((a, b) => finite(b.usage?.totalTokens) - finite(a.usage?.totalTokens))
  const topSteps = steps.slice(0, 10)
  const top = topBehavior(byBehavior)
  const primaryCurrency = config.displayCurrencies[0] || 'CNY'
  const totalCost = costsFromModels(totalModels, config)
  const displayCosts = config.displayCurrencies.map((currency) => ({
    currency,
    ...convertCosts(totalCost.byCurrency, currency, config),
  }))
  const behaviorCosts = {}
  for (const [label, bucket] of Object.entries(byBehavior)) {
    const cost = costsFromModels(bucket.models, config)
    const converted = convertCosts(cost.byCurrency, primaryCurrency, config)
    behaviorCosts[label] = {
      ...cost,
      primaryCurrency,
      primaryAmount: converted.amount,
      primaryComplete: converted.complete,
      primaryMissingCurrencies: converted.missingCurrencies,
    }
  }
  const costEntries = Object.entries(behaviorCosts)
    .map(([label, cost]) => ({
      label,
      amount: cost.primaryAmount,
      currency: primaryCurrency,
      tokens: finite(byBehavior[label]?.totalTokens),
      unpricedCalls: cost.unpricedCalls,
    }))
    .filter((entry) => entry.amount > 0)
    .sort((a, b) => b.amount - a.amount || a.label.localeCompare(b.label))
  const topCost = costEntries[0] || { label: '', amount: 0 }
  const modelRows = Object.entries(totalModels)
    .map(([modelKey, bucket]) => {
      const { provider, model } = parseModelKey(modelKey)
      const priced = priceUsage(bucket, provider, model, config)
      const converted = priced.priced
        ? convertCosts({ [priced.currency]: priced.amount }, primaryCurrency, config)
        : { amount: 0, complete: false, missingCurrencies: [] }
      return {
        provider,
        model,
        label: provider ? `${provider}/${model}` : model,
        calls: finite(bucket.calls),
        inputTokens: finite(bucket.inputTokens),
        outputTokens: finite(bucket.outputTokens),
        cacheReadTokens: finite(bucket.cacheReadTokens),
        cacheWriteTokens: finite(bucket.cacheWriteTokens),
        reasoningTokens: finite(bucket.reasoningTokens),
        totalTokens: finite(bucket.totalTokens),
        priced: priced.priced,
        priceKey: priced.key,
        priceCurrency: priced.currency,
        cost: { currency: primaryCurrency, amount: converted.amount, complete: converted.complete },
      }
    })
    .sort((a, b) => b.cost.amount - a.cost.amount || b.totalTokens - a.totalTokens)
  const stepCost = (step) => {
    const priced = priceUsage(step.usage, step.provider, step.model, config)
    if (!priced.priced) return { priced: false, amount: 0, currency: primaryCurrency, complete: false }
    const converted = convertCosts({ [priced.currency]: priced.amount }, primaryCurrency, config)
    return { priced: true, amount: converted.amount, currency: primaryCurrency, complete: converted.complete }
  }
  const fxSummary = Object.entries(config.fxRates).map(([currency, rate]) => `${currency} ${rate}`).join(' · ')
  const timeText = new Date(now).toLocaleString('zh-CN', { hour12: false })
  const svg = renderBarChart(byBehavior)
  const costSvg = renderCostBarChart(costEntries, primaryCurrency, {
    unpricedCalls: totalCost.unpricedCalls,
    unpricedTokens: totalCost.unpricedTokens,
  })
  const displayCostCards = displayCosts.map(({ currency, amount, complete }) => `<div class="card">
      <div class="n">${escapeHtml(formatMoney(amount, currency))}</div>
      <div class="l">费用 / Cost${complete ? '' : '（汇率不完整 / partial FX）'}</div>
    </div>`).join('')
  const unpricedNote = totalCost.unpricedCalls > 0
    ? `未配置价格的调用 ${fmt(totalCost.unpricedCalls)} 次（${fmt(totalCost.unpricedTokens)} tokens）未计入费用 / ${fmt(totalCost.unpricedCalls)} unpriced calls excluded`
    : ''
  const modelCostRows = modelRows.length ? modelRows.map((row) => `<tr>
      <td>${escapeHtml(row.label)}</td><td>${fmt(row.calls)}</td><td>${fmt(row.totalTokens)}</td>
      <td>${row.priced ? escapeHtml(formatMoney(row.cost.amount, primaryCurrency)) : '未配置价格 / unpriced'}</td>
      <td>${row.priced ? (row.cost.complete ? '已计价 / priced' : '汇率缺失 / missing FX') : '—'}</td>
    </tr>`).join('') : `<tr><td colspan="5">暂无模型数据 / No model data yet</td></tr>`
  const triggerRows = triggers.length ? triggers.map((t) => `<tr>
      <td>${escapeHtml(new Date(t.time || 0).toLocaleString('zh-CN', { hour12: false }))}</td>
      <td>${escapeHtml(t.sessionId || '')}</td>
      <td>${escapeHtml(t.behavior || '')}</td>
      <td>${escapeHtml(t.purpose || PURPOSE)}</td>
      <td>${escapeHtml(t.decision || '待用户确认 / pending')}</td>
    </tr>`).join('') : `<tr><td colspan="5">尚未触发阈值 / No threshold triggered yet</td></tr>`
  const sessionRows = sessions.length ? sessions.map((s) => `<tr>
      <td>${escapeHtml(s.sessionId)}</td><td>${fmt(s.calls)}</td><td>${fmt(s.totalTokens)}</td><td>${fmt(s.steps)}</td><td>${fmt(s.triggers)}</td>
    </tr>`).join('') : `<tr><td colspan="5">暂无会话数据 / No session data yet</td></tr>`
  const stepRows = topSteps.length ? topSteps.map((s) => {
    const cost = stepCost(s)
    return `<tr>
      <td>${escapeHtml(s.behavior || '')}</td><td>${fmt(s.turn)}/${fmt(s.step)}</td>
      <td>${fmt(s.usage?.inputTokens)}</td><td>${fmt(s.usage?.outputTokens)}</td>
      <td>${fmt(s.usage?.reasoningTokens)}</td><td><strong>${fmt(s.usage?.totalTokens)}</strong></td>
      <td>${cost.priced ? escapeHtml(formatMoney(cost.amount, primaryCurrency)) : '—'}</td>
    </tr>`
  }).join('') : `<tr><td colspan="7">暂无步骤数据 / No step data yet</td></tr>`
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Token 守卫报告</title>
<style>
:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f3f6f8;color:#1d2c35;font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 20px 56px}h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:30px 0 10px}
.sub{color:#5b6b76;margin:0 0 18px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.card{background:#fff;border:1px solid #dbe5ea;border-radius:10px;padding:14px}.card .n{font-size:22px;font-weight:650}.card .l{color:#5b6b76;font-size:12px}
.panel{background:#fff;border:1px solid #dbe5ea;border-radius:10px;padding:14px;overflow-x:auto}.chart svg{max-width:100%;height:auto}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid #e4ecef;padding:8px 10px;text-align:left;vertical-align:top}
th{background:#f7fafb;font-weight:600;white-space:nowrap}.note{color:#5b6b76;font-size:12px}
</style></head><body><main>
<h1>Token 守卫报告 / Token guard report</h1>
<p class="sub">生成时间 ${escapeHtml(timeText)} · 项目 ${escapeHtml(path.resolve(cwd))}</p>
<div class="cards">
  <div class="card"><div class="n">${fmt(totals.totalTokens)}</div><div class="l">总 token / Total tokens</div></div>
  <div class="card"><div class="n">${fmt(totals.calls)}</div><div class="l">模型调用 / Model calls</div></div>
  <div class="card"><div class="n">${fmt(totals.inputTokens)}</div><div class="l">输入 / Input</div></div>
  <div class="card"><div class="n">${fmt(totals.outputTokens)}</div><div class="l">输出 / Output</div></div>
  <div class="card"><div class="n">${fmt(totals.cacheReadTokens)}</div><div class="l">缓存读取 / Cache read</div></div>
  <div class="card"><div class="n">${escapeHtml(formatMoney(displayCosts[0]?.amount || 0, primaryCurrency))}</div><div class="l">估算费用 / Estimated cost (${escapeHtml(primaryCurrency)})</div></div>
  <div class="card"><div class="n">${fmt(triggers.length)}</div><div class="l">触发次数 / Triggers</div></div>
</div>
<h2>费用换算 / Cost in other currencies</h2>
<div class="cards">${displayCostCards}</div>
${unpricedNote ? `<p class="note">${escapeHtml(unpricedNote)}</p>` : ''}
<h2>最消耗 token 行为 / Top token-consuming behaviors</h2>
<div class="panel chart">${svg}</div>
<h2>最花钱行为 / Top cost behaviors</h2>
<div class="panel chart">${costSvg}</div>
<h2>按模型费用 / Cost by model</h2>
<div class="panel"><table><thead><tr><th>模型 / Model</th><th>调用 / Calls</th><th>Token</th><th>费用 / Cost (${escapeHtml(primaryCurrency)})</th><th>状态 / Status</th></tr></thead><tbody>${modelCostRows}</tbody></table></div>
<h2>触发行为与触发目的 / Trigger behavior and purpose</h2>
<div class="panel"><table><thead><tr><th>时间 / Time</th><th>会话 / Session</th><th>触发行为 / Trigger behavior</th><th>触发目的 / Trigger purpose</th><th>结果 / Decision</th></tr></thead><tbody>${triggerRows}</tbody></table></div>
<h2>最消耗 token 的单次步骤 / Top single steps</h2>
<div class="panel"><table><thead><tr><th>行为 / Behavior</th><th>轮/步</th><th>输入</th><th>输出</th><th>推理</th><th>合计</th><th>费用 / Cost</th></tr></thead><tbody>${stepRows}</tbody></table></div>
<h2>会话 / Sessions</h2>
<div class="panel"><table><thead><tr><th>会话 / Session</th><th>调用 / Calls</th><th>Token</th><th>步骤 / Steps</th><th>触发 / Triggers</th></tr></thead><tbody>${sessionRows}</tbody></table></div>
<h2>触发规则与方法 / Rules and method</h2>
<div class="panel note">
<p><strong>触发行为：</strong>单次模型调用 ≥ ${fmt(config.requestTokenThreshold)} tokens；同一轮自上次放行后新增 ≥ ${fmt(config.turnTokenThreshold)} tokens；同一会话自上次放行后新增 ≥ ${fmt(config.sessionTokenThreshold)} tokens。触发时记录具体数值、阈值与主要消耗行为。连续允许后，下一次阈值按 2 × 当前倍数放大；新一轮任务（turn/start）恢复默认值。</p>
<p><strong>触发目的：</strong>${escapeHtml(PURPOSE)} 触发点在下一步思考前（agent/pre-step），用户允许一次才放行；拒绝、取消或无授权界面则终止该轮。确认页面不依赖审批策略，即使审批策略为 never 也会弹出；不会请求管理员权限，也不发送任何数据。</p>
<p><strong>归因：</strong>用户消息后的调用记为“用户消息”；工具结果后的调用记为“工具: 名称”（并行工具用 + 连接）；没有新用户/工具输入的连续调用记为“模型续写”。数据来自会话日志中 assistant/message 的 usage。总消耗以 provider 的 totalTokens 优先，否则 input + output；该总数包含缓存读取 token。</p>
<p><strong>计费：</strong>费用 =（inputTokens × input 单价 + cacheReadTokens × cacheRead 单价 + cacheWriteTokens × cacheWrite 单价 + outputTokens × output 单价）÷ 1,000,000；reasoning tokens 已包含在输出中，不重复计费。单价来自配置中的模型价格表，未配置价格的调用不会被猜价，单独列为未计价。默认价格是参考值，请按使用的模型和服务商更新。</p>
<p><strong>汇率：</strong>金额按配置的汇率换算：目标金额 = 原金额 ÷ fxRates[原币种] × fxRates[目标币种]。当前参考汇率（每 1 ${escapeHtml(config.fxBaseCurrency)}）：${escapeHtml(fxSummary)}。默认汇率为参考值，可修改。</p>
<p><strong>限制：</strong>暂停发生在下一步思考前，不会中止正在流式生成的模型调用；首次启用时历史消耗只入账、不追溯弹窗；主会话通过 userQuestions 弹出确认页，不依赖 approval policy（开启完全权限/never 仍会弹出）；子智能体不能直接调用 userQuestions，会回退到 approval，若其策略为 never 则会被安全拒绝。</p>
</div>
<p class="note">原始数据：${escapeHtml(path.join(path.resolve(cwd, config.dataDir), 'sessions'))} · 最消耗行为：${escapeHtml(top.label || '暂无')}（${fmt(top.tokens)} tokens） · 最花钱行为：${escapeHtml(topCost.label || '暂无')}（${escapeHtml(formatMoney(topCost.amount || 0, primaryCurrency))}）</p>
</main></body></html>`
  const displayCostSummary = displayCosts.map((cost) => `${cost.currency} ${cost.amount.toFixed(4)}${cost.complete ? '' : '（部分汇率缺失）'}`).join(' / ')
  const costModelMd = modelRows.length
    ? modelRows.map((row) => `| ${row.label.replace(/\|/g, '\\|')} | ${fmt(row.calls)} | ${fmt(row.totalTokens)} | ${row.priced ? formatMoney(row.cost.amount, primaryCurrency) : '未配置价格'} |`).join('\n')
    : '| 暂无 | 0 | 0 | — |'
  const costBehaviorMd = costEntries.length
    ? costEntries.slice(0, 10).map((entry) => `| ${entry.label.replace(/\|/g, '\\|')} | ${formatMoney(entry.amount, primaryCurrency)} | ${fmt(entry.tokens)} |`).join('\n')
    : '| 暂无 | 0 | 0 |'
  const md = `# Token 守卫报告

生成时间：${timeText}
项目：${path.resolve(cwd)}

- 总 token：${fmt(totals.totalTokens)}
- 模型调用：${fmt(totals.calls)}
- 输入 / 输出 / 缓存读取：${fmt(totals.inputTokens)} / ${fmt(totals.outputTokens)} / ${fmt(totals.cacheReadTokens)}
- 估算费用：${displayCostSummary}
- 未计价：${fmt(totalCost.unpricedCalls)} 次调用 / ${fmt(totalCost.unpricedTokens)} tokens${totalCost.unpricedCalls > 0 ? '（未计入费用）' : ''}
- 触发次数：${fmt(triggers.length)}
- 最消耗 token 行为：${top.label || '暂无'}（${fmt(top.tokens)} tokens）
- 最花钱行为：${topCost.label || '暂无'}（${formatMoney(topCost.amount || 0, primaryCurrency)}）

## 最消耗 token 行为

| 行为 | Token | 占比 | 调用 |
|---|---:|---:|---:|
${Object.entries(byBehavior).map(([label, b]) => ({ label, t: finite(b.totalTokens), c: finite(b.calls) })).filter((e) => e.t > 0).sort((a, b) => b.t - a.t).slice(0, 10).map((e) => `| ${e.label.replace(/\|/g, '\\|')} | ${fmt(e.t)} | ${totals.totalTokens ? ((e.t / totals.totalTokens) * 100).toFixed(1) : '0.0'}% | ${fmt(e.c)} |`).join('\n') || '| 暂无 | 0 | 0.0% | 0 |'}

## 最花钱行为

| 行为 | 费用 (${primaryCurrency}) | Token |
|---|---:|---:|
${costBehaviorMd}

## 按模型费用

| 模型 | 调用 | Token | 费用 (${primaryCurrency}) |
|---|---:|---:|---:|
${costModelMd}

## 触发行为与目的

${triggers.length ? triggers.map((t) => `### ${new Date(t.time || 0).toLocaleString('zh-CN', { hour12: false })} · ${t.sessionId}\n\n- 触发行为：${t.behavior || ''}\n- 触发目的：${t.purpose || PURPOSE}\n- 用户决定：${t.decision || '待确认'}`).join('\n\n') : '尚未触发阈值。'}

## 触发规则

单次调用 ≥ ${fmt(config.requestTokenThreshold)}；单轮自上次放行后新增 ≥ ${fmt(config.turnTokenThreshold)}；单会话自上次放行后新增 ≥ ${fmt(config.sessionTokenThreshold)}。触发后暂停下一步思考，用户允许才继续。连续允许后，下一次阈值翻倍；新一轮任务恢复默认值。

费用按配置的模型单价计算，未配置价格的模型不计入费用；汇率：每 1 ${config.fxBaseCurrency} = ${Object.entries(config.fxRates).map(([currency, rate]) => `${currency} ${rate}`).join(' / ')}。默认价格和汇率为参考值，可在配置中更新。历史消耗在首次启用时只入账、不追溯拦截。
`
  const report = {
    generatedAt: new Date(now).toISOString(),
    cwd: path.resolve(cwd),
    thresholds: {
      request: config.requestTokenThreshold,
      turn: config.turnTokenThreshold,
      session: config.sessionTokenThreshold,
    },
    costs: {
      primaryCurrency,
      display: displayCosts,
      byCurrency: totalCost.byCurrency,
      unpricedCalls: totalCost.unpricedCalls,
      unpricedTokens: totalCost.unpricedTokens,
      topCostBehavior: topCost,
      byBehavior: behaviorCosts,
    },
    models: modelRows,
    pricing: {
      pricingCurrency: config.pricingCurrency,
      fxBaseCurrency: config.fxBaseCurrency,
      fxRates: config.fxRates,
      displayCurrencies: config.displayCurrencies,
      entries: config.pricing,
    },
    totals,
    byBehavior,
    topBehavior: top,
    sessions,
    triggers,
    topSteps,
  }
  const stem = path.join(storeDir, 'token-report')
  mkdirSync(storeDir, { recursive: true })
  writeFileSync(`${stem}.html`, html)
  writeFileSync(`${stem}.svg`, svg)
  const costSvgPath = path.join(storeDir, 'cost-report.svg')
  writeFileSync(costSvgPath, costSvg)
  writeFileSync(`${stem}.md`, md)
  writeFileSync(`${stem}.json`, JSON.stringify(report, null, 2))
  return { paths: { html: `${stem}.html`, svg: `${stem}.svg`, costSvg: costSvgPath, md: `${stem}.md`, json: `${stem}.json` }, report }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const states = new Map()

  const resolveCwd = (session) => {
    const headerCwd = session?.header?.cwd
    if (headerCwd) return path.resolve(headerCwd)
    try {
      const workingDirectory = ctx.get('workingDirectory')
      const current = workingDirectory?.get(session)
      if (current) return path.resolve(current)
    } catch {}
    return path.resolve(process.cwd())
  }

  const stateFor = (session, currentEvent) => {
    const sessionId = String(session.id)
    const existing = states.get(sessionId)
    if (existing) return existing
    const cwd = resolveCwd(session)
    let state
    let fresh = false
    try {
      state = hydrateLoaded(JSON.parse(readFileSync(sessionFile({ cwd, sessionId }, config), 'utf8')), sessionId, cwd)
    } catch {
      state = createState(sessionId, cwd)
      fresh = true
    }
    states.set(sessionId, state)
    const events = session.ownEvents()
    const currentSeq = currentEvent ? Number(currentEvent.seq) : Number.POSITIVE_INFINITY
    let changed = ensureModels(state)
    if (fresh) {
      for (const event of events) {
        if (Number(event.seq) >= currentSeq) continue
        if (foldEvent(state, event, config, Date.now(), { evaluate: false })) changed = true
      }
      if (state.totals.calls > 0) {
        state.sessionBaseline = state.totals.totalTokens
        state.turnBaseline = state.turnTotal
        if (state.turnOpen) state.suppressTurn = state.turn
      }
    } else {
      for (const event of events) {
        if (Number(event.seq) >= currentSeq || Number(event.seq) <= state.lastSeq) continue
        if (foldEvent(state, event, config)) changed = true
      }
    }
    if (fresh || changed) saveState(state, config)
    return state
  }

  const gateText = (state, decided) => {
    const first = decided[0]
    const multiplier = finite(first?.details?.multiplier) || 2 ** Math.max(0, finite(state.allowStreak))
    const streak = finite(first?.details?.allowStreak ?? state.allowStreak)
    const nextMultiplier = multiplier * 2
    const behaviorsZh = decided.map((t) => t.behavior).join('；')
    const behaviorsEn = decided.map((t) => t.behaviorEn || t.behavior).join('; ')
    const questionZh = `Token 守卫：检测到大量 token 消耗（当前阈值倍数 ×${multiplier}）。是否允许继续下一步思考？`
    const questionEn = `Token guard: unusually high token consumption (threshold multiplier ×${multiplier}). Allow the next reasoning step?`
    const detailZh = `【触发行为】${behaviorsZh}\n【触发目的】${PURPOSE}\n【连续允许】${streak} 次；本次允许后，下一次触发阈值将放大 ${nextMultiplier} 倍。\n【处理】允许只放行本次；拒绝或关闭页面将终止当前轮次。`
    const detailEn = `[Trigger behavior] ${behaviorsEn}\n[Purpose] ${PURPOSE_EN}\n[Consecutive allows] ${streak}; after allowing, the next trigger threshold is multiplied by ${nextMultiplier}.\n[Action] Allow continues once; rejecting or closing ends the current turn.`
    return {
      approve: 'Allow once',
      reject: 'Stop turn',
      questionZh,
      questionEn,
      detailZh,
      detailEn,
      reasonZh: `${detailZh}\n${questionZh}`,
      reasonEn: `${detailEn}\n${questionEn}`,
      display: {
        question: { en: questionEn, zh: questionZh },
        detail: { en: detailEn, zh: detailZh },
        approve: { en: 'Allow once', zh: '允许一次' },
        reject: { en: 'Stop turn', zh: '停止本轮' },
      },
    }
  }

  ctx.on('session/event', (session, event) => {
    try {
      const state = stateFor(session, event)
      if (Number(event.seq) > state.lastSeq) {
        foldEvent(state, event, config)
        if (event.type === 'assistant/message' || event.type === 'turn/end') saveState(state, config)
        if (event.type === 'turn/end') generateReport(state.cwd, config)
      }
    } catch (error) {
      console.warn('[token-guard] event handling failed:', error)
    }
  })

  ctx.on('session/disposed', (session) => {
    try {
      const state = stateFor(session)
      saveState(state, config)
      generateReport(state.cwd, config)
    } catch (error) {
      console.warn('[token-guard] dispose handling failed:', error)
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const state = states.get(String(payload.agent.id))
      if (!state || state.pending.length === 0 || decision.kind !== 'enter') return decision
      const pending = state.triggers.filter((t) => state.pending.includes(t.id) && t.decision === null)
      if (pending.length === 0) {
        state.pending = []
        return decision
      }
      const text = gateText(state, pending)
      let outcome = 'unavailable'
      let source = 'none'
      const questions = ctx.get('userQuestions')
      if (questions) {
        try {
          const answer = await questions.ask({
            agent: payload.agent,
            signal: payload.signal,
            questions: [{
              id: 'token-guard-pause',
              question: text.questionZh,
              detail: text.detailZh,
              options: [{ label: text.approve }, { label: text.reject }],
              intent: {
                kind: 'approval',
                approve: text.approve,
                reject: text.reject,
                display: text.display,
              },
            }],
          })
          const answers = Array.isArray(answer?.answers) ? answer.answers : []
          const item = answers.find((entry) => entry?.id === 'token-guard-pause')
          const allowed = answers.length === 1 && item && !item.custom?.trim() &&
            Array.isArray(item.selected) && item.selected.length === 1 && item.selected[0] === text.approve
          outcome = allowed ? 'allowed-once' : 'rejected'
          source = 'user-questions'
        } catch (error) {
          const code = error?.code
          if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || payload.signal?.aborted) {
            outcome = 'cancelled'
            source = 'user-questions'
          } else {
            console.warn('[token-guard] user question failed, trying approval fallback:', code || error?.message || error)
          }
        }
      }
      if (source === 'none') {
        const approval = ctx.get('approval')
        if (approval) {
          try {
            outcome = await approval.request({
              agent: payload.agent,
              toolName: 'token_guard',
              reason: text.reasonZh,
              displayReason: { en: text.reasonEn, zh: text.reasonZh, 'zh-CN': text.reasonZh },
              signal: payload.signal,
            })
            source = 'approval'
          } catch (error) {
            outcome = 'unavailable'
            source = 'approval'
            console.warn('[token-guard] approval request failed:', error?.message || error)
          }
        }
      }
      const decided = finalizeApproval(state, outcome)
      for (const trigger of decided) trigger.decisionSource = source
      saveState(state, config)
      if (outcome === 'allowed-once') return decision
      return { kind: 'reject' }
    } catch (error) {
      console.warn('[token-guard] pre-step gate failed:', error)
      return { kind: 'reject' }
    }
  })
}
