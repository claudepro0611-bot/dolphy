// Inside the Dolphy mobile app (<html class="dolphy-app">) a native <select>
// opens Android's own radio dialog, which looks nothing like the app. Open the
// same options in a bottom sheet instead; the select stays the source of truth.

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function titleOf(select: HTMLSelectElement): string {
  const own = select.labels?.[0] ?? select.parentElement?.querySelector('label') ?? select.parentElement?.previousElementSibling
  const text = own?.matches('label') ? (own.firstChild?.textContent ?? '') : ''
  return (select.getAttribute('aria-label') || text || select.title).trim()
}

function choose(select: HTMLSelectElement, value: string) {
  // The native setter, so React sees the change event.
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value)
  select.dispatchEvent(new Event('input', { bubbles: true }))
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function openSheet(select: HTMLSelectElement) {
  const sheet = document.createElement('dialog')
  sheet.className = 'app-sheet'
  const options = Array.from(select.options).filter(o => !o.hidden)
  const title = titleOf(select)
  sheet.innerHTML = `<div class="app-sheet-grab"></div>${title ? `<p class="app-sheet-title">${esc(title)}</p>` : ''}${
    options.length > 8 ? '<input class="app-sheet-search" type="search" placeholder="Qidirish…">' : ''}<div class="app-sheet-list">${
    options.map((o, i) => {
      const group = o.parentElement instanceof HTMLOptGroupElement ? o.parentElement.label : ''
      const head = group && options[i - 1]?.parentElement !== o.parentElement ? `<p class="app-sheet-group">${esc(group)}</p>` : ''
      return `${head}<button type="button" data-i="${i}"${o.disabled ? ' disabled' : ''}${o.selected ? ' aria-selected="true"' : ''}>${esc(o.text)}</button>`
    }).join('')}</div>`

  const close = () => { sheet.close(); sheet.remove() }
  sheet.addEventListener('click', e => {
    e.stopPropagation()
    const target = e.target as HTMLElement
    if (target === sheet) return close() // the dimmed area around the sheet
    const row = target.closest<HTMLButtonElement>('button[data-i]')
    if (!row) return
    close()
    choose(select, options[Number(row.dataset.i)].value)
  })
  sheet.addEventListener('cancel', e => { e.preventDefault(); close() })
  sheet.addEventListener('input', e => {
    e.stopPropagation()
    const q = (e.target as HTMLInputElement).value.trim().toLowerCase()
    sheet.querySelectorAll<HTMLButtonElement>('button[data-i]').forEach(b => { b.hidden = !b.textContent?.toLowerCase().includes(q) })
  })
  // Kept inside an open window so it does not count as a click outside it;
  // showModal() draws it above everything either way.
  ;(select.closest('[role="dialog"]') ?? document.body).appendChild(sheet)
  sheet.showModal()
  sheet.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
}

/** Starts listening; returns the cleanup. */
export function installAppSelect(): () => void {
  const selectOf = (target: EventTarget | null) => {
    const el = target instanceof Element ? target.closest('select') : null
    return el && !el.disabled && !el.multiple && el.size <= 1 ? el : null
  }
  let start: { x: number; y: number } | null = null
  const onTouchStart = (e: TouchEvent) => { start = { x: e.touches[0].clientX, y: e.touches[0].clientY } }
  // A tap, not a scroll that began on the select.
  const onTouchEnd = (e: TouchEvent) => {
    const select = selectOf(e.target)
    const t = e.changedTouches[0]
    if (!select || !start || Math.hypot(t.clientX - start.x, t.clientY - start.y) > 10) return
    e.preventDefault() // no native dialog
    openSheet(select)
  }
  const onMouseDown = (e: MouseEvent) => {
    const select = selectOf(e.target)
    if (!select) return
    e.preventDefault()
    openSheet(select)
  }
  document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true })
  document.addEventListener('touchend', onTouchEnd, { capture: true, passive: false })
  document.addEventListener('mousedown', onMouseDown, true)
  return () => {
    document.removeEventListener('touchstart', onTouchStart, true)
    document.removeEventListener('touchend', onTouchEnd, true)
    document.removeEventListener('mousedown', onMouseDown, true)
  }
}
