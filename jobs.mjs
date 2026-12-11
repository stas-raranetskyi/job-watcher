#!/usr/bin/env node
/**
 * Prints links to job postings that appeared since the previous run (see core.mjs).
 *
 *   node jobs.mjs            new postings since the previous run
 *   node jobs.mjs --all      everything the searches return right now (new ones marked)
 *   node jobs.mjs --dry-run  do not remember anything (seen.json and found.md stay as they are)
 *
 * Local runs keep their own seen.json; the Telegram bot in GitHub Actions remembers its postings on the
 * `state` branch, so the two do not affect each other.
 */
import { HISTORY_FILE, checkJobs, describe, timeFormat } from './core.mjs';

const args = new Set(process.argv.slice(2));
const SHOW_ALL = args.has('--all');
const DRY_RUN = args.has('--dry-run');

const tty = process.stdout.isTTY;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint(1);
const dim = paint(2);
const green = paint(32);
const yellow = paint(33);
const cyan = paint(36);

/** One status line on stderr while searches run, e.g. LinkedIn retry waits. Only in a terminal. */
const activity = new Map();
function setActivity(label, text) {
  if (text) activity.set(label, text);
  else activity.delete(label);
  if (!process.stderr.isTTY) return;
  const line = [...activity].map(([name, what]) => `${name}: ${what}`).join('  |  ');
  process.stderr.write(`\r\x1b[2K${line ? dim(`⏳ ${line}`.slice(0, (process.stderr.columns || 100) - 1)) : ''}`);
}

const result = await checkJobs({ showAll: SHOW_ALL, dryRun: DRY_RUN, progress: setActivity });
if (process.stderr.isTTY) process.stderr.write('\r\x1b[2K');

const previousRun = result.previousRun ? timeFormat.format(result.previousRun) : null;
if (result.firstRun) {
  console.log(
    bold(
      `Перший запуск: усі ${result.found} поточних вакансій нижче. Далі скрипт показуватиме лише ті, що зʼявляться після цього.`
    )
  );
} else if (result.freshCount) {
  console.log(bold(green(`Нових вакансій з попереднього запуску (${previousRun}): ${result.freshCount}`)));
} else {
  console.log(`Нових вакансій з попереднього запуску (${previousRun}) немає.`);
}

for (const group of result.groups) {
  console.log(`\n${bold(group.label)} ${dim(`(${group.jobs.length})`)}`);
  for (const job of group.jobs) {
    const meta = describe(job);
    console.log(`  ${SHOW_ALL && job.isNew ? green('NEW ') : ''}${bold(job.title)}${meta ? dim(`  ${meta}`) : ''}`);
    console.log(`  ${cyan(job.url)}`);
  }
}

if (result.warnings.length) {
  console.log('');
  for (const warning of result.warnings) console.log(yellow(`⚠ ${warning}`));
}

if (DRY_RUN) console.log(dim('\n--dry-run: нічого не запамʼятано'));
else if (result.historySaved) console.log(dim(`\nПосилання також дописано в ${HISTORY_FILE}`));
