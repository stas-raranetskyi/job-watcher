/**
 * Telegram webhook for job-watcher, deployed as a Cloudflare Worker.
 *
 * Turns /check, /all and the "check now" button into runs of the GitHub Actions workflow (the run
 * itself sends the postings), and reads or changes settings.json for /schedule. Answers only the
 * owner's chat; requests without Telegram's secret header are refused.
 *
 * Its half-hourly cron (wrangler.toml) starts the scheduled check: inside the hours from settings.json it
 * runs the workflow with trigger=schedule, which answers without a sound when nothing is new. GitHub's
 * own cron fired 2 times in 2 days, so the schedule lives here.
 *
 * Secrets (wrangler secret put): TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, WEBHOOK_SECRET, GITHUB_TOKEN
 * (fine-grained, this repository only: Actions and Contents read and write).
 * Var (wrangler.toml): GITHUB_REPO, e.g. "owner/job-watcher".
 */
const WORKFLOW = 'check.yml';
const BRANCH = 'main';

const HELP = [
  'Шукаю нові вакансії й надсилаю їх сюди.',
  '',
  '/check — перевірити нові вакансії зараз',
  '/all — усі поточні вакансії',
  '/schedule — розклад автоперевірки',
  '/schedule 9-20 — перевіряти кожні пів години з 9:00 до 20:59',
  '/schedule off, /schedule on — вимкнути чи увімкнути',
  '/schedule tz Europe/Kyiv — часовий пояс',
  '',
  'Результат перевірки приходить приблизно за хвилину.',
].join('\n');

const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function telegram(env, method, params) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) throw new Error(`Telegram ${method}: ${body.description ?? res.status}`);
  return body.result;
}

const send = (env, text) =>
  telegram(env, 'sendMessage', {
    chat_id: env.TELEGRAM_CHAT_ID,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  });

async function github(env, method, path, body) {
  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'job-watcher-bot',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    let message = text;
    try {
      message = JSON.parse(text).message ?? text;
    } catch {
      // not JSON
    }
    throw new Error(`GitHub ${res.status}: ${String(message).slice(0, 200)}`);
  }
  return res.status === 204 ? null : res.json();
}

/** Starts the workflow; returns an error text or null. */
async function startCheck(env, mode, trigger = 'manual') {
  try {
    await github(env, 'POST', `/actions/workflows/${WORKFLOW}/dispatches`, {
      ref: BRANCH,
      inputs: { mode, trigger },
    });
    return null;
  } catch (error) {
    return error.message;
  }
}

const fromBase64 = (text) => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
const toBase64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

function settingsProblem({ enabled, timezone, from, to }) {
  if (typeof enabled !== 'boolean') return '"enabled" має бути true або false';
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    return `часового поясу "${timezone}" не існує; приклад: Europe/Kyiv`;
  }
  if (![from, to].every((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23) || from > to) {
    return 'години мають бути від 0 до 23, і початок не пізніше кінця';
  }
  return null;
}

function describeSettings({ enabled, timezone, from, to }) {
  if (!enabled) return 'Автоперевірку вимкнено. Увімкнути: /schedule on';
  return `Автоперевірка: кожні пів години з ${from}:00 до ${to}:59 (${timezone}).`;
}

async function scheduleCommand(env, argument) {
  const file = await github(env, 'GET', `/contents/settings.json?ref=${BRANCH}`);
  const settings = JSON.parse(fromBase64(file.content));
  if (!argument) return `${esc(describeSettings(settings))}\n\nЗмінити: /schedule 9-20, /schedule off, /schedule on, /schedule tz Europe/Kyiv`;

  const next = { ...settings };
  const hours = argument.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  const zone = argument.match(/^tz\s+(\S+)$/i);
  if (argument === 'off') next.enabled = false;
  else if (argument === 'on') next.enabled = true;
  else if (hours) Object.assign(next, { enabled: true, from: Number(hours[1]), to: Number(hours[2]) });
  else if (zone) next.timezone = zone[1];
  else return 'Формат: /schedule 9-20, /schedule off, /schedule on або /schedule tz Europe/Kyiv';

  const problem = settingsProblem(next);
  if (problem) return `Не змінено: ${esc(problem)}.`;
  if (JSON.stringify(next) === JSON.stringify(settings)) return `Так і є. ${esc(describeSettings(next))}`;
  await github(env, 'PUT', '/contents/settings.json', {
    message: `Change the schedule from Telegram: ${argument}`,
    content: toBase64(`${JSON.stringify(next, null, 2)}\n`),
    sha: file.sha,
    branch: BRANCH,
  });
  return `✅ ${esc(describeSettings(next))}`;
}

async function handleUpdate(update, env) {
  const owner = String(env.TELEGRAM_CHAT_ID);

  const query = update.callback_query;
  if (query) {
    if (String(query.message?.chat?.id) !== owner) {
      return telegram(env, 'answerCallbackQuery', { callback_query_id: query.id });
    }
    const error = await startCheck(env, query.data === 'all' ? 'all' : 'new');
    return telegram(env, 'answerCallbackQuery', {
      callback_query_id: query.id,
      text: error ? `Не вдалося запустити: ${error}` : '🔎 Перевіряю, результат прийде приблизно за хвилину',
      show_alert: Boolean(error),
    });
  }

  const message = update.message;
  if (!message?.text || String(message.chat.id) !== owner) return null;
  const [rawCommand = '', ...rest] = message.text.trim().split(/\s+/);
  const command = rawCommand.toLowerCase().replace(/@\w+$/, '');
  const argument = rest.join(' ').trim();

  switch (command) {
    case '/check':
    case '/all': {
      const error = await startCheck(env, command === '/all' ? 'all' : 'new');
      return send(env, error ? `❌ Не вдалося запустити перевірку: ${esc(error)}` : '🔎 Перевіряю, результат прийде приблизно за хвилину.');
    }
    case '/schedule':
      return send(env, await scheduleCommand(env, argument.toLowerCase().startsWith('tz ') ? argument : argument.toLowerCase()));
    case '/start':
    case '/help':
      return send(env, HELP);
    default:
      return send(env, 'Не знаю такої команди. /help — список команд.');
  }
}

const localHour = (timezone, date = new Date()) =>
  Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }).format(date));

/** Every half hour: starts a scheduled check if settings.json says this hour is inside the window. */
async function runSchedule(env) {
  const file = await github(env, 'GET', `/contents/settings.json?ref=${BRANCH}`);
  const settings = JSON.parse(fromBase64(file.content));
  const hour = localHour(settings.timezone);
  if (!settings.enabled || hour < settings.from || hour > settings.to) {
    console.log(`schedule: ${hour}:xx ${settings.timezone}, outside ${settings.from}-${settings.to} or off; skipped`);
    return;
  }
  const error = await startCheck(env, 'new', 'schedule');
  if (error) throw new Error(error);
  console.log(`schedule: started a check at ${hour}:xx ${settings.timezone}`);
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runSchedule(env).catch(async (error) => {
        console.error(error);
        // Tell the owner, but once a day at most (the 9:05 UTC run), not every run while it stays broken.
        const now = new Date();
        if (now.getUTCHours() === 9 && now.getUTCMinutes() < 30) {
          await send(env, `❌ Автоперевірка не запустилась: ${esc(error.message)}`).catch(() => {});
        }
      })
    );
  },

  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('job-watcher bot');
    if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
      return new Response('forbidden', { status: 403 });
    }
    const update = await request.json();
    try {
      await handleUpdate(update, env);
    } catch (error) {
      console.error(error);
      await send(env, `❌ ${esc(error.message)}`).catch(() => {});
    }
    // Always 200: Telegram would otherwise resend the update and start a second check.
    return new Response('ok');
  },
};
