// Light test of lib/voice-local.ts (no framework). Run: node scripts/voice-local-test.mjs
// Node >= 22.18 / 23.6 strips the TypeScript types of the imported module.

// lib/voice-local.ts imports './voice-synonyms' without an extension (bundler
// style); this hook resolves such relative specifiers to the .ts file.
import { registerHooks } from 'node:module'

registerHooks({
  resolve(spec, ctx, next) {
    try { return next(spec, ctx) } catch (e) {
      if (spec.startsWith('.') && !/\.[a-z]+$/i.test(spec)) return next(`${spec}.ts`, ctx)
      throw e
    }
  },
})

const { parseVoiceLocal, detectVariant, confidenceLevel, phonKey, normalizeText } = await import('../lib/voice-local.ts')
const { VOICE_SYNONYMS } = await import('../lib/voice-synonyms.ts')

const catalog = {
  items: [
    { id: 'i_cola', name: 'Coca-Cola 1.5L', sku: 'CC15', unit: 'pcs' },
    { id: 'i_fanta', name: 'Fanta 1L', unit: 'pcs' },
    { id: 'i_pepsi', name: 'Pepsi 1L', barcodes: ['4600000000017'], unit: 'pcs' },
    { id: 'i_kefir', name: 'Kefir 1%', unit: 'pcs' },
    { id: 'i_sut', name: 'Sut 3.2%', unit: 'l' },
    { id: 'i_qaymoq', name: 'Qaymoq', unit: 'kg' },
    { id: 'i_shakar', name: 'Shakar', unit: 'kg' },
    { id: 'i_futbolka', name: 'Futbolka Polo', unit: 'pcs' },
    { id: 'i_kross', name: 'Krossovka Nike Air', unit: 'pcs' },
  ],
  suppliers: [
    { id: 's_jobr', name: 'Jobr' },
    { id: 's_tsut', name: 'Toshkent Sut' },
    { id: 's_akmal', name: 'Akmal aka' },
  ],
  customers: [
    { id: 'c_ali', name: "Ali do'koni" },
    { id: 'c_vali', name: 'Vali' },
    { id: 'c_chorsu', name: 'Chorsu bozori' },
  ],
  warehouses: [
    { id: 'w_main', name: 'Asosiy ombor' },
    { id: 'w_raw', name: 'Xom ashyo ombori' },
    { id: 'w_cold', name: 'Sovutgich' },
  ],
}

const retail = { ...catalog, sizeWords: ['S', 'M', 'L', 'XL', '42', '43'], colorWords: ['Qora', 'Oq'] }
const shop = { ...retail, items: [...catalog.items, { id: 'i_imag', name: 'Imagination', unit: 'pcs' }] }

const dairy = {
  ...catalog,
  items: [
    { id: 'd_tvorog', name: 'Tvorog', unit: 'kg' },
    { id: 'd_qaymoq', name: 'Qaymoq', unit: 'kg' },
    { id: 'd_sariyog', name: "Sariyog'", unit: 'kg' },
    { id: 'd_mozz', name: 'Mozzarella 1kg', unit: 'pcs' },
    { id: 'd_sut', name: 'Sut 3.2%', unit: 'l' },
    { id: 'd_kefir', name: 'Kefir 2.5%', unit: 'pcs' },
    { id: 'd_pishloq', name: 'Pishloq Gollandskiy', unit: 'kg' },
    { id: 'd_ryaj', name: 'Ryajenka', unit: 'pcs' },
    { id: 'd_kraxmal', name: 'Kraxmal', unit: 'kg' },
    { id: 'd_tuz', name: 'Tuz', unit: 'kg' },
    { id: 'd_ayron', name: 'Ayron', unit: 'pcs' },
  ],
}
const dairy2 = { ...dairy, items: [...dairy.items.filter(i => i.id !== 'd_tvorog'), { id: 'd_tv5', name: 'Tvorog 5%', unit: 'kg' }, { id: 'd_tv9', name: 'Tvorog 9%', unit: 'kg' }] }
const perfume = {
  ...catalog,
  items: [
    { id: 'p_sauvage', name: 'Dior Sauvage 100 ml', unit: 'pcs' },
    { id: 'p_imag', name: 'Louis Vuitton Imagination', unit: 'pcs' },
    { id: 'p_chanel', name: 'Chanel No5 atir', unit: 'pcs' },
    { id: 'p_flakon', name: 'Flakon 50 ml', unit: 'pcs' },
  ],
}

// Detached suffixes / role words / weight spec vs count (real shop transcripts).
const suzmaShop = {
  ...retail,
  items: [...catalog.items, { id: 'z_300', name: 'Suzma 300g', unit: 'pcs' }, { id: 'z_500', name: 'Suzma 500g', unit: 'pcs' }],
  suppliers: [...catalog.suppliers, { id: 's_qobil', name: 'Qobil' }],
}
const suzmaOne = { ...suzmaShop, items: [...catalog.items, { id: 'z_one', name: 'Suzma', unit: 'pcs' }] }
const suzmaGr = { ...suzmaShop, items: [...catalog.items, { id: 'z_g3', name: 'Suzma 300 gr', unit: 'pcs' }, { id: 'z_g5', name: 'Suzma 500 gr', unit: 'pcs' }] }
const suzmaOther = { ...suzmaShop, items: [...catalog.items, { id: 'z_500', name: 'Suzma 500g', unit: 'pcs' }, { id: 'z_1k', name: 'Suzma 1kg', unit: 'pcs' }] }
const noSuzma = { ...retail }
const qobilAka = { ...suzmaShop, suppliers: [...catalog.suppliers, { id: 's_qaka', name: 'Qobil aka' }] }
const RCPT = { defaultAction: 'create_receipt' }
const OWNER = 'Qobil yetkazuvchi dan suzma 300 grmm yuz dona kirim qilish.'

// Size spec before / after the item without a count: the catalog decides.
const sized = (items) => ({ ...catalog, items })
const qaymoq42 = sized([{ id: 'q400', name: 'Qaymoq 400g', unit: 'pcs' }, { id: 'q200', name: 'Qaymoq 200g', unit: 'pcs' }])
const qaymoqKg = sized([{ id: 'q04', name: 'Qaymoq 0,4 kg', unit: 'pcs' }, { id: 'q02', name: 'Qaymoq 200 gr', unit: 'pcs' }])
const tvorog1 = sized([{ id: 't1k', name: 'Tvorog 1kg', unit: 'pcs' }, { id: 't500', name: 'Tvorog 500g', unit: 'pcs' }])
const sutKg = sized([{ id: 'sut', name: 'Sut', unit: 'kg' }])
const kefirMl = sized([{ id: 'k500', name: 'Kefir 500ml', unit: 'pcs' }, { id: 'k1l', name: 'Kefir 1l', unit: 'pcs' }])
const qaymoq4 = sized([{ id: 'q400', name: 'Qaymoq 400g', unit: 'pcs' }])
const sutL = sized([{ id: 'sut05', name: 'Sut 0.5 l', unit: 'pcs' }, { id: 'sut1', name: 'Sut 1 l', unit: 'pcs' }])

// Aliases: matched like the name, through the same synonym / phonetic keys.
const aliased = {
  ...catalog,
  items: [
    { id: 'a_qay', name: 'Qaymoq 20%', unit: 'kg', aliases: ['krem', 'slivki'] },
    { id: 'a_sauv', name: 'Dior Sauvage EDP', unit: 'pcs', aliases: ['qora atir', 'Mojito'] },
    { id: 'a_kefir', name: 'Kefir 1%', unit: 'pcs', aliases: ['Fanta'] },
    { id: 'a_fanta', name: 'Fanta', unit: 'pcs' },
  ],
}

// Expanded synonym dictionary (packaging / shoes / perfume concentrations).
const wide = {
  ...catalog,
  items: [
    { id: 'w_qop', name: 'Qopqoq oq', unit: 'pcs' },
    { id: 'w_etik', name: 'Etik qishki', unit: 'pcs' },
    { id: 'w_edp', name: 'Sauvage EDP', unit: 'pcs' },
    { id: 'w_edt', name: 'Sauvage EDT', unit: 'pcs' },
    { id: 'w_sgu', name: 'Sgushenka', unit: 'pcs' },
    { id: 'w_suzma', name: 'Suzma', unit: 'kg' },
    { id: 'w_tvorog', name: 'Tvorog', unit: 'kg' },
  ],
}

// expected: subset of the result; lines compared by index on the given keys.
// Russian / English commands; catalog names in Cyrillic or Latin (lib/voice-lang.ts).
const ruCat = {
  items: [
    { id: 'r_ay1', name: 'Айран мдж 1% 500 гр', unit: 'pcs' },
    { id: 'r_ay2', name: 'Айран мдж 2,5% 1000 гр', unit: 'pcs' },
    { id: 'r_kef', name: 'Кефир 2,5% 900 мл', unit: 'pcs' },
    { id: 'r_tvo', name: 'Творог 9%', unit: 'kg' },
    { id: 'r_cola', name: 'Coca-Cola 1.5L', unit: 'pcs' },
  ],
  suppliers: [{ id: 'r_jobr', name: 'Жобр' }, { id: 'r_milk', name: 'ООО Milk Pro' }],
  customers: [{ id: 'r_fru', name: '7 OOO FRUTTY' }, { id: 'r_ali', name: 'Али магазин' }],
  warehouses: [{ id: 'r_main', name: 'Основной склад' }, { id: 'r_cold', name: 'Холодильник' }],
}

const cases = [
  ["Coca-Cola kirim qil, 10 ta, Jobr'dan, 8000 so'mdan", { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_cola', qty: 10, price: 8000 }], level: 'high' }],
  ["Jobrdan o'n ta fanta 5 ming so'mdan kirim", { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_fanta', qty: 10, price: 5000 }] }],
  ['Toshkent Sutdan 20 litr sut qabul qil', { action: 'create_receipt', supplier_id: 's_tsut', lines: [{ item_id: 'i_sut', qty: 20 }] }],
  ["kefir 30 ta va qaymoq 5 kg keldi Toshkent sut'dan", { action: 'create_receipt', supplier_id: 's_tsut', lines: [{ item_id: 'i_kefir', qty: 30 }, { item_id: 'i_qaymoq', qty: 5 }] }],
  ["Ali do'koniga 20 ta kefir sot", { action: 'create_sale', customer_id: 'c_ali', lines: [{ item_id: 'i_kefir', qty: 20 }] }],
  ['Valiga ikki yuz ellik ta pepsi sotildi', { action: 'create_sale', customer_id: 'c_vali', lines: [{ item_id: 'i_pepsi', qty: 250 }] }],
  ["Asosiy ombordan xom ashyo omboriga 50 kg shakar o'tkaz", { action: 'create_transfer', from_warehouse_id: 'w_main', to_warehouse_id: 'w_raw', lines: [{ item_id: 'i_shakar', qty: 50 }] }],
  ['10 ta kefir buzildi', { action: 'create_writeoff', reason: 'spoiled', lines: [{ item_id: 'i_kefir', qty: 10 }] }],
  ["Sovutgich omboridan 3 ta sut hisobdan chiqar, muddati o'tgan", { action: 'create_writeoff', reason: 'expired', warehouse_id: 'w_cold', lines: [{ item_id: 'i_sut', qty: 3 }] }],
  ['kefir qancha qoldi', { action: 'ask_question', question: 'stock', item_id: 'i_kefir' }],
  ['bugun qancha sotdik', { action: 'ask_question', question: 'sales_today' }],
  ['Jobrga qancha qarzmiz', { action: 'ask_question', question: 'supplier_debt', supplier_id: 's_jobr' }],
  ['Alining qarzi qancha', { action: 'ask_question', question: 'customer_debt', customer_id: 'c_ali' }],
  ['приход кока кола 12 штук от Жобр по 7500', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_cola', qty: 12, price: 7500 }] }],
  ['продажа для Вали 5 фанта', { action: 'create_sale', customer_id: 'c_vali', lines: [{ item_id: 'i_fanta', qty: 5 }] }],
  ['кирим қил 15 та кефир Жобрдан', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_kefir', qty: 15 }] }],
  ["bir yarim kilo qaymoq kirim Akmal akadan 60 ming so'mdan", { action: 'create_receipt', supplier_id: 's_akmal', lines: [{ item_id: 'i_qaymoq', qty: 1.5, price: 60000 }] }],
  ['kola 10 ta fanta 5 ta kirim qil Jobrdan', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_cola', qty: 10 }, { item_id: 'i_fanta', qty: 5 }] }],
  ['500 gramm shakar kirim Jobrdan 12000 dan', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_shakar', qty: 0.5, price: 12000 }] }],
  ['salom qalaysan', { action: 'unknown' }],
  ['Jobrdan 10 ta banan kirim', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: null, item_name_heard: 'banan', qty: 10 }], missingHas: 'Qaysi mahsulot?', level: 'medium' }],
  ["Karimdan 5 ta pepsi kirim 6000 so'mdan", { action: 'create_receipt', supplier_id: null, supplier_name_heard: 'karim', lines: [{ item_id: 'i_pepsi', qty: 5, price: 6000 }], missingHas: 'Kimdan?' }],
  ['4600000000017 kirim 3 ta Jobrdan', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_pepsi', qty: 3 }] }],
  ['CC15 dan 4 ta kirim Jobrdan', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_cola', qty: 4 }] }],
  ['Sotib oldik 20 ta pepsi Jobrdan', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_pepsi', qty: 20 }] }],
  ['Asosiy omborga 10 ta fanta kirim qil Jobrdan', { action: 'create_receipt', warehouse_id: 'w_main', supplier_id: 's_jobr', lines: [{ item_id: 'i_fanta', qty: 10 }] }],
  ["o'tkaz 5 ta kola asosiydan sovutgichga", { action: 'create_transfer', from_warehouse_id: 'w_main', to_warehouse_id: 'w_cold', lines: [{ item_id: 'i_cola', qty: 5 }] }],
  ['ikki ta sut brak', { action: 'create_writeoff', reason: 'damaged', lines: [{ item_id: 'i_sut', qty: 2 }] }],
  ["O‘n besh ta Fanta kirim qiling, Jobrʻdan, narxi 4500", { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_fanta', qty: 15, price: 4500 }] }],
  // Retail (sizes / colors)
  ["futbolka polo M qora 10 ta kirim Jobrdan 85 ming so'mdan", { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_futbolka', qty: 10, price: 85000 }], variant: [0, ['S', 'M', 'L'], ['Qora', 'Oq'], { size: 'M', color: 'Qora' }] }, retail],
  ['Nike krossovka 42 razmer 5 ta kirim', { action: 'create_receipt', supplier_id: null, lines: [{ item_id: 'i_kross', qty: 5 }], variant: [0, ['41', '42', '43'], [], { size: '42', color: null }] }, retail],
  ["kirim: krossovka 43 razmerli oq, 2 ta, Akmal akadan, 300 ming so'mdan", { action: 'create_receipt', supplier_id: 's_akmal', lines: [{ item_id: 'i_kross', qty: 2, price: 300000 }], variant: [0, ['42', '43'], ['Qora', 'Oq'], { size: '43', color: 'Oq' }] }, retail],
  // Customer payments
  ["Ali 500 ming to'ladi", { action: 'create_customer_payment', customer_id: 'c_ali', amount: 500000, method: null, level: 'high' }],
  ["Ali do'konidan 2 million naqd keldi", { action: 'create_customer_payment', customer_id: 'c_ali', amount: 2000000, method: 'cash' }],
  ["Validan 300 ming karta orqali to'lov oldim", { action: 'create_customer_payment', customer_id: 'c_vali', amount: 300000, method: 'card' }],
  ['oplata ot Ali 500000', { action: 'create_customer_payment', customer_id: 'c_ali', amount: 500000 }],
  ['оплата от Вали 250000 перечисление', { action: 'create_customer_payment', customer_id: 'c_vali', amount: 250000, method: 'transfer' }],
  ["Chorsu bozoridan 1 200 000 so'm o'tkazma orqali keldi", { action: 'create_customer_payment', customer_id: 'c_chorsu', amount: 1200000, method: 'transfer' }],
  ["Vali plastik bilan 150 ming to'ladi", { action: 'create_customer_payment', customer_id: 'c_vali', amount: 150000, method: 'card' }],
  ["Ali naqt 100 ming to'lab ketdi", { action: 'create_customer_payment', customer_id: 'c_ali', amount: 100000, method: 'cash' }],
  ["Karim 400 ming to'ladi", { action: 'create_customer_payment', customer_id: null, customer_name_heard: 'karim', amount: 400000, missingHas: 'Qaysi mijoz?' }],
  // Ambiguity: items = receipt; a supplier name = not a customer payment.
  ["Ali do'konidan 10 ta kefir keldi", { action: 'create_receipt', supplier_id: null }],
  ["Jobrdan 10 ta kefir keldi", { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_kefir', qty: 10 }] }],
  ["Jobrdan 500 ming so'm keldi", { action: 'create_receipt', supplier_id: 's_jobr' }],
  ["Jobrga 500 ming to'ladik", { action: 'unknown' }],
  // Retail sale with the payment split
  ['Aliga 2 ta Imagination sot, nasiyaga', { action: 'create_sale', customer_id: 'c_ali', payment: 'debt', lines: [{ item_id: 'i_imag', qty: 2 }] }, shop],
  ['Valiga 3 ta futbolka polo karta orqali sotildi', { action: 'create_sale', customer_id: 'c_vali', payment: 'card', lines: [{ item_id: 'i_futbolka', qty: 3 }] }, shop],
  ['Aliga 1 ta Imagination qarzga sot', { action: 'create_sale', customer_id: 'c_ali', payment: 'debt', lines: [{ item_id: 'i_imag', qty: 1 }] }, shop],
  ["Ali 500 ming to'ladi", { action: 'create_customer_payment', customer_id: 'c_ali', amount: 500000 }, shop],
  // Phonetic keys + synonym dictionary (production catalog names vs spoken words)
  ['tvarog 10 kg kirim Jobrdan', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'd_tvorog', qty: 10 }] }, dairy],
  ['творог 5 кило кирим', { action: 'create_receipt', lines: [{ item_id: 'd_tvorog', qty: 5 }] }, dairy],
  ['tvorg 3 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'd_tvorog', qty: 3 }] }, dairy],
  ['tvarag 2 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'd_tvorog', qty: 2 }] }, dairy],
  ['tvarg 4 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'd_tvorog', qty: 4 }] }, dairy],
  ['Tashkant Sutdan 5 kg tvorog kirim', { action: 'create_receipt', supplier_id: 's_tsut', lines: [{ item_id: 'd_tvorog', qty: 5 }] }, dairy],
  ['kirasofka nike 2 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'i_kross', qty: 2 }] }, retail],
  ['smetana 20 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'd_qaymoq', qty: 20 }] }, dairy],
  ['сметана 7 кг приход', { action: 'create_receipt', lines: [{ item_id: 'd_qaymoq', qty: 7 }] }, dairy],
  ['maslo 4 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'd_sariyog', qty: 4 }] }, dairy],
  ['mazarella 6 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'd_mozz', qty: 6 }] }, dairy],
  ['моцарелла 3 та кирим', { action: 'create_receipt', lines: [{ item_id: 'd_mozz', qty: 3 }] }, dairy],
  ['сут кирим 500 кг', { action: 'create_receipt', lines: [{ item_id: 'd_sut', qty: 500 }] }, dairy],
  ['Tashkent Sutdan 50 litr moloko kirim', { action: 'create_receipt', supplier_id: 's_tsut', lines: [{ item_id: 'd_sut', qty: 50 }] }, dairy],
  ['syr 2 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'd_pishloq', qty: 2 }] }, dairy],
  ['kifir 30 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'd_kefir', qty: 30 }] }, dairy],
  ['ryazhenka 12 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'd_ryaj', qty: 12 }] }, dairy],
  ['krahmal 25 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'd_kraxmal', qty: 25 }] }, dairy],
  ['соль 5 кг кирим', { action: 'create_receipt', lines: [{ item_id: 'd_tuz', qty: 5 }] }, dairy],
  ['asosiydan savutgichga 5 ta kefir otkaz', { action: 'create_transfer', from_warehouse_id: 'w_main', to_warehouse_id: 'w_cold', lines: [{ item_id: 'd_kefir', qty: 5 }] }, dairy],
  // Short names: "tus" must not fuzzy-match "Tuz", "sat" must not match "Sut".
  ['tus 5 kg kirim', { action: 'create_receipt', lines: [{ item_id: null, qty: 5 }], missingHas: 'Qaysi mahsulot?' }, dairy],
  ['sat 5 litr kirim', { action: 'create_receipt', lines: [{ item_id: null, qty: 5 }] }, dairy],
  // Near miss: two Tvorog items -> no clear best match, stays null.
  ['tvarog 10 kg kirim', { action: 'create_receipt', lines: [{ item_id: null, qty: 10 }] }, dairy2],
  // Perfume shop
  ['sovaj 100 ml krim', { action: 'create_receipt', lines: [{ item_id: 'p_sauvage' }] }, perfume],
  ['imajineyshn 10 ta', { action: 'create_receipt', lines: [{ item_id: 'p_imag', qty: 10 }] }, perfume, { defaultAction: 'create_receipt' }],
  ['имаджинейшн 2 та кирим', { action: 'create_receipt', lines: [{ item_id: 'p_imag', qty: 2 }] }, perfume],
  ['duxi chanel 3 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'p_chanel', qty: 3 }] }, perfume],
  ['флакон 50 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'p_flakon', qty: 50 }] }, perfume],
  // Owner transcript: detached "dan", role word, "300 grmm" = spec, "yuz dona" = qty.
  [OWNER, { action: 'create_receipt', supplier_id: 's_qobil', supplier_name_heard: 'qobil', lines: [{ item_id: 'z_300', item_name_heard: 'suzma 300 g', qty: 100 }] }, suzmaShop, RCPT],
  [OWNER, { action: 'create_receipt', supplier_id: null, supplier_name_heard: 'qobil', lines: [{ item_id: null, item_name_heard: 'suzma 300 g', qty: 100 }], missingHas: 'Qaysi mahsulot?' }, noSuzma, RCPT],
  [OWNER, { action: 'create_receipt', supplier_id: 's_qobil', lines: [{ item_id: 'z_one', qty: 100 }] }, suzmaOne, RCPT],
  [OWNER, { action: 'create_receipt', lines: [{ item_id: 'z_g3', qty: 100 }] }, suzmaGr, RCPT],
  [OWNER, { action: 'create_receipt', lines: [{ item_id: null, qty: 100 }], missingHas: 'Qaysi mahsulot?' }, suzmaOther, RCPT],
  ['Qobil yetkazib beruvchi dan suzma 300 gramm 100 ta kirim qilinsin', { action: 'create_receipt', supplier_id: 's_qobil', lines: [{ item_id: 'z_300', qty: 100 }] }, suzmaShop],
  ['100 dona suzma 300 g Qobildan kiritish', { action: 'create_receipt', supplier_id: 's_qobil', lines: [{ item_id: 'z_300', qty: 100 }] }, suzmaShop],
  ['300 grammlik suzma 20 ta qabul qilish', { action: 'create_receipt', lines: [{ item_id: 'z_300', qty: 20 }] }, suzmaShop],
  ['Кобил дан сузма 500 гр 40 штук кирим', { action: 'create_receipt', supplier_id: 's_qobil', lines: [{ item_id: 'z_500', qty: 40 }] }, suzmaShop],
  // No count: kg / l stay the quantity.
  ['Jobr dan sut 500 kg kirim', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_sut', qty: 500 }] }],
  ['Жобр дан 20 литр сут кирим', { action: 'create_receipt', supplier_id: 's_jobr', lines: [{ item_id: 'i_sut', qty: 20 }] }],
  // Detached "ga" / recognizer "ge" spellings.
  ['Alige 2 ta kefir sot', { action: 'create_sale', customer_id: 'c_ali', lines: [{ item_id: 'i_kefir', qty: 2 }] }],
  ['Ali ge 2 ta kefir sot', { action: 'create_sale', customer_id: 'c_ali', lines: [{ item_id: 'i_kefir', qty: 2 }] }],
  ['Ali ga 2 ta kefir sot', { action: 'create_sale', customer_id: 'c_ali', lines: [{ item_id: 'i_kefir', qty: 2 }] }],
  ['Aliga 2ta kefir sot', { action: 'create_sale', customer_id: 'c_ali', lines: [{ item_id: 'i_kefir', qty: 2 }] }],
  ['Alige 2 ta sot', { action: 'create_sale', customer_id: 'c_ali' }],
  // Role words: "aka" kept only when the catalog name has it.
  ['Qobil aka dan 10 ta suzma 300 g kirim', { action: 'create_receipt', supplier_id: 's_qobil', supplier_name_heard: 'qobil', lines: [{ item_id: 'z_300', qty: 10 }] }, suzmaShop],
  ['Qobil aka dan 10 ta suzma kirim', { action: 'create_receipt', supplier_id: 's_qobil', lines: [{ item_id: null, qty: 10 }] }, suzmaShop],
  ['Qobil aka dan 10 ta suzma kirim', { action: 'create_receipt', supplier_id: 's_qobil', lines: [{ item_id: 'z_one', qty: 10 }] }, suzmaOne],
  ['Qobil akadan 10 ta suzma kirim', { action: 'create_receipt', supplier_id: 's_qaka', supplier_name_heard: 'qobil aka', lines: [{ qty: 10 }] }, { ...qobilAka, suppliers: [...catalog.suppliers, { id: 's_qaka', name: 'Qobil aka' }] }],
  ['от поставщика Кобил 5 штук сузма приход', { action: 'create_receipt', supplier_id: 's_qobil', lines: [{ item_id: 'z_one', qty: 5 }] }, suzmaOne],
  // Size spec before / after the item (glued "400g", "0,5l", Cyrillic "400г").
  ['400g qaymoq kirim', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: null }], missingHas: 'Nechta?' }, qaymoq42],
  ['400 g qaymoq kirim', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: null }], missingHas: 'Nechta?' }, qaymoq42],
  ['400gr qaymoq kirim', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: null }] }, qaymoq42],
  ['400 grammlik qaymoq kirim', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: null }] }, qaymoq42],
  ['400 gr qaymoq 20 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: 20 }] }, qaymoq42],
  ['qaymoq 400g 5 dona kirim', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: 5 }] }, qaymoq42],
  ['qaymoq 400g kirim', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: null }], missingHas: 'Nechta?' }, qaymoq42],
  ['400g qaymoq kirim', { action: 'create_receipt', lines: [{ item_id: 'q04', qty: null }] }, qaymoqKg],
  ['1kg tvorog kirim', { action: 'create_receipt', lines: [{ item_id: 't1k', qty: null }], missingHas: 'Nechta?' }, tvorog1],
  ['sut 2 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'sut', qty: 2 }] }, sutKg],
  ['2 kg sut kirim', { action: 'create_receipt', lines: [{ item_id: 'sut', qty: 2 }] }, sutKg],
  ['500ml kefir 10 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'k500', qty: 10 }] }, kefirMl],
  ['0,5l sut 12 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'sut05', qty: 12 }] }, sutL],
  ['0.5l sut kirim', { action: 'create_receipt', lines: [{ item_id: 'sut05', qty: null }] }, sutL],
  ['400г сметана 10 штук кирим', { action: 'create_receipt', lines: [{ item_id: 'q400', qty: 10 }] }, qaymoq4],
  // Aliases
  ['mojito 3 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'a_sauv', qty: 3 }] }, aliased],
  ['qora atir 2 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'a_sauv', qty: 2 }] }, aliased],
  ['мохито 4 та кирим', { action: 'create_receipt', lines: [{ item_id: 'a_sauv', qty: 4 }] }, aliased],
  ['slifki 5 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'a_qay', qty: 5 }] }, aliased],
  ['qaymoq 5 kg kirim', { action: 'create_receipt', lines: [{ item_id: 'a_qay', qty: 5 }] }, aliased],
  ['fanta 10 ta kirim', { action: 'create_receipt', lines: [{ item_id: null, qty: 10 }], missingHas: 'Qaysi mahsulot?' }, aliased],
  ['kefir 10 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'a_kefir', qty: 10 }] }, aliased],
  // Expanded synonyms
  ['kryshka 100 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'w_qop', qty: 100 }] }, wide],
  ['сапоги 2 та кирим', { action: 'create_receipt', lines: [{ item_id: 'w_etik', qty: 2 }] }, wide],
  ['sovaj tualetnaya 3 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'w_edt', qty: 3 }] }, wide],
  ['sovaj edp 3 ta kirim', { action: 'create_receipt', lines: [{ item_id: 'w_edp', qty: 3 }] }, wide],
  ['сгущёнка 20 та кирим', { action: 'create_receipt', lines: [{ item_id: 'w_sgu', qty: 20 }] }, wide],
  ['сузьма 5 кг кирим', { action: 'create_receipt', lines: [{ item_id: 'w_suzma', qty: 5 }] }, wide],
  // Russian / English
  ['Fruttyga Айран мдж 1% 500 гр dan 10 ta sotuv qil', { action: 'create_sale', customer_id: 'r_fru', lines: [{ item_id: 'r_ay1', qty: 10, price: null }] }, ruCat],
  ['продай Frutty айран 1% 500 грамм 10 штук', { action: 'create_sale', customer_id: 'r_fru', lines: [{ item_id: 'r_ay1', qty: 10 }] }, ruCat],
  ['продай Али магазин 5 кефир', { action: 'create_sale', customer_id: 'r_ali', lines: [{ item_id: 'r_kef', qty: 5 }] }, ruCat],
  ['приход от Жобр кефир 20 штук по 9000', { action: 'create_receipt', supplier_id: 'r_jobr', lines: [{ item_id: 'r_kef', qty: 20, price: 9000 }] }, ruCat],
  ['привезли 10 коробок кефира от ООО Milk Pro по 50 тысяч', { action: 'create_receipt', supplier_id: 'r_milk', lines: [{ item_id: 'r_kef', qty: 10, price: 50000 }] }, ruCat],
  ['оплата от Frutty 2 миллиона наличными', { action: 'create_customer_payment', customer_id: 'r_fru', amount: 2000000, method: 'cash' }, ruCat],
  ['сколько осталось кефира', { action: 'ask_question', question: 'stock', item_id: 'r_kef' }, ruCat],
  ['перемести 5 кефир с основного склада в холодильник', { action: 'create_transfer', from_warehouse_id: 'r_main', lines: [{ item_id: 'r_kef', qty: 5 }] }, ruCat],
  ['receive 20 coca cola from Jobr at 8000', { action: 'create_receipt', supplier_id: 'r_jobr', lines: [{ item_id: 'r_cola', qty: 20, price: 8000 }] }, ruCat],
  ['add five kg tvorog from Milk Pro', { action: 'create_receipt', supplier_id: 'r_milk', lines: [{ item_id: 'r_tvo', qty: 5 }] }, ruCat],
  ['sell three coca cola to Ali', { action: 'create_sale', customer_id: 'r_ali', lines: [{ item_id: 'r_cola', qty: 3 }] }, ruCat],
  ['sell twelve kefir to Frutty for 9000 each', { action: 'create_sale', customer_id: 'r_fru', lines: [{ item_id: 'r_kef', qty: 12, price: 9000 }] }, ruCat],
  ['Frutty paid 500 thousand cash', { action: 'create_customer_payment', customer_id: 'r_fru', amount: 500000, method: 'cash' }, ruCat],
  ['how many kefir left', { action: 'ask_question', question: 'stock', item_id: 'r_kef' }, ruCat],
  ['how much does Frutty owe', { action: 'ask_question', question: 'customer_debt', customer_id: 'r_fru' }, ruCat],
  ['how much do we owe Jobr', { action: 'ask_question', question: 'supplier_debt', supplier_id: 'r_jobr' }, ruCat],
  ['write off 3 kefir expired', { action: 'create_writeoff', reason: 'expired', lines: [{ item_id: 'r_kef', qty: 3 }] }, ruCat],
]

let pass = 0
const fails = []
for (const [text, exp, cat, opts] of cases) {
  const r = parseVoiceLocal(text, cat ?? catalog, opts)
  const c = r.command
  const errs = []
  for (const [k, v] of Object.entries(exp)) {
    if (k === 'lines') {
      const got = c.lines ?? []
      if (got.length !== v.length) errs.push(`lines: ${got.length} != ${v.length}`)
      v.forEach((lv, i) => {
        for (const [lk, lvv] of Object.entries(lv)) {
          if (got[i]?.[lk] !== lvv) errs.push(`lines[${i}].${lk}: ${JSON.stringify(got[i]?.[lk])} != ${JSON.stringify(lvv)}`)
        }
      })
    } else if (k === 'missingHas') {
      if (!r.missing.includes(v)) errs.push(`missing lacks ${v}: ${JSON.stringify(r.missing)}`)
    } else if (k === 'level') {
      if (confidenceLevel(r.confidence) !== v) errs.push(`level ${confidenceLevel(r.confidence)} != ${v}`)
    } else if (k === 'variant') {
      const [idx, sizes, colors, want] = v
      const got = detectVariant(c.lines[idx]?.item_name_heard ?? '', sizes, colors)
      if (got.size !== want.size || got.color !== want.color) errs.push(`variant ${JSON.stringify(got)} != ${JSON.stringify(want)} (heard "${c.lines[idx]?.item_name_heard}")`)
    } else if (c[k] !== v) errs.push(`${k}: ${JSON.stringify(c[k])} != ${JSON.stringify(v)}`)
  }
  if (errs.length) fails.push({ text, errs, r })
  else pass++
}

for (const f of fails) {
  console.log(`FAIL  ${f.text}`)
  for (const e of f.errs) console.log(`      ${e}`)
  console.log(`      got ${JSON.stringify(f.r)}`)
}

// Synonym dictionary: a spelling may not sit in two groups.
const extra = []
{
  const seen = new Map()
  const norm = w => w.toLowerCase().replace(/[ʻʼ'`‘’]/g, '')
  VOICE_SYNONYMS.forEach((g, gi) => {
    for (const w of g) {
      const k = norm(w)
      if (seen.has(k) && seen.get(k) !== gi) extra.push(`synonym "${w}" is in groups ${seen.get(k)} and ${gi}`)
      seen.set(k, gi)
    }
  })
  // Two groups may not share a phonetic key either (keys of 4+ letters are matched phonetically).
  const keys = new Map()
  VOICE_SYNONYMS.forEach((g, gi) => {
    for (const w of g) {
      const k = phonKey(normalizeText(w).replace(/\s/g, ''))
      if (k.length < 4) continue
      if (keys.has(k) && keys.get(k) !== gi) extra.push(`synonym "${w}" shares phonetic key "${k}" with group ${keys.get(k)} (${VOICE_SYNONYMS[keys.get(k)][0]})`)
      keys.set(k, gi)
    }
  })
}

// Performance: 5000 catalog items, keys precomputed once per catalog.
{
  const words = ['kefir', 'sut', 'tvorog', 'qaymoq', 'shakar', 'pepsi', 'kola', 'fanta', 'nike', 'polo', 'atir', 'krem', 'sovun', 'choy', 'qahva', 'non', 'guruch', 'un', 'yog', 'tuz']
  const big = { ...catalog, items: Array.from({ length: 5000 }, (_, i) => ({ id: `b${i}`, name: `${words[i % 20]} ${words[(i * 7) % 20]} ${i}`, sku: `SK${i}`, unit: 'pcs' })) }
  const text = "tvarog 5 kilo va qaymoq 3 kg kirim Jobrdan 8000 so'mdan"
  let t = performance.now()
  parseVoiceLocal(text, big)
  const first = performance.now() - t
  t = performance.now()
  parseVoiceLocal(text, big)
  const second = performance.now() - t
  console.log(`perf 5000 items: first ${first.toFixed(0)} ms, repeat ${second.toFixed(0)} ms`)
  if (second > 1500) extra.push(`perf: repeat parse took ${second.toFixed(0)} ms`)
}
for (const e of extra) console.log(`FAIL  ${e}`)

console.log(`\n${pass}/${cases.length} passed`)
process.exit(fails.length || extra.length ? 1 : 0)
