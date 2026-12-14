'use client'

import { useEffect, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/LanguageContext'
import { useSession } from '@/lib/session/SessionContext'
import { saveSettings, useSettings } from '@/lib/useSettings'
import { BarcodeLabel } from '@/components/barcode/BarcodeLabel'
import {
  DEFAULT_LABEL_SETTINGS, LABEL_PRESETS, resolveLabelSettings,
  type LabelCurrency, type LabelSettings,
} from '@/lib/label-settings'

const DICT = {
  uz: {
    title: 'Shtrix-kod yorlig\'i', desc: 'Yorliq o\'lchami, yozuvlar kattaligi va nimalar chiqishini o\'zingizga moslang. O\'ngda chop etiladigan ko\'rinish.',
    size: 'Yorliq o\'lchami (mm)', width: 'Eni', height: 'Bo\'yi', padding: 'Ichki chekka',
    show: 'Yorliqda chiqsin', store: 'Do\'kon nomi', name: 'Mahsulot nomi', variant: 'Rang / o\'lcham', price: 'Narx', digits: 'Shtrix-kod raqamlari',
    fonts: 'Yozuv kattaligi (pt)', barcodeH: 'Shtrix balandligi (mm)', upper: 'Nomni katta harflarda',
    align: 'Joylashuv', left: 'Chapga', center: 'O\'rtaga', currency: 'Narx yonida', none: 'Yo\'q',
    calib: 'Printer sozlash (mm)', calibHint: 'Yozuv yorliqdan siljib chiqsa, shu yerda suring', offX: 'Gorizontal', offY: 'Vertikal',
    preview: 'Ko\'rinish', save: 'Saqlash', reset: 'Standart', saved: 'Saqlandi', ownerOnly: 'Faqat firma egasi saqlay oladi', error: 'Xatolik',
    sampleName: 'LORO PIANO', sampleVariant: 'KHAGI / 3XL',
  },
  ru: {
    title: 'Этикетка со штрихкодом', desc: 'Настройте размер этикетки, шрифты и состав. Справа — вид при печати.',
    size: 'Размер этикетки (мм)', width: 'Ширина', height: 'Высота', padding: 'Внутренний отступ',
    show: 'Показывать', store: 'Название магазина', name: 'Название товара', variant: 'Цвет / размер', price: 'Цена', digits: 'Цифры штрихкода',
    fonts: 'Размер шрифта (pt)', barcodeH: 'Высота штрихкода (мм)', upper: 'Название заглавными',
    align: 'Выравнивание', left: 'Слева', center: 'По центру', currency: 'После цены', none: 'Нет',
    calib: 'Калибровка принтера (мм)', calibHint: 'Если печать смещена, сдвиньте здесь', offX: 'По горизонтали', offY: 'По вертикали',
    preview: 'Предпросмотр', save: 'Сохранить', reset: 'По умолчанию', saved: 'Сохранено', ownerOnly: 'Сохранять может только владелец', error: 'Ошибка',
    sampleName: 'LORO PIANO', sampleVariant: 'KHAGI / 3XL',
  },
  en: {
    title: 'Barcode label', desc: 'Set the label size, font sizes and what is printed. The preview on the right is what prints.',
    size: 'Label size (mm)', width: 'Width', height: 'Height', padding: 'Inner margin',
    show: 'Show on label', store: 'Store name', name: 'Product name', variant: 'Color / size', price: 'Price', digits: 'Barcode digits',
    fonts: 'Font size (pt)', barcodeH: 'Barcode height (mm)', upper: 'Name in capitals',
    align: 'Alignment', left: 'Left', center: 'Center', currency: 'After price', none: 'None',
    calib: 'Printer calibration (mm)', calibHint: 'If the print is shifted, move it here', offX: 'Horizontal', offY: 'Vertical',
    preview: 'Preview', save: 'Save', reset: 'Default', saved: 'Saved', ownerOnly: 'Only the owner can save', error: 'Error',
    sampleName: 'LORO PIANO', sampleVariant: 'KHAGI / 3XL',
  },
}

const inputCls = 'h-9 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2.5 text-sm text-gray-900 dark:text-gray-100 tabular-nums outline-none focus:border-gray-400 dark:focus:border-gray-500 transition-colors'
const chip = (on: boolean) => cn('h-8 rounded-lg border px-2.5 text-[12.5px] font-medium transition-colors',
  on ? 'border-blue-600 bg-blue-600 text-white' : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:border-gray-300 dark:hover:border-gray-600')

function Num({ label, value, onChange, step = 1, min, max }: { label: string; value: number; onChange: (n: number) => void; step?: number; min: number; max: number }) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  return (
    <label className="block">
      <span className="mb-1 block text-[12px] text-gray-500 dark:text-gray-400">{label}</span>
      <input type="number" inputMode="decimal" step={step} min={min} max={max} value={text} className={inputCls}
        onChange={e => {
          setText(e.target.value)
          const n = Number(e.target.value.replace(',', '.'))
          if (e.target.value !== '' && Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)))
        }}
        onBlur={() => setText(String(value))} />
    </label>
  )
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="h-4 w-4 accent-blue-600" />
      {label}
    </label>
  )
}

export function LabelSettingsCard() {
  const { language } = useLanguage()
  const d = DICT[language as keyof typeof DICT] ?? DICT.uz
  const { settings } = useSettings()
  const { profile, company } = useSession()
  const isOwner = profile?.role === 'owner'
  const [cfg, setCfg] = useState<LabelSettings>(() => resolveLabelSettings(settings.label))
  const [saving, setSaving] = useState(false)
  const savedJson = JSON.stringify(resolveLabelSettings(settings.label))
  useEffect(() => { setCfg(JSON.parse(savedJson)) }, [savedJson])
  const dirty = JSON.stringify(cfg) !== savedJson

  const set = <K extends keyof LabelSettings>(k: K, v: LabelSettings[K]) => setCfg(c => ({ ...c, [k]: v }))

  async function save() {
    setSaving(true)
    const { error } = await saveSettings({ label: cfg })
    setSaving(false)
    if (error) toast.error(error === 'forbidden' ? d.ownerOnly : `${d.error}: ${error}`)
    else toast.success(d.saved)
  }

  const section = 'space-y-2'
  const h = 'text-[12.5px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500'

  return (
    <div className="rounded-xl bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 shadow-sm p-6 space-y-5">
      <div>
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{d.title}</h3>
        <p className="text-[12.5px] text-gray-400 dark:text-gray-500 mt-0.5">{d.desc}</p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_auto]">
        <div className="space-y-5 min-w-0">
          <div className={section}>
            <p className={h}>{d.size}</p>
            <div className="flex flex-wrap gap-1.5">
              {LABEL_PRESETS.map(p => (
                <button key={`${p.w}x${p.h}`} type="button" className={chip(cfg.width === p.w && cfg.height === p.h)}
                  onClick={() => setCfg(c => ({ ...c, width: p.w, height: p.h }))}>
                  {p.w}×{p.h}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-3 gap-2">
              <Num label={d.width} value={cfg.width} min={15} max={120} onChange={v => set('width', v)} />
              <Num label={d.height} value={cfg.height} min={10} max={100} onChange={v => set('height', v)} />
              <Num label={d.padding} value={cfg.padding} step={0.5} min={0} max={8} onChange={v => set('padding', v)} />
            </div>
          </div>

          <div className={section}>
            <p className={h}>{d.show}</p>
            <div className="grid grid-cols-2 gap-2">
              <Check label={d.store} checked={cfg.showStore} onChange={v => set('showStore', v)} />
              <Check label={d.name} checked={cfg.showName} onChange={v => set('showName', v)} />
              <Check label={d.variant} checked={cfg.showVariant} onChange={v => set('showVariant', v)} />
              <Check label={d.price} checked={cfg.showPrice} onChange={v => set('showPrice', v)} />
              <Check label={d.digits} checked={cfg.showDigits} onChange={v => set('showDigits', v)} />
              <Check label={d.upper} checked={cfg.nameUpper} onChange={v => set('nameUpper', v)} />
            </div>
          </div>

          <div className={section}>
            <p className={h}>{d.fonts}</p>
            <div className="grid grid-cols-3 gap-2">
              {cfg.showStore && <Num label={d.store} value={cfg.storeSize} step={0.5} min={4} max={20} onChange={v => set('storeSize', v)} />}
              <Num label={d.name} value={cfg.nameSize} step={0.5} min={4} max={20} onChange={v => set('nameSize', v)} />
              <Num label={d.variant} value={cfg.variantSize} step={0.5} min={4} max={20} onChange={v => set('variantSize', v)} />
              <Num label={d.price} value={cfg.priceSize} step={0.5} min={4} max={24} onChange={v => set('priceSize', v)} />
              <Num label={d.digits} value={cfg.digitsSize} step={0.5} min={4} max={16} onChange={v => set('digitsSize', v)} />
              <Num label={d.barcodeH} value={cfg.barcodeHeight} step={0.5} min={4} max={80} onChange={v => set('barcodeHeight', v)} />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className={section}>
              <p className={h}>{d.align}</p>
              <div className="flex gap-1.5">
                <button type="button" className={chip(cfg.align === 'left')} onClick={() => set('align', 'left')}>{d.left}</button>
                <button type="button" className={chip(cfg.align === 'center')} onClick={() => set('align', 'center')}>{d.center}</button>
              </div>
            </div>
            <div className={section}>
              <p className={h}>{d.currency}</p>
              <div className="flex gap-1.5">
                {(['UZS', "so'm", 'none'] as LabelCurrency[]).map(c => (
                  <button key={c} type="button" className={chip(cfg.currency === c)} onClick={() => set('currency', c)}>{c === 'none' ? d.none : c}</button>
                ))}
              </div>
            </div>
          </div>

          <div className={section}>
            <p className={h}>{d.calib}</p>
            <p className="text-[12px] text-gray-400 dark:text-gray-500">{d.calibHint}</p>
            <div className="grid grid-cols-2 gap-2 sm:max-w-xs">
              <Num label={d.offX} value={cfg.offsetX} step={0.5} min={-10} max={10} onChange={v => set('offsetX', v)} />
              <Num label={d.offY} value={cfg.offsetY} step={0.5} min={-10} max={10} onChange={v => set('offsetY', v)} />
            </div>
          </div>
        </div>

        <div className="lg:w-[260px]">
          <p className={cn(h, 'mb-2')}>{d.preview}</p>
          <div className="flex min-h-[160px] items-center justify-center overflow-hidden rounded-xl bg-gray-50 dark:bg-gray-950 p-4">
            {/* zoom keeps small labels readable on screen; the print uses real mm */}
            <div style={{ zoom: Math.min(1.6, 220 / (cfg.width * 3.78)) }}>
              <BarcodeLabel productName={d.sampleName} variant={d.sampleVariant} price={650000} barcode="2009868027974"
                settings={cfg} storeName={company?.name ?? ''} />
            </div>
          </div>
          <p className="mt-2 text-center text-[12px] text-gray-400 dark:text-gray-500 tabular-nums">{cfg.width} × {cfg.height} mm</p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-gray-100 dark:border-gray-800 pt-4">
        <button type="button" onClick={() => setCfg(DEFAULT_LABEL_SETTINGS)}
          className="flex h-9 items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
          <RotateCcw className="h-3.5 w-3.5" />{d.reset}
        </button>
        <div className="flex items-center gap-3">
          {!isOwner && <span className="text-[12px] text-gray-400 dark:text-gray-500">{d.ownerOnly}</span>}
          <button type="button" onClick={save} disabled={!dirty || saving || !isOwner}
            className="flex h-9 items-center rounded-lg bg-blue-600 px-4 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50">
            {d.save}
          </button>
        </div>
      </div>
    </div>
  )
}
