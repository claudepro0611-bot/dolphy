// Russian / English bridge for the key-less voice parser (lib/voice-local.ts).
//
// The parser's grammar is Uzbek (case suffixes "-dan / -ga", "ta", "kirim",
// "sot") with some Russian words. After normalizeText (Cyrillic already
// transliterated to Latin) this pass rewrites English and Russian function
// words into the tokens the parser knows:
//   "receive 20 cola from Jobr at 8000"  -> "kirim 20 cola ot jobr po 8000"
//   "sell ten ayran to Frutty"           -> "sot on ayran dlya frutty"
//   "s osnovnogo sklada na sklad syrya"  -> "iz osnovnogo dlya syrya"
// Product / customer names are never translated; they are matched against the
// catalog phonetically (Cyrillic and Latin spellings share one key).

/** English words that only make sense in an English sentence ("on" is Uzbek 10). */
const EN_MARKERS = /\b(the|from|to|sell|sold|sale|sales|receive|received|receipt|add|added|pieces|piece|pcs|please|paid|pay|payment|for|and|at|each|how|many|much|left|stock|move|write|off|of|kilos|grams|liters|litres|boxes|bought|purchase|purchased|owe|owes|today|remaining|expired|spoiled|damaged|broken|incoming)\b/

/** Two-word phrases first (order matters). */
const EN_PHRASES: [RegExp, string][] = [
  [/\bwrite(s|n)?\s+off\b|\bwritten\s+off\b|\bwriteoff\b/g, 'hisobdan'],
  [/\bhow\s+(many|much)\b/g, 'skolko'],
  [/\bwe\s+paid\b/g, 'zaplatili'],
  // "how much does Frutty owe" = customer debt, "how much do we owe Jobr" = supplier debt.
  [/\b(does|did)\b(.*?)\bowe\b/g, '$2 dolzhen'],
  [/\b(do\s+)?we\s+owe\b/g, 'dolzhny'],
  [/\bbank\s+transfer\b|\bwire\s+transfer\b/g, 'bank'],
  [/\bin\s+stock\b/g, 'ostatok'],
  [/\bon\s+credit\b|\bon\s+debt\b/g, 'nasiyaga'],
  [/\bstock\s+in\b/g, 'kirim'],
  [/\b(a|an|one)\s+(hundred|thousand|million)\b/g, 'bir $2'],
]

const EN_WORDS: Record<string, string> = {
  // intents
  receive: 'kirim', received: 'kirim', receiving: 'kirim', receipt: 'kirim', incoming: 'kirim',
  purchase: 'kirim', purchased: 'kirim', bought: 'kirim', buy: 'kirim', add: 'kirim', added: 'kirim', restock: 'kirim',
  sell: 'sot', sold: 'sotildi', selling: 'sot', sale: 'sotuv', sales: 'sotuv', ship: 'sot', shipped: 'sot',
  transfer: 'otkaz', move: 'otkaz', moved: 'otkaz',
  spoiled: 'isporch', spoilt: 'isporch', rotten: 'isporch', expired: 'prosroch', damaged: 'brak', broken: 'brak',
  left: 'ostatok', remaining: 'ostatok', remain: 'ostatok', stock: 'ostatok',
  owe: 'dolzhny', owes: 'dolzhen', debt: 'dolg', debts: 'dolg', today: 'segodnya',
  paid: 'oplata', pay: 'oplata', pays: 'oplata', payment: 'oplata', payments: 'oplata',
  // numbers
  one: 'bir', two: 'ikki', three: 'uch', four: 'tort', five: 'besh', six: 'olti', seven: 'yetti', eight: 'sakkiz',
  nine: 'toqqiz', ten: 'on', eleven: 'on bir', twelve: 'on ikki', thirteen: 'on uch', fourteen: 'on tort',
  fifteen: 'on besh', sixteen: 'on olti', seventeen: 'on yetti', eighteen: 'on sakkiz', nineteen: 'on toqqiz',
  twenty: 'yigirma', thirty: 'ottiz', forty: 'qirq', fifty: 'ellik', sixty: 'oltmish', seventy: 'yetmish',
  eighty: 'sakson', ninety: 'toqson', hundred: 'yuz', hundreds: 'yuz', thousand: 'ming', thousands: 'ming',
  k: 'ming', million: 'million', millions: 'million', half: 'yarim',
  // units
  piece: 'dona', pieces: 'dona', pcs: 'dona', pc: 'dona', unit: 'dona', units: 'dona', item: 'dona', items: 'dona',
  kilos: 'kg', kilograms: 'kg', kilogram: 'kg', kgs: 'kg',
  grams: 'gramm', gram: 'gramm', liters: 'litr', liter: 'litr', litres: 'litr', litre: 'litr',
  milliliters: 'ml', milliliter: 'ml', millilitres: 'ml', millilitre: 'ml',
  pack: 'pachka', packs: 'pachka', packet: 'pachka', packets: 'pachka', box: 'pachka', boxes: 'pachka',
  case: 'pachka', cases: 'pachka', carton: 'pachka', cartons: 'pachka', bottle: 'pachka', bottles: 'pachka', bag: 'pachka', bags: 'pachka',
  // price / currency
  at: 'po', each: '', per: 'po', price: 'po', priced: 'po', soum: 'som', soums: 'som', sums: 'som',
  // prepositions / roles
  from: 'ot', to: 'dlya', into: 'dlya',
  by: '', via: '', through: '', with: '', in: '',
  // filler
  the: '', a: '', an: '', of: '', please: '', make: '', create: '', do: '', does: '', did: '', new: '', me: '', us: '',
  i: '', we: '', our: '', my: '', some: '', is: '', are: '', was: '', were: '', have: '', has: '', got: '',
  customer: '', client: '', supplier: '', vendor: '', and: 'va', plus: 'va', then: 'va', also: '',
  on: '',
}

/** Russian warehouse words: "so sklada", "na sklad", "skladu". */
const RU_SKLAD = /^(sklad\w*|ombor\w*|warehouse\w*|storage)$/
/** Russian source / target prepositions in front of a warehouse word. */
const RU_FROM = new Set(['s', 'so', 'iz'])
const RU_TO = new Set(['na', 'v', 'vo'])

/**
 * Rewrites English / Russian function words to the parser's vocabulary.
 * Input and output are normalized (lowercase Latin) strings.
 */
export function bridgeLang(norm: string): string {
  let s = ` ${norm} `
  const english = EN_MARKERS.test(s)
  if (english) {
    for (const [re, to] of EN_PHRASES) s = s.replace(re, to)
    // "for 8000" = price; "for Frutty" = customer.
    s = s.replace(/\bfor\s+(?=\d)/g, 'po ').replace(/\bfor\b/g, 'dlya')
  }
  const raw = s.trim().split(' ').filter(Boolean)
  let toks: string[] = []
  for (const t of raw) {
    if (english && t in EN_WORDS) {
      const m = EN_WORDS[t]
      if (m) toks.push(...m.split(' '))
      continue
    }
    toks.push(t)
  }

  // Russian warehouse phrases: "s osnovnogo sklada na sklad syrya" -> "iz osnovnogo dlya syrya".
  // English: "from main warehouse to cold storage" (already "ot main warehouse dlya cold storage").
  if (toks.some(t => RU_SKLAD.test(t))) {
    const out: string[] = []
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]
      const near = (k: number) => RU_SKLAD.test(toks[i + k] ?? '')
      if ((RU_FROM.has(t) || t === 'ot') && (near(1) || near(2))) { out.push('iz'); continue }
      if ((RU_TO.has(t) || t === 'dlya') && (near(1) || near(2))) { out.push('dlya'); continue }
      if (RU_SKLAD.test(t)) {
        // Drop the warehouse word inside a prepositional phrase; keep "<name> omboridan" forms.
        const prev = out[out.length - 1]
        const prev2 = out[out.length - 2]
        if (/^sklad\w*$|^warehouse\w*$|^storage$/.test(t) && (prev === 'iz' || prev === 'dlya' || prev2 === 'iz' || prev2 === 'dlya')) continue
      }
      out.push(t)
    }
    toks = out
  }
  return toks.join(' ').replace(/\s+/g, ' ').trim()
}
