// Prints one element (a receipt) on its own, in a hidden iframe.
//
// window.print() of the page with the receipt "position: fixed" inside a
// dialog printed only what fit on the first page: fixed / transformed /
// overflow-hidden ancestors are laid out once, so a long receipt was cut.
// The iframe holds only the receipt in normal flow, so it paginates.

export function printElement(el: HTMLElement | null, opts: { widthMm?: number; title?: string } = {}) {
  if (!el || typeof document === 'undefined') return
  const iframe = document.createElement('iframe')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
  document.body.appendChild(iframe)
  const doc = iframe.contentDocument
  const win = iframe.contentWindow
  if (!doc || !win) { iframe.remove(); return }

  // Same CSS as the app (Tailwind utilities used inside the receipt).
  const styles = Array.from(document.querySelectorAll('style, link[rel="stylesheet"]'))
    .map(n => n.outerHTML).join('\n')
  const width = opts.widthMm ? `${opts.widthMm}mm` : 'auto'
  doc.open()
  doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${(opts.title ?? '').replace(/</g, '&lt;')}</title>${styles}
<style>
  @page { margin: 4mm; ${opts.widthMm ? `size: ${opts.widthMm + 8}mm auto;` : ''} }
  html, body { background: #fff !important; color: #111 !important; margin: 0; padding: 0; height: auto !important; overflow: visible !important; }
  body { width: ${width}; }
  .print-root, .print-root * { overflow: visible !important; max-height: none !important; position: static !important; transform: none !important; }
  .print-root tr, .print-root .avoid-break { break-inside: avoid; page-break-inside: avoid; }
  .print\\:hidden, [data-print-hide] { display: none !important; }
</style></head><body><div class="print-root">${el.outerHTML}</div></body></html>`)
  doc.close()

  let done = false
  const go = () => {
    if (done) return
    done = true
    try { win.focus(); win.print() } finally { setTimeout(() => iframe.remove(), 1000) }
  }
  // Wait for the copied stylesheets, but never hang on one that does not load.
  const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"]')) as HTMLLinkElement[]
  if (links.length === 0) { setTimeout(go, 50); return }
  let left = links.length
  const one = () => { left -= 1; if (left <= 0) setTimeout(go, 50) }
  links.forEach(l => { l.addEventListener('load', one); l.addEventListener('error', one) })
  setTimeout(go, 1500)
}
