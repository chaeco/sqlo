/* Chaeco documentation controls. Keep examples readable without animation. */
;(() => {
  'use strict'

  const english = document.documentElement.lang.startsWith('en')
  const text = (en, zh) => english ? en : zh
  const theme = document.querySelector('[data-theme-toggle]')
  const themeKey = 'chaeco-docs-theme'
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')

  function setTheme(name) {
    document.documentElement.dataset.theme = name
    const light = name === 'light'
    theme.textContent = light ? text('Dark', '深色') : text('Light', '浅色')
    theme.setAttribute('aria-label', light
      ? text('Dark theme', '深色主题')
      : text('Light theme', '浅色主题'))
  }

  let initialTheme = 'dark'
  try {
    if (localStorage.getItem(themeKey) === 'light') initialTheme = 'light'
  } catch {
    // The toggle also works in browsers that disallow persistent storage.
  }
  setTheme(initialTheme)
  theme.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    try { localStorage.setItem(themeKey, next) } catch { /* session only */ }
  })

  // Keep the displayed command free of the shell prompt in the clipboard.
  function addCopyButton(container) {
    const code = container.querySelector('code')
    const button = document.createElement('button')
    button.className = 'copy'
    button.type = 'button'
    button.textContent = text('Copy', '复制')
    button.setAttribute('aria-live', 'polite')
    let timer
    button.addEventListener('click', async () => {
      clearTimeout(timer)
      try {
        await navigator.clipboard.writeText(code.textContent.replace(/^\$ /, ''))
        button.textContent = text('Copied', '已复制')
      } catch {
        const range = document.createRange()
        range.selectNodeContents(code)
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
        button.textContent = text('Selected', '已选中')
      }
      timer = setTimeout(() => { button.textContent = text('Copy', '复制') }, 2200)
    })
    container.prepend(button)
  }
  document.querySelectorAll('.demo__panel, .cta__cmd').forEach(addCopyButton)

  // The first example is always complete. Advance only on request, so the
  // output never disappears while someone is selecting or reading code.
  const steps = JSON.parse(document.getElementById('terminalSteps').textContent)
  const counter = document.querySelector('[data-position]')
  const body = document.querySelector('.terminal__body')
  let index = 0
  let animation
  function renderStep() {
    const step = steps[index]
    document.querySelector('#terminalCode code').textContent = step.code
    document.getElementById('termSql').textContent = step.sql
    document.getElementById('termParams').textContent = step.params
    document.getElementById('termResult').textContent = step.result
    counter.textContent = (index + 1) + ' / ' + steps.length
    animation?.cancel()
    if (!reduced.matches && body.animate) {
      animation = body.animate([{ opacity: 0.5 }, { opacity: 1 }], { duration: 180 })
    }
  }
  document.querySelector('[data-next]').addEventListener('click', () => {
    index = (index + 1) % steps.length
    renderStep()
  })
  renderStep()

  const tabs = Array.from(document.querySelectorAll('.demo__tab'))
  const panels = document.querySelectorAll('.demo__panel')
  function selectTab(tab) {
    for (const item of tabs) {
      const active = item === tab
      item.tabIndex = active ? 0 : -1
      item.classList.toggle('is-active', active)
      item.setAttribute('aria-selected', String(active))
    }
    for (const panel of panels) {
      const active = panel.id === tab.getAttribute('aria-controls')
      panel.classList.toggle('is-active', active)
      panel.hidden = !active
    }
  }

  for (const [i, tab] of tabs.entries()) {
    const panel = document.getElementById(tab.getAttribute('aria-controls'))
    tab.id = 'select-' + tab.dataset.tab
    panel.setAttribute('aria-labelledby', tab.id)
    tab.addEventListener('click', () => selectTab(tab))
    tab.addEventListener('keydown', (event) => {
      const next = {
        ArrowRight: (i + 1) % tabs.length,
        ArrowLeft: (i + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key]
      if (next === undefined) return
      event.preventDefault()
      selectTab(tabs[next])
      tabs[next].focus()
    })
  }
  selectTab(tabs[0])
})()
