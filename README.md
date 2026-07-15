# 🌟 Wiki Person Parser

Лёгкий, но мощный парсер известных личностей из **Wikipedia + Wikidata**.
Задаёте имя человека — получаете один структурный JSON со всем, что о нём знает вики:
имена и прозвища, дата/место рождения, семья, карьера и бизнес (кто где CEO, что основал,
чем владеет), соцсети, фотографии, полная биография, награды, таймлайн жизни и перелинковка
на связанные статьи.

**Без единой зависимости** — только Node.js 18+. Никаких `npm install`, скачал и запустил.

```
wiki/
├── wiki_parser.js    # основной парсер: имя → out/<имя>.json
├── rewrite_bio.js    # реврайт биографий через LLM из .env
├── persons.txt       # список из 20 самых известных личностей
├── .env.example      # шаблон настроек для реврайта
└── out/              # сюда падают готовые JSON
```

---

## 🚀 Быстрый старт

```bash
# один человек
node wiki_parser.js "Elon Musk"

# несколько сразу
node wiki_parser.js "Steve Jobs" "Taylor Swift"

# весь список из файла (по одному имени в строке, # — комментарий)
node wiki_parser.js --file persons.txt
```

Результат — файлы вида `out/elon_musk.json`.

### Опции

| Опция | По умолчанию | Что делает |
|---|---|---|
| `--file persons.txt` | — | взять имена из файла |
| `--lang en` | `WIKI_LANG` из `.env`, иначе `en` | язык Wikipedia (`ru`, `de`, `es`, …) |
| `--out out` | `out` | папка для результатов |

Язык удобно один раз задать в `.env` (`WIKI_LANG=ru`) — а флаг `--lang` использовать,
когда нужно разово спарсить на другом языке: переданный флаг всегда в приоритете.

> 💡 Совет: английская вики почти всегда самая полная, даже для неанглоязычных
> знаменитостей. Структурные данные идут из Wikidata и не зависят от языка.

---

## 📦 Структура JSON

```jsonc
{
  "query": "Elon Musk",              // что вы искали
  "source": {                        // откуда взято + когда
    "wikipedia": "https://en.wikipedia.org/wiki/Elon_Musk",
    "wikidata": "https://www.wikidata.org/wiki/Q317521",
    "fetched_at": "2026-07-14T12:00:00Z"
  },
  "name": {
    "common": "Elon Musk",           // общепринятое имя
    "full_birth_name": "...",        // полное имя при рождении (если есть)
    "nicknames": [],                 // погоняла :)
    "aliases": [],                   // альтернативные написания
    "short_description": "Businessman ..."
  },
  "personal": {
    "gender": "male",
    "birth": { "date": "1971-06-28", "place": { "name": "Pretoria", "wikipedia": "..." } },
    "death": null,                   // или { date, place }
    "citizenship": ["South Africa", "Canada", "United States"],
    "languages": ["English"],
    "net_worth": { "amount": "...", "currency": "United States dollar" }
  },
  "career": {
    "occupations": ["entrepreneur", "engineer", "..."],
    "employers": [ { "name": "...", "wikipedia": "..." } ],
    "positions_held": [              // должности с датами (кусок таймлайна)
      { "title": "chief executive officer", "of": {...}, "start": "2008-10", "end": null }
    ],
    "business": {                    // бизнес-граф из Wikidata (SPARQL)
      "founded":  [ { "name": "SpaceX", "inception": "2002-03-14", "wikipedia": "..." } ],
      "ceo_of":   [ ... ],
      "chairperson_of": [ ... ],
      "board_member_of": [ ... ],
      "owner_of": [ ... ]
    }
  },
  "education": [ { "name": "University of Pennsylvania", "wikipedia": "..." } ],
  "family": {                        // все ссылки — на статьи этих людей
    "father": {...}, "mother": {...},
    "spouses": [...], "partners": [...], "children": [...], "siblings": [...]
  },
  "awards": ["..."],
  "social": {                        // хендл + готовый URL
    "twitter_x":  [ { "handle": "elonmusk", "url": "https://x.com/elonmusk" } ],
    "instagram":  [...], "facebook": [...], "youtube": [...], "tiktok": [...],
    "linkedin": [...], "github": [...], "telegram": [...],
    "official_website": ["https://..."]
  },
  "photos": {
    "main": "https://...jpg",        // главное фото
    "additional": [                  // до 10 доп. фото со страницы (прямые URL)
      { "file": "File:...", "url": "https://...", "width": 3000, "height": 2000 }
    ]
  },
  "biography": {
    "summary": "...",                // короткая выжимка
    "full_text": "...",              // ПОЛНЫЙ текст статьи (plain text)
    "rewrites": []                   // сюда rewrite_bio.js складывает реврайты
  },
  "timeline": [                      // хронология жизни, отсортирована по датам
    { "date": "1971-06-28", "event": "birth", "details": null },
    { "date": "2002-03-14", "event": "founded_company", "details": "SpaceX" },
    { "date": "2008-10",    "event": "position_start", "details": "CEO — Tesla" }
  ],
  "related_links": {
    "similar_wikipedia_pages": [...], // перелинковка: похожие/связанные статьи
    "other_languages": { "ru": "https://ru.wikipedia.org/wiki/..." }
  }
}
```

---

## ✍️ Реврайт биографий через LLM (`rewrite_bio.js`)

Отдельный скрипт переписывает биографии из готовых JSON выбранной вами моделью.
Подходит для тестов «какая модель пишет лучше».

### Настройка

```bash
cp .env.example .env
# откройте .env и впишите провайдера, модель и ключ
```

Поддерживаются:
- **OpenAI** (`PROVIDER=openai`) — gpt-4o, gpt-4o-mini, …
- **Anthropic** (`PROVIDER=anthropic`) — claude-sonnet-5, …
- **OpenRouter** (`PROVIDER=openrouter`) — сотни моделей одним ключом
- **Любой OpenAI-совместимый API** (`PROVIDER=custom` + `BASE_URL`) — Ollama, LM Studio, vLLM…

**Ключи.** В `.env` можно держать ключи сразу нескольких провайдеров:
`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `CUSTOM_API_KEY` —
скрипт сам возьмёт тот, что соответствует `PROVIDER`. Переключение на другую
модель = поменять две строки (`PROVIDER` + `MODEL`), ключи трогать не нужно.
Есть и универсальный `API_KEY` — он используется, если провайдерский не задан.

> ⚠️ Реальные ключи — **только в `.env`** (он в `.gitignore`).
> В `.env.example` — только заглушки: этот файл публикуется вместе с проектом.

Дополнительно в `.env` можно задать язык (`REWRITE_LANG`), стиль (`REWRITE_STYLE`),
лимит исходного текста (`REWRITE_MAX_CHARS`), `TEMPERATURE` (шлётся только если
задана — новые модели её не принимают) и `MAX_TOKENS`.

> ⚠️ **Про `MAX_TOKENS`.** У современных моделей (Claude Sonnet 5 и новее) в лимит
> ответа входят и внутренние «thinking»-токены, поэтому ставьте его с запасом —
> по умолчанию скрипт использует **8000**. С лимитом 4000 биографии обрезались на
> полуслове. Скрипт проверяет `stop_reason` / `finish_reason`: обрезанный лимитом
> ответ **не сохраняется**, а в консоль выводится ошибка с подсказкой увеличить
> `MAX_TOKENS` — такой файл будет переделан при следующем запуске.

### Запуск

```bash
node rewrite_bio.js                  # обработать всё в out/
node rewrite_bio.js --dir out        # явно указать папку
node rewrite_bio.js --only musk      # только файлы с "musk" в имени (тест на одном)
node rewrite_bio.js --force          # переделать даже уже обработанные
```

### Как это устроено (важно!)

- **Оригинал не трогается никогда.** `biography.summary` и `biography.full_text`
  остаются как есть — реврайт добавляется рядом.
- Каждый реврайт — запись в `biography.rewrites[]` с пометкой:

  ```json
  {
    "model": "claude-sonnet-5",
    "provider": "anthropic",
    "rewritten_at": "2026-07-14T13:00:00Z",
    "source_chars_used": 12000,
    "text": "переписанная биография…"
  }
  ```

- **Пропуск обработанных:** файл, уже переписанный *этой же моделью*, пропускается.
  Поменяли `MODEL` в `.env` → скрипт пройдёт по тем же файлам ещё раз и добавит
  второй реврайт рядом с первым. Так удобно сравнивать модели на одном материале.
- **Защита от обрезки:** если модель упёрлась в `MAX_TOKENS` (ответ оборван),
  реврайт не сохраняется и файл останется «необработанным» — перезапуск скрипта
  повторит его автоматически, `--force` не нужен.
- `--force` — переписать заново текущей моделью (старый реврайт этой модели заменяется).

### Сколько это стоит

Ориентир по `claude-sonnet-5`: одна биография (~12 000 символов исходника) — это
~4 200 токенов входа и ~3 500 токенов ответа, то есть **~$0.04–0.07 за реврайт**
(интро-тариф $2/$10 за 1M токенов; по стандартному $3/$15 — примерно в полтора раза
дороже). Пачка из 20 личностей обходится около **$1**.

---

## 🔁 Типовой сценарий работы

```bash
# 1. Собрать данные
node wiki_parser.js --file persons.txt

# 2. Настроить модель
cp .env.example .env && nano .env

# 3. Реврайт первой моделью
node rewrite_bio.js

# 4. Сменить MODEL в .env на другую и прогнать ещё раз — реврайты лягут рядом
node rewrite_bio.js
```

---

## ❓ FAQ

**Что нужно для запуска?** Только Node.js 18+ (используется встроенный `fetch`).
Проверить: `node --version`.

**Откуда данные?** Тексты и фото — Wikipedia API; структура (даты, семья, соцсети,
бизнес-связи) — Wikidata (включая SPARQL-запросы к query.wikidata.org).

**Человек не находится.** Проверьте написание, попробуйте английский вариант имени
или другой `--lang`. Парсер сам обходит редиректы и страницы-неоднозначности.

**Можно не только людей?** Формально да — компанию или город парсер тоже съест,
но структура полей заточена под персон.

**Rate limits?** Между людьми стоит вежливая пауза 500 мс (`sleep(500)` в конце
`main()` в `wiki_parser.js`); для списков в сотни имён её стоит увеличить,
чтобы не злить API.

**Лицензия данных:** контент Wikipedia/Wikidata — CC BY-SA / CC0, не забывайте
указывать источник при публикации.

Сделано с ❤️ как подарок сообществу. Пользуйтесь!
