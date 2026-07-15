#!/usr/bin/env node
/**
 * rewrite_bio.js — реврайт биографий из out/*.json через LLM, выбранную в .env.
 *
 * Правила:
 *   - Оригинал биографии НИКОГДА не трогается (biography.summary / biography.full_text).
 *   - Каждый реврайт добавляется в biography.rewrites[] с пометкой модели и даты.
 *   - Файлы, уже обработанные ЭТОЙ ЖЕ моделью, пропускаются — так можно гонять
 *     разные модели по одним и тем же файлам и сравнивать результат.
 *   - --force перезаписывает реврайт текущей модели заново.
 *   - Ответ, обрезанный лимитом токенов (stop_reason=max_tokens / finish_reason=length),
 *     НЕ сохраняется — это ошибка, а не результат. Лечится увеличением MAX_TOKENS.
 *
 * Зависимостей нет — только Node.js 18+.
 *
 * Использование:
 *   cp .env.example .env   # вписать провайдера, модель и ключ
 *   node rewrite_bio.js
 *   node rewrite_bio.js --dir out --only musk --force
 */

const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// ---------------------------------------------------------------- .env

function loadEnv(envPath = '.env') {
  if (!fs.existsSync(envPath)) {
    exit('Нет файла .env — скопируйте .env.example в .env и заполните его.');
  }
  const env = {};
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const idx = trimmed.indexOf('=');
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    value = value.replace(/^["']|["']$/g, '');
    env[key] = value;
  }
  return env;
}

function exit(message) {
  console.error(message);
  process.exit(1);
}

const PROVIDER_KEY_VARS = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  custom: 'CUSTOM_API_KEY',
};

/**
 * Ключ конкретного провайдера (OPENAI_API_KEY и т.п.) приоритетнее общего API_KEY.
 * Так можно держать в .env ключи сразу нескольких провайдеров и переключаться,
 * меняя только PROVIDER и MODEL.
 */
function resolveApiKey(env) {
  const provider = (env.PROVIDER || 'openai').toLowerCase();
  const specific = env[PROVIDER_KEY_VARS[provider] || ''] || '';
  const key = specific || env.API_KEY || '';
  if (!key || key.startsWith('sk-...') || key.startsWith('sk-ant-...') || key === '...') {
    exit(`В .env нет ключа для провайдера "${provider}": задайте `
      + `${PROVIDER_KEY_VARS[provider] || 'API_KEY'} или API_KEY`);
  }
  env.API_KEY = key;
  return key;
}

// ---------------------------------------------------------------- LLM клиенты

async function httpPostJson(url, payload, headers, timeoutMs = 180000) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    const body = (await resp.text()).slice(0, 500);
    throw new Error(`API ${resp.status}: ${body}`);
  }
  return resp.json();
}

/** OpenAI / OpenRouter / любой OpenAI-совместимый endpoint (BASE_URL). */
async function callOpenAICompatible(env, system, user) {
  const defaults = { openai: 'https://api.openai.com', openrouter: 'https://openrouter.ai/api' };
  const base = env.BASE_URL || defaults[(env.PROVIDER || 'openai').toLowerCase()] || 'https://api.openai.com';
  const payload = {
    model: env.MODEL,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
  // temperature шлём только если задана явно — новые модели её не принимают
  if (env.TEMPERATURE) payload.temperature = parseFloat(env.TEMPERATURE);
  if (env.MAX_TOKENS) payload.max_tokens = parseInt(env.MAX_TOKENS, 10);
  const data = await httpPostJson(
    base.replace(/\/+$/, '') + '/v1/chat/completions',
    payload,
    { Authorization: `Bearer ${env.API_KEY}` },
  );
  const choice = data.choices[0];
  return { text: choice.message.content, truncated: choice.finish_reason === 'length' };
}

async function callAnthropic(env, system, user) {
  const base = env.BASE_URL || 'https://api.anthropic.com';
  // ВАЖНО: у современных моделей в max_tokens входят и «thinking»-токены,
  // поэтому лимит нужен с запасом — иначе текст обрежется на полуслове.
  const payload = {
    model: env.MODEL,
    max_tokens: parseInt(env.MAX_TOKENS || '8000', 10),
    system,
    messages: [{ role: 'user', content: user }],
  };
  // temperature шлём только если задана явно — новые модели её не принимают
  if (env.TEMPERATURE) payload.temperature = parseFloat(env.TEMPERATURE);
  const data = await httpPostJson(
    base.replace(/\/+$/, '') + '/v1/messages',
    payload,
    { 'x-api-key': env.API_KEY, 'anthropic-version': '2023-06-01' },
  );
  return {
    text: (data.content || []).map((block) => block.text || '').join(''),
    truncated: data.stop_reason === 'max_tokens',
  };
}

function rewriteText(env, personName, bioText) {
  const lang = env.REWRITE_LANG || 'ru';
  const style = env.REWRITE_STYLE || 'живой, увлекательный журнальный стиль';
  const system =
    'Ты — талантливый биограф. Тебе дают сухой энциклопедический текст, '
    + 'а ты переписываешь его своими словами, сохраняя ВСЕ факты, даты и имена. '
    + `Стиль: ${style}. Язык ответа: ${lang}. `
    + 'Не добавляй фактов, которых нет в исходнике. Отвечай только текстом биографии.';
  const user = `Перепиши биографию человека по имени ${personName}:\n\n${bioText}`;
  if ((env.PROVIDER || 'openai').toLowerCase() === 'anthropic') {
    return callAnthropic(env, system, user);
  }
  return callOpenAICompatible(env, system, user);
}

// ---------------------------------------------------------------- основной цикл

async function processFile(filePath, env, force) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  const bio = data.biography || {};
  const original = bio.full_text || bio.summary;
  if (!original) return 'skip_no_bio';

  const model = env.MODEL;
  bio.rewrites ??= [];
  const already = bio.rewrites.some((r) => r.model === model);
  if (already && !force) return 'skip_done';

  const maxChars = parseInt(env.REWRITE_MAX_CHARS || '12000', 10);
  const sourceText = original.slice(0, maxChars);
  const name = data.name?.common || data.query || path.basename(filePath, '.json');

  const result = await rewriteText(env, name, sourceText);
  const newText = result.text.trim();
  if (!newText) return 'error_empty';
  // Обрезанный лимитом ответ не сохраняем — при следующем запуске файл
  // не будет считаться обработанным и реврайт повторится.
  if (result.truncated) return 'error_truncated';

  const entry = {
    model,
    provider: env.PROVIDER || 'openai',
    rewritten_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    source_chars_used: sourceText.length,
    text: newText,
  };
  if (already) { // --force: заменяем реврайт этой модели
    bio.rewrites = bio.rewrites.filter((r) => r.model !== model);
  }
  bio.rewrites.push(entry);
  data.biography = bio;

  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
  return 'ok';
}

function parseArgs(argv) {
  const args = { dir: 'out', env: '.env', force: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') args.dir = argv[++i];
    else if (a === '--env') args.env = argv[++i];
    else if (a === '--force') args.force = true;
    else if (a === '--only') args.only = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log('Использование: node rewrite_bio.js [--dir out] [--env .env] [--only имя] [--force]');
      process.exit(0);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const env = loadEnv(args.env);
  if (!env.MODEL) exit('В .env не задан MODEL');
  resolveApiKey(env);

  let files = fs.readdirSync(args.dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => path.join(args.dir, f));
  if (args.only) {
    files = files.filter((f) => path.basename(f).toLowerCase().includes(args.only.toLowerCase()));
  }
  if (!files.length) {
    exit(`В папке ${args.dir}/ нет подходящих JSON — сначала запустите wiki_parser.js`);
  }

  console.log(`Модель: ${env.MODEL} (provider: ${env.PROVIDER || 'openai'})`);
  const stats = { ok: 0, skip: 0, error: 0 };
  for (const filePath of files) {
    const name = path.basename(filePath);
    let result;
    try {
      result = await processFile(filePath, env, args.force);
    } catch (err) {
      console.error(`  ✗ ${name}: ${err.message}`);
      stats.error++;
      continue;
    }
    if (result === 'ok') {
      console.log(`  ✓ ${name}: биография переписана`);
      stats.ok++;
    } else if (result === 'skip_done') {
      console.log(`  – ${name}: уже есть реврайт этой модели (пропуск)`);
      stats.skip++;
    } else if (result === 'skip_no_bio') {
      console.log(`  – ${name}: нет биографии (пропуск)`);
      stats.skip++;
    } else if (result === 'error_truncated') {
      console.error(`  ✗ ${name}: ответ обрезан лимитом токенов — увеличьте MAX_TOKENS в .env и повторите`);
      stats.error++;
    } else {
      console.error(`  ✗ ${name}: модель вернула пустой ответ`);
      stats.error++;
    }
    await sleep(300);
  }

  console.log(`\nИтог: переписано ${stats.ok}, пропущено ${stats.skip}, ошибок ${stats.error}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
