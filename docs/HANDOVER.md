# Передача сайта dom-mc.ru

Короткая шпаргалка: что кому передать и в каком порядке, чтобы сайт не упал.

## Структура проекта на ПК

```
C:\Users\nice\Desktop\moy-dom\
├─ src\      исходники: HTML/CSS/JS, сборщик (tools\), воркер
├─ parser\   парсер Telegram-канала — эксперимент, в публикацию не входит
├─ site\     опубликованный сайт — это git-репозиторий (его и пушим на GitHub)
└─ photos\   архив фото объектов, которых нет в репозитории
```

Сборка: из `src\` → `node tools\build.js --publish` → результат в `site\` → `git push`.

## Из чего состоит проект

| Часть | Где живёт | Что нужно передать |
|---|---|---|
| Домен `dom-mc.ru` | регистратор SpaceWeb (NS `ns*.spaceweb.*`) | доступ к панели домена |
| Сайт (HTML/CSS/JS, фото) | GitHub Pages, репозиторий `sergeyberlov20-cmd/moy-dom` | доступ к репозиторию (или перенос) |
| API, админка, бот | Cloudflare Worker `moydom-leads` + база D1 `moydom` + KV | аккаунт Cloudflare (или новый аккаунт) |
| Исходники и сборка | папка `C:\Users\nice\Desktop\moy-dom\src` | архив папки целиком |
| Telegram-бот | @BotFather (токен в секретах воркера) | новый бот у клиента + токен |
| Аналитика | Яндекс.Метрика, счётчик **114748064** | гостевой доступ |
| Поиск | Яндекс.Вебмастер, Google Search Console | гостевой доступ |

## Что обязательно отдать

1. **Папку исходников** `C:\Users\nice\Desktop\moy-dom\src` (без `worker\node_modules` — ставится заново).
   Внутри важное:
   - `tools/build.js` — сборщик, `tools/key.txt` — **ключ подписи сборки** (без него нельзя проверить подлинность сборки);
   - ссылку на `admin/app.js` сборщик сам помечает хешем (`app.js?v=...`): правки админки сразу видны, кэш браузера не мешает;
   - `_gen/` — служебные скрипты сборки контента (работают только на ПК); парсер Telegram
     вынесен из проекта в отдельную папку `moy-dom\parser`;
   - `docs/` — эта инструкция, `OVERVIEW.md`, `TEAM-PHOTOS.md`, `address-policy.md`, `README-BUILD.md`;
   - `worker/` — код воркера, `wrangler.toml`, `deploy.ps1`.
2. **Репозиторий** (или его архив) и настройки GitHub Pages.
3. **Список секретов** (без самих значений): `BOT_TOKEN`, `WEBHOOK_SECRET`, `GITHUB_TOKEN` — лежат в Cloudflare (в коде их нет).
4. **Бэкапы** (см. ниже).

## Вариант A. Просто дать доступы (быстро)

1. GitHub → Settings → Collaborators → добавить человека (Write/Admin) **или** Settings → Transfer ownership.
2. Cloudflare → Manage Account → Members → Invite → роль Super Administrator.
3. SpaceWeb → добавить доступ к панели домена / переоформить домен.
4. Метрика и Вебмастер → «Доступ к счётчику/сайту» для нового владельца.
5. Бот: переоформить нельзя — либо аккаунт Telegram остаётся ваш, либо клиент создаёт своего бота (см. вариант B).

## Вариант B. Перевести всё на аккаунты клиента

Порядок важен — так сайт не упадёт:

1. **Бэкапы** (см. раздел ниже).
2. **Домен**: у клиента — аккаунт регистратора, перенос домена (transfer-код / смена NS). После переноса проверить A-записи на GitHub Pages (`185.199.108–111.153`) и файл `CNAME` в репозитории.
3. **GitHub**: клиент создаёт репозиторий → `git remote set-url origin <новый>` → `git push -u origin main`; Settings → Pages: Source `main` / root, Custom domain `dom-mc.ru`, Enforce HTTPS.
4. **Cloudflare**: клиент создаёт аккаунт → `npx wrangler login` под ним → создать D1 `moydom` и KV → их id вписать в `worker/wrangler.toml` → `npx wrangler deploy` → секреты:
   ```
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put GITHUB_TOKEN
   ```
   В `[vars]` поменять `ADMIN_IDS`, `TG_CHAT_ID` на Telegram ID клиента и `GITHUB_REPO` на его репозиторий.
5. **Telegram**: клиент создаёт бота у @BotFather → токен в секрет → привязать вебхук:
   `https://<адрес-воркера>/api/tg/setup?key=<WEBHOOK_SECRET>`
6. **Код сайта**: в `js/api.js`, `js/site-reviews.js`, `admin/app.js` заменить адрес воркера (`WORKER`) на новый; пересобрать:
   ```
   node tools\build.js --publish
   cd ..\site && git add -A && git commit -m "новый адрес API" && git push
   ```
7. **Проверка** (см. чек-лист ниже).

## Бэкапы перед передачей

```
# 1. Сайт
git clone https://github.com/sergeyberlov20-cmd/moy-dom.git moy-dom-backup
# или архив папки moy-dom\src

# 2. База заявок (D1)
cd moy-dom\src\worker
npx wrangler d1 export moydom --remote --output=moydom-backup.sql

# 3. Фото из админки (живут только в репозитории)
#    images\uploads  +  js\data.json
```

Дополнительно: ZIP папки `moy-dom\src`, любая копия `Desktop\moy-dom-backups\*.zip`.

## Чек-лист после передачи

- [ ] `https://dom-mc.ru/` открывается, замок HTTPS, `/services/`, `/objects/<id>.html`
- [ ] `node tools\verify.js ..\site` → «OK: сборка целая и подпись верная»
- [ ] админка `https://dom-mc.ru/admin/`: код приходит в Telegram, заявки видны
- [ ] форма на `/contacts.html` → заявка приходит в бота
- [ ] отзывы на сайте отправляются и появляются
- [ ] `python -m http.server` в папке сайта — страницы открываются локально
- [ ] парсер: не используется — вынесен в `moy-dom\parser` (в воркере и в базе его нет)

## Осторожно

- `tools\key.txt` — ключ подписи сборки: не публиковать в открытых чатах.
- Секреты (`BOT_TOKEN`, `WEBHOOK_SECRET`, `GITHUB_TOKEN`) есть только в Cloudflare. Если аккаунт Cloudflare не передаётся — токены нужно выпустить заново (`@BotFather` → /revoke, новый GitHub PAT, новый `WEBHOOK_SECRET`).
- После передачи сменить пароли и отозвать свои токены.
- Бот в Telegram переоформить нельзя: он либо остаётся на вашем аккаунте, либо создаётся новый.