#!/usr/bin/env node
/**
 * One check for GitHub Actions (.github/workflows/check.yml): runs the searches and sends what is new
 * to Telegram.
 *
 * Scheduled runs (every half hour) check only between `from`:00 and `to`:59 in settings.json's timezone. Each
 * one answers; with nothing new the "no new postings" message comes without a sound, so the owner sees
 * the bot is alive without being disturbed. In scheduled runs a site problem is reported once, after it
 * repeated in REPORT_AFTER_RUNS checks in a row: LinkedIn often answers 429 to GitHub's servers once and
 * then recovers. A manual run always checks and shows every problem. Postings are remembered only after
 * Telegram accepted the messages.
 *
 * Env: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (repository secrets); MANUAL=true for a manual run;
 * SHOW_ALL=true to send every current posting.
 * Without the Telegram secrets it prints the result and remembers nothing.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const NOTIFY_STATE_FILE = path.join(DIR, 'notify.json'); // how many checks in a row each problem lasts
const REPORT_AFTER_RUNS = 3;

export function settingsProblem({ enabled, timezone, from, to }) {
  if (typeof enabled !== 'boolean') return '"enabled" має бути true або false';
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    return `"timezone" "${timezone}" не існує; приклад: "Europe/Kyiv"`;
  }
  if (![from, to].every((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23) || from > to) {
    return '"from" і "to" мають бути годинами від 0 до 23, і "from" не пізніше "to"';
  }
  return null;
}

export function localHour(timezone, date = new Date()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }).format(date));
}

async function main() {
  const settings = JSON.parse(await readFile(path.join(DIR, 'settings.json'), 'utf8'));
  const problem = settingsProblem(settings);
  if (problem) throw new Error(`settings.json: ${problem}`);
  process.env.TZ = settings.timezone; // dates in messages in your time; set before core.mjs builds its formats

  const manual = process.env.MANUAL === 'true';
  const showAll = process.env.SHOW_ALL === 'true';
  const hour = localHour(settings.timezone);
  if (!manual && !settings.enabled) return console.log('Автоперевірку вимкнено в settings.json.');
  if (!manual && (hour < settings.from || hour > settings.to)) {
    return console.log(`Зараз ${hour}:xx (${settings.timezone}), поза ${settings.from}:00–${settings.to}:59: пропускаю.`);
  }

  const { checkJobs } = await import('./core.mjs');
  const { resultMessages, sendMessages, telegramApi } = await import('./telegram.mjs');
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const dryRun = !token || !chatId;

  const result = await checkJobs({ showAll, dryRun, saveLater: true });
  console.log(`Знайдено ${result.found}, нових ${result.freshCount}, попереджень ${result.warnings.length}.`);
  for (const warning of result.warnings) console.log(`⚠ ${warning}`);

  if (dryRun) {
    for (const group of result.groups) {
      console.log(`\n${group.label} (${group.jobs.length})`);
      for (const job of group.jobs) console.log(`  ${job.title}  ${job.url}`);
    }
    return console.log('\nСекретів Telegram немає: показав у лозі, нічого не запамʼятав.');
  }

  let notifyState = {};
  try {
    notifyState = JSON.parse(await readFile(NOTIFY_STATE_FILE, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const streaks = Object.fromEntries(
    result.warnings.map((warning) => [warning, (notifyState.streaks?.[warning] ?? 0) + 1])
  );
  const lasting = result.warnings.filter((warning) => streaks[warning] === REPORT_AFTER_RUNS);
  const hasNews = result.groups.length > 0;

  const call = telegramApi(token);
  const warnings = manual || hasNews ? result.warnings : lasting.map((w) => `${w} (${REPORT_AFTER_RUNS} перевірки поспіль)`);
  const messages = resultMessages({ ...result, warnings }, { showAll });
  // Pressed in Telegram, it goes to the Cloudflare Worker (worker/), which starts a manual run.
  const button = { text: '🔄 Перевірити зараз', callback_data: 'check' };
  const silent = !manual && !hasNews && !lasting.length; // the half-hourly "nothing new"
  try {
    await sendMessages(call, chatId, messages, button, { silent });
  } catch (error) {
    throw new Error(`не вдалося надіслати в Telegram (${error.message}); вакансії прийдуть наступного разу`);
  }
  console.log(`Надіслано повідомлень: ${messages.length}${silent ? ' (без звуку)' : ''}.`);
  await result.save();
  await writeFile(NOTIFY_STATE_FILE, `${JSON.stringify({ streaks }, null, 1)}\n`);
}

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) await main();
