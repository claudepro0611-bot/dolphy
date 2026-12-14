'use client'

// Manual crop for product photos: the whole picture is shown, the user draws
// the crop box (move it, resize from the corners / edges), picks a shape
// (free / 4:3 / 1:1) and may rotate by 90°. The result is exactly the boxed
// part (longest side <= 1600 px, JPEG). No dependency: canvas + pointer events.

import { useEffect, useMemo, useRef, useState } from 'react'
import { RotateCw } from 'lucide-react'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

const MAX_OUT = 1600
const MIN_BOX = 24
type Shape = 'free' | '4:3' | '1:1'
const RATIO: Record<Shape, number | null> = { free: null, '4:3': 4 / 3, '1:1': 1 }
type Handle = 'move' | 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se'
interface Box { x: number; y: number; w: number; h: number }

export function ImageCropDialog({ src, fileName, onCancel, onDone }: {
  /** Object URL or public URL of the picture to crop (null = closed). */
  src: string | null
  fileName?: string
  onCancel: () => void
  onDone: (file: File) => void
}) {
  const { t } = useLanguage()
  const areaRef = useRef<HTMLDivElement>(null)
  const [img, setImg] = useState<HTMLImageElement | null>(null)
  const [rot, setRot] = useState(0)
  const [shape, setShape] = useState<Shape>('free')
  const [area, setArea] = useState({ w: 520, h: 390 })
  const [box, setBox] = useState<Box>({ x: 0, y: 0, w: 0, h: 0 })
  const drag = useRef<{ handle: Handle; sx: number; sy: number; start: Box } | null>(null)

  useEffect(() => {
    if (!src) { setImg(null); return }
    const el = new Image()
    el.crossOrigin = 'anonymous'
    el.onload = () => { setImg(el); setRot(0); setShape('free') }
    el.onerror = () => toast.error(t('imageCrop.failed'))
    el.src = src
  }, [src, t])

  // The picture rotated by `rot`, drawn once on a canvas (the crop source).
  const source = useMemo(() => {
    if (!img) return null
    const turned = rot % 180 !== 0
    const c = document.createElement('canvas')
    c.width = turned ? img.naturalHeight : img.naturalWidth
    c.height = turned ? img.naturalWidth : img.naturalHeight
    const ctx = c.getContext('2d')
    if (!ctx) return null
    ctx.translate(c.width / 2, c.height / 2)
    ctx.rotate((rot * Math.PI) / 180)
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
    let url = ''
    try { url = c.toDataURL('image/jpeg', 0.92) } catch { url = '' }
    return { canvas: c, url }
  }, [img, rot])

  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    const update = () => setArea({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [source])

  // Displayed picture size (contained in the area) and its offset.
  const disp = useMemo(() => {
    if (!source) return { w: 0, h: 0, x: 0, y: 0, k: 1 }
    const k = Math.min(area.w / source.canvas.width, area.h / source.canvas.height)
    const w = source.canvas.width * k
    const h = source.canvas.height * k
    return { w, h, x: (area.w - w) / 2, y: (area.h - h) / 2, k }
  }, [source, area])

  // New picture / rotation / shape: box = the largest fitting box, 4% inset.
  useEffect(() => {
    if (!disp.w) return
    const r = RATIO[shape]
    let w = disp.w * 0.92
    let h = disp.h * 0.92
    if (r) { if (w / h > r) w = h * r; else h = w / r }
    setBox({ x: (disp.w - w) / 2, y: (disp.h - h) / 2, w, h })
  }, [disp.w, disp.h, shape])

  function onDown(e: React.PointerEvent<HTMLElement>) {
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    const handle = (e.currentTarget.dataset.handle ?? 'move') as Handle
    drag.current = { handle, sx: e.clientX, sy: e.clientY, start: box }
  }

  function onMove(e: React.PointerEvent) {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    const s = d.start
    const W = disp.w
    const H = disp.h
    if (d.handle === 'move') {
      setBox({ ...s, x: Math.min(W - s.w, Math.max(0, s.x + dx)), y: Math.min(H - s.h, Math.max(0, s.y + dy)) })
      return
    }
    let { x, y, w, h } = s
    const hz = d.handle
    if (hz.includes('e')) w = Math.min(W - s.x, Math.max(MIN_BOX, s.w + dx))
    if (hz.includes('s')) h = Math.min(H - s.y, Math.max(MIN_BOX, s.h + dy))
    if (hz.includes('w')) { const nx = Math.min(s.x + s.w - MIN_BOX, Math.max(0, s.x + dx)); w = s.w + (s.x - nx); x = nx }
    if (hz.includes('n')) { const ny = Math.min(s.y + s.h - MIN_BOX, Math.max(0, s.y + dy)); h = s.h + (s.y - ny); y = ny }
    const r = RATIO[shape]
    if (r) {
      // Keep the shape: follow the dragged side, anchor the opposite corner.
      if (hz === 'n' || hz === 's') w = h * r
      else h = w / r
      if (x + w > W) { w = W - x; h = w / r }
      if (y + h > H) { h = H - y; w = h * r }
      if (hz.includes('w')) x = s.x + s.w - w
      if (hz.includes('n')) y = s.y + s.h - h
      x = Math.max(0, x); y = Math.max(0, y)
    }
    setBox({ x, y, w, h })
  }

  function done() {
    if (!source || !box.w) return
    const k = disp.k
    const sx = box.x / k
    const sy = box.y / k
    const sw = box.w / k
    const sh = box.h / k
    const f = Math.min(1, MAX_OUT / Math.max(sw, sh))
    const out = document.createElement('canvas')
    out.width = Math.max(1, Math.round(sw * f))
    out.height = Math.max(1, Math.round(sh * f))
    const ctx = out.getContext('2d')
    if (!ctx) return
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(source.canvas, sx, sy, sw, sh, 0, 0, out.width, out.height)
    try {
      out.toBlob(blob => {
        if (!blob) { toast.error(t('imageCrop.failed')); return }
        const name = (fileName ?? 'image').replace(/\.[^.]+$/, '') + '.jpg'
        onDone(new File([blob], name, { type: 'image/jpeg' }))
      }, 'image/jpeg', 0.88)
    } catch {
      // A remote picture without CORS taints the canvas: pick the file again.
      toast.error(t('imageCrop.failed'))
    }
  }

  const handles: { h: Handle; cls: string }[] = [
    { h: 'nw', cls: '-left-1.5 -top-1.5 cursor-nwse-resize' },
    { h: 'ne', cls: '-right-1.5 -top-1.5 cursor-nesw-resize' },
    { h: 'sw', cls: '-left-1.5 -bottom-1.5 cursor-nesw-resize' },
    { h: 'se', cls: '-right-1.5 -bottom-1.5 cursor-nwse-resize' },
    { h: 'n', cls: 'left-1/2 -top-1.5 -translate-x-1/2 cursor-ns-resize' },
    { h: 's', cls: 'left-1/2 -bottom-1.5 -translate-x-1/2 cursor-ns-resize' },
    { h: 'w', cls: '-left-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize' },
    { h: 'e', cls: '-right-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize' },
  ]

  return (
    <Dialog open={src !== null} onOpenChange={o => { if (!o) onCancel() }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader><DialogTitle>{t('imageCrop.title')}</DialogTitle></DialogHeader>
        <div ref={areaRef} className="relative h-[min(60vh,440px)] w-full select-none overflow-hidden rounded-xl bg-gray-100 dark:bg-gray-800"
          onPointerMove={onMove} onPointerUp={() => { drag.current = null }} onPointerCancel={() => { drag.current = null }}>
          {source?.url && (
            <div className="absolute" style={{ left: disp.x, top: disp.y, width: disp.w, height: disp.h }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={source.url} alt="" draggable={false} className="pointer-events-none h-full w-full" />
              {/* Crop box: the shadow darkens everything outside it. */}
              <div
                data-handle="move"
                onPointerDown={onDown}
                className="absolute cursor-move touch-none border-2 border-white shadow-[0_0_0_9999px_rgba(0,0,0,0.5)]"
                style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
              >
                <div className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3">
                  {Array.from({ length: 9 }).map((_, i) => <div key={i} className="border border-white/30" />)}
                </div>
                {handles.map(({ h, cls }) => (
                  <span key={h} data-handle={h} onPointerDown={onDown}
                    className={cn('absolute h-3 w-3 touch-none rounded-sm border border-gray-400 bg-white shadow', cls)} />
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-0.5">
            {(Object.keys(RATIO) as Shape[]).map(k => (
              <button key={k} type="button" onClick={() => setShape(k)}
                className={cn('rounded-md px-3 py-1 text-sm font-medium transition-colors', shape === k
                  ? 'bg-white dark:bg-gray-900 shadow-sm text-gray-900 dark:text-gray-100'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}>
                {k === 'free' ? t('imageCrop.free') : k}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => setRot(r => (r + 90) % 360)} title={t('imageCrop.rotate')}
            className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
            <RotateCw className="h-4 w-4" /> {t('imageCrop.rotate')}
          </button>
        </div>
        <p className="text-[12px] text-gray-400 dark:text-gray-500">{t('imageCrop.hint')}</p>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>{t('common.cancel')}</Button>
          <Button onClick={done} disabled={!source?.url} className="bg-slate-900 hover:bg-slate-800 text-white">{t('imageCrop.apply')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
