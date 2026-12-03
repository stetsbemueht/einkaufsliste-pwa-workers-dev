import { normalizeName, type CatalogEntry } from './model';

type Section =
  | 'produce'
  | 'bakery'
  | 'dairy'
  | 'meat'
  | 'drinks'
  | 'frozen'
  | 'pantry'
  | 'snacks'
  | 'drugstore'
  | 'household';
interface GroceryTerm {
  name: string;
  section: Section;
  brand?: boolean;
}

// Display names are curated separately from aliases. Recognizing a brand or a
// spelling variant must not turn it into another default shopping suggestion.
export const GROCERY_TERMS: readonly GroceryTerm[] = [
  ...terms('produce', [
    'Äpfel',
    'Bananen',
    'Birnen',
    'Orangen',
    'Mandarinen',
    'Zitronen',
    'Limetten',
    'Weintrauben',
    'Erdbeeren',
    'Heidelbeeren',
    'Himbeeren',
    'Melone',
    'Kiwi',
    'Tomaten',
    'Gurke',
    'Paprika',
    'Karotten',
    'Kartoffeln',
    'Zwiebeln',
    'Knoblauch',
    'Salat',
    'Brokkoli',
    'Blumenkohl',
    'Zucchini',
    'Champignons',
    'Lauch',
    'Spinat',
    'Avocado',
    'Ingwer',
    'Frische Kräuter',
  ]),
  ...terms('bakery', [
    'Brot',
    'Brötchen',
    'Toastbrot',
    'Vollkornbrot',
    'Knäckebrot',
    'Wraps',
    'Croissants',
  ]),
  ...terms('dairy', [
    'Milch',
    'Milch 1,5 %',
    'Milch 3,5 %',
    'Laktosefreie Milch',
    'Haferdrink',
    'Sojadrink',
    'Mandeldrink',
    'Joghurt',
    'Naturjoghurt',
    'Erdbeerjoghurt',
    'Quark',
    'Skyr',
    'Butter',
    'Margarine',
    'Sahne',
    'Saure Sahne',
    'Schmand',
    'Crème fraîche',
    'Frischkäse',
    'Käse',
    'Gouda',
    'Emmentaler',
    'Mozzarella',
    'Feta',
    'Parmesan',
    'Eier',
  ]),
  ...terms('meat', [
    'Hähnchenbrust',
    'Hackfleisch',
    'Rinderhackfleisch',
    'Schnitzel',
    'Würstchen',
    'Wurst',
    'Schinken',
    'Salami',
    'Lachs',
    'Fischfilet',
  ]),
  ...terms('drinks', [
    'Mineralwasser',
    'Stilles Wasser',
    'Apfelsaft',
    'Orangensaft',
    'Saft',
    'Cola',
    'Cola Zero',
    'Limonade',
    'Eiskaffee',
    'Bier',
    'Wein',
  ]),
  ...terms('frozen', [
    'Tiefkühlpizza',
    'Tiefkühlgemüse',
    'Tiefkühlspinat',
    'Tiefkühlbeeren',
    'Pommes',
    'Fischstäbchen',
    'Speiseeis',
  ]),
  ...terms('pantry', [
    'Kaffee',
    'Kaffeebohnen',
    'Gemahlener Kaffee',
    'Kaffeepads',
    'Kaffeekapseln',
    'Löslicher Kaffee',
    'Espressobohnen',
    'Tee',
    'Schwarzer Tee',
    'Grüner Tee',
    'Kräutertee',
    'Früchtetee',
    'Kakao',
    'Nudeln',
    'Spaghetti',
    'Penne',
    'Reis',
    'Basmatireis',
    'Milchreis',
    'Couscous',
    'Bulgur',
    'Haferflocken',
    'Müsli',
    'Cornflakes',
    'Mehl',
    'Weizenmehl',
    'Dinkelmehl',
    'Zucker',
    'Salz',
    'Pfeffer',
    'Backpulver',
    'Vanillezucker',
    'Trockenhefe',
    'Speisestärke',
    'Olivenöl',
    'Sonnenblumenöl',
    'Rapsöl',
    'Essig',
    'Gehackte Tomaten',
    'Passierte Tomaten',
    'Tomatenmark',
    'Mais',
    'Kidneybohnen',
    'Kichererbsen',
    'Linsen',
    'Thunfisch',
    'Kokosmilch',
    'Gemüsebrühe',
    'Ketchup',
    'Senf',
    'Mayonnaise',
    'Sojasauce',
    'Pesto',
    'Marmelade',
    'Honig',
    'Nuss-Nougat-Creme',
    'Erdnussbutter',
    'Erdnussmus',
  ]),
  ...terms('snacks', [
    'Schokolade',
    'Kekse',
    'Gummibärchen',
    'Chips',
    'Salzstangen',
    'Nüsse',
    'Mandeln',
    'Studentenfutter',
  ]),
  ...terms('drugstore', [
    'Zahnpasta',
    'Zahnbürste',
    'Zahnseide',
    'Mundspülung',
    'Shampoo',
    'Duschgel',
    'Seife',
    'Handseife',
    'Deo',
    'Bodylotion',
    'Handcreme',
    'Sonnencreme',
    'Rasierklingen',
    'Taschentücher',
    'Wattepads',
    'Wattestäbchen',
    'Tampons',
    'Binden',
    'Slipeinlagen',
    'Windeln',
    'Feuchttücher',
    'Pflaster',
  ]),
  ...terms('household', [
    'Kaffeefilter',
    'Wasserfilter',
    'Spülmittel',
    'Spülmaschinentabs',
    'Klarspüler',
    'Spülmaschinensalz',
    'Waschmittel',
    'Weichspüler',
    'Fleckentferner',
    'Allzweckreiniger',
    'Badreiniger',
    'WC-Reiniger',
    'Glasreiniger',
    'Entkalker',
    'Toilettenpapier',
    'Küchenrolle',
    'Müllbeutel',
    'Backpapier',
    'Alufolie',
    'Frischhaltefolie',
    'Gefrierbeutel',
    'Schwämme',
    'Spültücher',
    'Batterien',
  ]),
  { name: 'Nutella', section: 'pantry', brand: true },
  { name: 'Tempo', section: 'drugstore', brand: true },
];

function terms(section: Section, names: string[]): GroceryTerm[] {
  return names.map((name) => ({ name, section }));
}

const ALIASES: Record<string, readonly string[]> = {
  Äpfel: ['Apfel', 'Gala'],
  Bananen: ['Banane'],
  Birnen: ['Birne'],
  Orangen: ['Orange', 'Apfelsinen'],
  Zitronen: ['Zitrone'],
  Tomaten: ['Tomate'],
  Karotten: ['Karotte', 'Möhren', 'Möhre'],
  Kartoffeln: ['Kartoffel'],
  Zwiebeln: ['Zwiebel'],
  Gurke: ['Gurken', 'Salatgurke'],
  Champignons: ['Pilze'],
  Lauch: ['Porree'],
  'Frische Kräuter': ['Kräuter'],
  Brot: ['Bauernbrot'],
  Brötchen: ['Brötchen', 'Semmeln', 'Schrippen'],
  Toastbrot: ['Toast'],
  Milch: ['Vollmilch', 'Fettarme Milch', 'H-Milch'],
  Haferdrink: ['Hafermilch'],
  Sojadrink: ['Sojamilch'],
  Mandeldrink: ['Mandelmilch'],
  Joghurt: ['Yogurt'],
  Käse: ['Kaese'],
  'Crème fraîche': ['Creme fraiche'],
  Hähnchenbrust: ['Hähnchen', 'Hühnchenbrust'],
  Hackfleisch: ['Hack', 'Gemischtes Hack'],
  Mineralwasser: ['Wasser', 'Sprudel'],
  'Stilles Wasser': ['Wasser ohne Kohlensäure'],
  Cola: ['Coca Cola', 'Coca-Cola'],
  Tiefkühlpizza: ['TK Pizza', 'TK-Pizza'],
  Tiefkühlgemüse: ['TK Gemüse'],
  Tiefkühlspinat: ['TK Spinat'],
  Tiefkühlbeeren: ['TK Beeren'],
  Pommes: ['Pommes frites'],
  Speiseeis: ['Eiscreme'],
  Kaffee: ['Kaffe'],
  Kaffeebohnen: ['Kaffee Bohnen', 'Bohnenkaffee'],
  'Gemahlener Kaffee': ['Filterkaffee', 'Kaffeepulver', 'Kaffee gemahlen'],
  Kaffeefilter: ['Kaffee Filter', 'Filtertüten', 'Filtertüte'],
  Kaffeepads: ['Kaffee Pads'],
  Kaffeekapseln: ['Kaffee Kapseln'],
  'Löslicher Kaffee': ['Instantkaffee'],
  Espressobohnen: ['Espresso Bohnen'],
  Nudeln: ['Pasta'],
  Basmatireis: ['Basmati'],
  Haferflocken: ['Porridge'],
  Speisestärke: ['Stärke'],
  'Gehackte Tomaten': ['Dosentomaten'],
  'Nuss-Nougat-Creme': ['Nussnougatcreme', 'Nuss Nougat Creme', 'Schokocreme', 'Nutella'],
  Gummibärchen: ['Fruchtgummi'],
  Zahnpasta: ['Zahncreme'],
  Deo: ['Deodorant'],
  Taschentücher: ['Taschentuch', 'Papiertaschentücher', 'Tempo'],
  Spülmittel: ['Spuelmittel'],
  Spülmaschinentabs: ['Spülmaschinentabletten', 'Geschirrspültabs'],
  Toilettenpapier: ['Klopapier', 'WC Papier'],
  Küchenrolle: ['Küchenpapier', 'Haushaltstücher'],
  Müllbeutel: ['Mülltüten', 'Müllsäcke'],
  Schwämme: ['Schwamm', 'Spülschwämme'],
};

const SECTION_NAMES: Record<Section, readonly string[]> = {
  produce: ['Obst', 'Gemüse', 'Gemuese'],
  bakery: ['Brot', 'Backwaren'],
  dairy: ['Milchprodukte', 'Molkereiprodukte'],
  meat: ['Fleisch', 'Fisch'],
  drinks: ['Getränke', 'Getraenke'],
  frozen: ['Tiefkühl', 'Tiefkuehl'],
  pantry: ['Vorräte', 'Vorraete', 'Konserven'],
  snacks: ['Süßigkeiten', 'Suessigkeiten', 'Snacks'],
  drugstore: ['Drogerie', 'Körperpflege', 'Koerperpflege'],
  household: ['Haushalt'],
};

export function groceryText(value: string): string {
  return normalizeName(value)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .replace(/[^\p{L}\p{N}%]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

const INDEX = GROCERY_TERMS.map((term, index) => ({
  ...term,
  index,
  key: normalizeName(term.name),
  names: [
    ...new Set(
      [term.name, ...(ALIASES[term.name] ?? [])].flatMap((name) => [
        groceryText(name),
        groceryText(name.replace(/ä/gi, 'ae').replace(/ö/gi, 'oe').replace(/ü/gi, 'ue')),
      ]),
    ),
  ],
}));
const BY_NAME = new Map(INDEX.map((term) => [term.key, term]));

export function groceryTerm(name: string) {
  return BY_NAME.get(normalizeName(name));
}

/** Aliases assist search while only curated display names become suggestions. */
export function grocerySearchScore(name: string, query: string): number {
  const n = groceryText(name),
    q = groceryText(query);
  if (!q) return 0;
  const direct = n === q ? 1000 : n.startsWith(q) ? 500 : n.includes(q) ? 100 : 0;
  const aliases = groceryTerm(name)?.names ?? [];
  return Math.max(
    direct,
    ...aliases.map((alias) =>
      alias === q ? 300 : alias.startsWith(q) ? 200 : alias.includes(q) ? 80 : 0,
    ),
  );
}

/** Only an unambiguous section is used; personal category decisions take priority elsewhere. */
export function groceryCategory(name: string, categories: CatalogEntry[]): string | null {
  const n = groceryText(name);
  if (!n) return null;
  let matches = INDEX.filter((term) => term.names.includes(n));
  if (!matches.length) {
    const whole = INDEX.flatMap((term) =>
      term.names
        .filter((alias) => ` ${n} `.includes(` ${alias} `))
        .map((alias) => ({ term, words: alias.split(' ').length })),
    );
    const longest = Math.max(0, ...whole.map((match) => match.words));
    matches = whole.filter((match) => match.words === longest).map((match) => match.term);
  }
  if (!matches.length && n.length >= 3)
    matches = INDEX.filter((term) => term.names.some((alias) => alias.startsWith(n)));
  if (!matches.length || new Set(matches.map((term) => term.section)).size !== 1) return null;
  const labels = SECTION_NAMES[matches[0].section].map(groceryText);
  const found = categories.filter((category) =>
    labels.some((label) => groceryText(category.name).includes(label)),
  );
  return found.length === 1 ? found[0].id : null;
}
