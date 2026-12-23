'use client'

// Kafel vizualizatsiya: the customer's room photo + a tile photo -> AI draws
// the room with that tile (POST /api/tile-visualizer). Photos are downscaled in
// the browser (the request body limit is 4.5 MB) and nothing is stored.

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Download, ImagePlus, Loader2, Sparkles } from 'lucide-react'
import { useFeatures } from '@/lib/features'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

type Surface = 'floor' | 'walls' | 'both'
type Lang = 'uz' | 'ru' | 'en'

const T = {
  uz: {
    title: 'Kafel vizualizatsiya',
    sub: "Xona (sanuzel) rasmi va kafel rasmini yuklang, sun'iy intellekt kafelni xonaga qo'yib ko'rsatadi.",
    room: 'Xona rasmi', tile: 'Kafel rasmi', pick: 'Rasm tanlash', change: "O'zgartirish",
    surface: 'Qayerga yotqiziladi', floor: 'Pol', walls: 'Devor', both: 'Pol va devor',
    go: 'Generatsiya qilish', busy: 'Generatsiya qilinmoqda (30-60 soniya)...', result: 'Natija', download: 'Yuklab olish',
    needBoth: 'Avval ikkala rasmni tanlang',
    errors: { feature_disabled: "Bu bo'lim yoqilmagan", generation_failed: "Generatsiya bo'lmadi, qayta urinib ko'ring", invalid_input: "Rasm noto'g'ri yoki juda katta", unauthorized: 'Qayta kiring' } as Record<string, string>,
  },
  ru: {
    title: 'Визуализация плитки',
    sub: 'Загрузите фото комнаты (санузла) и фото плитки, ИИ покажет комнату с этой плиткой.',
    room: 'Фото комнаты', tile: 'Фото плитки', pick: 'Выбрать фото', change: 'Заменить',
    surface: 'Куда укладывать', floor: 'Пол', walls: 'Стены', both: 'Пол и стены',
    go: 'Сгенерировать', busy: 'Генерация (30-60 секунд)...', result: 'Результат', download: 'Скачать',
    needBoth: 'Сначала выберите оба фото',
    errors: { feature_disabled: 'Раздел не включён', generation_failed: 'Не удалось сгенерировать, попробуйте ещё раз', invalid_input: 'Фото неверное или слишком большое', unauthorized: 'Войдите заново' } as Record<string, string>,
  },
  en: {
    title: 'Tile visualizer',
    sub: 'Upload a room (bathroom) photo and a tile photo; AI shows the room with that tile.',
    room: 'Room photo', tile: 'Tile photo', pick: 'Choose photo', change: 'Change',
    surface: 'Where to lay it', floor: 'Floor', walls: 'Walls', both: 'Floor and walls',
    go: 'Generate', busy: 'Generating (30-60 seconds)...', result: 'Result', download: 'Download',
    needBoth: 'Choose both photos first',
    errors: { feature_disabled: 'This section is not enabled', generation_failed: 'Generation failed, try again', invalid_input: 'Invalid or too large image', unauthorized: 'Sign in again' } as Record<string, string>,
  },
}

/** Downscale to max 1536 px (JPEG) so the upload stays well under the body limit. */
async function shrink(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file)
  const k = Math.min(1, 1536 / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * k)
  canvas.height = Math.round(bmp.height * k)
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  bmp.close()
  return new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('encode'))), 'image/jpeg', 0.88))
}

function Picker({ label, pick, change, file, onFile }: { label: string; pick: string; change: string; file: File | null; onFile: (f: File) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!file) { setUrl(null); return }
    const u = URL.createObjectURL(file)
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [file])
  return (
    <div className="bg-white dark:bg-gray-900 rounded-xl shadow-sm border border-gray-100 dark:border-gray-800 p-4">
      <div className="text-sm font-medium text-gray-900 dark:text-gray-100 mb-3">{label}</div>
      <button type="button" onClick={() => ref.current?.click()}
        className="w-full aspect-[4/3] rounded-lg border border-dashed border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 flex items-center justify-center overflow-hidden hover:border-gray-400 dark:hover:border-gray-500 transition-colors">
        {url
          // eslint-disable-next-line @next/next/no-img-element
          ? <img src={url} alt={label} className="w-full h-full object-contain" />
          : <span className="flex flex-col items-center gap-2 text-sm text-gray-500 dark:text-gray-400"><ImagePlus className="w-6 h-6 text-gray-400" />{pick}</span>}
      </button>
      {url && <button type="button" onClick={() => ref.current?.click()} className="mt-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100">{change}</button>}
      <input ref={ref} type="file" accept="image/*" className="hidden"
        onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = '' }} />
    </div>
  )
}

export default function TileVisualizerPage() {
  const router = useRouter()
  const { features, loading } = useFeatures()
  const [lang, setLang] = useState<Lang>('uz')
  useEffect(() => {
    const l = localStorage.getItem('stylepro-language')
    if (l === 'ru' || l === 'en' || l === 'uz') setLang(l)
  }, [])
  const t = T[lang]

  const [room, setRoom] = useState<File | null>(null)
  const [tile, setTile] = useState<File | null>(null)
  const [surface, setSurface] = useState<Surface>('floor')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)

  useEffect(() => {
    if (!loading && !features.tile_visualizer) router.replace('/dashboard')
  }, [loading, features.tile_visualizer, router])

  async function generate() {
    if (!room || !tile) { toast.error(t.needBoth); return }
    setBusy(true)
    setResult(null)
    try {
      const form = new FormData()
      form.set('room', await shrink(room), 'room.jpg')
      form.set('tile', await shrink(tile), 'tile.jpg')
      form.set('surface', surface)
      const res = await fetch('/api/tile-visualizer', { method: 'POST', body: form })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.image) { toast.error(t.errors[json.error] ?? t.errors.generation_failed); return }
      setResult(json.image)
    } catch {
      toast.error(t.errors.generation_failed)
    } finally {
      setBusy(false)
    }
  }

  if (loading || !features.tile_visualizer) return null

  const surfaces: { key: Surface; label: string }[] = [
    { key: 'floor', label: t.floor }, { key: 'walls', label: t.walls }, { key: 'both', label: t.both },
  ]

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{t.title}</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{t.sub}</p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Picker label={t.room} pick={t.pick} change={t.change} file={room} onFile={setRoom} />
        <Picker label={t.tile} pick={t.pick} change={t.change} file={tile} onFile={setTile} />
      </div>

      <div className="bg-white dark:bg-gray-900 rounded-xl shadow-sm border border-gray-100 dark:border-gray-800 p-4 flex flex-wrap items-center gap-4">
        <div className="text-sm text-gray-500 dark:text-gray-400">{t.surface}</div>
        <div className="flex gap-1 rounded-lg bg-gray-50 dark:bg-gray-800 p-1">
          {surfaces.map(s => (
            <button key={s.key} type="button" onClick={() => setSurface(s.key)}
              className={cn('rounded-lg px-4 py-2 text-sm transition-colors',
                surface === s.key
                  ? 'bg-white dark:bg-gray-900 shadow-sm border border-gray-100 dark:border-gray-700 text-gray-900 dark:text-gray-100'
                  : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100')}>
              {s.label}
            </button>
          ))}
        </div>
        <button type="button" onClick={generate} disabled={busy || !room || !tile}
          className="ml-auto inline-flex items-center gap-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white rounded-lg px-4 py-2 text-sm font-medium">
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
          {busy ? t.busy : t.go}
        </button>
      </div>

      {result && (
        <div className="bg-white dark:bg-gray-900 rounded-xl shadow-sm border border-gray-100 dark:border-gray-800 p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="text-sm font-medium text-gray-900 dark:text-gray-100">{t.result}</div>
            <a href={result} download="kafel-vizualizatsiya.png"
              className="inline-flex items-center gap-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100">
              <Download className="w-4 h-4" />{t.download}
            </a>
          </div>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={result} alt={t.result} className="w-full max-h-[70vh] object-contain rounded-lg" />
        </div>
      )}
    </div>
  )
}
