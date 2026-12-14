'use client'

import { useEffect, useRef } from 'react'
import Barcode from 'react-barcode'
import { DEFAULT_LABEL_SETTINGS, formatLabelPrice, type LabelSettings } from '@/lib/label-settings'

interface BarcodeLabelProps {
  productName: string
  variant: string
  price: number
  barcode: string
  emptyText?: string
  /** Layout from Sozlamalar › Yorliq; defaults to the classic 50×30mm label. */
  settings?: LabelSettings
  storeName?: string
}

// Physical thermal label. Always white/black regardless of theme — it
// previews the printed paper, not app chrome.
export function BarcodeLabel({ productName, variant, price, barcode, emptyText, settings = DEFAULT_LABEL_SETTINGS, storeName }: BarcodeLabelProps) {
  const s = settings
  const barsRef = useRef<HTMLDivElement>(null)

  // Stretch the bars to the full label width. CODE128 scans fine when scaled
  // horizontally; the digits are rendered as HTML below, so nothing distorts.
  useEffect(() => {
    barsRef.current?.querySelector('svg')?.setAttribute('preserveAspectRatio', 'none')
  }, [barcode, s.barcodeHeight, s.width])

  const center = s.align === 'center'
  const name = s.nameUpper ? productName.toUpperCase() : productName
  const priceText = formatLabelPrice(price, s.currency)

  return (
    <div
      className="barcode-label relative flex shrink-0 flex-col overflow-hidden rounded-md bg-white text-black shadow-sm ring-1 ring-gray-200 dark:ring-gray-700"
      style={{ width: `${s.width}mm`, height: `${s.height}mm`, padding: `${s.padding}mm` }}
    >
      <div
        className="flex min-h-0 flex-1 flex-col"
        style={{ transform: s.offsetX || s.offsetY ? `translate(${s.offsetX}mm, ${s.offsetY}mm)` : undefined, textAlign: center ? 'center' : 'left' }}
      >
        {s.showStore && storeName && (
          <p className="truncate font-semibold leading-[1.15]" style={{ fontSize: `${s.storeSize}pt` }}>{storeName}</p>
        )}
        {s.showName && (
          <p className="truncate font-bold leading-[1.2]" style={{ fontSize: `${s.nameSize}pt` }}>{name}</p>
        )}
        {center ? (
          <>
            {s.showVariant && variant && <p className="truncate leading-[1.2]" style={{ fontSize: `${s.variantSize}pt` }}>{variant}</p>}
            {s.showPrice && <p className="truncate font-bold leading-[1.2]" style={{ fontSize: `${s.priceSize}pt` }}>{priceText}</p>}
          </>
        ) : (s.showVariant || s.showPrice) && (
          <div className="flex items-baseline justify-between gap-2 leading-[1.2]">
            <span className="truncate" style={{ fontSize: `${s.variantSize}pt` }}>{s.showVariant ? variant : ''}</span>
            {s.showPrice && <span className="shrink-0 font-bold" style={{ fontSize: `${s.priceSize}pt` }}>{priceText}</span>}
          </div>
        )}
        {barcode ? (
          <>
            <div ref={barsRef} className="mt-[1mm] w-full shrink [&_svg]:block [&_svg]:h-full [&_svg]:w-full" style={{ height: `${s.barcodeHeight}mm`, minHeight: '4mm' }}>
              <Barcode value={barcode} format="CODE128" renderer="svg" width={2} height={80} margin={0} displayValue={false} />
            </div>
            {s.showDigits && (
              <p className="mt-[0.5mm] text-center font-mono leading-none tracking-wider" style={{ fontSize: `${s.digitsSize}pt` }}>{barcode}</p>
            )}
          </>
        ) : (
          <p className="m-auto text-[7pt] italic text-gray-500">{emptyText}</p>
        )}
      </div>
    </div>
  )
}
