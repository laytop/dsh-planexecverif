/**
 * dsh-planexecverif — browser half.
 *
 * Contributes two things to the Web GUI:
 *   1. a sidebar entry (`sidebar.panellist` row + `main` keyed page, id
 *      `dsh-planexecverif`) whose page holds dropdowns for model A (plan),
 *      model B (execute), model C (check) plus the subagent backend and the
 *      rework limit; routes come from the host catalogue, not free text.
 *   2. a composer reminder (`conversation.input.dock`) informing the user that
 *      these three models are chosen by this plugin and that the input-box model
 *      selector has no effect on them.
 *
 * Data is read/written over same-origin routes served by ./index.js:
 *   GET /api/dsh-planexecverif/config, PUT /api/dsh-planexecverif/config,
 *   GET /api/dsh-planexecverif/models.
 *
 * Hand-written ModuleLoader bundle: React is provided by the shell.
 */
window.__ModuleLoader__.load({
  // The registration id must equal the package name (the graph row id):
  // dsh-doc ui-plugin.md — "registers a lazy factory whose id equals the package name."
  id: 'dsh-planexecverif',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const NS = 'settings.planExecVerify'
    const inject = ['slots', 'locale']
    /** `main` key + `sidebar.panellist` id — one name so the row and the page cannot drift. */
    const PANEL_ID = 'dsh-planexecverif'

    const API = (() => {
      try { return new URL('api/dsh-planexecverif', document.baseURI).pathname } catch { return '/api/dsh-planexecverif' }
    })()

    const DICT = {
      zh: {
        'nav': '规划—执行—核对',
        'settings.title': '规划—执行—核对模型',
        'settings.desc': '「规划—执行—核对」流程中的三个模型由此插件选定；对话输入框的模型选择器对它们无效。',
        'field.plannerProvider': '模型 A · 供应商（规划）',
        'field.plannerModel': '模型 A · 模型（规划）',
        'field.executorProvider': '模型 B · 供应商（执行）',
        'field.executorModel': '模型 B · 模型（执行）',
        'field.checkerProvider': '模型 C · 供应商（核对，输出 PASS/FAIL）',
        'field.checkerModel': '模型 C · 模型（核对，输出 PASS/FAIL）',
        'field.subagentProvider': '子代理后端',
        'field.maxReworkCycles': '最大返工轮次（FAIL 后 B 返工，最多 N 轮）',
        'option.none': '请选择…',
        'save': '保存',
        'saving': '保存中…',
        'saved': '已保存（立即生效，重启后保留）',
        'saveError': '保存失败：{error}',
        'loading': '加载中…',
        'loadError': '加载配置失败：{error}',
        'usingDefault': '（未公开目录，保留当前值）',
        'back': '返回对话',
        'reminder': '当前流程模型已由「规划—执行—核对」插件选定：模型 A {a} 负责规划，模型 B {b} 负责执行，模型 C {c} 负责核对（PASS/FAIL）。在输入框切换模型对这三个阶段无效。',
      },
      en: {
        'nav': 'Plan–execute–check',
        'settings.title': 'Plan–execute–check models',
        'settings.desc': 'The three models of the plan–execute–check flow are chosen by this plugin; the composer model selector does not affect them.',
        'field.plannerProvider': 'Model A · provider (plan)',
        'field.plannerModel': 'Model A · model (plan)',
        'field.executorProvider': 'Model B · provider (execute)',
        'field.executorModel': 'Model B · model (execute)',
        'field.checkerProvider': 'Model C · provider (check, PASS/FAIL)',
        'field.checkerModel': 'Model C · model (check, PASS/FAIL)',
        'field.subagentProvider': 'Subagent backend',
        'field.maxReworkCycles': 'Max rework cycles (B reworks after FAIL, up to N rounds)',
        'option.none': 'Select…',
        'save': 'Save',
        'saving': 'Saving…',
        'saved': 'Saved (live now, kept after restart)',
        'saveError': 'Save failed: {error}',
        'loading': 'Loading…',
        'loadError': 'Failed to load config: {error}',
        'usingDefault': '(no advertised catalogue; keeping current value)',
        'back': 'Back to conversation',
        'reminder': 'The plan–execute–check plugin chooses the flow models: model A {a} plans, model B {b} executes, model C {c} checks (PASS/FAIL). Switching the model in the composer does not affect these three stages.',
      },
    }

    function localeTag(ctx) {
      try {
        const value = ctx.locale?.getSnapshot?.()?.active ?? ctx.locale?.locale
        return typeof value === 'string' ? value : document.documentElement.lang || 'en'
      } catch { return 'en' }
    }

    async function api(path, options) {
      const response = await fetch(`${API}${path}`, {
        redirect: 'error',
        ...(options ?? {}),
        headers: { 'content-type': 'application/json', ...(options?.headers ?? {}) },
      })
      const text = await response.text()
      let payload
      try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { error: text.slice(0, 200) } }
      if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
      return payload
    }

    const PROVIDER_FALLBACK = ['workbuddy']

    function SelectField({ label, value, options, onChange }) {
      const opts = Array.isArray(options) ? options : []
      const hasValue = opts.some(o => o.value === value)
      return h('label', { style: fieldStyle },
        h('span', { style: labelStyle }, label),
        h('select', {
          value: value ?? '',
          onChange: e => onChange(e.target.value),
          style: selectStyle,
        },
          !hasValue && h('option', { key: '__current', value: value ?? '' }, value ? `${value}（当前）` : DICT.en['option.none']),
          ...opts.map(o => h('option', { key: o.value, value: o.value }, o.label || o.value)),
        ),
      )
    }

    const fieldStyle = { display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14 }
    const labelStyle = { fontSize: 13, opacity: 0.85 }
    const selectStyle = { padding: '8px 10px', borderRadius: 8, border: '1px solid var(--dsh-border, rgba(127,127,127,.35))', background: 'var(--dsh-surface, transparent)', color: 'inherit', fontSize: 14 }
    const buttonStyle = { padding: '8px 18px', borderRadius: 8, border: '1px solid transparent', background: 'var(--dsh-accent, #3b82f6)', color: '#fff', cursor: 'pointer', fontSize: 14 }
    const ghostButtonStyle = { ...buttonStyle, background: 'var(--dsh-muted, rgba(127,127,127,.15))', color: 'inherit', border: '1px solid var(--dsh-border, rgba(127,127,127,.35))' }
    const noteStyle = { fontSize: 12, opacity: 0.7, marginTop: 6 }

    function SettingsPage(props) {
      const { t } = props
      const [config, setConfig] = useState(null)
      const [catalog, setCatalog] = useState([])
      const [status, setStatus] = useState('')
      const [error, setError] = useState('')

      useEffect(() => {
        let alive = true
        Promise.all([api('/config'), api('/models')])
          .then(([cfg, cats]) => {
            if (!alive) return
            setConfig(cfg)
            setCatalog(Array.isArray(cats.providers) ? cats.providers : [])
          })
          .catch(err => { if (alive) setError(err?.message ?? String(err)) })
        return () => { alive = false }
      }, [])

      const providers = catalog.length > 0 ? catalog.map(p => ({ id: p.id, name: p.name || p.id }))
        : PROVIDER_FALLBACK.map(id => ({ id, name: id }))
      const modelsOf = providerId => {
        const found = catalog.find(p => p.id === providerId)
        return Array.isArray(found?.models) ? found.models.map(m => ({ value: m.id, label: m.name || m.id })) : []
      }

      const update = (field, value) => setConfig(current => ({ ...current, [field]: value }))

      const save = useCallback(async () => {
        setStatus('saving'); setError('')
        try {
          const saved = await api('/config', { method: 'PUT', body: JSON.stringify(config) })
          setConfig(saved)
          setStatus('saved')
        } catch (err) {
          setStatus('')
          setError(err?.message ?? String(err))
        }
      }, [config])

      if (error && config === null) {
        return h('div', null,
          h('h3', null, t('settings.title')),
          h('p', { style: { color: '#e05555' } }, t('loadError').replace('{error}', error)))
      }
      if (config === null) return h('div', null, h('h3', null, t('settings.title')), h('p', null, t('loading')))

      return h('div', null,
        h('h3', null, t('settings.title')),
        h('p', { style: noteStyle }, t('settings.desc')),
        h(SelectField, {
          label: t('field.plannerProvider'),
          value: config.plannerProvider,
          options: providers.map(p => ({ value: p.id, label: p.name })),
          onChange: v => update('plannerProvider', v),
        }),
        h(SelectField, {
          label: t('field.plannerModel'),
          value: config.plannerModel,
          options: modelsOf(config.plannerProvider),
          onChange: v => update('plannerModel', v),
        }),
        h(SelectField, {
          label: t('field.executorProvider'),
          value: config.executorProvider,
          options: providers.map(p => ({ value: p.id, label: p.name })),
          onChange: v => update('executorProvider', v),
        }),
        h(SelectField, {
          label: t('field.executorModel'),
          value: config.executorModel,
          options: modelsOf(config.executorProvider),
          onChange: v => update('executorModel', v),
        }),
        h(SelectField, {
          label: t('field.checkerProvider'),
          value: config.checkerProvider,
          options: providers.map(p => ({ value: p.id, label: p.name })),
          onChange: v => update('checkerProvider', v),
        }),
        h(SelectField, {
          label: t('field.checkerModel'),
          value: config.checkerModel,
          options: modelsOf(config.checkerProvider),
          onChange: v => update('checkerModel', v),
        }),
        h(SelectField, {
          label: t('field.subagentProvider'),
          value: config.subagentProvider,
          options: [{ value: 'spawn', label: 'spawn (in-process)' }],
          onChange: v => update('subagentProvider', v),
        }),
        h(SelectField, {
          label: t('field.maxReworkCycles'),
          value: String(config.maxReworkCycles),
          options: [0, 1, 2, 3, 4, 5].map(n => ({ value: String(n), label: String(n) })),
          onChange: v => update('maxReworkCycles', Number(v)),
        }),
        h('button', { type: 'button', style: buttonStyle, onClick: save, disabled: status === 'saving' },
          status === 'saving' ? t('saving') : t('save')),
        status === 'saved' && h('div', { style: { ...noteStyle, color: '#2f9e6f' } }, t('saved')),
        error && h('div', { style: { ...noteStyle, color: '#e05555' } }, t('saveError').replace('{error}', error)),
      )
    }

    /**
     * The full `main` panel: back affordance + the settings form.
     * `backToConversation` is handed in by the registration's `inject` (see apply).
     */
    function PanelPage(props) {
      const { t, backToConversation } = props
      return h('div', { style: { padding: '20px clamp(16px, 4vw, 40px)', maxWidth: 720, margin: '0 auto' } },
        typeof backToConversation === 'function' && h('div', { style: { marginBottom: 14 } },
          h('button', { type: 'button', style: ghostButtonStyle, onClick: backToConversation }, t('back'))),
        h(SettingsPage, props),
      )
    }

    /**
     * Sidebar glyph for the `sidebar.panellist` row.
     * The host passes `{ size, active }`; the cell is `currentColor`-themed.
     * Draws a tiny A → B → flow ending in a check mark (the C verdict).
     */
    function PanelIcon(props) {
      const edge = typeof props.size === 'number' && props.size > 0 ? props.size : 16
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      },
        h('circle', { cx: 2.6, cy: 8, r: 1.4 }),
        h('path', { d: 'M4.2 8h2.4' }),
        h('circle', { cx: 8.2, cy: 8, r: 1.4 }),
        h('path', { d: 'M9.8 8h1.6' }),
        h('path', { d: 'M11.4 8.8l1.3 1.3 2.5-3' }),
      )
    }

    function ComposerReminder(props) {
      const { t } = props
      const [cfg, setCfg] = useState(null)
      useEffect(() => {
        let alive = true
        api('/config').then(c => { if (alive) setCfg(c) }).catch(() => {})
        return () => { alive = false }
      }, [])
      if (cfg === null) return null
      const a = `${cfg.plannerProvider || ''}/${cfg.plannerModel || ''}`.trim()
      const b = `${cfg.executorProvider || ''}/${cfg.executorModel || ''}`.trim()
      const c = `${cfg.checkerProvider || ''}/${cfg.checkerModel || ''}`.trim()
      return h('div', {
        style: {
          fontSize: 12,
          lineHeight: 1.5,
          padding: '6px 10px',
          margin: '4px 0',
          borderRadius: 8,
          background: 'var(--dsh-muted, rgba(127,127,127,.10))',
          opacity: 0.85,
        },
      }, t('reminder').replace('{a}', a).replace('{b}', b).replace('{c}', c))
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'dsh-planexecverif:dictionaries')

      /**
       * Hand the centre column back to the conversation.
       * `layout` is soft-probed: a host that never declares it renders the page
       * without the back affordance instead of blocking the whole plugin.
       */
      const backToConversation = () => {
        let layout
        try { layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined } catch { layout = undefined }
        if (layout !== undefined && typeof layout.selectPanel === 'function') layout.selectPanel(null)
      }

      // Full page: always registered, so the row has a destination.
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ t, surface: 'page', backToConversation, locale: localeTag(ctx), ctx }),
      }, props => h(PanelPage, { ...props, t })))

      // Sidebar row: registering it is what makes the page reachable from the sidebar.
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 40,
        label: () => t('nav'),
        locale: NS,
      }, props => h(PanelIcon, props)))

      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock',
        id: 'dsh-planexecverif-model-notice',
        order: 50,
        locale: NS,
      }, props => h(ComposerReminder, { ...props, t })))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'dsh-planexecverif'
    return module.exports
  },
})
