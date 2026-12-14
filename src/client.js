window.__ModuleLoader__.load({
  id: 'dsh-chatgpt',
  factory(require) {
    const { createElement: h } = require('react')
    const id = 'liu-chatgpt'
    const slot = 'settings.models.footer'

    function ChatGPTAccount({ renderFactorySlot }) {
      return h('section', {
        'aria-label': 'ChatGPT',
        style: {
          padding: '12px 14px', borderRadius: 'var(--dsw-radius-xl)',
          border: '0.5px solid var(--dsw-alias-settings-card-stroke)',
          background: 'var(--dsw-alias-settings-card-fill)'
        }
      }, renderFactorySlot('connector.account', { account: id, presentation: 'section' }))
    }

    return {
      name: id, inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id }, ChatGPTAccount))
      }
    }
  }
})
