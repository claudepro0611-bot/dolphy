// Product colour spelling. Live data had 'Qora' / 'qora ' and similar case or
// space variants of one colour: input is trimmed, inner spaces collapsed and
// matched case-insensitively against the colours the firm already uses, whose
// spelling is reused. (Different words such as Beig / Beige are not merged.)

/** Trim + collapse inner whitespace. */
export function normalizeColor(raw: string | null | undefined): string {
  return String(raw ?? '').trim().replace(/\s+/g, ' ')
}

/** Comparison key: case- and space-insensitive. */
export function colorKey(raw: string | null | undefined): string {
  return normalizeColor(raw).toLocaleLowerCase('uz')
}

/** Existing spelling when the colour is already known, else the typed one (normalised). */
export function resolveColor(input: string, known: Iterable<string>): string {
  const key = colorKey(input)
  if (!key) return ''
  for (const k of known) if (k && colorKey(k) === key) return normalizeColor(k)
  return normalizeColor(input)
}

/** Distinct colours by key, first spelling kept, order kept. */
export function uniqueColors(colors: Iterable<string>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const c of colors) {
    const v = normalizeColor(c)
    const k = colorKey(v)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(v)
  }
  return out
}
