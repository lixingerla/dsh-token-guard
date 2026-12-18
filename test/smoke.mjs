import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  apply,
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

const baseConfig = normalizeConfig({
  ...DEFAULT_CONFIG,
  requestTokenThreshold: 200000,
  turnTokenThreshold: 500000,
  sessionTokenThreshold: 5000000,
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

// 2. Token accounting, model accounting, costs and escalation.
const state = createState('smoke-session', 'C:/tmp/project')
const usage = (input, output, total, extra = {}) => ({ inputTokens: input, outputTokens: output, totalTokens: total, ...extra })
const assistant = (seq, step, total, usageData = { inputTokens: total, outputTokens: 0, totalTokens: total }, turn = 1) => ({
  type: 'assistant/message',
  seq,
  data: {
    turn,
    step,
    message: { source: { provider: 'test', model: 'priced-model' } },
    usage: usageData,
  },
})
for (const event of [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: {} },
  assistant(3, 1, 300000, usage(290000, 10000, 300000)),
  { type: 'tool/call', seq: 4, data: { name: 'read_file' } },
  { type: 'tool/result', seq: 5, data: {} },
  {
    type: 'assistant/message',
    seq: 6,
    data: {
      turn: 1,
      step: 2,
      message: { source: { provider: 'test', model: 'unknown-model' } },
      usage: usage(100000, 5000, 105000),
    },
  },
]) foldEvent(state, event, baseConfig, 1000)

assert.equal(state.totals.totalTokens, 405000)
assert.equal(state.byBehavior['用户消息'].totalTokens, 300000)
assert.equal(state.byBehavior['工具: read_file'].totalTokens, 105000)
assert.equal(Object.keys(state.totals.models).length, 2)
assert.equal(state.pending.length, 1, 'request trigger should be pending')
assert.equal(state.triggers[0].details.types[0], 'request')
assert.equal(state.triggers[0].details.cost.currency, 'CNY')
assert.ok(Math.abs(state.triggers[0].details.cost.amount - 0.62) < 1e-12)
assert.equal(state.turnUsage.totalTokens, 405000)
assert.ok(Math.abs(state.triggers[0].details.answer.cost.amount - 0.62) < 1e-12)
assert.equal(state.triggers[0].details.turnBefore.totalTokens, 0)
assert.equal(state.triggers[0].details.conversion.source, 'turn-current')
assert.match(state.triggers[0].behavior, /主要消耗行为：用户消息/)
assert.match(state.triggers[0].behavior, /估算费用/)
assert.match(state.triggers[0].purpose, /暂停/)

const firstDecision = finalizeApproval(state, 'allowed-once', 123)
assert.equal(firstDecision[0].decision, 'allowed-once')
assert.equal(state.pending.length, 0)
assert.equal(state.allowStreak, 1)

// After one allow the request threshold is 2x; a 400k call triggers and records the multiplier.
foldEvent(state, assistant(7, 3, 400000, usage(350000, 50000, 400000)), baseConfig, 2000)
assert.equal(state.pending.length, 1)
assert.equal(state.triggers[1].details.multiplier, 2)
assert.equal(state.triggers[1].details.thresholds.request, 400000)
assert.equal(state.triggers[1].details.allowStreak, 1)
assert.match(state.triggers[1].behavior, /阈值已放大 2 倍/)

finalizeApproval(state, 'allowed-once', 124)
assert.equal(state.allowStreak, 2)

// A new task (turn/start) restores the default thresholds.
foldEvent(state, { type: 'turn/start', seq: 8, data: { turn: 2 } }, baseConfig, 3000)
assert.equal(state.allowStreak, 0)
foldEvent(state, { type: 'user/message', seq: 9, data: {} }, baseConfig, 3000)
foldEvent(state, assistant(10, 1, 250000, usage(240000, 10000, 250000), 2), baseConfig, 3000)
assert.equal(state.pending.length, 1)
assert.equal(state.triggers[2].details.multiplier, 1)
assert.equal(state.triggers[2].details.thresholds.request, 200000)
assert.equal(state.pending.length, 1)

// 3. The gate asks userQuestions first, even when approval would reject (full permissions).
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
  requestTokenThreshold: 100,
  turnTokenThreshold: 100000,
  sessionTokenThreshold: 1000000,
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
emit('assistant/message', { turn: 1, step: 1, message: { source: { provider: 'test', model: 'priced-model' } }, usage: usage(200, 10, 210) })
let decision = await preStep()
assert.equal(decision.kind, 'enter', 'allow must keep the agent thinking')
assert.equal(calls.userQuestions, 1)
assert.equal(calls.approval, 0)
let gateState = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(gateState.allowStreak, 1)
assert.equal(gateState.customThreshold, null)
emit('assistant/message', { turn: 1, step: 2, message: { source: { provider: 'test', model: 'priced-model' } }, usage: usage(450, 0, 450) })
decision = await preStep()
assert.equal(decision.kind, 'enter')
assert.equal(calls.userQuestions, 2)
assert.equal(calls.approval, 0)
gateState = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(gateState.allowStreak, 0)
assert.equal(gateState.customThreshold.tokens, 477)
assert.equal(gateState.customThreshold.amount, 0.001)
assert.equal(gateState.turnBaseline, gateState.turnTotal)
assert.equal(gateState.sessionBaseline, gateState.totals.totalTokens)
assert.equal(gateState.triggers[1].details.conversion.source, 'turn-pre-trigger')
assert.ok(Math.abs(gateState.triggers[1].details.conversion.tokensPerCurrency - 210 / 0.00044) < 1e-6)
assert.equal(gateState.triggers[1].decisionSource, 'user-questions')
assert.equal(gateState.triggers[1].decision, 'allowed-once')
assert.match(gateState.triggers[1].behavior, /用户设置新阈值/)
emit('assistant/message', { turn: 1, step: 3, message: { source: { provider: 'test', model: 'priced-model' } }, usage: usage(500, 0, 500) })
decision = await preStep()
assert.equal(decision.kind, 'reject', 'a rejected question ends the turn')
assert.equal(calls.userQuestions, 3)
assert.equal(calls.approval, 0)
const afterDeny = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(afterDeny.allowStreak, 0)
assert.equal(afterDeny.customThreshold.tokens, 477)
assert.deepEqual(afterDeny.triggers[2].details.baseThresholds, { request: 477, turn: 477, session: 477 })
assert.deepEqual(afterDeny.triggers[2].details.thresholds, { request: 477, turn: 477, session: 477 })
assert.equal(afterDeny.triggers[2].details.multiplier, 1)
emit('turn/start', { turn: 2 })
emit('user/message', {})
emit('assistant/message', { turn: 2, step: 1, message: { source: { provider: 'test', model: 'priced-model' } }, usage: usage(150, 0, 150) })
const resetState = JSON.parse(readFileSync(gateFile, 'utf8'))
assert.equal(resetState.customThreshold, null)
assert.equal(resetState.allowStreak, 0)
assert.deepEqual(resetState.triggers[3].details.baseThresholds, { request: 100, turn: 100000, session: 1000000 })
assert.equal(resetState.triggers[3].details.thresholds.request, 100)

// 4. Report output: token chart, cost chart, model costs, currency conversion and unpriced calls.
const project = mkdtempSync(path.join(os.tmpdir(), 'token-guard-report-'))
const dir = path.join(project, baseConfig.dataDir, 'sessions')
mkdirSync(dir, { recursive: true })
writeFileSync(path.join(dir, `${state.sessionId}.json`), JSON.stringify(state))
const result = generateReport(project, baseConfig, Date.now())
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
assert.match(costSvg, /最花钱的行为/)
assert.match(costSvg, /未定价/)
assert.equal(result.report.topBehavior.label, '用户消息')
assert.equal(result.report.topBehavior.tokens, 550000)
assert.equal(result.report.totals.calls, 4)
assert.equal(result.report.totals.totalTokens, 1055000)
assert.equal(result.report.costs.unpricedCalls, 1)
assert.ok(result.report.costs.display.some((entry) => entry.currency === 'CNY'))
assert.ok(result.report.costs.display.some((entry) => entry.currency === 'USD'))
assert.equal(result.report.models.length, 2)
assert.ok(result.report.costs.byCurrency.CNY > 0)
assert.equal(result.report.turns.length, 2)
assert.equal(result.report.turns[0].sessionId, state.sessionId)
assert.equal(result.report.turns[0].totalTokens, 805000)
assert.equal(result.report.turns[0].calls, 3)
assert.equal(result.report.turns[0].unpricedCalls, 1)
assert.ok(Math.abs(result.report.turns[0].cost - 1.52) < 1e-9)
assert.equal(result.report.turns[1].totalTokens, 250000)
assert.ok(Math.abs(result.report.turns[1].cost - 0.52) < 1e-9)
console.log('token-guard smoke: ok', result.paths.html)
