#!/usr/bin/env node
/**
 * wiki_parser.js — структурный парсер известных личностей из Wikipedia + Wikidata.
 *
 * Берёт имя человека, находит статью в Wikipedia, подтягивает структурные данные
 * из Wikidata (даты, места, семья, соцсети, бизнес-связи, награды, таймлайн)
 * и складывает всё в один JSON-файл в папку out/.
 *
 * Зависимостей нет — только Node.js 18+.
 *
 * Использование:
 *   node wiki_parser.js "Elon Musk"
 *   node wiki_parser.js --file persons.txt
 *   node wiki_parser.js --file persons.txt --lang en --out out
 */

const fs = require('fs');
const path = require('path');

const USER_AGENT = 'WikiPersonParser/1.0 (educational open-source project; contact: solution@afina.one)';
const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';

// Wikidata property ids, которые мы собираем
const P = {
  image: 'P18',
  birth_date: 'P569',
  death_date: 'P570',
  birth_place: 'P19',
  death_place: 'P20',
  birth_name: 'P1477',
  nickname: 'P1449',
  gender: 'P21',
  citizenship: 'P27',
  languages: 'P1412',
  occupation: 'P106',
  employer: 'P108',
  position_held: 'P39',
  owner_of: 'P1830',
  educated_at: 'P69',
  father: 'P22',
  mother: 'P25',
  spouse: 'P26',
  children: 'P40',
  siblings: 'P3373',
  partner: 'P451',
  net_worth: 'P2218',
  awards: 'P166',
  website: 'P856',
};

const SOCIAL_PROPS = {
  P2002: ['twitter_x', 'https://x.com/{}'],
  P2003: ['instagram', 'https://www.instagram.com/{}'],
  P2013: ['facebook', 'https://www.facebook.com/{}'],
  P2397: ['youtube', 'https://www.youtube.com/channel/{}'],
  P7085: ['tiktok', 'https://www.tiktok.com/@{}'],
  P6634: ['linkedin', 'https://www.linkedin.com/in/{}'],
  P4265: ['reddit', 'https://www.reddit.com/user/{}'],
  P3789: ['telegram', 'https://t.me/{}'],
  P2037: ['github', 'https://github.com/{}'],
  P1902: ['spotify', 'https://open.spotify.com/artist/{}'],
  P2949: ['wikitree', 'https://www.wikitree.com/wiki/{}'],
};

// Файлы-иконки/служебные картинки, которые не считаем "фотками"
const IMAGE_BLACKLIST = /(icon|logo|flag|seal|map|coat[_ ]of[_ ]arms|wiki|symbol|button|padlock|question[_ ]book|commons-|edit-|ambox|crystal|emblem|star[_ ]full)/i;
const IMAGE_OK_EXT = /\.(jpe?g|png|webp)$/i;

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** Читает .env (если есть) — оттуда берётся WIKI_LANG, если не задан флаг --lang. */
function loadEnv(envPath = '.env') {
  const env = {};
  if (!fs.existsSync(envPath)) return env;
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const idx = trimmed.indexOf('=');
    env[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
  }
  return env;
}

// ---------------------------------------------------------------- HTTP слой

async function httpGetJson(url, params = null, retries = 3, timeoutMs = 40000) {
  if (params) url += '?' + new URLSearchParams(params).toString();
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.json();
    } catch (err) {
      lastErr = err;
      await sleep(1500 * (attempt + 1));
    }
  }
  throw new Error(`HTTP failed for ${url.split('?')[0]}: ${lastErr}`);
}

function wikiApi(lang, params) {
  return httpGetJson(`https://${lang}.wikipedia.org/w/api.php`, {
    ...params,
    format: 'json',
    formatversion: '2',
  });
}

// ---------------------------------------------------------------- Wikidata helpers

/** Wikidata time -> строка ISO с учётом точности (год/месяц/день). */
function wdTime(datavalue) {
  const value = datavalue?.value || {};
  const m = /^([+-])(\d+)-(\d{2})-(\d{2})/.exec(value.time || '');
  if (!m) return null;
  let year = parseInt(m[2], 10);
  if (m[1] === '-') year = -year;
  const yearStr = String(Math.abs(year)).padStart(4, '0');
  const sign = year < 0 ? '-' : '';
  const precision = value.precision ?? 11;
  if (precision >= 11) return `${sign}${yearStr}-${m[3]}-${m[4]}`;
  if (precision === 10) return `${sign}${yearStr}-${m[3]}`;
  return `${sign}${yearStr}`;
}

/** Все непустые mainsnak.datavalue по свойству + qualifiers. */
function claimSnaks(claims, pid) {
  return (claims[pid] || [])
    .map((c) => [c.mainsnak?.datavalue, c.qualifiers || {}])
    .filter(([dv]) => dv != null);
}

function claimStrings(claims, pid) {
  const out = [];
  for (const [dv] of claimSnaks(claims, pid)) {
    const val = dv.value;
    if (typeof val === 'string') out.push(val);
    else if (val && typeof val === 'object' && 'text' in val) out.push(val.text);
  }
  return out;
}

function claimEntityIds(claims, pid) {
  return claimSnaks(claims, pid)
    .map(([dv]) => dv.value?.id)
    .filter(Boolean);
}

function claimFirstTime(claims, pid) {
  for (const [dv] of claimSnaks(claims, pid)) {
    const t = wdTime(dv);
    if (t) return t;
  }
  return null;
}

function qualifierTime(qualifiers, pid) {
  for (const snak of qualifiers[pid] || []) {
    if (snak.datavalue) {
      const t = wdTime(snak.datavalue);
      if (t) return t;
    }
  }
  return null;
}

function qualifierEntity(qualifiers, pid) {
  for (const snak of qualifiers[pid] || []) {
    const val = snak.datavalue?.value;
    if (val && typeof val === 'object') return val.id || null;
  }
  return null;
}

/** Пакетно резолвит Q-id -> {label, wikipedia_url}. */
class LabelResolver {
  constructor(lang) {
    this.lang = lang;
    this.ids = new Set();
    this.cache = new Map();
  }

  want(qid) {
    if (qid && !this.cache.has(qid)) this.ids.add(qid);
    return qid || null;
  }

  async resolveAll() {
    const pending = [...this.ids].filter((q) => !this.cache.has(q));
    for (let i = 0; i < pending.length; i += 50) {
      const batch = pending.slice(i, i + 50);
      const data = await httpGetJson('https://www.wikidata.org/w/api.php', {
        action: 'wbgetentities',
        ids: batch.join('|'),
        props: 'labels|sitelinks/urls',
        languages: `${this.lang}|en`,
        sitefilter: `${this.lang}wiki|enwiki`,
        format: 'json',
      });
      for (const [qid, ent] of Object.entries(data.entities || {})) {
        const labels = ent.labels || {};
        const label = (labels[this.lang] || labels.en || {}).value || qid;
        const sitelinks = ent.sitelinks || {};
        const link = (sitelinks[`${this.lang}wiki`] || sitelinks.enwiki || {}).url || null;
        this.cache.set(qid, { label, wikipedia: link });
      }
      await sleep(200);
    }
  }

  entity(qid) {
    const info = this.cache.get(qid) || { label: qid, wikipedia: null };
    return { wikidata_id: qid, name: info.label, wikipedia: info.wikipedia };
  }
}

// ---------------------------------------------------------------- шаги парсинга

/** Имя -> точный заголовок статьи (с обходом редиректов и дизамбигов). */
async function findPage(name, lang) {
  const data = await wikiApi(lang, {
    action: 'query', titles: name, redirects: 1,
    prop: 'pageprops', ppprop: 'wikibase_item|disambiguation',
  });
  const page = (data.query?.pages || [])[0] || {};
  if (page.title && !page.missing && !('disambiguation' in (page.pageprops || {}))) {
    return page.title;
  }
  const search = await wikiApi(lang, { action: 'query', list: 'search', srsearch: name, srlimit: 1 });
  const hits = search.query?.search || [];
  if (!hits.length) throw new Error(`Wikipedia (${lang}) не нашла статью по запросу: "${name}"`);
  return hits[0].title;
}

/** Полный текст, URL, wikibase id, список картинок страницы. */
async function fetchPageCore(title, lang) {
  const data = await wikiApi(lang, {
    action: 'query', titles: title, redirects: 1,
    prop: 'extracts|pageprops|info|images|langlinks',
    explaintext: 1, inprop: 'url', imlimit: '50',
    lllimit: '20', ppprop: 'wikibase_item',
  });
  const page = data.query.pages[0];
  const langlinks = {};
  for (const ll of page.langlinks || []) langlinks[ll.lang] = ll.url || ll.title;
  return {
    title: page.title,
    url: page.fullurl || null,
    wikidata_id: page.pageprops?.wikibase_item || null,
    full_text: page.extract || '',
    image_files: (page.images || []).map((img) => img.title),
    langlinks,
  };
}

async function fetchSummary(title, lang) {
  const safe = encodeURIComponent(title.replace(/ /g, '_'));
  try {
    const data = await httpGetJson(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${safe}`);
    return {
      description: data.description || null,
      summary: data.extract || null,
      thumbnail: (data.originalimage || data.thumbnail || {}).source || null,
    };
  } catch {
    return { description: null, summary: null, thumbnail: null };
  }
}

/** File:Xxx.jpg -> прямые URL, отфильтровав иконки и служебное. */
async function fetchImageUrls(fileTitles, lang, limit = 10) {
  const good = fileTitles
    .filter((ft) => {
      const base = ft.split(':').slice(1).join(':');
      return IMAGE_OK_EXT.test(base) && !IMAGE_BLACKLIST.test(base);
    })
    .slice(0, limit);
  if (!good.length) return [];
  const data = await wikiApi(lang, {
    action: 'query', titles: good.join('|'),
    prop: 'imageinfo', iiprop: 'url|size',
  });
  const urls = [];
  for (const page of data.query?.pages || []) {
    for (const info of page.imageinfo || []) {
      if (info.url) {
        urls.push({ file: page.title, url: info.url, width: info.width ?? null, height: info.height ?? null });
      }
    }
  }
  return urls;
}

/** Похожие статьи (morelike) — хорошая перелинковка вокруг человека. */
async function fetchRelatedPages(title, lang, limit = 12) {
  try {
    const data = await wikiApi(lang, {
      action: 'query', list: 'search',
      srsearch: `morelike:${title}`, srlimit: String(limit),
    });
    return (data.query?.search || []).map((hit) => ({
      title: hit.title,
      url: `https://${lang}.wikipedia.org/wiki/` + encodeURIComponent(hit.title.replace(/ /g, '_')),
    }));
  } catch {
    return [];
  }
}

async function fetchWikidataEntity(qid) {
  const data = await httpGetJson(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`);
  return data.entities[qid];
}

/** SPARQL: где человек основатель / CEO / владелец / председатель / член совета. */
async function fetchBusinessRelations(qid, lang) {
  const query = `
SELECT ?rel ?item ?itemLabel ?inception ?article WHERE {
  VALUES ?person { wd:${qid} }
  { ?item wdt:P112 ?person . BIND("founded" AS ?rel) }
  UNION { ?item wdt:P169 ?person . BIND("ceo_of" AS ?rel) }
  UNION { ?item wdt:P127 ?person . BIND("owned_by_them" AS ?rel) }
  UNION { ?item wdt:P488 ?person . BIND("chairperson_of" AS ?rel) }
  UNION { ?item wdt:P3320 ?person . BIND("board_member_of" AS ?rel) }
  OPTIONAL { ?item wdt:P571 ?inception }
  OPTIONAL { ?article schema:about ?item ;
             schema:isPartOf <https://${lang}.wikipedia.org/> }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "${lang},en". }
}
LIMIT 200`;
  let data;
  try {
    data = await httpGetJson(SPARQL_ENDPOINT, { query, format: 'json' });
  } catch (err) {
    console.error(`    ! SPARQL недоступен (${err.message}), бизнес-связи будут только из claims`);
    return {};
  }
  const relations = {};
  for (const row of data.results?.bindings || []) {
    const rel = row.rel.value;
    const entry = {
      name: row.itemLabel?.value ?? null,
      wikidata_id: row.item.value.split('/').pop(),
      wikipedia: row.article?.value ?? null,
      inception: (row.inception?.value || '').slice(0, 10) || null,
    };
    relations[rel] ??= [];
    if (!relations[rel].some((e) => e.wikidata_id === entry.wikidata_id)) {
      relations[rel].push(entry);
    }
  }
  return relations;
}

// ---------------------------------------------------------------- сборка персоны

async function parsePerson(name, lang = 'en') {
  console.log('  -> ищу статью…');
  const title = await findPage(name, lang);
  console.log(`  -> статья: ${title}`);
  const core = await fetchPageCore(title, lang);
  const summary = await fetchSummary(title, lang);

  const qid = core.wikidata_id;
  let claims = {};
  let entity = {};
  if (qid) {
    console.log(`  -> Wikidata: ${qid}`);
    entity = await fetchWikidataEntity(qid);
    claims = entity.claims || {};
  }

  const resolver = new LabelResolver(lang);

  // регистрируем все Q-id, которым нужны подписи
  const entityProps = ['birth_place', 'death_place', 'gender', 'citizenship', 'languages',
    'occupation', 'employer', 'educated_at', 'father', 'mother',
    'spouse', 'children', 'siblings', 'partner', 'awards', 'owner_of'];
  const idsByProp = {};
  for (const key of entityProps) {
    idsByProp[key] = claimEntityIds(claims, P[key]).map((q) => resolver.want(q));
  }

  const positionsRaw = [];
  for (const [dv, quals] of claimSnaks(claims, P.position_held)) {
    const val = dv.value;
    if (!val || typeof val !== 'object' || !val.id) continue;
    positionsRaw.push({
      position: resolver.want(val.id),
      of: resolver.want(qualifierEntity(quals, 'P642')),
      start: qualifierTime(quals, 'P580'),
      end: qualifierTime(quals, 'P582'),
    });
  }

  let netWorth = null;
  for (const [dv] of claimSnaks(claims, P.net_worth)) {
    const val = dv.value;
    if (val && typeof val === 'object' && val.amount) {
      const unit = val.unit || '';
      const unitId = unit.startsWith('http') ? unit.split('/').pop() : null;
      netWorth = { amount: val.amount.replace(/^\+/, ''), currency: resolver.want(unitId) };
      break;
    }
  }

  console.log('  -> резолвлю подписи сущностей…');
  await resolver.resolveAll();

  const ents = (key) => (idsByProp[key] || []).map((q) => resolver.entity(q));
  const firstEnt = (key) => ents(key)[0] || null;

  const positions = positionsRaw.map((pos) => ({
    title: pos.position ? resolver.entity(pos.position).name : null,
    of: pos.of ? resolver.entity(pos.of) : null,
    start: pos.start,
    end: pos.end,
  }));

  if (netWorth && netWorth.currency) {
    netWorth.currency = resolver.entity(netWorth.currency).name;
  }

  const social = {};
  for (const [pid, [key, urlTpl]] of Object.entries(SOCIAL_PROPS)) {
    const handles = claimStrings(claims, pid);
    if (handles.length) {
      social[key] = handles.map((h) => ({ handle: h, url: urlTpl.replace('{}', encodeURIComponent(h)) }));
    }
  }
  const websites = claimStrings(claims, P.website);
  if (websites.length) social.official_website = websites;

  console.log('  -> собираю фото…');
  const photos = await fetchImageUrls(core.image_files, lang);
  let mainPhoto = summary.thumbnail;
  if (!mainPhoto) {
    const p18 = claimStrings(claims, P.image);
    if (p18.length) {
      mainPhoto = 'https://commons.wikimedia.org/wiki/Special:FilePath/'
        + encodeURIComponent(p18[0].replace(/ /g, '_'));
    }
  }

  const business = qid ? await fetchBusinessRelations(qid, lang) : {};
  const relatedPages = await fetchRelatedPages(title, lang);

  // --- таймлайн: события с датами, отсортированные хронологически
  const timeline = [];
  const birthDate = claimFirstTime(claims, P.birth_date);
  const deathDate = claimFirstTime(claims, P.death_date);
  if (birthDate) timeline.push({ date: birthDate, event: 'birth', details: null });
  for (const pos of positions) {
    const detail = (pos.title || '') + (pos.of ? ` — ${pos.of.name}` : '');
    if (pos.start) timeline.push({ date: pos.start, event: 'position_start', details: detail });
    if (pos.end) timeline.push({ date: pos.end, event: 'position_end', details: detail });
  }
  for (const company of business.founded || []) {
    if (company.inception) {
      timeline.push({ date: company.inception, event: 'founded_company', details: company.name });
    }
  }
  if (deathDate) timeline.push({ date: deathDate, event: 'death', details: null });
  timeline.sort((a, b) => a.date.localeCompare(b.date));

  const aliasesRaw = entity.aliases || {};
  const aliases = (aliasesRaw[lang] || aliasesRaw.en || []).map((a) => a.value);

  return {
    query: name,
    source: {
      wikipedia: core.url,
      wikipedia_lang: lang,
      wikidata: qid ? `https://www.wikidata.org/wiki/${qid}` : null,
      wikidata_id: qid,
      fetched_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    },
    name: {
      common: core.title,
      full_birth_name: claimStrings(claims, P.birth_name)[0] ?? null,
      nicknames: claimStrings(claims, P.nickname),
      aliases: aliases.slice(0, 15),
      short_description: summary.description,
    },
    personal: {
      gender: firstEnt('gender')?.name ?? null,
      birth: { date: birthDate, place: firstEnt('birth_place') },
      death: deathDate ? { date: deathDate, place: firstEnt('death_place') } : null,
      citizenship: ents('citizenship').map((e) => e.name),
      languages: ents('languages').map((e) => e.name),
      net_worth: netWorth,
    },
    career: {
      occupations: ents('occupation').map((e) => e.name),
      employers: ents('employer'),
      positions_held: positions,
      business: {
        founded: business.founded || [],
        ceo_of: business.ceo_of || [],
        chairperson_of: business.chairperson_of || [],
        board_member_of: business.board_member_of || [],
        owner_of: [...ents('owner_of'), ...(business.owned_by_them || [])],
      },
    },
    education: ents('educated_at'),
    family: {
      father: firstEnt('father'),
      mother: firstEnt('mother'),
      spouses: ents('spouse'),
      partners: ents('partner'),
      children: ents('children'),
      siblings: ents('siblings'),
    },
    awards: ents('awards').map((e) => e.name).slice(0, 20),
    social,
    photos: {
      main: mainPhoto,
      additional: photos,
    },
    biography: {
      summary: summary.summary,
      full_text: core.full_text,
      rewrites: [],
    },
    timeline,
    related_links: {
      similar_wikipedia_pages: relatedPages,
      other_languages: core.langlinks,
    },
  };
}

function slugify(name) {
  const slug = name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
  return slug || 'person';
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const args = { names: [], file: null, lang: null, out: 'out' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') args.file = argv[++i];
    else if (a === '--lang') args.lang = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log('Использование: node wiki_parser.js "Имя" [...] [--file persons.txt] [--lang en] [--out out]');
      process.exit(0);
    } else args.names.push(a);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // приоритет: --lang > WIKI_LANG из .env > en
  const lang = args.lang || loadEnv().WIKI_LANG || 'en';

  const names = [...args.names];
  if (args.file) {
    for (const line of fs.readFileSync(args.file, 'utf-8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) names.push(trimmed);
    }
  }
  if (!names.length) {
    console.error('Укажите имя или --file persons.txt');
    process.exit(2);
  }

  fs.mkdirSync(args.out, { recursive: true });

  let ok = 0;
  const failed = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    console.log(`[${i + 1}/${names.length}] ${name} (wiki: ${lang})`);
    try {
      const person = await parsePerson(name, lang);
      const filePath = path.join(args.out, `${slugify(name)}.json`);
      fs.writeFileSync(filePath, JSON.stringify(person, null, 2), 'utf-8');
      console.log(`  ✓ сохранено: ${filePath}`);
      ok++;
    } catch (err) {
      console.error(`  ✗ ошибка: ${err.message}`);
      failed.push(name);
    }
    await sleep(500); // вежливая пауза для API
  }

  console.log(`\nГотово: ${ok}/${names.length} успешно.`);
  if (failed.length) {
    console.log('Не получилось: ' + failed.join(', '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
