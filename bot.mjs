#!/usr/bin/env node
/**
 * Telegram bot for the job search in core.mjs. It answers only the owner's chat and ignores everyone else.
 *
 *   node bot.mjs setup      ask for the bot token, link your Telegram chat, start the bot in the background
 *   node bot.mjs install    (re)install the background agent only, e.g. after switching Node versions
 *   node bot.mjs uninstall  stop the background bot and remove its macOS launch agent
 *   node bot.mjs            run the bot in the foreground (the background agent runs exactly this;
 *                           do not run both at once: Telegram serves updates to one copy only)
 *
 * In Telegram: /check, /all, /schedule, /help. Automatic checks follow settings.json (default: every
 * 60 minutes from 9:00 to 20:00, Mac local time); /schedule changes it, edits to the file apply too.
 * Scheduled checks stay silent when nothing is new. seen.json is shared with jobs.mjs, so postings
 * already shown in the terminal are not sent again.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { DIR, checkJobs, describe, sleep, timeFormat } from './core.mjs';

const ENV_FILE = path.join(DIR, '.env');
const SETTINGS_FILE = path.join(DIR, 'settings.json');
const AGENT_LABEL = 'local.job-watcher.bot';
const AGENT_FILE = path.join(os.homedir(), 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`);
const LOG_FILE = path.join(os.homedir(), 'Library', 'Logs', 'job-watcher-bot.log');

const DEFAULT_SCHEDULE = { enabled: true, from: 9, to: 20, everyMinutes: 60 };
const MIN_INTERVAL_MINUTES = 15; // LinkedIn throttles frequent guest searches
const STALE_COMMAND_SECONDS = 600; // a command older than this (sent while the Mac slept) is not run
const MESSAGE_LIMIT = 3800; // Telegram allows 4096 characters per message

const COMMANDS = [
  { command: 'check', description: 'Нові вакансії з попередньої перевірки' },
  { command: 'all', description: 'Усі поточні вакансії' },
  { command: 'schedule', description: 'Розклад автоперевірки: /schedule 9-20 60, off, on' },
  { command: 'help', description: 'Що вміє бот' },
];

const log = (...parts) => console.log(new Date().toISOString(), ...parts);
const esc = (text) =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- local files

async function readEnv() {
  try {
    const text = await readFile(ENV_FILE, 'utf8');
    return Object.fromEntries(
      text
        .split('\n')
        .map((line) => line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/))
        .filter(Boolean)
        .map((match) => [match[1], match[2]])
    );
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function writeEnv(env) {
  const text = Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n');
  await writeFile(ENV_FILE, `${text}\n`, { mode: 0o600 });
  await chmod(ENV_FILE, 0o600); // the file may have existed with wider permissions
}

function scheduleProblem({ enabled, from, to, everyMinutes }) {
  if (typeof enabled !== 'boolean') return 'enabled має бути true або false';
  if (![from, to].every((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23) || from > to) {
    return 'години мають бути цілими від 0 до 23, і початок не пізніше кінця';
  }
  if (!Number.isInteger(everyMinutes) || everyMinutes < MIN_INTERVAL_MINUTES || everyMinutes > 1440) {
    return `інтервал має бути від ${MIN_INTERVAL_MINUTES} до 1440 хвилин`;
  }
  return null;
}

async function loadSchedule() {
  let saved = {};
  try {
    saved = JSON.parse(await readFile(SETTINGS_FILE, 'utf8')).schedule ?? {};
  } catch (error) {
    if (error.code !== 'ENOENT') log('settings.json is unreadable, using defaults:', error.message);
  }
  const schedule = { ...DEFAULT_SCHEDULE, ...saved };
  const problem = scheduleProblem(schedule);
  if (!problem) return schedule;
  log(`settings.json: ${problem}; using defaults`);
  return { ...DEFAULT_SCHEDULE };
}

async function saveSchedule(schedule) {
  await writeFile(SETTINGS_FILE, `${JSON.stringify({ schedule }, null, 2)}\n`);
}

// ---------- schedule

/** Check times: every `everyMinutes` from from:00 up to to:00 inclusive, every day, Mac local time. */
function nextSlot({ from, to, everyMinutes }, after) {
  for (let day = 0; day <= 1; day++) {
    const start = new Date(after.getFullYear(), after.getMonth(), after.getDate() + day, from);
    const end = new Date(after.getFullYear(), after.getMonth(), after.getDate() + day, to);
    for (let slot = start; slot <= end; slot = new Date(slot.getTime() + everyMinutes * 60_000)) {
      if (slot > after) return slot;
    }
  }
  return null; // not reached: tomorrow's first slot is always later
}

/** A slot missed while the Mac slept is made up on waking only inside the window. */
function inWindow({ from, to, everyMinutes }, now) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), from);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), to);
  return now >= start && now.getTime() < end.getTime() + everyMinutes * 60_000;
}

function describeSchedule(schedule, nextAt) {
  if (!schedule.enabled) return 'Автоперевірку вимкнено. Увімкнути: /schedule on';
  const { from, to, everyMinutes } = schedule;
  let every = `кожні ${everyMinutes} хв`;
  if (everyMinutes === 60) every = 'щогодини';
  else if (everyMinutes % 60 === 0) every = `кожні ${everyMinutes / 60} год`;
  const next = nextAt ? ` Наступна: ${timeFormat.format(nextAt)}.` : '';
  return `Автоперевірка: ${every} з ${from}:00 до ${to}:00 (час Mac).${next}`;
}

function helpText(schedule, nextAt) {
  return [
    'Шукаю нові вакансії за пошуками з searches.txt.',
    '',
    '/check — нові вакансії з попередньої перевірки',
    '/all — усі поточні вакансії',
    '/schedule — розклад; змінити: /schedule 9-20 60 (години з–по, інтервал у хв), /schedule off, /schedule on',
    '',
    esc(describeSchedule(schedule, nextAt)),
    'Під час автоперевірки пишу, лише коли є нові вакансії.',
  ].join('\n');
}

// ---------- Telegram

function telegramApi(token) {
  return async function call(method, params = {}, timeoutMs = 30_000) {
    let res;
    try {
      res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Never let the request URL (it holds the token) reach a log or a message.
      throw new Error(`Telegram ${method}: ${error.cause?.code ?? error.name}`);
    }
    const body = await res.json().catch(() => ({}));
    if (!body.ok) {
      const error = new Error(`Telegram ${method}: ${body.description ?? `HTTP ${res.status}`}`);
      error.status = res.status;
      error.retryAfter = body.parameters?.retry_after;
      throw error;
    }
    return body.result;
  };
}

function resultMessages(result, { showAll, withWarnings }) {
  const previous = result.previousRun ? timeFormat.format(result.previousRun) : null;
  const lines = [];
  if (result.firstRun) {
    lines.push(`<b>Перший запуск:</b> усі ${result.found} поточних вакансій. Далі надсилатиму лише нові.`);
  } else if (showAll) {
    const fresh = result.freshCount ? `, з них нових 🆕 ${result.freshCount}` : '';
    lines.push(`<b>Усі поточні вакансії: ${result.found}</b>${fresh}`);
  } else if (result.freshCount) {
    lines.push(`<b>🆕 Нових вакансій: ${result.freshCount}</b> (з ${previous})`);
  } else {
    lines.push(`Нових вакансій з попередньої перевірки (${previous}) немає.`);
  }

  for (const group of result.groups) {
    lines.push('', `<b>${esc(group.label)}</b> (${group.jobs.length})`);
    for (const job of group.jobs) {
      const meta = describe(job);
      const mark = showAll && job.isNew ? '🆕' : '•';
      lines.push(`${mark} <a href="${esc(job.url)}">${esc(job.title || job.url)}</a>${meta ? ` — ${esc(meta)}` : ''}`);
    }
  }
  if (withWarnings && result.warnings.length) {
    lines.push('', ...result.warnings.map((warning) => `⚠️ ${esc(warning)}`));
  }

  const messages = [''];
  for (const line of lines) {
    const current = messages.at(-1);
    if (current && current.length + line.length + 1 > MESSAGE_LIMIT) messages.push(line);
    else messages[messages.length - 1] = current ? `${current}\n${line}` : line;
  }
  return messages.filter((message) => message.trim());
}

// ---------- the bot

async function runBot() {
  const env = await readEnv();
  const ownerChatId = Number(env.TELEGRAM_CHAT_ID);
  if (!env.TELEGRAM_BOT_TOKEN || !ownerChatId) {
    console.error(`Бот не налаштований: запустіть node ${path.join(DIR, 'bot.mjs')} setup`);
    process.exit(1);
  }
  const call = telegramApi(env.TELEGRAM_BOT_TOKEN);

  async function send(text) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call('sendMessage', {
          chat_id: ownerChatId,
          text,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
      } catch (error) {
        const retryable = error.retryAfter || !error.status || error.status >= 500;
        if (attempt >= 3 || !retryable) throw error;
        await sleep((error.retryAfter ?? 3) * 1000);
      }
    }
  }

  let running = false;
  let reportWhenDone = false;
  let lastWarnings = '';

  async function check({ manual = false, showAll = false } = {}) {
    if (running) {
      if (!manual) return;
      if (showAll) return send('Зараз іде перевірка. Спробуйте /all за хвилину.');
      reportWhenDone = true;
      return send('Перевірка вже йде, результат прийде сюди.');
    }
    running = true;
    reportWhenDone = manual;
    try {
      if (manual) await send(showAll ? '🔎 Збираю всі поточні вакансії…' : '🔎 Перевіряю…');
      const result = await checkJobs({ showAll });
      const warnings = result.warnings.join('\n');
      const warningsChanged = warnings !== lastWarnings;
      lastWarnings = warnings;
      log(
        `check (${manual ? 'manual' : 'scheduled'}${showAll ? ', all' : ''}):`,
        `found ${result.found}, new ${result.freshCount}, warnings ${result.warnings.length}`
      );
      const hasNews = result.groups.length > 0;
      // Scheduled checks speak only about news or a problem that was not reported last time.
      if (reportWhenDone || hasNews || (warnings && warningsChanged)) {
        const withWarnings = reportWhenDone || hasNews || warningsChanged;
        for (const message of resultMessages(result, { showAll, withWarnings })) {
          await send(message);
          await sleep(400);
        }
      }
    } catch (error) {
      log('check failed:', error);
      await send(`❌ Перевірка не вдалася: ${esc(error.message)}`).catch(() => {});
    } finally {
      running = false;
      reportWhenDone = false;
    }
  }

  let schedule = await loadSchedule();
  let nextAt = schedule.enabled ? nextSlot(schedule, new Date()) : null;
  await saveSchedule(schedule); // the file always shows what the bot uses, ready to edit

  async function refreshSchedule() {
    const latest = await loadSchedule();
    if (JSON.stringify(latest) === JSON.stringify(schedule)) return;
    schedule = latest;
    nextAt = schedule.enabled ? nextSlot(schedule, new Date()) : null;
    log(`schedule changed: ${describeSchedule(schedule, nextAt)}`);
  }

  async function scheduleCommand(argument) {
    if (!argument) {
      return send(
        `${esc(describeSchedule(schedule, nextAt))}\n\nЗмінити: /schedule 9-20 60 (години з–по, інтервал у хв), /schedule off, /schedule on`
      );
    }
    const next = { ...schedule };
    if (argument === 'off') next.enabled = false;
    else if (argument === 'on') next.enabled = true;
    else {
      const match = argument.match(/^(\d{1,2})\s*-\s*(\d{1,2})(?:\s+(\d+))?$/);
      if (!match) return send('Формат: /schedule 9-20 60, /schedule off або /schedule on');
      Object.assign(next, { enabled: true, from: Number(match[1]), to: Number(match[2]) });
      if (match[3]) next.everyMinutes = Number(match[3]);
    }
    const problem = scheduleProblem(next);
    if (problem) return send(`Не змінено: ${esc(problem)}.`);
    await saveSchedule(next);
    await refreshSchedule();
    return send(`✅ ${esc(describeSchedule(schedule, nextAt))}`);
  }

  async function handle(message) {
    const [rawCommand = '', ...rest] = message.text.trim().split(/\s+/);
    const command = rawCommand.toLowerCase().replace(/@\w+$/, '');
    const argument = rest.join(' ').toLowerCase();
    if (Date.now() / 1000 - message.date > STALE_COMMAND_SECONDS) {
      const sentAt = timeFormat.format(new Date(message.date * 1000));
      return send(`Пропустив ${esc(rawCommand)} від ${sentAt}: Mac тоді спав. Надішліть ще раз, якщо ще актуально.`);
    }
    switch (command) {
      // Checks take up to a minute (LinkedIn waits): they run in the background, other commands in order.
      case '/check':
        check({ manual: true }).catch((error) => log('check failed:', error));
        return undefined;
      case '/all':
        check({ manual: true, showAll: true }).catch((error) => log('check failed:', error));
        return undefined;
      case '/schedule':
        return scheduleCommand(argument);
      case '/start':
      case '/help':
        return send(helpText(schedule, nextAt));
      default:
        return send('Не знаю такої команди. /help — список команд.');
    }
  }

  setInterval(async () => {
    try {
      await refreshSchedule();
      const now = new Date();
      if (!nextAt || now < nextAt) return;
      nextAt = nextSlot(schedule, now); // before the check, so a slow check is not started twice
      if (inWindow(schedule, now)) await check();
      else log('skipped a check missed while the Mac was asleep');
    } catch (error) {
      log('scheduler:', error);
    }
  }, 30_000);

  await call('setMyCommands', { commands: COMMANDS }).catch((error) => log(error.message));
  log(`bot started; ${describeSchedule(schedule, nextAt)}`);

  let offset = 0;
  let failures = 0;
  for (;;) {
    try {
      const updates = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] }, 65_000);
      failures = 0;
      for (const update of updates) {
        offset = update.update_id + 1;
        const message = update.message;
        if (!message?.text) continue;
        if (message.chat.id !== ownerChatId) {
          log(`ignored a message from chat ${message.chat.id}`);
          continue;
        }
        await handle(message).catch((error) => log('command failed:', error));
      }
    } catch (error) {
      failures++;
      log(error.message); // "Conflict" means another copy of the bot is running
      await sleep(Math.min(60_000, 2000 * 2 ** failures));
    }
  }
}

// ---------- setup and the macOS launch agent

const xml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function stopAgent() {
  try {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${AGENT_LABEL}`], { stdio: 'ignore' });
  } catch {
    // not loaded
  }
}

async function installAgent() {
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${xml(path.join(DIR, 'bot.mjs'))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(DIR)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict>
</plist>
`;
  await mkdir(path.dirname(AGENT_FILE), { recursive: true });
  await mkdir(path.dirname(LOG_FILE), { recursive: true });
  await writeFile(AGENT_FILE, plist);
  stopAgent();
  for (let attempt = 0; ; attempt++) {
    try {
      execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, AGENT_FILE], { stdio: 'pipe' });
      return;
    } catch (error) {
      if (attempt >= 4) throw new Error(`launchctl bootstrap failed: ${String(error.stderr ?? error.message).trim()}`);
      await sleep(1000); // bootout finishes asynchronously
    }
  }
}

async function setup() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const env = await readEnv();
    let token = env.TELEGRAM_BOT_TOKEN;
    if (token) {
      console.log('Беру збережений токен з .env (щоб змінити бота, видаліть .env і запустіть setup знову).');
    } else {
      console.log('1. У Telegram відкрийте @BotFather, надішліть /newbot і скопіюйте токен, який він дасть.');
      token = (await rl.question('2. Вставте токен сюди: ')).trim();
    }
    const call = telegramApi(token);
    const me = await call('getMe');
    env.TELEGRAM_BOT_TOKEN = token;
    await writeEnv(env);

    stopAgent(); // a running background copy would take the Start message from us

    const pending = await call('getUpdates', { timeout: 0 });
    let offset = pending.length ? pending.at(-1).update_id + 1 : 0;

    console.log(`\n3. Відкрийте https://t.me/${me.username} і натисніть Start. Чекаю (до 5 хвилин)…`);
    const deadline = Date.now() + 5 * 60_000;
    let owner = null;
    while (!owner && Date.now() < deadline) {
      const updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] }, 45_000);
      for (const update of updates) {
        offset = update.update_id + 1;
        const chat = update.message?.chat;
        if (chat?.type !== 'private') continue;
        const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ');
        const who = `${name}${chat.username ? ` (@${chat.username})` : ''}`;
        const answer = (await rl.question(`   Прийшло повідомлення від ${who}. Це ви? [y/N] `)).trim().toLowerCase();
        if (['y', 'yes', 'т', 'так'].includes(answer)) {
          owner = chat;
          break;
        }
      }
    }
    await call('getUpdates', { offset, timeout: 0 }); // mark the Start message as handled
    if (!owner) throw new Error('не дочекався вашого повідомлення боту; запустіть setup ще раз');

    env.TELEGRAM_CHAT_ID = String(owner.id);
    await writeEnv(env);
    const schedule = await loadSchedule();
    await saveSchedule(schedule);
    await installAgent();
    await call('sendMessage', {
      chat_id: owner.id,
      text: `✅ Бот налаштований і працює на вашому Mac.\n\n${helpText(schedule, nextSlot(schedule, new Date()))}`,
      parse_mode: 'HTML',
    });
    console.log(`\nГотово: бот працює у фоні й запускатиметься разом із macOS. Лог: ${LOG_FILE}`);
  } finally {
    rl.close();
  }
}

export { inWindow, nextSlot, resultMessages, scheduleProblem };

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const command = isEntryPoint ? process.argv[2] : 'imported';
if (command === 'setup') {
  await setup();
} else if (command === 'install') {
  const env = await readEnv();
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw new Error('спершу: node bot.mjs setup');
  await installAgent();
  console.log(`Фоновий бот перевстановлено (Node: ${process.execPath}). Лог: ${LOG_FILE}`);
} else if (command === 'uninstall') {
  stopAgent();
  await rm(AGENT_FILE, { force: true });
  console.log('Фоновий бот зупинено й видалено. Токен і налаштування лишились у .env і settings.json.');
} else if (!command) {
  await runBot();
} else if (command !== 'imported') {
  console.error('Використання: node bot.mjs [setup | install | uninstall]');
  process.exit(1);
}
