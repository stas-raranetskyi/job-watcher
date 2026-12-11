#!/usr/bin/env node
/**
 * Deploys the Telegram receiver (index.js) to Cloudflare Workers and points the bot at it.
 *
 *   node worker/connect.mjs
 *
 * Needs: `npx wrangler login` done; ../.env with TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (node setup.mjs);
 * a fine-grained GitHub token for this repository only with Actions and Contents set to read and write.
 * The token is asked for once (input hidden) and kept in ../.env for later runs.
 *
 * After this, /check, /all, /schedule and the "check now" button work inside Telegram. While the
 * webhook is set, Telegram's getUpdates (used by setup.mjs to find your chat) is unavailable.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const WORKER_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(WORKER_DIR);
const ENV_FILE = path.join(ROOT, '.env');
const COMMANDS = [
  { command: 'check', description: 'Перевірити нові вакансії зараз' },
  { command: 'all', description: 'Усі поточні вакансії' },
  { command: 'schedule', description: 'Розклад: /schedule 9-20, off, on, tz Europe/Kyiv' },
  { command: 'help', description: 'Що вміє бот' },
];

async function readEnv() {
  const text = await readFile(ENV_FILE, 'utf8').catch(() => '');
  return Object.fromEntries(
    text
      .split('\n')
      .map((line) => line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/))
      .filter(Boolean)
      .map((match) => [match[1], match[2]])
  );
}

async function writeEnv(env) {
  const text = Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n');
  await writeFile(ENV_FILE, `${text}\n`, { mode: 0o600 });
  await chmod(ENV_FILE, 0o600);
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(question);
    rl._writeToOutput = () => {}; // do not echo what is typed or pasted
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

const wrangler = (args, input) =>
  execFileSync('npx', ['--yes', 'wrangler@4', ...args], {
    cwd: WORKER_DIR,
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });

async function telegram(token, method, params) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) throw new Error(`Telegram ${method}: ${body.description ?? res.status}`);
  return body.result;
}

async function checkGithubToken(token, repo) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'job-watcher-connect',
  };
  for (const [what, url] of [
    ['Actions', `https://api.github.com/repos/${repo}/actions/workflows/check.yml`],
    ['Contents', `https://api.github.com/repos/${repo}/contents/settings.json`],
  ]) {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`токен GitHub не має доступу до ${what} у ${repo} (HTTP ${res.status})`);
  }
}

const env = await readEnv();
if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw new Error('спершу запустіть node setup.mjs');
const repo = (await readFile(path.join(WORKER_DIR, 'wrangler.toml'), 'utf8')).match(/GITHUB_REPO\s*=\s*"([^"]+)"/)[1];

if (!env.GITHUB_TOKEN) {
  console.log(`Потрібен токен GitHub лише для ${repo}: Actions і Contents — Read and write.`);
  env.GITHUB_TOKEN = await askHidden('Вставте токен (його не видно під час вставлення): ');
}
await checkGithubToken(env.GITHUB_TOKEN, repo);
await writeEnv(env);
console.log('Токен GitHub перевірено.');

const deployed = wrangler(['deploy']);
const url = deployed.match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0];
if (!url) throw new Error(`не знайшов адресу приймача у виводі wrangler:\n${deployed}`);
console.log(`Приймач опубліковано: ${url}`);

const webhookSecret = randomBytes(32).toString('hex');
for (const [name, value] of Object.entries({
  TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: env.TELEGRAM_CHAT_ID,
  GITHUB_TOKEN: env.GITHUB_TOKEN,
  WEBHOOK_SECRET: webhookSecret,
})) {
  wrangler(['secret', 'put', name], value);
}
console.log('Секрети приймача збережено.');

await telegram(env.TELEGRAM_BOT_TOKEN, 'setWebhook', {
  url,
  secret_token: webhookSecret,
  allowed_updates: ['message', 'callback_query'],
  drop_pending_updates: true,
});
// The command menu shows only in your chat; anyone else who opens the bot sees no menu.
await telegram(env.TELEGRAM_BOT_TOKEN, 'deleteMyCommands', {});
await telegram(env.TELEGRAM_BOT_TOKEN, 'setMyCommands', {
  commands: COMMANDS,
  scope: { type: 'chat', chat_id: Number(env.TELEGRAM_CHAT_ID) },
});
await telegram(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
  chat_id: env.TELEGRAM_CHAT_ID,
  text: '✅ Тепер кнопка й команди працюють прямо тут: /check, /all, /schedule, /help.',
  reply_markup: { inline_keyboard: [[{ text: '🔄 Перевірити зараз', callback_data: 'check' }]] },
});
console.log('Telegram підключено до приймача. Готово.');
