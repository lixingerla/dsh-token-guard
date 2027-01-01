import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  apply,
  conversionSnapshot,
  createState,
  DEFAULT_CONFIG,
  finalizeApproval,
  foldEvent,
  generateReport,
  normalizeConfig,
  convertCosts,
  parseAmountInput,
  priceUsage,
} from '../index.js'

assert.equal(DEFAULT_CONFIG.requestTokenThreshold, 1000000)
assert.equal(DEFAULT_CONFIG.turnTokenThreshold, 2500000)
assert.equal(DEFAULT_CONFIG.sessionTokenThreshold, 25000000)
assert.equal(DEFAULT_CONFIG.alertAmount, 0.5)
assert.equal(DEFAULT_CONFIG.alertCurrency, 'CNY')
assert.equal(normalizeConfig({}).alertAmount, 0.5)
assert.equal(normalizeConfig({ alertAmount: -1 }).alertAmount, 0.5)

const baseConfig = normalizeConfig({
  ...DEFAULT_CONFIG,
  alertAmount: 0.5,
  alertCurrency: 'CNY',
  requestTokenThreshold: 1,
  turnTokenThreshold: 1,
  sessionTokenThreshold: 1,
  displayCurrencies: ['CNY', 'USD'],
  fxRates: { USD: 1, CNY: 7 },
  pricing: {
    'test/priced-model': { input: 2, output: 4, cacheRead: 0.5, cacheWrite: 2, currency: 'CNY' },
  },
})

// 1. Price calculation and currency conversion.
const priced = priceUsage(
  { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0 },
  'test',
  'priced-model',
  baseConfig,
)
assert.equal(priced.priced, true)
assert.equal(priced.currency, 'CNY')
assert.equal(priced.amount, 5)
const converted = convertCosts({ CNY: 5 }, 'USD', baseConfig)
assert.ok(Math.abs(converted.amount - 5 / 7) < 1e-12)
assert.equal(converted.complete, true)
assert.deepEqual(parseAmountInput('50', baseConfig), { amount: 50, currency: 'CNY', primaryAmount: 50 })
const usdAmount = parseAmountInput('50 USD', baseConfig)
assert.equal(usdAmount.currency, 'USD')
assert.ok(Math.abs(usdAmount.primaryAmount - 350) < 1e-9)
assert.equal(parseAmountInput('0', baseConfig), null)
assert.equal(parseAmountInput('abc', baseConfig), null)
assert.equal(parseAmountInput('50 XYZ', baseConfig), null)

// 2. Accounting and report data. Alerts are disabled for this fixture.
const accountConfig = normalizeConfig({ ...baseConfig, alertAmount: 0 })
const assistant = (seq, step, total, model = 'priced-model', turn = 1) => ({
  type: 'assistant/message',
  seq,
  data: {
    turn,
    step,
    message: { source: { provider: 'test', model } },
    usage: { inputTokens: total, outputTokens: 0, totalTokens: total },
  },
})
const state = createState('smoke-session', 'C:/tmp/project')
for (const event of [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: {} },
  assistant(3, 1, 300000),
  { type: 'tool/call', seq: 4, data: { name: 'read_file' } },
  { type: 'tool/result', seq: 5, data: {} },
  assistant(6, 2, 105000, 'unknown-model'),
]) foldEvent(state, event, accountConfig, 1000)
assert.equal(state.totals.totalTokens, 405000)
assert.equal(state.byBehavior['用户消息'].totalTokens, 300000)
assert.equal(state.byBehavior['工具: read_file'].totalTokens, 105000)
assert.equal(Object.keys(state.totals.models).length, 2)
assert.equal(state.pending.length, 0)
assert.equal(state.triggers.length, 0, 'disabled alert must not create triggers')
assert.ok(Math.abs(conversionSnapshot(state.turnUsage.totalTokens, state.turnUsage.models, accountConfig).cost - 0.6) < 1e-12)
for (const event of [
  { type: 'turn/start', seq: 7, data: { turn: 2 } },
  { type: 'user/message', seq: 8, data: {} },
  assistant(9, 1, 250000, 'priced-model', 2),
]) foldEvent(state, event, accountConfig, 2000)
assert.equal(state.pending.length, 0)
assert.equal(state.turnUsage.totalTokens, 250000)
assert.ok(Math.abs(state.turnCost - 0.5) < 1e-12)

// 3. Only actual cost since the question counts. Tiny token thresholds are ignored.
const triggerState = createState('cost-session', 'C:/tmp/project')
const fold = (target, event, config = baseConfig) => foldEvent(target, event, config, 1000)
fold(triggerState, { type: 'turn/start', seq: 1, data: { turn: 1 } })
fold(triggerState, { type: 'user/message', seq: 2, data: {} })
fold(triggerState, assistant(3, 1, 100000))
fold(triggerState, assistant(4, 2, 100000))
assert.equal(triggerState.pending.length, 0, 'CNY 0.20 and 0.40 are below CNY 0.50')
fold(triggerState, assistant(5, 3, 100000))
assert.equal(triggerState.pending.length, 1, 'CNY 0.60 reaches the alert amount')
let trigger = triggerState.triggers[0]
assert.deepEqual(trigger.details.types, ['turn'])
assert.equal(trigger.details.thresholdSource, 'alert-amount')
assert.deepEqual(trigger.details.alertThreshold, {
  amount: 0.5,
  currency: 'CNY',
  primaryAmount: 0.5,
  primaryCurrency: 'CNY',
})
assert.deepEqual(trigger.details.thresholds, { turn: 0.5, currency: 'CNY' })
assert.deepEqual(trigger.details.baseThresholds, { turn: 0.5, currency: 'CNY' })
assert.ok(Math.abs(trigger.details.turn.cost.cost - 0.6) < 1e-12)
assert.ok(Math.abs(trigger.details.turnCostIncrease - 0.6) < 1e-12)
assert.match(trigger.behavior, /本次提问后的实际估算费用 CNY 0\.6000/)
assert.match(trigger.behavior, /单次调用和会话累计不触发/)
assert.doesNotMatch(trigger.behavior, /折合|阈值来自默认警报金额/)
finalizeApproval(triggerState, 'allowed-once', 123)
assert.equal(triggerState.allowStreak, 1)
assert.ok(Math.abs(triggerState.turnCostBaseline - 0.6) < 1e-12)
fold(triggerState, assistant(6, 4, 400000))
assert.equal(triggerState.pending.length, 0, 'allowed once: new CNY 0.80 is below the 2x threshold')
fold(triggerState, assistant(7, 5, 150000))
assert.equal(triggerState.pending.length, 1, 'another CNY 0.30 reaches the 2x threshold')
trigger = triggerState.triggers[1]
assert.equal(trigger.details.multiplier, 2)
assert.equal(trigger.details.allowStreak, 1)
assert.deepEqual(trigger.details.thresholds, { turn: 1, currency: 'CNY' })
assert.match(trigger.behavior, /阈值已放大 2 倍/)
finalizeApproval(triggerState, 'allowed-once', 124)
assert.equal(triggerState.allowStreak, 2)
fold(triggerState, { type: 'turn/start', seq: 8, data: { turn: 2 } })
assert.equal(triggerState.allowStreak, 0)
assert.equal(triggerState.turnCostBaseline, 0)
fold(triggerState, { type: 'user/message', seq: 9, data: {} })
fold(triggerState, assistant(10, 1, 260000, 'priced-model', 2))
assert.equal(triggerState.pending.length, 1)
assert.equal(triggerState.triggers[2].details.multiplier, 1)
assert.deepEqual(triggerState.triggers[2].details.thresholds, { turn: 0.5, currency: 'CNY' })

// 3b. Session totals never trigger while each question stays below CNY 0.50.
const sessionOnlyState = createState('session-only', 'C:/tmp/project')
let seq = 0
for (let turn = 1; turn <= 3; turn++) {
  fold(sessionOnlyState, { type: 'turn/start', seq: ++seq, data: { turn } })
  fold(sessionOnlyState, { type: 'user/message', seq: ++seq, data: {} })
  fold(sessionOnlyState, assistant(++seq, 1, 100000, 'priced-model', turn))
}
assert.equal(sessionOnlyState.totals.totalTokens, 300000)
assert.ok(Math.abs(sessionOnlyState.turnCost - 0.2) < 1e-12)
assert.equal(sessionOnlyState.triggers.length, 0, 'session total does not trigger')

// 4. The gate asks userQuestions first, even when approval would reject (full permissions).
const gateProject = mkdtempSync(path.join(os.tmpdir(), 'token-guard-gate-'))
const handlers = new Map()
const calls = { userQuestions: 0, approval: 0 }
const actions = ['allow', 'custom:0.001', 'stop']
const ctx = {
  on(name, fn) {
    const list = handlers.get(name) || []
    list.push(fn)
    handlers.set(name, list)
    return () => {}
  },
  get(name) {
    if (name === 'userQuestions') {
      return {
        async ask(request) {
          calls.userQuestions += 1
          const question = request.questions[0]
          assert.equal(question.intent, undefined)
          assert.equal(question.options.length, 2)
          assert.match(question.question, /金额/)
          assert.match(question.question, /只按本次提问后的实际估算费用判断/)
          assert.equal(request.agent.id, 'gate-session')
          const action = actions.shift()
          if (!action) return { answers: [] }
          if (action === 'allow') return { answers: [{ id: question.id, selected: [question.options[0].label] }] }
          if (action === 'stop') return { answers: [{ id: question.id, selected: [question.options[1].label] }] }
          if (action.startsWith('custom:')) {
            return { answers: [{ id: question.id, selected: [], custom: action.slice('custom:'.length) }] }
          }
          return { answers: [] }
        },
      }
    }
    if (name === 'approval') {
      return {
        async request() {
          calls.approval += 1
          return 'rejected' // simulates a never/full-permission policy on the fallback path
        },
      }
    }
    return undefined
  },
}
const gateConfig = normalizeConfig({
  ...baseConfig,
  alertAmount: 0.0004,
  alertCurrency: 'CNY',
  displayCurrencies: ['CNY'],
})
apply(ctx, gateConfig)
const gateEvents = []
const session = { id: 'gate-session', header: { cwd: gateProject }, ownEvents: () => gateEvents }
const emit = (type, data) => {
  const event = { seq: gateEvents.length + 1, type, data }
  gateEvents.push(event)
  for (const handler of handlers.get('session/event') || []) handler(session, event)
}
const preStep = async (signal = new AbortController().signal) => {
  const handler = handlers.get('agent/pre-step')[0]
  return handler({ agent: { id: 'gate-session' }, signal, messages: [], turn: 1, step: 99, modelSelection: {} }, async () => ({ kind: 'enter', messages: [] }))
}
const gateFile = path.join(gateProject, gateConfig.dataDir, 'sessions', 'gate-session.json')
emit('turn/start', { turn: 1 })
emit('user/message', {})
emit('assistant/message', { turn: 1, step: 1, message: { source: { provider: 'test', model: 'priced-model' } }, usage: { inputTokens: 210, outputTokens: 0, totalTokens: 210 } })
let decision = await preStep()
assert.equal(decision.kind, 'enter', 'allow must keep the agent thinking')
assert.equal(calls.userQuestions, 1)
assert.equal(calls.approval, 0)
let gateState = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(gateState.allowStreak, 1)
assert.equal(gateState.customThreshold, null)
assert.ok(Math.abs(gateState.turnCostBaseline - 0.00042) < 1e-12)
emit('assistant/message', { turn: 1, step: 2, message: { source: { provider: 'test', model: 'priced-model' } }, usage: { inputTokens: 450, outputTokens: 0, totalTokens: 450 } })
decision = await preStep()
assert.equal(decision.kind, 'enter')
assert.equal(calls.userQuestions, 2)
assert.equal(calls.approval, 0)
gateState = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(gateState.allowStreak, 0)
assert.equal(gateState.customThreshold.amount, 0.001)
assert.equal(gateState.customThreshold.currency, 'CNY')
assert.equal(gateState.customThreshold.primaryAmount, 0.001)
assert.equal(gateState.customThreshold.primaryCurrency, 'CNY')
assert.equal('tokens' in gateState.customThreshold, false)
assert.ok(Math.abs(gateState.turnCostBaseline - 0.00132) < 1e-12)
assert.equal(gateState.triggers[1].decisionSource, 'user-questions')
assert.equal(gateState.triggers[1].decision, 'allowed-once')
assert.match(gateState.triggers[1].behavior, /用户设置新警报金额/)
assert.match(gateState.triggers[1].behavior, /只按后续新增实际费用判断/)
emit('assistant/message', { turn: 1, step: 3, message: { source: { provider: 'test', model: 'priced-model' } }, usage: { inputTokens: 500, outputTokens: 0, totalTokens: 500 } })
decision = await preStep()
assert.equal(decision.kind, 'reject', 'a rejected question ends the turn')
assert.equal(calls.userQuestions, 3)
assert.equal(calls.approval, 0)
const afterDeny = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(afterDeny.allowStreak, 0)
assert.equal(afterDeny.customThreshold.amount, 0.001)
assert.deepEqual(afterDeny.triggers[2].details.baseThresholds, { turn: 0.001, currency: 'CNY' })
assert.deepEqual(afterDeny.triggers[2].details.thresholds, { turn: 0.001, currency: 'CNY' })
assert.equal(afterDeny.triggers[2].details.multiplier, 1)
assert.deepEqual(afterDeny.triggers[2].details.types, ['turn'])
emit('turn/start', { turn: 2 })
emit('user/message', {})
emit('assistant/message', { turn: 2, step: 1, message: { source: { provider: 'test', model: 'priced-model' } }, usage: { inputTokens: 150, outputTokens: 0, totalTokens: 150 } })
let resetState = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(resetState.customThreshold, null)
assert.equal(resetState.allowStreak, 0)
assert.equal(resetState.triggers.length, 3, 'CNY 0.0003 is below the default CNY 0.0004 alert amount')
emit('assistant/message', { turn: 2, step: 2, message: { source: { provider: 'test', model: 'priced-model' } }, usage: { inputTokens: 500, outputTokens: 0, totalTokens: 500 } })
resetState = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(resetState.triggers.length, 4)
assert.equal(resetState.triggers[3].details.thresholdSource, 'alert-amount')
assert.deepEqual(resetState.triggers[3].details.thresholds, { turn: 0.0004, currency: 'CNY' })

// 5. Report output: token chart, cost chart, model costs, currency conversion and unpriced calls.
const project = mkdtempSync(path.join(os.tmpdir(), 'token-guard-report-'))
const dir = path.join(project, accountConfig.dataDir, 'sessions')
mkdirSync(dir, { recursive: true })
writeFileSync(path.join(dir, `${state.sessionId}.json`), JSON.stringify(state))
const result = generateReport(project, accountConfig, Date.now())
for (const file of [result.paths.html, result.paths.svg, result.paths.costSvg, result.paths.md, result.paths.json]) {
  assert.ok(existsSync(file), `missing report file: ${file}`)
}
const html = readFileSync(result.paths.html, 'utf8')
const costSvg = readFileSync(result.paths.costSvg, 'utf8')
assert.match(html, /最消耗 token 行为/)
assert.match(html, /费用换算/)
assert.match(html, /最花钱行为/)
assert.match(html, /按模型费用/)
assert.match(html, /每次提问\/回答费用/)
assert.match(html, /消耗显示/)
assert.match(html, /未配置价格/)
assert.match(html, /触发目的/)
assert.match(html, /userQuestions/)
assert.match(html, /不再参与触发判断/)
assert.match(costSvg, /最花钱的行为/)
assert.match(costSvg, /未定价/)
assert.equal(result.report.topBehavior.label, '用户消息')
assert.equal(result.report.topBehavior.tokens, 550000)
assert.equal(result.report.totals.calls, 3)
assert.equal(result.report.totals.totalTokens, 655000)
assert.equal(result.report.costs.unpricedCalls, 1)
assert.ok(result.report.costs.display.some((entry) => entry.currency === 'CNY'))
assert.ok(result.report.costs.display.some((entry) => entry.currency === 'USD'))
assert.equal(result.report.models.length, 2)
assert.ok(result.report.costs.byCurrency.CNY > 0)
assert.equal(result.report.turns.length, 2)
assert.equal(result.report.turns[0].sessionId, state.sessionId)
assert.equal(result.report.turns[0].totalTokens, 405000)
assert.equal(result.report.turns[0].calls, 2)
assert.equal(result.report.turns[0].unpricedCalls, 1)
assert.ok(Math.abs(result.report.turns[0].cost - 0.6) < 1e-9)
assert.equal(result.report.turns[1].totalTokens, 250000)
assert.ok(Math.abs(result.report.turns[1].cost - 0.5) < 1e-9)
const alertReport = generateReport(project, baseConfig, Date.now())
const alertHtml = readFileSync(alertReport.paths.html, 'utf8')
assert.equal(alertReport.report.thresholds.triggerBasis, 'turn-actual-cost')
assert.equal(alertReport.report.thresholds.alertAmount, 0.5)
assert.equal(alertReport.report.thresholds.alertCurrency, 'CNY')
assert.match(alertHtml, /默认警报金额 CNY 0\.5000/)
assert.match(alertHtml, /只按每次提问后的实际估算费用触发/)
assert.doesNotMatch(alertHtml, /按触发前的消耗比把该金额换算成 token/)
console.log('token-guard smoke: ok', result.paths.html)
