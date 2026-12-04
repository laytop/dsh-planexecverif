/**
 * dsh-planexecverif
 *
 * One composite tool that runs the whole A → user → B → C flow deterministically:
 *   A (planner model)  → 2–3 candidate plans + recommended executable plan
 *   user               → picks a plan / asks for revision / cancels (plan-review card)
 *   B (executor model) → executes the chosen plan
 *   C (checker model)  → PASS / FAIL with rework items; FAIL re-drives B, up to N cycles
 *
 * A, B and C are spawned as `delivery: 'caller'` in-process subagents whose LLM route
 * is pinned by this plugin's configuration, so the orchestrating agent never has
 * to switch its own model and the user's choice is collected on the main agent.
 *
 * The A/B/C routes are edited in the Web GUI sidebar page shipped by ./client.js.
 * This half exposes three same-origin routes under /api/dsh-planexecverif:
 *   GET  /config  → current A/B/C routes
 *   PUT  /config  → persist A/B/C routes via configEditor + apply in memory at once
 *   GET  /models  → provider/model catalogue from ctx.llm (with a safe fallback)
 *
 * The prefix is longer than the kernel's `/api`, so webServer longest-prefix-wins
 * dispatch reaches these routes before the kernel's own admission check. They are
 * marked `auth: 'required'` and gated by an explicit trust fence: the host
 * `connection` service's own decision (late-bound, with legacy `requestRejection`
 * fallback) and a structural replica (loopback host, no cross-site fetch, matching
 * Origin/Referer) for hosts that mount no such service.
 */

import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// This bundle is linked into the desktop profile from a workspace directory, so
// Node's normal bare-specifier resolution (which walks up from the *real* module
// path) cannot see the profile's node_modules. Resolve schemastery from the
// profile explicitly so the settings page can render the Config schema.
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const profileRoot = path.join(dshHome, 'profiles', 'desktop')
const hostRequire = createRequire(path.join(profileRoot, 'package.json'))
const z = hostRequire('@deepseek-ai/schemastery')

// The host validates only that output.render is a function and output.schema is
// supported JSON Schema; defineTool's only extra value is argument validation,
// which we do ourselves in execute.
const defineTool = definition => definition

export const name = 'dsh-planexecverif'
export const inject = ['tools', 'subagents', 'userQuestions', 'systemPrompt', 'webServer', 'llm']

const DEFAULTS = {
  plannerProvider: 'workbuddy',
  plannerModel: 'hy4flash-free',
  executorProvider: 'workbuddy',
  executorModel: 'hy4flash-free',
  checkerProvider: 'workbuddy',
  checkerModel: 'hy4flash-free',
  subagentProvider: 'spawn',
  maxReworkCycles: 2,
}

export const Config = z.object({
  /** LLM provider for the planning model (A). */
  plannerProvider: z.string().default(DEFAULTS.plannerProvider),
  /** Exact model id for model A. */
  plannerModel: z.string().default(DEFAULTS.plannerModel),
  /** LLM provider for the execution model (B). */
  executorProvider: z.string().default(DEFAULTS.executorProvider),
  /** Exact model id for model B. */
  executorModel: z.string().default(DEFAULTS.executorModel),
  /** LLM provider for the independent checker model (C). */
  checkerProvider: z.string().default(DEFAULTS.checkerProvider),
  /** Exact model id for model C. */
  checkerModel: z.string().default(DEFAULTS.checkerModel),
  /** Registered in-process subagent backend (default `spawn`). */
  subagentProvider: z.string().default(DEFAULTS.subagentProvider),
  /** How many extra execute→verify passes a FAIL may trigger (0 disables rework). */
  maxReworkCycles: z.number().step(1).min(0).max(10).default(DEFAULTS.maxReworkCycles),
})

const APPROVE_BASE = '采用该方案执行'
const REVISE = '修改方案后重来'
const CANCEL = '取消本次流程'
// Shown when the rework budget is exhausted: the user decides what happens next.
const REWORK_CONTINUE = '继续返工（再执行 1 轮）'
const REWORK_ACCEPT = '接受当前结果'
const REWORK_STOP = '终止流程'
// Human-readable status labels for the rendered result header.
const STATUS_LABELS = {
  completed: '已完成（核对通过）',
  'accepted-with-issues': '已结束（用户接受未通过结果）',
  'needs-attention': '已终止（核对未通过，需人工处理）',
  cancelled: '已取消',
  'plan-not-approved': '方案未获批准',
}
const MAX_PLAN_CYCLES = 3
const API_PREFIX = '/api/dsh-planexecverif'
const CONFIG_FIELDS = [
  'plannerProvider', 'plannerModel', 'executorProvider', 'executorModel',
  'checkerProvider', 'checkerModel', 'subagentProvider', 'maxReworkCycles',
]

function textOf(result) {
  const blocks = Array.isArray(result?.output) ? result.output : []
  const text = blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
  if (text) return text
  return typeof result?.diagnostic === 'string' ? result.diagnostic.trim() : ''
}

function runNote(result) {
  const reason = result?.stopReason ?? 'unknown'
  if (reason === 'completed') return ''
  const diagnostic = typeof result?.diagnostic === 'string' && result.diagnostic
    ? ` — ${result.diagnostic}` : ''
  return `\n\n[子代理未正常完成：${reason}${diagnostic}]`
}

/** Validate an exact child LLM route before a full agent turn is spent on it. */
async function preflightRoute(ctx, exec, provider, model) {
  const llm = ctx.get('llm')
  if (llm === undefined || typeof llm.resolveCallConfig !== 'function') return
  await llm.resolveCallConfig({ provider, model }, exec.signal)
}

async function runChild(ctx, exec, childCfg, { label, llmProvider, llmModel, prompt }) {
  const parent = exec.agent
  if (parent === undefined) {
    throw new Error('plan_execute_verify 需要由主 Agent 调用（子代理无法替用户确认方案）')
  }
  const started = await ctx.subagents.startActivation({
    provider: childCfg.subagentProvider,
    label,
    prompt: [{ type: 'text', text: prompt }],
    parent,
    signal: exec.signal,
    delivery: 'caller',
    agentOptions: { provider: llmProvider, model: llmModel },
  })
  const result = await started.result
  return { text: textOf(result) + runNote(result), result }
}

function parseChoices(planText) {
  let recommend = ''
  const parsed = []
  for (const raw of planText.split(/\r?\n/)) {
    const line = raw.trim()
    let match = line.match(/^RECOMMEND:\s*(.+)$/i)
    if (match) {
      recommend = match[1].trim()
      continue
    }
    match = line.match(/^OPTION:\s*(.+?)(?:\s*::\s*(.*))?$/i)
    if (match) parsed.push({ title: match[1].trim(), description: (match[2] ?? '').trim() })
  }
  if (parsed.length === 0) {
    const label = `${APPROVE_BASE} (Recommended)`
    return {
      options: [{ label, description: '按规划模型给出的推荐方案执行。' }],
      approveLabel: label,
    }
  }
  let approveLabel = ''
  const options = parsed.map(option => {
    const isRecommended = recommend.length > 0
      && (option.title === recommend || option.title.includes(recommend) || recommend.includes(option.title))
    const label = option.title + (isRecommended ? ' (Recommended)' : '')
    if (isRecommended || approveLabel === '') approveLabel = label
    return { label, description: option.description }
  })
  if (approveLabel === '') approveLabel = options[0].label
  return { options, approveLabel }
}

function plannerPrompt(task, context, revision) {
  return [
    '你是「规划模型 A」。只负责产出可执行方案，不要执行任务，也不要修改文件。',
    `任务：${task}`,
    context ? `补充上下文：\n${context}` : '',
    revision ? `用户对上一版方案的反馈（请据此修订）：\n${revision}` : '',
    '',
    '请按以下结构输出（使用用户任务的语言）：',
    '1. 目标与成功标准',
    '2. 现状、约束与需要用户确认的假设',
    '3. 候选方案：给出 1–3 个可行方案，每个方案单独一行，格式严格为：',
    '   OPTION: <方案标题> :: <一句话权衡>',
    '4. 推荐方案：单独一行，格式严格为：',
    '   RECOMMEND: <上面某个 OPTION 的完整标题>',
    '5. 推荐方案的可执行步骤（编号、具体操作、预期结果、回滚方式）',
    '6. 风险与验收清单',
    '',
    'OPTION / RECOMMEND 行必须单独成行且以该关键字开头，供上层解析；不要输出其他结构化标记。',
  ].filter(Boolean).join('\n')
}

function executorPrompt(task, context, plan, chosen, feedback) {
  return [
    '你是「执行模型 B」。严格按照已批准的方案执行任务，不要重新设计方案。',
    `任务：${task}`,
    context ? `补充上下文：\n${context}` : '',
    `已批准方案：\n---\n${plan}\n---`,
    chosen ? `用户选定的方案：${chosen}` : '',
    feedback ? `上一轮核对/返工反馈（必须逐条处理）：\n${feedback}` : '',
    '',
    '请执行，并清楚写明：做了什么、改动了哪些文件、运行了哪些验证命令及其结果、遗留问题。',
    '最后用一句话给出「执行完成摘要」。',
  ].filter(Boolean).join('\n')
}

function verifierPrompt(task, plan, execution) {
  return [
    '你是「核对模型 C」。独立核对方案与执行结果，不要执行任何改动。',
    `任务：${task}`,
    `已批准方案：\n---\n${plan}\n---`,
    `执行结果：\n---\n${execution}\n---`,
    '',
    '逐条检查：目标是否达成、方案步骤是否落实、验收清单是否满足、是否引入新问题。',
    '第一行必须严格输出 PASS 或 FAIL（单独一行）。',
    '若 FAIL，随后列出具体返工项（编号、问题、建议动作），供执行模型 B 修正。',
  ].join('\n')
}

function verdictOf(text) {
  const first = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  return /^PASS\b/i.test(first) ? 'PASS' : 'FAIL'
}

/**
 * The rework budget is spent but the checker still says FAIL: report the
 * situation to the user on a card (with the FAIL items as detail) and let them
 * decide — one more round, accept the result as-is, or stop the flow.
 * Custom text counts as "continue" and is appended to the rework feedback.
 */
async function askOverLimit(ctx, exec, cfg, result) {
  const answer = await ctx.userQuestions.ask({
    questions: [
      {
        id: 'rework_over_limit',
        question: `返工已达上限 ${cfg.maxReworkCycles} 轮，模型 C 的核对结论仍为 FAIL。接下来怎么处理？`,
        header: '返工超限',
        detail: result.verification,
        options: [
          { label: REWORK_CONTINUE, description: '把核对意见再交给执行模型 B 返工一轮，然后重新核对。' },
          { label: REWORK_ACCEPT, description: '保留当前执行结果，接受遗留问题，流程正常结束。' },
          { label: REWORK_STOP, description: '终止流程，保留执行与核对记录，转人工处理。' },
        ],
        multiSelect: false,
      },
    ],
    ...exec.agent !== undefined ? { agent: exec.agent } : {},
    signal: exec.signal,
  })
  const pick = answer.answers.find(item => item.id === 'rework_over_limit')
  const custom = typeof pick?.custom === 'string' ? pick.custom.trim() : ''
  const selected = Array.isArray(pick?.selected) ? pick.selected : []
  if (custom !== '') return { kind: 'continue', feedback: `${result.verification}\n用户补充：${custom}` }
  if (selected.includes(REWORK_CONTINUE)) return { kind: 'continue', feedback: result.verification }
  if (selected.includes(REWORK_ACCEPT)) return { kind: 'accept' }
  return { kind: 'stop' }
}

// ---- small HTTP helpers (no dependencies) ----
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// ---- HTTP trust fence -------------------------------------------------------
// webServer dispatch is longest-prefix-wins, so this plugin's `/api/...` prefix
// runs BEFORE the kernel's own admission check for `/api`. Without a fence here
// any page that can reach loopback could read or write our settings. We apply
// the host `connection` service's own decision when one is mounted (a late
// binding read, because the composition may publish it after plugins load),
// and fall back to a structural replica of that fence on older hosts.
const LOOPBACK_NAMES = new Set(['127.0.0.1', '[::1]', '::1', 'localhost'])

function authorityOf(value, defaultScheme) {
  if (typeof value !== 'string' || value.trim() === '') return null
  let url
  try {
    url = new URL(value.includes('://') ? value.trim() : `${defaultScheme ?? 'http'}://${value.trim()}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port
  return { scheme: url.protocol.replace(':', ''), hostname: url.hostname.toLowerCase(), port }
}

function isDesktopRelayReferer(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'dsh-app:' && url.hostname === 'app' && url.port === ''
      && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

/** Structural replica of the host fence: loopback host, no cross-site fetch, matching Origin/Referer. */
function structuralRejection(req) {
  const host = authorityOf(req.headers.host, 'http')
  if (host === null || !LOOPBACK_NAMES.has(host.hostname)) return 403
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') return 403
  for (const header of ['origin', 'referer']) {
    const raw = req.headers[header]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    if (header === 'referer' && isDesktopRelayReferer(raw)) {
      // The desktop relay strips browser markers but keeps this Referer; it is
      // never an Origin grant and cannot override a mounted Host decision.
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return 403
      continue
    }
    const authority = authorityOf(raw.trim())
    if (authority === null) return 403
    if (authority.scheme !== host.scheme || authority.hostname !== host.hostname || authority.port !== host.port) return 403
  }
  return undefined
}

/**
 * Return an HTTP status to reject with, or `undefined` to let the handler run.
 * `connection` is a thunk resolving the host service per request; `peer` is the
 * Peer the Host supplies after authorizing a required route (DSH 0.2.3+).
 */
function requestRejectionStatus(req, connection, peer) {
  // DSH 0.2.3 authorizes required routes before invoking handlers.
  if (peer !== undefined) {
    return peer?.principal?.kind === 'owner' && peer.signal?.aborted === false ? undefined : 403
  }
  let status
  try {
    const current = typeof connection === 'function' ? connection() : connection
    const admit = current?.admit
    if (typeof admit === 'function') {
      const admission = admit.call(current, req)
      status = admission && typeof admission === 'object' ? admission.rejection : undefined
      if (status === undefined) return undefined
    } else {
      const reject = current?.requestRejection
      if (typeof reject === 'function') {
        status = reject.call(current, req)
        if (status === undefined) return undefined
      }
    }
  } catch {
    // Never bypass browser authentication when a mounted Host service fails.
    return 503
  }
  return status === undefined ? structuralRejection(req) : status
}

/** Provider/model catalogue for the settings dropdowns. */
async function listModelCatalog(ctx) {
  const providers = []
  const llm = ctx.get('llm')
  if (llm !== undefined && typeof llm.listProviders === 'function') {
    try {
      const listed = llm.listProviders() ?? []
      for (const entry of listed) {
        const id = typeof entry === 'string' ? entry : entry?.id
        if (typeof id !== 'string' || id === '') continue
        let models = []
        if (typeof llm.listModels === 'function') {
          try {
            const advertised = await llm.listModels(id)
            models = (Array.isArray(advertised) ? advertised : [])
              .map(model => ({
                id: String(model?.id ?? ''),
                name: typeof model?.name === 'string' ? model.name : String(model?.id ?? ''),
              }))
              .filter(model => model.id !== '')
          } catch {
            // A provider need not advertise a model catalogue; keep it selectable.
          }
        }
        const name = typeof entry === 'object' && typeof entry.name === 'string'
          ? entry.name : id
        providers.push({ id, name, models })
      }
    } catch {
      // Fall through to the static catalogue below.
    }
  }
  if (providers.length === 0) {
    providers.push({
      id: 'workbuddy',
      name: 'WorkBuddy',
      models: [
        'hy4flash-free', 'hy4std', 'hy4flash', 'deepseek-v4.1-flash',
        'glm-5.2', 'deepseek-v4-pro', 'hy4free', 'hy3',
      ].map(id => ({ id, name: id })),
    })
  }
  return providers
}

export function apply(ctx, config = {}) {
  // `liveConfig` is authoritative during this activation: PUT /config updates it
  // immediately (so a save takes effect without waiting for a plugin restart)
  // and persists the same values through configEditor (so a restart keeps them).
  let liveConfig = { ...DEFAULTS, ...config }

  const snapshotConfig = () => {
    const out = {}
    for (const field of CONFIG_FIELDS) out[field] = liveConfig[field]
    return out
  }

  const saveConfig = async incoming => {
    const patch = {}
    for (const field of CONFIG_FIELDS) {
      const value = incoming?.[field]
      if (field === 'maxReworkCycles') {
        if (Number.isFinite(value)) patch[field] = Math.max(0, Math.min(10, Math.floor(value)))
      } else if (typeof value === 'string' && value.trim() !== '') {
        patch[field] = value.trim()
      }
    }
    liveConfig = { ...liveConfig, ...patch }
    const entry = ctx.fiber.entry
    const editor = ctx.get('configEditor')
    if (entry !== undefined && editor !== undefined) {
      try {
        await editor.edit(entry, current => ({ ...current, ...patch }))
      } catch (err) {
        ctx.logger?.warn?.(`[dsh-planexecverif] config persistence failed: ${err?.message ?? String(err)}`)
      }
    }
    return snapshotConfig()
  }

  const tool = defineTool({
    name: 'plan_execute_verify',
    description:
      'Run the full plan → user picks a plan → execute → check workflow. '
      + 'Model A (planner), model B (executor) and model C (checker) are pinned by this plugin\'s settings; '
      + 'the user approves or revises the plan through a plan-review card. '
      + 'Call this only from the main agent, once per user request. '
      + 'The tool waits for every stage and returns the plan, the chosen option, the execution report, '
      + 'and the checker\'s PASS/FAIL verdict (a FAIL feeds rework items back to model B, up to N rounds; '
      + 'if the budget is still exhausted the tool reports the situation to the user and asks whether to '
      + 'continue, accept the result, or stop). '
      + 'Prefer this over manually orchestrating plan / subagent / verification tools.',
    parameters: {
      task: {
        type: 'string',
        required: true,
        description: 'The complete task: goal, constraints, and acceptance criteria, in the user\'s language.',
      },
      context: {
        type: 'string',
        description: 'Optional extra context the planner and executor need (background, file paths, prior decisions).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'status', 'task', 'plan', 'selectedPlan', 'execution',
          'verification', 'verdict', 'reworkCycles', 'models',
        ],
        properties: {
          status: { type: 'string' },
          task: { type: 'string' },
          plan: { type: 'string' },
          selectedPlan: { type: 'string' },
          execution: { type: 'string' },
          verification: { type: 'string' },
          verdict: { type: 'string' },
          reworkCycles: { type: 'number' },
          models: {
            type: 'object',
            additionalProperties: false,
            required: ['planner', 'executor', 'checker'],
            properties: {
              planner: { type: 'string' },
              executor: { type: 'string' },
              checker: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `## 规划 → 执行 → 核对：${STATUS_LABELS[value.status] ?? value.status}`,
          `规划模型 A：${value.models.planner}　执行模型 B：${value.models.executor}　核对模型 C：${value.models.checker}`,
          `返工轮次：${value.reworkCycles}　核对结论：${value.verdict || '无'}`,
          '',
          '### 方案',
          value.plan || '（无）',
          '',
          '### 用户选定',
          value.selectedPlan || '（未选择）',
          '',
          '### 执行结果',
          value.execution || '（未执行）',
          '',
          '### 核对意见',
          value.verification || '（未核对）',
        ].join('\n'),
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const task = String(args.task ?? '').trim()
      if (task === '') throw new Error('task 不能为空')
      const context = typeof args.context === 'string' ? args.context.trim() : ''
      exec.signal.throwIfAborted()

      const cfg = liveConfig
      await preflightRoute(ctx, exec, cfg.plannerProvider, cfg.plannerModel)
      await preflightRoute(ctx, exec, cfg.executorProvider, cfg.executorModel)
      await preflightRoute(ctx, exec, cfg.checkerProvider, cfg.checkerModel)

      const result = {
        status: 'plan-not-approved',
        task,
        plan: '',
        selectedPlan: '',
        execution: '',
        verification: '',
        verdict: '',
        reworkCycles: 0,
        models: {
          planner: `${cfg.plannerProvider}/${cfg.plannerModel}`,
          executor: `${cfg.executorProvider}/${cfg.executorModel}`,
          checker: `${cfg.checkerProvider}/${cfg.checkerModel}`,
        },
      }

      // ---- Phase 1: plan (A) → user chooses ----
      let revision = ''
      let approved = false
      for (let cycle = 0; cycle < MAX_PLAN_CYCLES; cycle++) {
        exec.signal.throwIfAborted()
        const planned = await runChild(ctx, exec, cfg, {
          label: cycle === 0 ? '规划可执行方案' : `修订方案 ${cycle}`,
          llmProvider: cfg.plannerProvider,
          llmModel: cfg.plannerModel,
          prompt: plannerPrompt(task, context, revision),
        })
        result.plan = planned.text
        if (result.plan === '') throw new Error('规划模型没有返回方案内容')

        const choices = parseChoices(result.plan)
        const answer = await ctx.userQuestions.ask({
          questions: [
            {
              id: 'plan_choice',
              question: '请选择要执行的方案：',
              header: '方案选择',
              detail: result.plan,
              intent: { kind: 'plan-review', approve: choices.approveLabel },
              options: [
                ...choices.options,
                { label: REVISE, description: '不执行，让规划模型按你的意见修改后重交。' },
                { label: CANCEL, description: '终止本次规划→执行→验收流程。' },
              ],
              multiSelect: false,
            },
            {
              id: 'plan_feedback',
              question: '如需修改方案或补充约束，请在此说明（可留空）：',
              header: '备注',
            },
          ],
          ...exec.agent !== undefined ? { agent: exec.agent } : {},
          signal: exec.signal,
        })

        const pick = answer.answers.find(item => item.id === 'plan_choice')
        const note = answer.answers.find(item => item.id === 'plan_feedback')
        const noteText = typeof note?.custom === 'string' ? note.custom.trim() : ''
        const custom = typeof pick?.custom === 'string' ? pick.custom.trim() : ''
        const selected = Array.isArray(pick?.selected) ? pick.selected : []

        if (custom !== '') {
          revision = noteText === '' ? custom : `${custom}\n${noteText}`
        } else if (selected.length === 0 || selected.includes(CANCEL)) {
          // Empty selection with no custom text is a user skip — never treat it as approval.
          result.status = 'cancelled'
          return result
        } else if (selected.includes(REVISE)) {
          revision = noteText !== '' ? noteText : '请改进方案后重新给出候选。'
        } else {
          result.selectedPlan = selected[0]
          approved = true
          break
        }
      }
      if (!approved) {
        result.plan += revision === '' ? '' : `\n\n用户对方案仍不满意：${revision}`
        return result
      }

      // ---- Phase 2: execute (B) → check (C) → rework on FAIL ----
      let reworkFeedback = ''
      let cycle = 0
      for (;;) {
        exec.signal.throwIfAborted()
        const executed = await runChild(ctx, exec, cfg, {
          label: cycle === 0 ? '执行已批准方案' : `返工执行 ${cycle}`,
          llmProvider: cfg.executorProvider,
          llmModel: cfg.executorModel,
          prompt: executorPrompt(task, context, result.plan, result.selectedPlan, reworkFeedback),
        })
        result.execution = executed.text

        const verified = await runChild(ctx, exec, cfg, {
          label: cycle === 0 ? '核对执行结果' : `返工核对 ${cycle}`,
          llmProvider: cfg.checkerProvider,
          llmModel: cfg.checkerModel,
          prompt: verifierPrompt(task, result.plan, result.execution),
        })
        result.verification = verified.text
        result.verdict = verdictOf(result.verification)

        if (result.verdict === 'PASS') {
          result.status = 'completed'
          break
        }
        result.reworkCycles = cycle + 1
        if (result.reworkCycles > cfg.maxReworkCycles) {
          // Budget exhausted with a FAIL — surface it to the user instead of
          // ending silently; their choice drives what happens next.
          const choice = await askOverLimit(ctx, exec, cfg, result)
          if (choice.kind === 'continue') {
            reworkFeedback = choice.feedback
            cycle += 1
            continue
          }
          result.status = choice.kind === 'accept' ? 'accepted-with-issues' : 'needs-attention'
          break
        }
        reworkFeedback = result.verification
        cycle += 1
      }
      return result
    },
  })

  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return () => { unregister() }
  }, 'dsh-planexecverif:tool')

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'dsh-planexecverif',
    order: 580,
    text:
      'When the user asks for work that should be planned first, executed by a different model, '
      + 'and then checked by a third model, call `plan_execute_verify` once with the full task. It handles plan '
      + 'generation, the user\'s plan choice, execution, the checker\'s PASS/FAIL verdict, and any rework; do not '
      + 'duplicate those stages with separate subagent or plan tools.',
  }), 'dsh-planexecverif:prompt')

  // Same-origin routes consumed by ./client.js (settings dropdowns + catalogue).
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler: async (req, res, peer) => {
      const rejection = requestRejectionStatus(req, () => ctx.get('connection'), peer)
      if (rejection !== undefined) {
        sendJson(res, rejection, { error: 'forbidden' })
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        let rest = url.pathname
        const at = rest.indexOf(API_PREFIX)
        if (at >= 0) rest = rest.slice(at + API_PREFIX.length)
        rest = rest.replace(/^\/+/, '')
        const method = req.method ?? 'GET'

        if (rest === 'config' && method === 'GET') {
          sendJson(res, 200, snapshotConfig())
          return
        }
        if (rest === 'config' && method === 'PUT') {
          const incoming = JSON.parse(await readBody(req))
          sendJson(res, 200, await saveConfig(incoming))
          return
        }
        if (rest === 'models' && method === 'GET') {
          sendJson(res, 200, { providers: await listModelCatalog(ctx) })
          return
        }
        sendJson(res, 404, { error: 'not found' })
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  }), 'dsh-planexecverif:routes')
}
