/** Telegram Bot API helpers: requests, message formatting, sending with retries. */
import { describe, sleep, timeFormat } from './core.mjs';

const MESSAGE_LIMIT = 3800; // Telegram allows 4096 characters per message

export const esc = (text) =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function telegramApi(token) {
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

/** HTML messages for one check, each under Telegram's size limit. */
export function resultMessages(result, { showAll = false, withWarnings = true } = {}) {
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

/** Sends messages in order; `button` goes under the last one; `silent` sends them without a sound. */
export async function sendMessages(call, chatId, messages, button, { silent = false } = {}) {
  for (const [index, text] of messages.entries()) {
    const last = index === messages.length - 1;
    const params = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(silent ? { disable_notification: true } : {}),
      ...(last && button ? { reply_markup: { inline_keyboard: [[button]] } } : {}),
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await call('sendMessage', params);
        break;
      } catch (error) {
        const retryable = error.retryAfter || !error.status || error.status >= 500;
        if (attempt >= 3 || !retryable) throw error;
        await sleep((error.retryAfter ?? 3) * 1000);
      }
    }
    if (!last) await sleep(400);
  }
}
