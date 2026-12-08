window.__ModuleLoader__.load({
  id: 'dsh-composite-preset',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'settings.compositePrompt'
    /** Settings nav id: a fresh id means the page sits beside the shipped ones. */
    const SECTION_ID = 'composite-prompt'
    /** Right after「Moxe 人设与记忆」(24). */
    const ORDER = 25
    /** Same-origin routes mounted by this bundle's Host half. */
    const ROUTES = '/api/composite-prompt'
    /** How often the page asks whether the translation queue went quiet. */
    const POLL_MS = 900

    const zh = {
      nav: '复合子个体 · 可拼接片段库',
      title: '复合子个体 · 可拼接提示词片段库',
      intro:
        '这里编辑的是供父级（composite）派活时按 ID 勾选并注入白板（composite-blank / composite-ro）的可复用提示词片段库；调度层与白板基础外壳各自采用固定极简规则。保存后从下一轮对话生效，不需要重启。英文是唯一进入请求与注入单的文本；下方中文仅作对照与反向翻译辅助。',
      segmentsTitle: '可拼接片段',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，下一轮对话生效。',
      resetAll: '全部恢复默认',
      resetOne: '恢复该段默认',
      resetDone: '已恢复默认。',
      reload: '重新读取',
      translateAll: '翻译全部',
      retranslate: '重新翻译',
      translating: '翻译中…',
      translated: '已翻译',
      notTranslated: '尚未翻译',
      stale: '译文已过期（英文改过）',
      queued: '排队中…',
      failed: '操作失败：',
      failedShort: '翻译失败',
      loading: '读取中…',
      dirty: '有未保存的改动。',
      chars: '字符',
      total: '启用中合计',
      preview: '预览拼接结果',
      hidePreview: '收起预览',
      previewNote:
        '这是全片段库按顺序拼接后的预览；真实运行中父级仅通过 dispatch_plan({ fragments }) 按需抽取并注入子代理所需片段。',
      sourceCodex: 'Codex 原文',
      sourceAdapted: 'Codex 裁剪 · 已适配 DSH',
      sourceLocal: '本地新写',
      enabledLabel: '启用这一段',
      zhTitle: '中文对照（可编辑）',
      zhNote: '中文只是对照与编辑辅助：进入请求的永远是英文。改完中文可以点「中文 → 英文」用一次模型调用译回英文，检查后再保存。',
      translatorMissing: '翻译不可用：Host 没有可用的默认模型路由，也没有挂载网页翻译。编辑与保存仍然可用。',
      zhToEn: '中文 → 英文',
      zhToEnHint: '把这段中文用一次模型调用译回英文，结果进英文草稿，保存前你可以先看。',
      zhToEnDone: '已译回英文：检查英文草稿后保存。',
      routeHint: '翻译由这里配置的默认模型路由完成，每次只译你改的那一段。',
      routeLlm: '翻译模型',
      routeWeb: '网页翻译（兜底）',
      routeNone: '翻译不可用',
      emptyWarn: '所有段都是空的，保存会被拒绝。',
      conflict: '提示词已在其它页面被修改，请先重新读取。',
      unsaved: '未保存',
      order: '顺序',
      storage: '保存位置',
      revision: '修订号'
    }

    const en = {
      nav: 'Composite · Composable Fragments',
      title: 'Composite · Composable Prompt Fragments',
      intro:
        'This page edits the reusable prompt fragment library that the parent dispatch layer (composite) selects by ID when injecting into whiteboards (composite-blank / composite-ro). Saving takes effect from the next turn with no restart. English is the only text carried in injections; the editable Chinese reference below is kept in sync with one model call per changed fragment.',
      segmentsTitle: 'Fragments',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. Takes effect from the next turn.',
      resetAll: 'Restore all',
      resetOne: 'Restore this segment',
      resetDone: 'Defaults restored.',
      reload: 'Reload',
      translateAll: 'Translate all',
      retranslate: 'Translate again',
      translating: 'Translating…',
      translated: 'Translated',
      notTranslated: 'Not translated yet',
      stale: 'Translation is stale (the English changed)',
      queued: 'Queued…',
      failed: 'Failed: ',
      failedShort: 'Translation failed',
      loading: 'Reading…',
      dirty: 'Unsaved changes.',
      chars: 'characters',
      total: 'enabled total',
      preview: 'Preview composed prompt',
      hidePreview: 'Hide preview',
      previewNote:
        'Preview of all enabled library fragments joined in order; in live runs the parent selects and injects only the fragment IDs each whiteboard task needs.',
      sourceCodex: 'Codex original',
      sourceAdapted: 'Codex, cut and adapted',
      sourceLocal: 'Written here',
      enabledLabel: 'Include this segment',
      zhTitle: 'Chinese reference (editable)',
      zhNote: 'The Chinese side is a reference and an editing aid: the English text is always what a request carries. Edit it, then use Chinese → English (one model call) to draft the English before saving.',
      translatorMissing: 'Translation unavailable: the Host has neither a default model route nor a web translator. Editing and saving still work.',
      zhToEn: 'Chinese → English',
      zhToEnHint: 'Translate this Chinese back into English with one model call. The result lands in the English draft for you to review before saving.',
      zhToEnDone: 'Translated into English: review the draft, then save.',
      routeHint: 'Translation runs on the default model route configured here, one call per segment you change.',
      routeLlm: 'Model',
      routeWeb: 'Web translator (fallback)',
      routeNone: 'Translation unavailable',
      emptyWarn: 'Every segment is empty — the save will be refused.',
      conflict: 'The prompt was changed in another tab; reload first.',
      unsaved: 'unsaved',
      order: 'order',
      storage: 'Saved to',
      revision: 'revision'
    }

    const CSS = `
.dcp-page{display:flex;flex-direction:column;gap:14px;padding:2px 0 32px}
.dcp-title{margin:0;font-size:16px;line-height:24px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dcp-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);max-width:900px}
.dcp-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dcp-spacer{flex:1 1 auto}
.dcp-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dcp-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 12px;font-size:13px;line-height:20px;cursor:pointer}
.dcp-btn:disabled{cursor:default;opacity:.55}
.dcp-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:#fff}
.dcp-btn-primary:disabled{opacity:1;border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.dcp-btn-small{padding:2px 9px;font-size:12px;line-height:18px;border-radius:6px}
.dcp-body{display:grid;grid-template-columns:230px minmax(0,1fr);gap:16px;align-items:start}
.dcp-list{display:flex;flex-direction:column;gap:2px;max-height:70vh;overflow:auto;padding-right:4px}
.dcp-item{display:flex;align-items:baseline;gap:6px;padding:6px 8px;border-radius:7px;border:1px solid transparent;background:none;color:var(--dsw-alias-label-primary);font-size:13px;line-height:19px;text-align:left;cursor:pointer}
.dcp-item:hover{background:var(--dsw-alias-bg-layer-2)}
.dcp-item-active{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}
.dcp-item-name{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcp-dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary);opacity:.35}
.dcp-dot-dirty{background:var(--dsw-alias-brand-primary);opacity:1}
.dcp-dot-off{background:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-secondary));opacity:1}
.dcp-editor{display:flex;flex-direction:column;gap:10px;min-width:0}
.dcp-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dcp-h2{margin:0;font-size:14px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dcp-tag{font-size:11px;line-height:16px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.dcp-check{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dcp-textarea{box-sizing:border-box;width:100%;resize:vertical;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:19px;outline:none;tab-size:2}
.dcp-textarea:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent)}
.dcp-textarea:disabled{opacity:.6}
.dcp-sub{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dcp-subtitle{margin:0;font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dcp-textarea-zh{background:var(--dsw-alias-bg-layer-2)}
.dcp-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dcp-note-ok{color:var(--dsw-alias-state-success-primary)}
.dcp-note-error{color:var(--dsw-alias-state-error-primary)}
.dcp-footer{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.dcp-pre{box-sizing:border-box;margin:0;max-height:320px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:10px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:19px;color:var(--dsw-alias-label-primary)}
.dcp-route{max-width:240px;overflow:hidden;text-overflow:ellipsis}
`

    /**
     * POST one route and normalize the answer.
     * @param {string} route - route name under the prefix.
     * @param {object} [body] - JSON body.
     * @returns {Promise<object>} the parsed payload; `{ ok: false, message }` on failure.
     */
    async function call(route, body) {
      try {
        const response = await fetch(`${ROUTES}/${route}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {})
        })
        const payload = await response.json().catch(() => undefined)
        if (payload === undefined || typeof payload !== 'object' || payload === null) {
          return { ok: false, message: `HTTP ${response.status}` }
        }
        return payload
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }

    /** Translation state → the page's short label. */
    const zhStateText = (segment, t, text = segment.zh) => {
      if (segment.zhState === 'running' || segment.zhState === 'queued') return t('translating')
      if (segment.zhState === 'error') return t('failedShort')
      if (segment.stale) return t('stale')
      if (text.length > 0) return t('translated')
      return t('notTranslated')
    }

    const sourceText = (segment, t) =>
      segment.kind === 'local' ? t('sourceLocal') : segment.kind === 'adapted' ? t('sourceAdapted') : t('sourceCodex')

    /** Which backend the Host will use for translation, as a one-line label. */
    const routeText = (translator, t) => {
      if (translator === undefined || translator === null || translator.available !== true) return t('routeNone')
      if (translator.kind === 'llm') return `${t('routeLlm')} ${translator.provider}/${translator.model}`
      return t('routeWeb')
    }

    /**
     * @param {{ t: (key: string) => string }} props
     */
    function CompositePromptPage(props) {
      const { t } = props
      const [view, setView] = React.useState({ status: 'loading', data: null, message: '' })
      const [draft, setDraft] = React.useState({})
      const [selected, setSelected] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)
      const [preview, setPreview] = React.useState(null)

      const queueRef = React.useRef(0)

      /** Replace the server view. `keepDrafts` is true for background polls. */
      const applyData = React.useCallback((payload, keepDrafts) => {
        setView({ status: 'ready', data: payload, message: '' })
        if (!keepDrafts) setDraft({})
        setSelected((current) => {
          if (current !== null) return current
          return payload.segments[0]?.id ?? null
        })
      }, [])

      const load = React.useCallback(async () => {
        setView((current) => ({ ...current, status: 'loading' }))
        const payload = await call('read', {})
        if (payload.ok === true) applyData(payload, false)
        else setView({ status: 'error', data: null, message: String(payload.message ?? '') })
      }, [applyData])

      React.useEffect(() => {
        load()
      }, [load])

      const data = view.data
      const segments = data?.segments ?? []
      const translating =
        view.status === 'ready' &&
        segments.some((segment) => segment.zhState === 'queued' || segment.zhState === 'running')

      // While the host queue is busy, poll it; once it goes quiet, refresh once.
      React.useEffect(() => {
        if (!translating) return undefined
        let cancelled = false
        const timer = setInterval(async () => {
          // A poll that started before a save/reset must not paint the older view.
          const epoch = queueRef.current
          const status = await call('status', {})
          if (cancelled || status.ok !== true) return
          if (status.queueBusy === true) return
          const fresh = await call('read', {})
          if (cancelled || fresh.ok !== true || queueRef.current !== epoch) return
          applyData(fresh, true)
        }, POLL_MS)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [translating, applyData])

      const dirtyIds = segments
        .filter((segment) => {
          const mine = draft[segment.id]
          if (mine === undefined) return false
          return (
            (mine.en !== undefined && mine.en !== segment.en) ||
            (mine.zh !== undefined && mine.zh !== segment.zh) ||
            (mine.enabled !== undefined && mine.enabled !== segment.enabled)
          )
        })
        .map((segment) => segment.id)
      const dirty = dirtyIds.length > 0
      const current = segments.find((segment) => segment.id === selected) ?? null
      const currentDraft = current === null ? undefined : draft[current.id]
      const currentEn = currentDraft?.en !== undefined ? currentDraft.en : (current?.en ?? '')
      const currentZh = currentDraft?.zh !== undefined ? currentDraft.zh : (current?.zh ?? '')
      const currentEnabled = currentDraft?.enabled !== undefined ? currentDraft.enabled : (current?.enabled ?? true)

      const patchDraft = (id, patch) => {
        setDraft((existing) => ({ ...existing, [id]: { ...(existing[id] ?? {}), ...patch } }))
        setNote(null)
      }

      /**
       * One request → view refresh.
       *
       * `keepDrafts` decides whether unsaved edits survive the refresh. Save and
       * reset own the draft state; a settings-only save (the translation provider)
       * must not throw away the text the user is editing.
       */
      const run = async (route, body, doneKey, options = {}) => {
        const mutates = route === 'save' || route === 'reset'
        const keepDrafts = options.keepDrafts ?? !mutates
        if (mutates) queueRef.current += 1
        setBusy(true)
        setNote(null)
        try {
          const payload = await call(route, body)
          if (payload.ok === true) {
            applyData(payload, keepDrafts)
            if (doneKey !== null) setNote({ kind: 'ok', text: t(doneKey) })
          } else {
            const code = payload.code === 'CONFLICT' ? t('conflict') : String(payload.message ?? '')
            setNote({ kind: 'error', text: `${t('failed')}${code}` })
          }
          return payload
        } finally {
          setBusy(false)
        }
      }

      /**
       * Save. English is the only text that reaches the request, so a Chinese-only
       * edit is translated into English first (one LLM call), and the reader's own
       * Chinese is handed back verbatim instead of being paraphrased again.
       */
      const save = async () => {
        const edits = {}
        const translations = {}
        setBusy(true)
        setNote(null)
        try {
          for (const id of dirtyIds) {
            const mine = draft[id]
            const segment = segments.find((item) => item.id === id)
            if (segment === undefined || mine === undefined) continue
            const patch = {}
            const englishChanged = mine.en !== undefined && mine.en !== segment.en
            const chineseChanged = mine.zh !== undefined && mine.zh !== segment.zh
            if (englishChanged) patch.en = mine.en
            else if (chineseChanged) {
              const nextEn = await translateToEnglish(segment.id, mine.zh)
              if (nextEn === null) return
              patch.en = nextEn
            }
            if (mine.enabled !== undefined && mine.enabled !== segment.enabled) patch.enabled = mine.enabled
            if (Object.keys(patch).length === 0) continue
            edits[id] = patch
            if (!englishChanged && chineseChanged) translations[id] = mine.zh
          }
          if (Object.keys(edits).length === 0) {
            setDraft({})
            return
          }
          await run('save', { revision: data.revision, segments: edits, translations }, 'saved')
        } finally {
          setBusy(false)
        }
      }

      /** zh → en with one call. Returns null (and shows the reason) on failure. */
      const translateToEnglish = async (id, text) => {
        const payload = await call('translate', { id, from: 'zh', text })
        if (payload.ok === true) return String(payload.text ?? '')
        setNote({ kind: 'error', text: `${t('failed')}${String(payload.message ?? '')}` })
        return null
      }

      /** The zh → en button: one call, result lands in the English draft for review. */
      const translateZhToEn = async () => {
        if (current === null) return
        setBusy(true)
        setNote(null)
        try {
          const nextEn = await translateToEnglish(current.id, currentZh)
          if (nextEn === null) return
          patchDraft(current.id, { en: nextEn })
          setNote({ kind: 'ok', text: t('zhToEnDone') })
        } finally {
          setBusy(false)
        }
      }

      const resetOne = async () => {
        if (current === null) return
        await run('reset', { revision: data.revision, id: current.id }, 'resetDone')
      }

      const resetAll = async () => {
        await run('reset', { revision: data.revision }, 'resetDone')
      }

      const translateOne = async () => {
        if (current === null) return
        await run('translate', { id: current.id }, null)
      }

      const translateAll = async () => {
        await run('translate', { all: true }, null)
      }

      const togglePreview = async () => {
        if (preview !== null) {
          setPreview(null)
          return
        }
        setBusy(true)
        try {
          const payload = await call('preview', {})
          if (payload.ok === true) setPreview({ chars: payload.chars, text: payload.text })
          else setNote({ kind: 'error', text: `${t('failed')}${String(payload.message ?? '')}` })
        } finally {
          setBusy(false)
        }
      }


      const head = [
        h('style', { key: 'style' }, CSS),
        h('h2', { className: 'dcp-title', key: 'title' }, t('title')),
        h('p', { className: 'dcp-intro', key: 'intro' }, t('intro'))
      ]

      if (view.status === 'error') {
        return h(
          'div',
          { className: 'dcp-page' },
          ...head,
          h('p', { className: 'dcp-note dcp-note-error' }, `${t('failed')}${view.message}`),
          h(
            'div',
            { className: 'dcp-toolbar' },
            h('button', { className: 'dcp-btn', type: 'button', onClick: load }, t('reload'))
          )
        )
      }

      if (view.status !== 'ready' || data === null) {
        return h('div', { className: 'dcp-page' }, ...head, h('p', { className: 'dcp-note' }, t('loading')))
      }

      const items = segments.map((segment) =>
        h(
          'button',
          {
            key: segment.id,
            type: 'button',
            className: `dcp-item${segment.id === selected ? ' dcp-item-active' : ''}`,
            onClick: () => setSelected(segment.id),
            title: `${t('order')} ${segment.order + 1}`
          },
          h('span', { className: 'dcp-item-name' }, segment.title),
          dirtyIds.includes(segment.id)
            ? h('span', { className: 'dcp-dot dcp-dot-dirty', title: t('unsaved') })
            : !segment.enabled
              ? h('span', { className: 'dcp-dot dcp-dot-off' })
              : null
        )
      )

      const editor = []
      if (current === null) {
        editor.push(h('p', { className: 'dcp-note', key: 'none' }, t('loading')))
      } else {
        editor.push(
          h(
            'div',
            { className: 'dcp-head', key: 'head' },
            h('h3', { className: 'dcp-h2' }, current.title),
            h('span', { className: 'dcp-tag' }, sourceText(current, t)),
            h('span', { className: 'dcp-meta' }, `${currentEn.length} ${t('chars')}`),
            h('span', { className: 'dcp-spacer' }),
            h(
              'label',
              { className: 'dcp-check' },
              h('input', {
                type: 'checkbox',
                checked: currentEnabled,
                disabled: busy,
                onChange: (event) => patchDraft(current.id, { enabled: event.target.checked })
              }),
              t('enabledLabel')
            )
          ),
          h('textarea', {
            key: 'editor',
            className: 'dcp-textarea',
            rows: 18,
            spellCheck: false,
            value: currentEn,
            disabled: busy,
            onChange: (event) => patchDraft(current.id, { en: event.target.value })
          })
        )

        const zhState = zhStateText(current, t, currentZh)

        editor.push(
          h(
            'div',
            { className: 'dcp-sub', key: 'zh-head' },
            h('h4', { className: 'dcp-subtitle' }, t('zhTitle')),
            h('span', { className: 'dcp-meta' }, `${currentZh.length} ${t('chars')}`),
            h('span', { className: 'dcp-spacer' }),
            h('span', { className: 'dcp-note' }, zhState),
            h(
              'button',
              {
                className: 'dcp-btn dcp-btn-small',
                type: 'button',
                disabled: busy || !data.translator.available,
                onClick: translateOne
              },
              t('retranslate')
            ),
            h(
              'button',
              {
                className: 'dcp-btn dcp-btn-small',
                type: 'button',
                title: t('zhToEnHint'),
                disabled: busy || !data.translator.available || currentZh.trim().length === 0,
                onClick: translateZhToEn
              },
              t('zhToEn')
            )
          ),
          h('textarea', {
            key: 'zh-editor',
            className: 'dcp-textarea dcp-textarea-zh',
            rows: 10,
            spellCheck: false,
            value: currentZh,
            disabled: busy,
            onChange: (event) => patchDraft(current.id, { zh: event.target.value })
          }),
          h('p', { className: 'dcp-note', key: 'zh-note' }, t('zhNote'))
        )
        if (current.zhState === 'error' && current.zhError) {
          editor.push(h('p', { className: 'dcp-note dcp-note-error', key: 'zh-error' }, current.zhError))
        }
      }

      return h(
        'div',
        { className: 'dcp-page' },
        ...head,
        h(
          'div',
          { className: 'dcp-toolbar' },
          h(
            'button',
            { className: 'dcp-btn dcp-btn-primary', type: 'button', disabled: busy || !dirty, onClick: save },
            busy ? t('saving') : t('save')
          ),
          h('button', { className: 'dcp-btn', type: 'button', disabled: busy, onClick: resetAll }, t('resetAll')),
          h('button', { className: 'dcp-btn', type: 'button', disabled: busy || current === null, onClick: resetOne }, t('resetOne')),
          h(
            'button',
            {
              className: 'dcp-btn',
              type: 'button',
              disabled: busy || !data.translator.available,
              onClick: translateAll
            },
            t('translateAll')
          ),
          h('button', { className: 'dcp-btn', type: 'button', disabled: busy, onClick: togglePreview }, preview === null ? t('preview') : t('hidePreview')),
          h('button', { className: 'dcp-btn', type: 'button', disabled: busy, onClick: load }, t('reload')),
          h('span', { className: 'dcp-spacer' }),
          h('span', { className: 'dcp-meta' }, `${t('total')} ${data.total} ${t('chars')}`),
          h(
            'span',
            { className: 'dcp-meta dcp-route', title: t('routeHint') },
            routeText(data.translator, t)
          )
        ),
        note === null
          ? dirty
            ? h('p', { className: 'dcp-note' }, t('dirty'))
            : null
          : h('p', { className: `dcp-note dcp-note-${note.kind}` }, note.text),
        data.translator.available ? null : h('p', { className: 'dcp-note dcp-note-error' }, t('translatorMissing')),
        data.total === 0 ? h('p', { className: 'dcp-note dcp-note-error' }, t('emptyWarn')) : null,
        h(
          'div',
          { className: 'dcp-body' },
          h('div', { className: 'dcp-list' }, ...items),
          h('div', { className: 'dcp-editor' }, ...editor)
        ),
        preview === null
          ? null
          : h(
              'div',
              { className: 'dcp-editor' },
              h(
                'div',
                { className: 'dcp-sub' },
                h('h4', { className: 'dcp-subtitle' }, t('preview')),
                h('span', { className: 'dcp-meta' }, `${preview.chars} ${t('chars')}`)
              ),
              h('pre', { className: 'dcp-pre' }, preview.text),
              h('p', { className: 'dcp-note' }, t('previewNote'))
            ),
        h(
          'p',
          { className: 'dcp-footer' },
          `${t('storage')} ${data.storage.file}`,
          ' · ',
          `${t('revision')} ${data.revision}`
        )
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'composite-prompt-settings: copy dictionaries')
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: SECTION_ID,
              order: ORDER,
              label: () => t('nav'),
              locale: NS
            },
            () => h(CompositePromptPage, { t })
          )
        )
      }
    }
  }
})
