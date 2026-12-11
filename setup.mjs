#!/usr/bin/env node
/**
 * One-time setup on a computer with the GitHub CLI (`gh`) logged in to the repository owner:
 *
 *   node setup.mjs
 *
 * 1. Takes the bot token and your chat id from .env, or asks for the token (from @BotFather) and waits
 *    for you to press Start in the bot.
 * 2. Stops the old Mac bot (launch agent local.job-watcher.bot) if it is installed, so the two do not
 *    both send the same postings.
 * 3. Uploads the local seen.json to the `state` branch if there is none yet, so the first cloud run
 *    does not send every current posting as new.
 * 4. Saves TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID as repository secrets and says hello in Telegram.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, copyFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { telegramApi } from './telegram.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(DIR, '.env');
const OLD_AGENT_LABEL = 'local.job-watcher.bot';
const OLD_AGENT_FILE = path.join(os.homedir(), 'Library', 'LaunchAgents', `${OLD_AGENT_LABEL}.plist`);

const run = (command, args, options = {}) =>
  execFileSync(command, args, { cwd: DIR, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options }).trim();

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
  await chmod(ENV_FILE, 0o600);
}

/** Asks for the token if needed and waits for the owner's Start message to learn the chat id. */
async function linkTelegram(env, rl) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    console.log('У Telegram відкрийте @BotFather, надішліть /newbot і скопіюйте токен, який він дасть.');
    env.TELEGRAM_BOT_TOKEN = (await rl.question('Вставте токен сюди: ')).trim();
  }
  const call = telegramApi(env.TELEGRAM_BOT_TOKEN);
  const me = await call('getMe');
  if (env.TELEGRAM_CHAT_ID) return { call, me };

  const pending = await call('getUpdates', { timeout: 0 });
  let offset = pending.length ? pending.at(-1).update_id + 1 : 0;
  console.log(`Відкрийте https://t.me/${me.username} і натисніть Start. Чекаю (до 5 хвилин)…`);
  const deadline = Date.now() + 5 * 60_000;
  while (!env.TELEGRAM_CHAT_ID && Date.now() < deadline) {
    const updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] }, 45_000);
    for (const update of updates) {
      offset = update.update_id + 1;
      const chat = update.message?.chat;
      if (chat?.type !== 'private') continue;
      const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ');
      const answer = await rl.question(`Прийшло повідомлення від ${name}${chat.username ? ` (@${chat.username})` : ''}. Це ви? [y/N] `);
      if (['y', 'yes', 'т', 'так'].includes(answer.trim().toLowerCase())) {
        env.TELEGRAM_CHAT_ID = String(chat.id);
        break;
      }
    }
  }
  await call('getUpdates', { offset, timeout: 0 }); // mark the Start message as handled
  if (!env.TELEGRAM_CHAT_ID) throw new Error('не дочекався вашого повідомлення боту; запустіть setup ще раз');
  return { call, me };
}

function stopOldMacBot() {
  if (!existsSync(OLD_AGENT_FILE)) return false;
  try {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${OLD_AGENT_LABEL}`], { stdio: 'ignore' });
  } catch {
    // already stopped
  }
  execFileSync('rm', ['-f', OLD_AGENT_FILE]);
  return true;
}

async function uploadStateIfMissing(remote) {
  const seen = path.join(DIR, 'seen.json');
  if (run('git', ['ls-remote', '--heads', 'origin', 'state'])) return 'вже є';
  if (!existsSync(seen)) return 'немає локального seen.json, перший запуск у хмарі надішле всі поточні вакансії';
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'job-state-'));
  try {
    await copyFile(seen, path.join(tmp, 'seen.json'));
    const git = (...args) => run('git', args, { cwd: tmp });
    git('init', '-q', '-b', 'state');
    git('add', 'seen.json');
    git('commit', '-qm', 'Job state from the Mac');
    git('push', '-q', remote, 'state');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return 'завантажено з цього Mac';
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  const repo = run('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']);
  const remote = run('git', ['remote', 'get-url', 'origin']);
  console.log(`Репозиторій: ${repo}`);

  const env = await readEnv();
  const { call, me } = await linkTelegram(env, rl);
  await writeEnv(env);
  console.log(`Бот: @${me.username}`);

  if (stopOldMacBot()) console.log('Бота на Mac зупинено й прибрано з автозапуску.');
  console.log(`Памʼять вакансій у гілці state: ${await uploadStateIfMissing(remote)}.`);

  run('gh', ['secret', 'set', 'TELEGRAM_BOT_TOKEN', '--repo', repo], { input: env.TELEGRAM_BOT_TOKEN });
  run('gh', ['secret', 'set', 'TELEGRAM_CHAT_ID', '--repo', repo], { input: env.TELEGRAM_CHAT_ID });
  console.log('Токен і чат збережено в секретах репозиторію.');

  const workflowUrl = `https://github.com/${repo}/actions/workflows/check.yml`;
  await call('sendMessage', {
    chat_id: env.TELEGRAM_CHAT_ID,
    text: [
      '✅ Тепер я працюю в GitHub Actions, Mac більше не потрібен.',
      '',
      'Нові вакансії надсилатиму сам за розкладом із settings.json.',
      'Перевірити вручну: кнопка нижче → Run workflow (у застосунку GitHub або в браузері).',
    ].join('\n'),
    reply_markup: { inline_keyboard: [[{ text: '🔄 Перевірити зараз', url: workflowUrl }]] },
  });
  console.log(`Готово. Ручний запуск: ${workflowUrl}`);
} finally {
  rl.close();
}
