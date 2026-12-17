# job-watcher

Шукає нові вакансії на Djinni, DOU, LinkedIn і сайті mono та надсилає посилання в Telegram.
Працює в GitHub Actions, тож комп'ютер не потрібен: усе керується з телефона.

## Як користуватися з телефона

- **Нові вакансії приходять самі** кожні пів години (о :05 і :35) в межах годин із `settings.json`. Якщо нових немає, приходить беззвучне «Нових вакансій … немає».
- **Перевірити зараз:** кнопка «🔄 Перевірити зараз» під повідомленням бота, `/check` (лише нові)
  або `/all` (усі поточні). Відповідь приходить приблизно за хвилину.
- **Розклад:** `/schedule` показує його, `/schedule 9-20` змінює години, `/schedule off` і `/schedule on`
  вимикають і вмикають, `/schedule tz Europe/Kyiv` змінює часовий пояс. Це правка `settings.json`,
  її можна зробити й вручну в GitHub.
- **Без Telegram:** застосунок GitHub → цей репозиторій → Actions → **Check jobs** → **Run workflow**.
- **Додати чи прибрати пошук:** відредагуйте `searches.txt`, по одному URL з браузера на рядок.
  Підтримуються djinni.co, jobs.dou.ua, пошук linkedin.com/jobs/search і talents.fintech-it.group.

## Файли

| Файл | Що робить |
|---|---|
| `searches.txt` | пошуки, які перевіряються |
| `settings.json` | години автоперевірки (`from`–`to` включно) і часовий пояс |
| `core.mjs` | завантаження й розбір сайтів, пам'ять уже побачених вакансій |
| `notify.mjs` | одна перевірка для GitHub Actions з надсиланням у Telegram |
| `telegram.mjs` | форматування й надсилання повідомлень |
| `.github/workflows/check.yml` | одна перевірка; запускається з Telegram, з приймача за розкладом або вручну в GitHub |
| `setup.mjs` | разове налаштування: токен бота й чат у секрети репозиторію |
| `worker/` | Cloudflare Worker: приймає кнопку й команди Telegram і кожні пів години запускає перевірку в години з `settings.json` |
| `jobs.mjs` | те саме в терміналі: `node jobs.mjs`, `--all`, `--dry-run` |

Уже надіслані вакансії зберігаються в службовому посиланні git `refs/job-watcher/state` (не гілка, тому GitHub
його не показує і не пропонує з нього PR): workflow щоразу перезаписує його одним комітом.
Подивитися: `git fetch origin refs/job-watcher/state && git show FETCH_HEAD:seen.json`.
Термінальний `jobs.mjs` має власну пам'ять (`seen.json` поруч) і на Telegram не впливає.

## Налаштування з нуля

1. У Telegram: @BotFather → `/newbot` → скопіювати токен.
2. На комп'ютері з `gh`, авторизованим у власника репозиторію: `node setup.mjs`. Скрипт попросить токен,
   дочекається Start у боті і збереже `TELEGRAM_BOT_TOKEN` і `TELEGRAM_CHAT_ID` у секрети репозиторію.
3. Кнопка й команди в Telegram (безкоштовний акаунт Cloudflare):
   - `npx wrangler login`;
   - токен GitHub типу fine-grained лише для цього репозиторію, з правами Actions і Contents: Read and write;
   - `node worker/connect.mjs`: опублікує приймач, попросить токен GitHub і підключить до приймача бота.
   Поки приймач підключений, `setup.mjs` не зможе сам знайти ваш чат (Telegram не віддає getUpdates).
   Коли токен GitHub закінчиться, створіть новий, приберіть `GITHUB_TOKEN` з `.env` і запустіть `connect.mjs` знову.

## Обмеження

- Розклад живе в Cloudflare (`worker/wrangler.toml`), а не в GitHub: власний `schedule` GitHub Actions
  за дві доби спрацював 2 рази замість ~45. Після зміни розкладу в `wrangler.toml` треба `npx wrangler deploy` у `worker/`.
- Кожен запуск коштує ~1 хвилину з безкоштовних 2000 хв/міс для приватних репозиторіїв;
  за розкладу 8–20 це 26 автоперевірок на день, ~800 хв/міс.
- LinkedIn частіше обмежує запити з серверів GitHub, ніж із домашнього інтернету. Якщо LinkedIn
  не відповів, бот один раз про це напише, а наступні запуски спробують знову.
- LinkedIn шукає неточно (на "Full stack" віддає й "Product Manager"), тому з LinkedIn бот бере лише вакансії,
  у назві яких є front-end, full stack, React, Node, JavaScript, TypeScript або JS (`LINKEDIN_TITLE` у `core.mjs`),
  а також загальні Software Engineer / Software Developer, якщо в назві немає іншої мови чи платформи
  (Python, Java, C++, .NET, PHP, mobile тощо: `LINKEDIN_OTHER_STACK`).
- LinkedIn не сортує гостьову видачу за датою, тож нові вакансії бувають на будь-якій сторінці. Якщо пошук
  читали менш ніж 20 годин тому, бот питає LinkedIn лише про останню добу (1–2 сторінки замість 10).
  Після довшої перерви він читає все вікно з `searches.txt` (тиждень), доки не прочитає без збою,
  але не більше 3 перевірок поспіль.
