/** Engineering labels reflect prompt sections, independent of model selection or tool use. */
window.__ModuleLoader__.load({
  id: 'engineering-loaded-tags',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const slot = 'conversation.input.dock'
    const css = [
      '.eng-capabilities{display:flex;flex-wrap:wrap;align-items:center;gap:5px;box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width,100%);margin:0 auto 7px;padding:0 5px;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:1.45}',
      '.eng-capabilities .eng-caption{display:inline-flex;align-items:center;gap:6px;margin-inline-end:4px}',
      '.eng-capabilities .eng-caption:before{content:"";width:6px;height:6px;background:currentColor;border-radius:50%;opacity:.6}',
      '.eng-capabilities[data-state="loaded"] .eng-caption:before{background:#169a71;opacity:1}',
      '.eng-capabilities .eng-chip{max-width:100%;box-sizing:border-box;overflow-wrap:anywhere;padding:2px 8px;border-radius:6px;background:color-mix(in srgb,currentColor 7%,transparent);color:var(--dsw-alias-label-primary,inherit)}',
    ].join('\n')

    function LoadedTags({ sessionId }) {
      const [record, setRecord] = React.useState(null)
      React.useEffect(() => {
        if (!/^eng-[a-z0-9-]{1,96}$/i.test(sessionId) || typeof EventSource !== 'function') return
        const source = new EventSource('/api/engineering/loaded-tags?sessionId=' + encodeURIComponent(sessionId))
        let open = true
        source.onmessage = event => {
          if (!open) return
          let next
          try { next = JSON.parse(event.data) } catch { return }
          if (next?.sessionId !== sessionId) return
          setRecord(['loaded', 'previous'].includes(next.state) && Array.isArray(next.tags) &&
            next.tags.length > 0 && next.tags.every(tag => typeof tag === 'string') ? next : null)
        }
        // EventSource reconnects automatically. Never keep stale "loaded" badges across a disconnect.
        source.onerror = () => { if (open) setRecord(null) }
        return () => { open = false; source.close() }
      }, [sessionId])

      if (!record || record.sessionId !== sessionId) return null
      const caption = record.state === 'loaded' ? '已加载' : '上次加载'
      return h(React.Fragment, null,
        h('style', null, css),
        h('div', { className:'eng-capabilities', 'data-state':record.state, role:'group',
          'aria-label':caption + '的能力标签', 'aria-live':'polite' },
          h('span', { className:'eng-caption' }, caption),
          ...record.tags.map(tag => h('span', { className:'eng-chip', key:tag }, tag))))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(slot, () => ctx.slots.register({
          name:slot, id:'engineering-loaded-tags', order:15,
          inject:sessionId => ({ sessionId }),
        }, props => h(LoadedTags, { key:props.sessionId, sessionId:props.sessionId })))
      },
    }
  },
})
