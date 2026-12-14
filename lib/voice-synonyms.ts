// Built-in synonym dictionary for the key-less voice parser (lib/voice-local.ts).
// Each group lists spellings of ONE product word across Uzbek (Latin /
// Cyrillic), Russian and common transliterations. The first entry is the
// canonical token: before matching, every heard word and every catalog name
// word found in a group is replaced by it, so "smetana" (heard) meets
// "Qaymoq" (catalog) and "maslo" meets "Sariyog'".
//
// Extending: add a new array (or a spelling to an existing one). Spellings are
// compared after normalisation (Cyrillic -> Latin, lowercase, apostrophes
// dropped) and the phonetic key (o/a, e/i/y, x/h, q/k ... folded), so near
// spellings of a listed word ("tvarog") need not be listed one by one. Keep
// different products in different groups (qatiq != yogurt, suzma != tvorog):
// a word that sits in two groups is an error (scripts/voice-local-test.mjs
// checks it, and also two groups sharing a phonetic key). Single words only:
// a phrase such as "eau de parfum" is listed glued and only meets a glued
// spelling; numbers and units are handled by the parser.
// Concentrations (EDP / EDT), testers and samples stay apart from "atir" so
// "Sauvage EDP" and "Sauvage EDT" remain two products. "krem" is left out on
// purpose (cosmetic cream vs dairy slivki).

export const VOICE_SYNONYMS: readonly (readonly string[])[] = [
  // Dairy
  ['tvorog', 'tvarog', 'творог', 'tvorok'],
  ['sut', 'сут', 'moloko', 'molako', 'молоко', 'milk'],
  ['qaymoq', 'қаймоқ', 'kaymak', 'kaymoq', 'qaymaq', 'smetana', 'сметана', 'smetanka'],
  ['slivki', 'сливки', 'slifki', 'slivok', 'сливок'],
  ["sariyog'", 'сариёғ', 'sariyog', 'maslo', 'масло', 'butter', 'slivochnoe', 'сливочное'],
  ['pishloq', 'пишлоқ', 'pishlok', 'sir', 'сыр', 'syr', 'cheese'],
  ['brinza', 'бринза', 'brynza', 'брынза'],
  ['kefir', 'кефир', 'kifir'],
  ['qatiq', 'қатиқ', 'katik', 'qatik', 'katyk', 'катык'],
  ['suzma', 'сузьма', 'сузма', 'suzmo'],
  ['yogurt', 'йогурт', 'iogurt', 'yoghurt'],
  ['ayron', 'айрон', 'ayran', 'айран'],
  ['tan', 'тан'],
  ['ryajenka', 'ryazhenka', 'ряженка', 'rajenka'],
  ['mozzarella', 'motsarella', 'моцарелла', 'mazzarella', 'mozarella', 'mazarella'],
  ['obrat', 'обрат', 'obezjirennoe', 'обезжиренное'],
  ['zardob', 'зардоб', 'syvorotka', 'sivorotka', 'сыворотка'],
  ['sgushenka', 'sgushchenka', 'сгущёнка', 'сгущенка', 'sgushyonka', 'sgushchyonka', 'kondensat', 'конденсат'],
  ['muzqaymoq', 'музқаймоқ', 'muzkaymok', 'muzqaymaq', 'morojenoe', 'morozhenoe', 'мороженое', 'marojenoe', 'plombir', 'пломбир'],
  // Food
  ['shokolad', 'шоколад', 'shakolad', 'chocolate'],
  ['shakar', 'шакар', 'sahar', 'saxar', 'сахар', 'sugar'],
  ['tuz', 'туз', 'sol', 'соль'],
  ['un', 'ун', 'muka', 'мука'],
  ["yog'", 'ёғ', 'podsolnechnoe', 'подсолнечное', 'rastitelnoe', 'растительное'],
  ['tuxum', 'тухум', 'tuhum', 'yaytsa', 'яйца', 'yaytso', 'яйцо', 'yayca'],
  ['non', 'нон', 'hleb', 'xleb', 'хлеб', 'bread'],
  ['suv', 'сув', 'voda', 'вода', 'water'],
  ['sharbat', 'шарбат', 'sok', 'сок', 'juice'],
  ['choy', 'чой', 'chay', 'чай', 'choi', 'tea'],
  ['qahva', 'қаҳва', 'qaxva', 'kahva', 'kofe', 'кофе', 'coffee'],
  ["go'sht", 'гўшт', 'gosht', 'myaso', 'мясо', 'miaso', 'meat'],
  ['tovuq', 'товуқ', 'tovuk', 'kuritsa', 'курица', 'kurica', 'chicken'],
  ['kolbasa', 'колбаса', 'kalbasa'],
  ['sosiska', 'сосиска', 'sosiski', 'сосиски', 'sasiska'],
  // Raw materials and packaging
  ['zakvaska', 'закваска', 'ferment', 'фермент'],
  ['idish', 'идиш', 'tara', 'тара', 'upakovka', 'упаковка', "qadoq", 'қадоқ'],
  ['qopqoq', 'қопқоқ', 'kopkok', 'qopqaq', 'kryshka', 'крышка', 'krishka'],
  ['butilka', 'бутылка', 'butylka'],
  ['banka', 'банка', 'banki'],
  ['stakan', 'стакан', 'stakanchik', 'стаканчик'],
  ['plyonka', 'plenka', 'плёнка', 'пленка'],
  ['karobka', 'korobka', 'коробка', 'karopka', 'quti', 'қути'],
  ['paket', 'пакет', 'paketcha'],
  ['etiketka', 'этикетка', 'yorliq', 'ёрлиқ', 'yorlik'],
  ['skotch', 'скотч', 'skoch', 'lenta', 'лента'],
  ['kraxmal', 'krahmal', 'крахмал'],
  ['stabilizator', 'стабилизатор'],
  // Perfume (retail)
  ['atir', 'атир', 'parfyum', 'parfum', 'парфюм', 'duxi', 'духи'],
  ['edp', 'eaudeparfum', 'parfyumernaya', 'парфюмерная'],
  ['edt', 'eaudetoilette', 'tualetnaya', 'туалетная'],
  ['tester', 'тестер', 'tister'],
  ['probnik', 'пробник', 'namuna', 'намуна', 'sample'],
  ['flakon', 'флакон'],
  ['ml', 'мл', 'millilitr'],
  ['chanel', 'shanel', 'шанель', 'shanell'],
  ['dior', 'диор'],
  ['sauvage', 'sovaj', 'sovazh', 'savaj', 'саваж', 'соваж'],
  ['tomford', 'томфорд'],
  ['ford', 'форд'],
  ['versace', 'versache', 'версаче', 'versachi'],
  ['gucci', 'guchi', 'гуччи', 'guchchi', 'гучи'],
  ['armani', 'армани'],
  ['lacoste', 'lakost', 'лакост', 'lakoste', 'лакоста'],
  ['boss', 'босс'],
  ['hugo', 'xugo', 'хуго', 'хьюго', 'hyugo'],
  ['paco', 'pako', 'пако'],
  ['rabanne', 'raban', 'rabann', 'рабан'],
  ['ysl', 'ivsenloran', 'ивсенлоран'],
  ['laurent', 'loran', 'лоран'],
  ['louis', 'lui', 'луи'],
  ['vuitton', 'vitton', 'viton', 'vuiton', 'виттон', 'витон'],
  ['creed', 'krid', 'крид'],
  ['baccarat', 'bakkara', 'bakara', 'баккара', 'бакара', 'bakarat'],
  ['rouge', 'ruj', 'руж'],
  ['imagination', 'imajineyshn', 'imadjineyshn', 'imajinayshn', 'имаджинейшн', 'imadzhineyshn'],
  // Shoes and clothing
  ['krossovka', 'кроссовка', 'кроссовки', 'krossovki', 'krasovka', 'krosovka', 'sneaker', 'sneakers'],
  ['tufli', 'туфли', 'tuflya', 'туфля'],
  ['botinka', 'ботинки', 'botinki', 'ботинок', 'botinok', 'ботинка'],
  ['etik', 'этик', 'sapogi', 'сапоги', 'sapog', 'сапог'],
  ['shippak', 'шиппак', 'tapochki', 'тапочки', 'tapochka', 'shlyopanets', 'shlepantsy', 'шлёпанцы', 'шлепанцы', 'shlepki', 'шлепки'],
  ['sandal', 'сандал', 'sandali', 'сандалии', 'sandalii'],
  ['mokasin', 'мокасин', 'mokasini', 'мокасины', 'moccasin'],
  ['kurtka', 'куртка', 'kurtki', 'куртки'],
  ['shim', 'шим', 'bryuki', 'брюки', 'bruki'],
  ['jinsi', 'джинсы', 'djinsi', 'jins', 'джинс', 'jeans'],
  ["ko'ylak", 'кўйлак', 'koylak', 'rubashka', 'рубашка', 'rubashki', 'shirt'],
  ['futbolka', 'футболка', 'futbolki', 'футболки'],
  ['sviter', 'свитер', 'svitr'],
  ['kepka', 'кепка', 'beysbolka', 'бейсболка'],
  ['sumka', 'сумка', 'sumki', 'сумки'],
  ['paypoq', 'пайпоқ', 'paypok', 'noski', 'носки', 'nosok', 'носок', 'socks'],
  ['razmer', 'размер', "o'lcham", 'ўлчам', 'olcham'],
  // Colours
  ['qora', 'қора', 'chyorniy', 'chorniy', 'cherniy', 'chernyy', 'чёрный', 'черный', 'black'],
  ['oq', 'оқ', 'beliy', 'belyy', 'белый', 'white'],
  ['qizil', 'қизил', 'krasniy', 'krasnyy', 'красный', 'red'],
  ["ko'k", 'кўк', 'siniy', 'синий', 'blue'],
  ['havorang', 'ҳаворанг', 'xavorang', 'goluboy', 'голубой'],
  ['yashil', 'яшил', 'zelyoniy', 'zeleniy', 'zelenyy', 'зелёный', 'зеленый', 'green'],
  ['jigarrang', 'жигарранг', 'korichneviy', 'korichnevyy', 'коричневый', 'brown'],
  ['kulrang', 'кулранг', 'seriy', 'seryy', 'серый', 'grey', 'gray'],
  ['pushti', 'пушти', 'rozoviy', 'rozovyy', 'розовый', 'pink'],
  ['sariq', 'сариқ', 'jyoltiy', 'jeltiy', 'zheltyy', 'жёлтый', 'желтый', 'yellow'],
  ['bej', 'беж', 'bejeviy', 'bezhevyy', 'бежевый', 'beige'],
]
