'use client'

// Shared Apache ECharts donut renderer used by the reports module's
// DonutChart (moliya/inventar) and the dashboard's "Top mahsulotlar" chart.
// Callers keep their own value/percent/profit legend rows below the chart
// (plain Tailwind markup, not chart-library-specific) — this component owns
// the pie/donut canvas itself: rounded slice corners, visible gaps between
// slices, donut shape, a top category legend, and an optional center total
// label rendered in-canvas (so it always aligns with the donut hole, even
// though the series center is offset down to make room for the legend).

import { useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import type { EChartsOption } from 'echarts'

// echarts-for-react touches `window` at import time, so it must be loaded
// client-only (this file is already 'use client', but Next still does an
// initial SSR pass of client components for hydration).
const ReactECharts = dynamic(() => import('echarts-for-react'), { ssr: false })

export interface EChartsDonutSlice {
  key: string
  name: string
  value: number
  color: string
}

interface EChartsDonutProps {
  data: EChartsDonutSlice[]
  isDark: boolean
  height?: number
  /** Inner/outer radius as ECharts percentage strings. */
  radius?: [string, string]
  /** Formats the raw value for the tooltip (currency, unit count, etc). */
  formatValue?: (n: number) => string
  /** Label for the primary value row in the tooltip (e.g. "Daromad"). */
  valueLabel?: string
  /** Optional extra tooltip line appended below the value row (e.g. profit). */
  tooltipExtra?: (index: number) => { label: string; value: string; negative?: boolean } | null
  onHoverChange?: (index: number | null) => void
  centerLabel?: string
  centerValue?: string
  /** Shorter center value (e.g. "7,0 mlrd") used when centerValue does not fit the hole. */
  centerValueShort?: string
  /** Shows ECharts' own top category legend (one scrollable row). Defaults
   * to false: every caller renders its own legend list below the chart, and
   * the in-canvas legend wrapped into several rows on phones and overlapped
   * the donut and the names. */
  showLegend?: boolean
}

function luminance(r: number, g: number, b: number) {
  const f = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

/**
 * Slice colour for the current theme. On the dark card a very dark slice (the
 * navy brand colour) disappears, so it is lightened until it reads clearly;
 * lighter colours and the light theme are returned unchanged (idempotent).
 */
export function donutSliceColor(color: string, isDark: boolean): string {
  if (!isDark) return color
  const m = /^#([0-9a-f]{6})$/i.exec(color)
  if (!m) return color
  let r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16)
  for (let i = 0; i < 12 && luminance(r, g, b) < 0.2; i++) {
    r = Math.round(r + (255 - r) * 0.15); g = Math.round(g + (255 - g) * 0.15); b = Math.round(b + (255 - b) * 0.15)
  }
  const h = (v: number) => v.toString(16).padStart(2, '0')
  return `#${h(r)}${h(g)}${h(b)}`
}

export function EChartsDonut({
  data, isDark, height = 240, radius = ['55%', '78%'], formatValue, valueLabel, tooltipExtra, onHoverChange,
  centerLabel, centerValue, centerValueShort, showLegend = false,
}: EChartsDonutProps) {
  // Real width of the chart: the center total is sized to fit the hole
  // (inner diameter = innerRadius% of min(width, height)), so a long sum like
  // "7 002 017 567 so'm" no longer runs over the ring.
  const boxRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const ro = new ResizeObserver(entries => setWidth(entries[0]?.contentRect.width ?? 0))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  // Dark theme uses the app's neutral surfaces (same as the other chart tooltips).
  const cardBg = isDark ? '#1B1B1F' : '#FFFFFF'
  const tooltipBg = isDark ? '#27272A' : '#FFFFFF'
  const tooltipBorder = isDark ? '#3F3F46' : '#DDE6EF'
  const tooltipText = isDark ? '#FAFAFA' : '#1B365D'
  const legendText = isDark ? '#D4D4D8' : '#47607F'
  const mutedText = isDark ? '#A1A1AA' : '#93A7BF'

  const total = data.reduce((s, d) => s + d.value, 0)

  // Vertical anchor (as a % of the container) shared by the pie series and
  // the center-label graphic so the two always line up. Shifted down only
  // when the top legend is shown, to leave room for it.
  const centerY = showLegend ? '58%' : '50%'
  const plotH = showLegend ? height * 0.84 : height
  const innerPct = parseFloat(radius[0]) / 100
  const holePx = Math.max(0, Math.min(width || height, plotH) * innerPct - 8)
  // ~0.6em per character for digits/latin at semibold.
  const fits = (txt: string, size: number) => txt.length * size * 0.6 <= holePx
  let centerText = centerValue ?? ''
  let valueSize = 16
  while (valueSize > 11 && !fits(centerText, valueSize)) valueSize--
  if (!fits(centerText, valueSize) && centerValueShort) {
    centerText = centerValueShort
    valueSize = 16
    while (valueSize > 11 && !fits(centerText, valueSize)) valueSize--
  }
  const labelSize = Math.max(10, Math.min(12, valueSize - 3))

  const option: EChartsOption = {
    backgroundColor: 'transparent',
    legend: showLegend
      ? {
          type: 'scroll',
          top: 0,
          left: 'center',
          icon: 'circle',
          itemWidth: 8,
          itemHeight: 8,
          textStyle: { color: legendText, fontSize: 11 },
        }
      : undefined,
    tooltip: {
      trigger: 'item',
      backgroundColor: tooltipBg,
      borderColor: tooltipBorder,
      borderWidth: 1,
      extraCssText: 'border-radius:8px;padding:8px 12px;box-shadow:0 1px 2px rgba(0,0,0,0.05);',
      textStyle: { color: tooltipText, fontSize: 12 },
      formatter: (params) => {
        const p = Array.isArray(params) ? params[0] : params
        const idx = p.dataIndex ?? 0
        const raw = typeof p.value === 'number' ? p.value : Number(p.value)
        const valueStr = formatValue ? formatValue(raw) : String(raw)
        const pct = total > 0 ? ((raw / total) * 100).toFixed(0) : '0'
        const extra = tooltipExtra?.(idx)
        const extraRow = extra
          ? `<div style="display:flex;justify-content:space-between;gap:16px;color:${mutedText};margin-top:2px;">
               <span>${extra.label}</span>
               <span style="font-weight:500;color:${extra.negative ? '#dc2626' : tooltipText};">${extra.value}</span>
             </div>`
          : ''
        return `<div style="min-width:140px;">
            <div style="font-weight:600;margin-bottom:4px;">${p.marker}${p.name}</div>
            <div style="display:flex;justify-content:space-between;gap:16px;">
              <span style="color:${mutedText};">${valueLabel ?? ''}</span>
              <span style="font-weight:500;">${valueStr}</span>
            </div>
            ${extraRow}
            <div style="color:${mutedText};font-size:11px;margin-top:2px;">${pct}%</div>
          </div>`
      },
    },
    series: [
      {
        type: 'pie',
        radius,
        center: ['50%', centerY],
        avoidLabelOverlap: false,
        padAngle: 3,
        itemStyle: {
          borderRadius: 8,
          borderColor: cardBg,
          borderWidth: 2,
        },
        label: { show: false },
        labelLine: { show: false },
        emphasis: {
          scaleSize: 6,
        },
        data: data.map(d => ({ name: d.name, value: d.value, itemStyle: { color: donutSliceColor(d.color, isDark) } })),
      },
    ],
    graphic:
      centerLabel || centerValue
        ? {
            elements: [
              {
                type: 'text',
                left: 'center',
                top: centerY === '50%' ? 'middle' : `${parseFloat(centerY) - 6}%`,
                style: {
                  text: [centerLabel ? `{l|${centerLabel}}` : '', centerText ? `{v|${centerText}}` : ''].filter(Boolean).join(String.fromCharCode(10)),
                  align: 'center',
                  verticalAlign: 'middle',
                  rich: {
                    l: { fill: mutedText, fontSize: labelSize, lineHeight: labelSize + 6, align: 'center' },
                    v: { fill: tooltipText, fontSize: valueSize, fontWeight: 600, lineHeight: valueSize + 4, align: 'center' },
                  },
                },
              },
            ],
          }
        : undefined,
  }

  return (
    <div ref={boxRef} style={{ width: '100%' }}>
    <ReactECharts
      option={option}
      notMerge
      lazyUpdate
      style={{ height, width: '100%' }}
      onEvents={
        onHoverChange
          ? {
              mouseover: (params: { dataIndex?: number }) => onHoverChange(params.dataIndex ?? null),
              mouseout: () => onHoverChange(null),
              globalout: () => onHoverChange(null),
            }
          : undefined
      }
    />
    </div>
  )
}
