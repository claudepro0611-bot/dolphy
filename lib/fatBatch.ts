// Fat-% batches (Sozlamalar -> Do'kon turi -> "Jir % bo'yicha partiya"):
// a batch is the product variant whose size is the fat percent, e.g. '45%'.
// The same product + fat % always maps to the same variant, so kirims of one
// fat % top up one batch.

/** 45 -> '45%', 45.5 -> '45.5%' (at most 2 decimals). */
export function fatBatchSize(fat: number): string {
  return `${Math.round(fat * 100) / 100}%`
}

const FAT_RE = /^(\d+(?:[.,]\d+)?)\s*%$/

/** '45%' -> 45; anything else -> null. */
export function parseFatBatch(size: string | null | undefined): number | null {
  const m = FAT_RE.exec((size ?? '').trim())
  return m ? Number(m[1].replace(',', '.')) : null
}
