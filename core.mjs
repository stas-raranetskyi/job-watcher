/**
 * Job search shared by the terminal script (jobs.mjs) and the Telegram bot (bot.mjs).
 *
 * Searches come from searches.txt (URLs copied from the browser). A posting is new when its id
 * was not seen on any earlier run; seen ids live in seen.json, and every run's new postings are
 * also appended to found.md.
 *
 * No dependencies: Node 18+ (global fetch).
 */
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIR = path.dirname(fileURLToPath(import.meta.url));
const SEARCHES_FILE = path.join(DIR, 'searches.txt');
const STATE_FILE = path.join(DIR, 'seen.json');
export const HISTORY_FILE = path.join(DIR, 'found.md');

const FORGET_AFTER_DAYS = 90; // an id not returned by any search for this long is dropped from seen.json
const LINKEDIN_MAX_PAGES = 10;
const LINKEDIN_PAGE_DELAY_MS = 1500; // LinkedIn answers 429 to fast guest paging
// LinkedIn's guest API ignores sortBy=DD, so new postings can sit on any page of a week-long search.
// Once a search has been read recently, ask only for the past day (f_TPR=r86400): one or two pages
// instead of ten. After a longer gap (schedule off, LinkedIn refusing page 1 for hours) the window from
// searches.txt comes back until it is read without a failed page, or for WIDE_TRIES checks: from
// GitHub's IPs deeper pages often get 429, and each try returns a different selection anyway.
const NARROW_WINDOW_S = 86_400;
const NARROW_IF_READ_WITHIN_H = 20;
const WIDE_TRIES = 3;
// LinkedIn's guest search matches loosely ("Senior Product Manager" for "Full stack"): keep only
// postings whose title names the stack, or a generic title ("Senior Software Engineer") that names
// no other language or platform ("Senior Python Software Engineer" is dropped).
const LINKEDIN_TITLE = /front[\s-]?end|full[\s-]?stack|react|node|javascript|typescript|\bjs\b/i;
const LINKEDIN_GENERIC_TITLE = /\bsoftware (engineer|developer)\b/i;
const LINKEDIN_OTHER_STACK =
  /python|\bjava\b|c\+\+|c#|\.net|golang|\bgo\b|kotlin|scala|elixir|php|ruby|rust|swift|wordpress|android|\bios\b|flutter|mobile|embedded|firmware|salesforce|\bsap\b|\bdata\b|\bml\b|\bqa\b|\btest|sdet/i;
const wantedLinkedInTitle = (title) =>
  LINKEDIN_TITLE.test(title) || (LINKEDIN_GENERIC_TITLE.test(title) && !LINKEDIN_OTHER_STACK.test(title));
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(url, progress = () => {}, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) {
      const delay = 4000 * 2 ** (attempt - 1);
      progress(`${lastError.message}, повтор через ${delay / 1000} с`);
      await sleep(delay);
    }
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'uk,en;q=0.9' },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return await res.text();
      lastError = new Error(res.status === 429 ? 'сайт обмежив запити (429)' : `HTTP ${res.status}`);
      if (res.status !== 429 && res.status < 500) break;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Tags out, entities decoded (one pass, so "&amp;lt;" stays "&lt;"), whitespace collapsed. */
function clean(text = '') {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
      if (entity[0] !== '#') return ENTITIES[entity.toLowerCase()] ?? match;
      const hex = entity[1].toLowerCase() === 'x';
      return String.fromCodePoint(parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10));
    })
    .replace(/\s+/g, ' ')
    .trim();
}

const pick = (source, regex) => clean(source.match(regex)?.[1]);

function rssItems(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => ({
    title: pick(item, /<title>([\s\S]*?)<\/title>/),
    link: pick(item, /<link>([\s\S]*?)<\/link>/),
    date: new Date(pick(item, /<pubDate>([\s\S]*?)<\/pubDate>/)),
  }));
}

function linkedInCards(html) {
  return html
    .split(/<li\b[^>]*>/)
    .slice(1)
    .flatMap((card) => {
      const id = card.match(/jobPosting:(\d+)/)?.[1] ?? card.match(/\/jobs\/view\/[^"?]*?(\d{6,})[/?"]/)?.[1];
      if (!id) return [];
      const day = card.match(/datetime="([\d-]+)"/)?.[1];
      return [
        {
          id: `linkedin:${id}`,
          title: pick(card, /class="base-search-card__title"[^>]*>([\s\S]*?)<\/h3>/),
          company: pick(card, /class="base-search-card__subtitle"[^>]*>([\s\S]*?)<\/h4>/),
          location: pick(card, /class="job-search-card__location"[^>]*>([\s\S]*?)<\/span>/),
          url: `https://www.linkedin.com/jobs/view/${id}/`,
          date: day ? new Date(`${day}T12:00:00`) : undefined,
          dateOnly: true,
        },
      ];
    });
}

/** Each site turns the search URL from the browser into its machine-readable twin. */
const SITES = [
  {
    name: 'Djinni',
    host: /(^|\.)djinni\.co$/,
    label: (url) => url.searchParams.getAll('primary_keyword').join(', '),
    async fetch(url, { progress }) {
      const feed = new URL(url);
      feed.pathname = '/jobs/rss/';
      return rssItems(await get(feed.href, progress)).map((item) => ({
        id: `djinni:${item.link.match(/\/jobs\/(\d+)/)?.[1] ?? item.link}`,
        title: item.title,
        url: item.link,
        date: item.date,
      }));
    },
  },
  {
    name: 'DOU',
    host: /^jobs\.dou\.ua$/,
    label: (url) => url.searchParams.get('category') ?? url.searchParams.get('search') ?? '',
    async fetch(url, { progress }) {
      const feed = new URL(url);
      feed.pathname = '/vacancies/feeds/';
      return rssItems(await get(feed.href, progress)).map((item) => {
        const link = new URL(item.link);
        link.search = '';
        return {
          id: `dou:${link.pathname.match(/\/vacancies\/(\d+)/)?.[1] ?? link.pathname}`,
          title: item.title, // DOU puts "<title> в <company>, <cities>" here
          url: link.href,
          date: item.date,
        };
      });
    },
  },
  {
    name: 'LinkedIn',
    host: /(^|\.)linkedin\.com$/,
    label: (url) => url.searchParams.get('keywords') ?? '',
    async fetch(url, context) {
      const { progress, lastRead } = context;
      const api = new URL('https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search');
      for (const [key, value] of url.searchParams) {
        if (!['origin', 'refresh', 'currentJobId', 'start'].includes(key)) api.searchParams.append(key, value);
      }
      const window = Number(/^r(\d+)$/.exec(api.searchParams.get('f_TPR') ?? '')?.[1] ?? Infinity);
      const recent = lastRead && Date.now() - Date.parse(lastRead.at) < NARROW_IF_READ_WITHIN_H * 3_600_000;
      if (recent && (lastRead.caughtUp || lastRead.wideTries >= WIDE_TRIES) && window > NARROW_WINDOW_S) {
        api.searchParams.set('f_TPR', `r${NARROW_WINDOW_S}`);
        context.narrowed = true;
      }
      const jobs = [];
      for (let page = 0; page < LINKEDIN_MAX_PAGES; page++) {
        api.searchParams.set('start', String(jobs.length));
        let html;
        try {
          progress(`сторінка ${page + 1}`);
          if (page) await sleep(LINKEDIN_PAGE_DELAY_MS);
          // Deeper pages get one retry, not the full backoff: waiting out a 429 there cost minutes of
          // Actions time per run, and the next scheduled check reads those pages again anyway.
          html = await get(api.href, progress, page ? 2 : 4);
        } catch (error) {
          if (!page) throw error;
          progress(`сторінка ${page + 1}: ${error.message}; беру перші ${jobs.length}`);
          context.partial = true; // the next check keeps the full window and reads the rest
          break;
        }
        const cards = linkedInCards(html);
        if (!cards.length) break;
        // Every run reads all pages: LinkedIn returns a different selection on each request, even on
        // page 1, so stopping at the first page with nothing new missed new postings further down.
        jobs.push(...cards);
      }
      // Pages are counted (start=) before filtering, so the filter comes last.
      const matching = jobs.filter((job) => wantedLinkedInTitle(job.title));
      context.dropped = jobs.length - matching.length;
      if (context.dropped) progress(`відкинуто за назвою: ${context.dropped} з ${jobs.length}`);
      return matching;
    },
  },
  {
    name: 'mono',
    host: /^talents\.fintech-it\.group$/,
    label: (url) => url.searchParams.getAll('category').join(', '),
    async fetch(url, { progress }) {
      const api = new URL('/api/vacancies', url.origin);
      api.search = url.search;
      const vacancies = JSON.parse(await get(api.href, progress));
      return vacancies.map((vacancy) => ({
        id: `mono:${vacancy.id}`,
        title: vacancy.title,
        company: 'mono',
        location: [...(vacancy.work_locations ?? []).map((place) => place.label_uk), ...(vacancy.work_format ?? [])]
          .filter(Boolean)
          .join(', '),
        url: `${url.origin}/jobs/${vacancy.id}`,
        date: vacancy.published_at ? new Date(vacancy.published_at) : undefined,
      }));
    },
  },
];

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { lastRun: null, seen: {} };
    throw new Error(`${STATE_FILE} is unreadable (${error.message}); fix or delete it`);
  }
}

async function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 1)}\n`);
  await rename(tmp, STATE_FILE);
}

export const timeFormat = new Intl.DateTimeFormat('uk-UA', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
const dayFormat = new Intl.DateTimeFormat('uk-UA', { day: '2-digit', month: '2-digit' });
const fullFormat = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'medium', timeStyle: 'short' });
const formatDate = (job) =>
  job.date && !Number.isNaN(+job.date) ? (job.dateOnly ? dayFormat : timeFormat).format(job.date) : '';
const newestFirst = (a, b) => (+b.date || 0) - (+a.date || 0);
export const describe = (job) => [job.company, job.location, formatDate(job)].filter(Boolean).join(' · ');

/**
 * Runs every search once.
 *
 * Returns `groups` (one per search) with the postings to show: only new ones, or all of them on the
 * first run or with `showAll` (new ones then have `isNew`). Unless `dryRun`, remembers everything
 * found and appends the new postings to found.md: right away, or with `saveLater` only when the
 * caller runs `result.save()`. `progress(label, text)` reports what a search is waiting for; `text`
 * null means that search is done.
 */
export async function checkJobs({ showAll = false, dryRun = false, saveLater = false, progress = () => {} } = {}) {
  const searches = (await readFile(SEARCHES_FILE, 'utf8'))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  const state = await loadState();
  const firstRun = !state.lastRun;
  const previousRun = state.lastRun ? new Date(state.lastRun) : null;
  const seenBefore = (id) => Object.hasOwn(state.seen, id);
  const startedAt = new Date();

  const tasks = searches.map((raw) => {
    const url = new URL(raw);
    const site = SITES.find((candidate) => candidate.host.test(url.hostname));
    const label = site ? `${site.name} · ${site.label(url) || url.pathname}` : raw;
    return { raw, url, site, label, jobs: [], warnings: [], read: null, narrowed: false };
  });

  // One site's searches run one after another (rate limits); different sites run in parallel.
  const bySite = {};
  for (const task of tasks) (bySite[task.site?.name ?? task.raw] ??= []).push(task);
  await Promise.all(
    Object.values(bySite).map(async (siteTasks) => {
      for (const task of siteTasks) {
        if (!task.site) {
          task.warnings.push('цей сайт скрипт не знає, пропущено');
          continue;
        }
        const report = (text) => progress(task.label, text);
        report('завантажую');
        const lastRead = state.reads?.[task.raw];
        const context = { warn: (message) => task.warnings.push(message), progress: report, lastRead };
        try {
          task.jobs = await task.site.fetch(task.url, context);
          task.narrowed = Boolean(context.narrowed);
          // A narrowed read that lost a page is fine: the next one asks for the same day again.
          const caughtUp = task.narrowed || !context.partial;
          task.read = { caughtUp, wideTries: caughtUp ? 0 : (lastRead?.wideTries ?? 0) + 1 };
          if (task.narrowed) report('читаю лише останню добу');
          if (!task.jobs.length && !task.narrowed && !context.dropped) task.warnings.push('0 вакансій; якщо на сайті вони є, то змінилась розмітка');
        } catch (error) {
          task.warnings.push(`не вдалося завантажити: ${error.message}`);
        }
        report(null);
      }
    })
  );

  // The same posting can come from two searches (e.g. both LinkedIn queries): keep the first.
  const taken = new Set();
  for (const task of tasks) {
    task.jobs = task.jobs.filter((job) => !taken.has(job.id) && taken.add(job.id));
    for (const job of task.jobs) job.isNew = !firstRun && !seenBefore(job.id);
    const fresh = task.jobs.filter((job) => job.isNew).length;
    // A one-day window can be all new without anything left out.
    if (!firstRun && !task.narrowed && fresh >= 10 && fresh === task.jobs.length) {
      task.warnings.push(`нові всі ${fresh}: частина могла не влізти у видачу, гляньте сторінку ${task.raw}`);
    }
  }

  const freshGroups = tasks
    .map((task) => ({ label: task.label, jobs: task.jobs.filter((job) => job.isNew).sort(newestFirst) }))
    .filter((group) => group.jobs.length);

  let historySaved = false;
  async function save() {
    const now = startedAt.toISOString();
    for (const task of tasks) for (const job of task.jobs) state.seen[job.id] = now;
    const cutoff = startedAt.getTime() - FORGET_AFTER_DAYS * 86_400_000;
    for (const [id, lastSeen] of Object.entries(state.seen)) if (Date.parse(lastSeen) < cutoff) delete state.seen[id];
    state.lastRun = now;
    // When each search last answered, and how: the LinkedIn window depends on it.
    const reads = {};
    for (const task of tasks) {
      const read = task.read ? { at: now, ...task.read } : state.reads?.[task.raw];
      if (read) reads[task.raw] = read;
    }
    state.reads = reads;
    delete state.readInFull; // replaced by reads
    await saveState(state);

    if (freshGroups.length) {
      const lines = [`## ${fullFormat.format(startedAt)}`];
      for (const group of freshGroups) {
        lines.push('', `### ${group.label}`, '');
        for (const job of group.jobs) {
          const meta = describe(job);
          lines.push(`- [${job.title.replace(/[[\]]/g, '')}](${job.url})${meta ? ` · ${meta}` : ''}`);
        }
      }
      await appendFile(HISTORY_FILE, `\n${lines.join('\n')}\n`);
      historySaved = true;
    }
  }
  if (!dryRun && !saveLater) await save();

  return {
    /** With `saveLater`: call after the postings were delivered, so a failed delivery repeats next run. */
    save,
    firstRun,
    previousRun,
    found: tasks.reduce((sum, task) => sum + task.jobs.length, 0),
    freshCount: freshGroups.reduce((sum, group) => sum + group.jobs.length, 0),
    groups:
      showAll || firstRun
        ? tasks
            .map((task) => ({ label: task.label, jobs: [...task.jobs].sort(newestFirst) }))
            .filter((group) => group.jobs.length)
        : freshGroups,
    warnings: tasks.flatMap((task) => task.warnings.map((message) => `${task.label}: ${message}`)),
    get historySaved() {
      return historySaved;
    },
  };
}
