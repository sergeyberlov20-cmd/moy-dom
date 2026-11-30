import { json, esc, tgApi, tgSend, tgSendDocument, tgNotify, tgTrack, tgPurge, isAdmin, isMaintenance, adminIds, allAdminIds, extraAdminIds, isAllowedAdmin, setExtraAdmins, STATUSES, MAIN_KB, NAV_KB, isDialogCommand, isBotPaused, setBotPaused, botPausedInfo } from './lib.js';
import { startAdd, handleAddCallback, handleAddMessage, dropState } from './add.js';
import { startPost, handlePostCallback, isPosting, dropPostState } from './post.js';
import { handlePostMessage } from './post_steps.js';
import { handleSiteReviewCallback, siteReviewsPending } from './siteReviews.js';
import { createInvite, createStaffInvite, acceptInvite } from './invite.js';
import { updateYandexReviews } from './reviews.js';
import { setObjectPrice, removeObjectFromCatalog, loadCatalog, ghGet, ghPut, ghDelete, textToBase64, base64ToText } from './github.js';
import { saveObjectPage, pingIndexNow } from './objectrender.js';
import { assignLead, staffName, staffList, reportData, logAction } from './team.js';
import { approveAction } from './adminObjects.js';
import { touchBotUser, botStatsText, botUsersLine } from './botstats.js';
import { metrikaSummary } from './remind.js';

const STATUS_RU = { new: 'новая', inwork: 'в работе', done: 'закрыта', spam: 'спам' };

/* Стартовое приветствие — показывается на /start и после сброса */
const GREETING =
  '👋 <b>Панель агентства «Мой Дом»</b>\n\n' +
  'Пользуйтесь кнопками внизу — или командами:\n' +
  '/leads — заявки, /stats — сводка,\n' +
  '/add — новый объект, /post — пост в блог,\n' +
  '/done 12 — закрыть заявку, /del 12 — удалить заявку, /id — ваш Telegram ID,\n' +
  '/price 52 4300000 — новая цена, /sold 52 — снять объект,\n' +
  '/edit 52 — правка цены/заголовка/описания объекта,\n' +
  '/report week — отчёт по заявкам и сотрудникам,\n' +
  '/staff — сотрудники и их заявки, /backup — копия базы файлом,\n' +
  '/invite — ссылка-приглашение (только у вас),\n' +
  '/botstats — кто пользуется ботом (только у вас),\n' +
  '/reviews — обновить отзывы с Яндекс.Карт (только у вас),\n' +
  '/site-reviews — отзывы, которые пишут на сайте: опубликовать или отклонить,\n' +
  '/pause — усыпить бота целиком (только вы), /resume — включить,\n' +
  '/reset — очистить чат и начать заново.';

const KB = (id) => ({
  inline_keyboard: [[
    { text: '📞 В работе', callback_data: 'st:' + id + ':inwork' },
    { text: '✅ Готово', callback_data: 'st:' + id + ':done' },
    { text: '🗑 Удалить', callback_data: 'del:' + id }
  ]]
});

/* Карточка заявки — используется в списке, при удалении и отмене */
function leadCardText(r, maxLen) {
  const lim = maxLen || 400;
  return '📄 <b>№' + r.id + '</b> · ' + (STATUS_RU[r.status] || r.status) + '\n' +
    '👤 ' + esc(r.name || '—') + ' · <a href="tel:' + esc(String(r.phone).replace(/[^\d+]/g, '')) + '">' + esc(r.phone) + '</a>' +
    (r.message ? '\n💬 ' + esc(String(r.message).slice(0, lim)) : '') +
    (r.owner_name ? '\n🙋 Ответственный: ' + esc(r.owner_name) : '') +
    '\n🕒 ' + esc(r.created_at) + ' UTC' + (r.page ? ' · ' + esc(String(r.page).slice(0, 40)) : '');
}

const isAdding = async (env, uid) => !!(await env.KV.get('add:' + uid));

/* ---------- вебхук бота ---------- */
export async function handleTelegram(request, env) {
  if (env.WEBHOOK_SECRET) {
    const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (secret !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
  }

  let update = null;
  try { update = await request.json(); } catch (e) { return new Response('bad', { status: 400 }); }
  function _q(v) { return String(v == null ? '' : v).replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); }

  // ── КОМАНДА /find: поиск по каталогу из чата ──
  {
    const _m = update && update.message;
    const _t = String((_m && _m.text) || '').trim();
    const _uid = _m && _m.from ? _m.from.id : 0;
    if (/^\/(find|поиск)\b/i.test(_t) && isAdmin(env, _uid)) {
      const q = _t.replace(/^\/(find|поиск)\s*/i, '').toLowerCase();
      const rooms = (/\b(\d)\s*(?:комн|комн\.|ком)/.exec(q) || [])[1];
      const maxPrice = (() => {
        const mln = /(\d+(?:[.,]\d+)?)\s*млн/.exec(q);
        if (mln) return Math.round(parseFloat(mln[1].replace(',', '.')) * 1e6);
        const num = /до\s*(\d[\d\s]{4,})/.exec(q);
        if (num) return Number(num[1].replace(/\s/g, ''));
        return 0;
      })();
      const type = /дом/.test(q) ? 'Дом' : /участ/.test(q) ? 'Земельный участок' : /квартир/.test(q) ? 'Квартира' : '';
      const deal = /аренд|снять|сдам/.test(q) ? 'Аренда' : '';

      try {
        const r = await fetch('https://raw.githubusercontent.com/sergeyberlov20-cmd/moy-dom/main/js/data.json');
        const data = await r.json();
        const arr = Array.isArray(data) ? data : (data.objects || []);

        let list = arr.filter(function (o) {
          if (rooms && Number(o.rooms) !== Number(rooms)) return false;
          if (maxPrice && Number(o.price) > maxPrice) return false;
          if (type && o.type !== type) return false;
          if (deal && o.deal !== deal) return false;
          return true;
        }).sort(function (a, b) { return Number(a.price) - Number(b.price); }).slice(0, 6);

        if (!list.length) {
          await tgSend(env, _m.chat.id, '🔍 Ничего не нашлось по запросу: <i>' + _q(q) + '</i>');
        } else {
          const fmt = function (n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); };
          const lines = list.map(function (o, i) {
            return (i + 1) + '. <a href="https://dom-mc.ru/objects/' + o.id + '.html">' + o.title + '</a>\n   ' +
              fmt(o.price) + ' ₽' + (o.deal === 'Аренда' ? '/мес' : '') + (o.area ? ' · ' + o.area + ' м²' : '');
          }).join('\n');
          await tgSend(env, _m.chat.id, '🔍 <b>Найдено: ' + list.length + '</b>\n' + lines);
        }
      } catch (e) {
        await tgSend(env, _m.chat.id, '⚠️ Не удалось выполнить поиск: ' + e.message);
      }
      return new Response('ok');
    }
  }

  // ── КОМАНДА /today: сводка за сегодня ──
  {
    const _m = update && update.message;
    const _t = String((_m && _m.text) || '').trim().toLowerCase();
    const _uid = _m && _m.from ? _m.from.id : 0;
    if ((_t === '/today' || _t === '/сегодня') && isAdmin(env, _uid) && env.DB) {
      try {
        const day = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE date(created_at) = date('now')").first();
        const fresh = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE status = 'new'").first();
        const views = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'pageview' AND date(created_at) = date('now')").first();
        await tgSend(env, _m.chat.id,
          '📅 <b>Сегодня</b>\n' +
          '• заявок: <b>' + ((day && day.n) || 0) + '</b>\n' +
          '• ждут ответа: <b>' + ((fresh && fresh.n) || 0) + '</b>\n' +
          '• просмотров сайта: <b>' + ((views && views.n) || 0) + '</b>');
      } catch (e) {
        await tgSend(env, _m.chat.id, '⚠️ Не удалось собрать сводку: ' + e.message);
      }
      return new Response('ok');
    }
  }

  // ── Цена из Telegram: админ пишет «3569 4500000» ──
  {
    const _msg = update && update.message;
    const _txt = String((_msg && _msg.text) || '').trim();
    const _m = /^(\d{3,6})\s+(\d{4,9})$/.exec(_txt);
    const _uid = _msg && _msg.from ? _msg.from.id : 0;
    if (_m && isAdmin(env, _uid) && env.DB) {
      const post = 'nedvizhimost_mariupol/' + _m[1];
      const price = Number(_m[2]);
      try {
        await env.DB.prepare("UPDATE tg_queue SET price = ?, status = 'ready' WHERE post = ?").bind(price, post).run();
        const row = await env.DB.prepare('SELECT post, price FROM tg_queue WHERE post = ?').bind(post).first();
        if (row) await tgSend(env, _msg.chat.id, '✅ Цена принята: ' + _m[1] + ' — ' + price + ' ₽');
        else await tgSend(env, _msg.chat.id, '⚠️ Поста ' + _m[1] + ' нет в очереди.');
      } catch (e) {
        await tgSend(env, _msg.chat.id, '⚠️ Ошибка: ' + e.message);
      }
      return new Response('ok');
    }
  }


  /* ---------- ПОЛНАЯ ПАУЗА: бот спит у всех ---------- */
  const pausedNow = await isBotPaused(env);
  if (pausedNow) {
    const cb = update.callback_query;
    const msg0 = update.message;
    const from = (cb && cb.from) || (msg0 && msg0.from) || {};
    const uid = from.id || 0;
    const owner = isAdmin(env, uid);
    const data = (cb && cb.data) || '';
    const text = (msg0 && msg0.text) || '';

    await touchBotUser(env, from, { allowed: owner }).catch(() => {});

    // всем, кроме владельца, — полная тишина
    if (!owner) return new Response('ok');

    const chatId = (cb && cb.message && cb.message.chat && cb.message.chat.id) || (msg0 && msg0.chat && msg0.chat.id) || uid;

    // включить обратно
    if (data === 'pause:off' || /^\/(resume|on)\b/i.test(text) || String(text).trim() === '▶️ Включить') {
      await setBotPaused(env, false, uid);
      if (cb) await tgApi(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'Бот включён' });
      await tgSend(env, chatId, '▶️ <b>Бот включён</b>\n\nУведомления, кроны и публикации снова работают.', MAIN_KB);
      return new Response('ok');
    }

    // статус паузы
    if (data === 'pause:status' || /^\/(start|pause|status|help)\b/i.test(text)) {
      const info = await botPausedInfo(env);
      let since = '—';
      try { if (info && info.since) since = new Date(info.since).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }); } catch (e) {}
      const kb = { inline_keyboard: [[{ text: '▶️ Включить', callback_data: 'pause:off' }]] };
      const txt = '⏸ <b>Бот на паузе</b>\n\nС ' + since + ' МСК.\n' +
        'Он молчит у всех, кроны (сводка, напоминания, отзывы, посты) не выполняются.\n' +
        'Заявки с сайта продолжают записываться в базу — они не потеряются.';
      if (cb) await tgApi(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'Бот на паузе' });
      await tgSend(env, chatId, txt, kb);
      return new Response('ok');
    }

    // остальные сообщения владельца игнорируем — бот спит
    return new Response('ok');
  }

  if (update.callback_query) {
    const d = update.callback_query.data || '';
    const cbFrom = update.callback_query.from ? update.callback_query.from.id : 0;
    const cbAllowed = await isAllowedAdmin(env, cbFrom);
    await touchBotUser(env, update.callback_query.from, { allowed: cbAllowed });
    if (!cbAllowed) {
      await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id, text: 'Нет доступа', show_alert: true });
      return new Response('ok');
    }
    if (d.indexOf('add:') === 0) return await handleAddCallback(env, update.callback_query);
    if (d.indexOf('post:') === 0) return await handlePostCallback(env, update.callback_query);
    if (d.indexOf('srv:') === 0) return await handleSiteReviewCallback(env, update.callback_query);

    /* 🙋 Взять заявку в работу */
    if (d.indexOf('take:') === 0) {
      const leadId = Number(d.split(':')[1]);
      const from = update.callback_query.from || {};
      const nm = (await staffName(env, from.id)) ||
        [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || 'Сотрудник';
      try {
        await assignLead(env, leadId, from.id, nm, { id: String(from.id), name: nm });
        await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id, text: 'Взял: ' + nm });
        const m0 = update.callback_query.message;
        if (m0) {
          const base = String(m0.text || '').replace(/\n🙋 <b>Ответственный:<\/b>.*$/m, '');
          await tgApi(env, 'editMessageText', {
            chat_id: m0.chat.id,
            message_id: m0.message_id,
            text: base + '\n🙋 <b>Ответственный:</b> ' + esc(nm),
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: m0.reply_markup || undefined
          });
        }
      } catch (e) {
        await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id, text: 'Не получилось', show_alert: true });
      }
      return new Response('ok');
    }

    /* ✅ Подтверждение опасного действия из админки: apr:<id>:ok|no */
    if (d.indexOf('apr:') === 0) {
      const mApr = /^apr:([a-z0-9]+):(ok|no)$/.exec(d);
      const fromA = update.callback_query.from || {};
      const nm = (await staffName(env, fromA.id)) ||
        [fromA.first_name, fromA.last_name].filter(Boolean).join(' ') || fromA.username || 'владелец';
      await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id });
      if (!mApr) return new Response('ok');

      const res = await approveAction(env, mApr[1], mApr[2] === 'ok', { id: String(fromA.id), name: nm });
      let text;
      if (!res.ok) {
        text = res.error === 'expired'
          ? '⌛ <b>Запрос истёк</b>\nПовторите удаление в админке.'
          : 'Запрос уже обработан.';
      } else if (res.status === 'rejected') {
        text = '❌ <b>Удаление отменено</b>';
      } else if (res.status === 'done') {
        text = '✅ <b>Удалено</b>\n' + esc(String((res.result && res.result.title) || '')) +
          '\nВ каталоге осталось: ' + String((res.result && res.result.left) || '—') +
          '\n\nСайт обновится в течение 1–2 минут.';
      } else {
        text = '⚠️ <b>Ошибка</b>\n' + esc(String(res.error || 'неизвестно'));
      }

      const msgA = update.callback_query.message;
      if (msgA) {
        await tgApi(env, 'editMessageText', {
          chat_id: msgA.chat.id, message_id: msgA.message_id,
          text: text, parse_mode: 'HTML', disable_web_page_preview: true
        });
      } else {
        await tgSend(env, fromA.id, text, MAIN_KB);
      }
      return new Response('ok');
    }

    /* ✏️ Редактирование объекта: edit:<id>:<field> */
    if (d.indexOf('edit:') === 0) {
      const m1 = /^edit:(\d+):(price|title|desc)$/.exec(d);
      await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id });
      if (m1 && update.callback_query.message) {
        const objId = Number(m1[1]);
        const field = m1[2];
        await env.KV.put('editstate:' + cbFrom, JSON.stringify({ id: objId, field: field }), { expirationTtl: 900 });
        const label = field === 'price' ? 'новую цену числом (например 4500000)'
          : field === 'title' ? 'новый заголовок'
            : 'новое описание (одним сообщением)';
        await tgSend(env, update.callback_query.message.chat.id,
          '✏️ Объект <b>№' + objId + '</b>: пришлите ' + label + '.\nОтмена — /cancel', MAIN_KB);
      }
      return new Response('ok');
    }

    if (d.indexOf('maint:') === 0) {
      const on = d === 'maint:on';
      try {
        if (on) await env.KV.put('cfg:maintenance', '1');
        else await env.KV.delete('cfg:maintenance');
      } catch (e) { /* не критично */ }
      await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id, text: on ? 'Включено' : 'Выключено' });
      await tgSend(env, update.callback_query.message.chat.id,
        on
          ? '🛠 <b>Режим обслуживания включён</b>\n\nСайт показывает заглушку, заявки не принимаются.\nВыключить: /maintenance off'
          : '✅ <b>Режим обслуживания выключен</b>\n\nСайт снова работает в обычном режиме.',
        MAIN_KB);
      return new Response('ok');
    }

    if (d.indexOf('soldask:') === 0) {
      const objId = Number(d.split(':')[1]);
      await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id });
      if (update.callback_query.message) {
        await tgSend(env, update.callback_query.message.chat.id,
          '❓ Снять объект <b>№' + objId + '</b> с публикации?\n\n' +
          'Он исчезнет из каталога, фото останутся на диске. Вернуть можно только повторным добавлением.',
          {
            inline_keyboard: [[
              { text: '✅ Да, снять', callback_data: 'sold:' + objId },
              { text: '❌ Отмена', callback_data: 'sold:no' }
            ]]
          });
      }
      return new Response('ok');
    }

    if (d.indexOf('sold:') === 0) {
      if (d === 'sold:no') {
        await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id, text: 'Отменено' });
        return new Response('ok');
      }
      const objId = Number(d.split(':')[1]);
      try {
        const r = await removeObjectFromCatalog(env, objId);

        // убираем статическую страницу объекта и сообщаем поисковикам
        try {
          const path = 'objects/' + objId + '.html';
          const f = await ghGet(env, path);
          if (f) await ghDelete(env, path, 'Бот: объект #' + objId + ' снят — страница удалена', f.sha);
          await pingIndexNow(['https://dom-mc.ru/catalog.html']);
        } catch (e) { /* не критично */ }

        await tgApi(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id, text: 'Снят с публикации' });
        await tgSend(env, update.callback_query.message.chat.id,
          '✅ <b>Снят с публикации</b>\n\n' + esc(r.title) + '\nВ каталоге осталось объектов: ' + r.left +
          '\nЧерез 1–2 минуты сайт обновится.', MAIN_KB);
      } catch (e) {
        await tgSend(env, update.callback_query.message.chat.id, '⚠️ Не получилось: ' + esc(String((e && e.message) || e)));
      }
      return new Response('ok');
    }
    return await handleCallback(update.callback_query, env, true);
  }

  const msg = update.message;
  if (!msg) return new Response('ok');
  const fromId = msg.from ? msg.from.id : 0;
  const allowed = await isAllowedAdmin(env, fromId);
  await touchBotUser(env, msg.from, { allowed: allowed, command: !!(msg.text && msg.text.charAt(0) === '/') });

  // запоминаем сообщение пользователя, чтобы «Сброс» удалял и его команды
  if (msg.message_id) await tgTrack(env, msg.chat.id, msg.message_id);

  if (!allowed) {
    // вход по ссылке-приглашению: /start inv_XXXX
    const im = (msg.text || '').trim().match(/^\/start\s+inv_(\S+)/i);
    if (im) {
      const res = await acceptInvite(env, im[1], fromId);
      if (res.ok) {
        var staffLine = res.bound
          ? '\n\n👤 Вы привязаны как <b>' + (res.name || 'сотрудник') + '</b> · роль: <b>' + (res.role || 'manager') + '</b>.\nТеперь можно брать заявки в панели и в боте.'
          : '';
        // персональное предложение от владельца — приходит отдельным сообщением
        if (res.offer) {
          await tgSend(env, msg.chat.id, '💬 <b>Персонально для вас</b>\n\n' + esc(res.offer));
        }
        await tgSend(env, msg.chat.id,
          '✅ <b>Доступ открыт</b>\n\n' +
          'Здравствуйте! Теперь вам доступны заявки с сайта, каталог и блог.\n' +
          'Код для входа в панель заявок будет приходить сюда же.' +
          staffLine + '\n\n' +
          'Кнопки внизу — меню.', MAIN_KB);
      } else {
        await tgSend(env, msg.chat.id,
          '⚠️ Ссылка-приглашение недействительна или уже использована.\n\n' +
          'Попросите новую у владельца или отправьте /id — он добавит вас вручную.');
      }
      return new Response('ok');
    }
    // любому человеку можно узнать свой ID, чтобы владелец добавил его в список
    const t = (msg.text || '').trim().toLowerCase();
    if (msg.text && (t === '/id' || t === '/start' || t === 'id')) {
      await tgSend(env, msg.chat.id,
        '🆔 Ваш Telegram ID: <code>' + fromId + '</code>\n\n' +
        'Передайте этот номер владельцу агентства — он добавит вас в бот, и здесь появятся заявки, объекты и блог.');
      return new Response('ok');
    }
    if (msg.text) {
      await tgSend(env, msg.chat.id,
        '✅ <b>Мы получили вашу заявку</b>\n\n' +
        'Рассмотрим её и свяжемся с вами.\n' +
        'Если вопрос срочный — позвоните: <a href="tel:+79495044455">+7 949 504-44-55</a>.');
    }
    return new Response('ok');
  }

  // текст/фото внутри диалогов: добавление объекта или пост в блог
  // команды (/cancel, /post и т.п.) обрабатываем как команды, а не как ответ диалога
  const dialogCmd = !!msg.text && isDialogCommand(msg.text);

  if (!dialogCmd && (await isPosting(env, fromId))) {
    await handlePostMessage(env, msg, fromId);
    return new Response('ok');
  }
  if (!dialogCmd && (await isAdding(env, fromId))) {
    await handleAddMessage(env, msg, fromId);
    return new Response('ok');
  }

  if (!msg.text) return new Response('ok');

  const parts = msg.text.trim().split(/\s+/);
  const BTN = {
    '📋 Заявки': '/leads',
    '📊 Статистика': '/stats',
    '➕ Добавить объект': '/add',
    '✍️ Написать в блог': '/post',
    '🔗 Пригласить': '/invite',
    '👥 Люди': '/botstats',
    '💬 Отзывы': '/site-reviews',
    '🗑 Снять объект': '/sold',
    '♻️ Сброс': '/reset',
    '🌐 Открыть сайт': '/site'
  };
  const cmd = BTN[msg.text.trim()] || (parts[0] || '').toLowerCase();

  /* ✏️ ждём значение поля для редактирования объекта */
  if (String(msg.text).charAt(0) !== '/' && !BTN[msg.text.trim()]) {
    let st = null;
    try { st = await env.KV.get('editstate:' + fromId); } catch (e) { st = null; }
    if (st) {
      try {
        const s = JSON.parse(st);
        const file = await ghGet(env, env.DATA_FILE || 'js/data.json');
        const js = JSON.parse(base64ToText(file.content));
        const list = Array.isArray(js) ? js : js.objects;
        const i2 = list.findIndex((x) => Number(x.id) === Number(s.id));
        if (i2 < 0) throw new Error('объект не найден');

        let okMsg = '';
        if (s.field === 'price') {
          const n = Number(String(msg.text).replace(/\D/g, ''));
          if (!n || n < 1000) throw new Error('цена должна быть числом');
          list[i2].price = n;
          okMsg = 'Новая цена: <b>' + n.toLocaleString('ru-RU') + ' ₽</b>';
        } else if (s.field === 'title') {
          const t = String(msg.text).trim().slice(0, 140);
          if (t.length < 5) throw new Error('слишком короткий заголовок');
          list[i2].title = t;
          okMsg = 'Новый заголовок: <b>' + esc(t) + '</b>';
        } else {
          const d = String(msg.text).trim().slice(0, 4000);
          if (d.length < 20) throw new Error('слишком короткое описание');
          list[i2].description = d;
          okMsg = 'Описание обновлено (' + d.length + ' символов)';
        }

        await ghPut(env, env.DATA_FILE || 'js/data.json', textToBase64(JSON.stringify(js, null, 2) + '\n'),
          'Бот: правка объекта #' + s.id, file.sha);

        let pageUrl = '';
        try {
          const page = await saveObjectPage(env, list[i2], list, 'Бот: страница объекта #' + s.id);
          pageUrl = page && page.url ? page.url : '';
          await pingIndexNow([pageUrl, 'https://dom-mc.ru/catalog.html']);
        } catch (e) { /* страница обновится при следующей правке */ }

        await logAction(env, { id: String(fromId), name: 'бот' }, 'object.edit', 'object:' + s.id, { field: s.field });
        await env.KV.delete('editstate:' + fromId).catch(() => {});
        await tgSend(env, msg.chat.id,
          '✅ <b>Объект №' + s.id + ' обновлён</b>\n\n' + okMsg +
          (pageUrl ? '\n🔗 ' + pageUrl : '') +
          '\n\nСайт обновится в течение 1–2 минут.', MAIN_KB);
      } catch (e) {
        await tgSend(env, msg.chat.id, '⚠️ Не получилось: ' + esc(String((e && e.message) || e)) + '\nПопробуйте ещё раз или /cancel', MAIN_KB);
      }
      return new Response('ok');
    }
  }
  const arg = parts[1];

  if (cmd === '/start' || cmd === '/help') {
    await tgSend(env, msg.chat.id, GREETING, MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/id') {
    await tgSend(env, msg.chat.id, 'Ваш ID: <code>' + fromId + '</code>\nЧат: <code>' + msg.chat.id + '</code>', MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/leads') {
    const filter = arg && STATUSES.includes(arg) ? arg : '';
    const stmt = env.DB.prepare(
      'SELECT id, created_at, name, phone, message, page, status FROM leads' +
      (filter ? ' WHERE status = ?' : '') + ' ORDER BY id DESC LIMIT 8'
    );
    const rows = filter ? await stmt.bind(filter).all() : await stmt.bind().all();
    const list = rows.results || [];
    if (!list.length) {
      await tgSend(env, msg.chat.id, 'Пока заявок нет 🙂', MAIN_KB);
      return new Response('ok');
    }

    // одно сообщение вместо десяти
    let total = 0;
    const lines = [];
    const buttons = [];
    for (const r of list) {
      const block = leadCardText(r, 160);
      if (total + block.length > 3300) break;
      total += block.length + 2;
      lines.push(block.length > 400 ? block.slice(0, 400) + '…' : block.slice(0, block.length));
      buttons.push([
        { text: '📞 №' + r.id, callback_data: 'st:' + r.id + ':inwork' },
        { text: '✅ №' + r.id, callback_data: 'st:' + r.id + ':done' },
        { text: '🗑 №' + r.id, callback_data: 'del:' + r.id }
      ]);
    }

    await tgSend(env, msg.chat.id,
      '📋 <b>Заявки</b>' + (filter ? ' · ' + (STATUS_RU[filter] || filter) : '') + '\n\n' + lines.join('\n\n'),
      buttons.length ? { inline_keyboard: buttons } : MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/stats') {
    await tgSend(env, msg.chat.id, await statsText(env), NAV_KB);
    return new Response('ok');
  }

  if (cmd === '/site') {
    await tgSend(env, msg.chat.id, '🌐 <b>Сайт агентства</b>', {
      inline_keyboard: [
        [{ text: 'Открыть dom-mc.ru', url: 'https://dom-mc.ru/' }],
        [{ text: 'Панель заявок', url: 'https://dom-mc.ru/admin/leads.html' }]
      ]
    });
    return new Response('ok');
  }

  if (cmd === '/add') {
    await startAdd(env, msg.chat.id, fromId);
    return new Response('ok');
  }

  if (cmd === '/post') {
    await startPost(env, msg.chat.id, fromId);
    return new Response('ok');
  }

  if (cmd === '/reset') {
    await dropState(env, fromId);
    await dropPostState(env, fromId);

    // удаляем всё, что бот присылал (в пределах 48 часов), и показываем только приветствие с меню
    try { await tgPurge(env, msg.chat.id); } catch (e) { /* не критично */ }

    await tgSend(env, msg.chat.id, GREETING, MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/cancel') {
    await dropState(env, fromId);
    await dropPostState(env, fromId);
    await tgSend(env, msg.chat.id, '❌ Отменено.', MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/done') {
    const id = Number(arg);
    if (!id) {
      await tgSend(env, msg.chat.id, 'Укажите номер: <code>/done 12</code>');
      return new Response('ok');
    }
    await env.DB.prepare('UPDATE leads SET status = ? WHERE id = ?').bind('done', id).run();
    await tgSend(env, msg.chat.id, '✅ Заявка №' + id + ' закрыта.');
    return new Response('ok');
  }

  if (cmd === '/del') {
    const id = Number(arg);
    if (!id) {
      await tgSend(env, msg.chat.id, 'Укажите номер заявки: <code>/del 12</code>\nИли нажмите 🗑 под заявкой.');
      return new Response('ok');
    }
    const row = await env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
    if (!row) {
      await tgSend(env, msg.chat.id, 'Заявка №' + id + ' не найдена.');
      return new Response('ok');
    }
    await tgSend(env, msg.chat.id,
      leadCardText(row, 600) + '\n\n🗑 <b>Удалить заявку №' + id + '?</b>\nДействие необратимо.',
      {
        inline_keyboard: [[
          { text: '✅ Да, удалить', callback_data: 'del:ok:' + id },
          { text: '❌ Отмена', callback_data: 'cancel:' + id }
        ]]
      });
    return new Response('ok');
  }

  if (cmd === '/reviews') {
    if (!isAdmin(env, fromId)) {
      await tgSend(env, msg.chat.id, '⛔ Обновление отзывов доступно только владельцу аккаунта.');
      return new Response('ok');
    }
    await tgSend(env, msg.chat.id, '⏳ Забираю отзывы с Яндекс.Карт…');
    try {
      const r = await updateYandexReviews(env);
      if (!r.ok) {
        await tgSend(env, msg.chat.id, '⚠️ Не получилось: ' + esc(String(r.error || 'неизвестная ошибка')) +
          '\n\nПопробуйте позже или проверьте страницу: https://dom-mc.ru/reviews/');
        return new Response('ok');
      }
      const added = r.added > 0
        ? 'Новых отзывов: <b>' + r.added + '</b>\n' + r.newOnes.map((x) => '• ' + esc(x)).join('\n') + '\n'
        : 'Новых отзывов нет — всё как было.\n';
      const touched = (r.dataUpdated || r.htmlUpdated) ? 'файлы обновлены' : 'изменений нет, коммит не делал';
      await tgSend(env, msg.chat.id,
        '⭐ <b>Отзывы обновлены</b>\n\n' +
        'Всего: <b>' + r.total + '</b> (было ' + r.before + ')\n' +
        'Оценок на Картах: ' + (r.ratingsCount || '—') + '\n' +
        added +
        '\nСтраница: https://dom-mc.ru/reviews/\n' +
        'Статус: ' + touched + ' · сайт отдаст свежую версию через 1–2 минуты.', MAIN_KB);
    } catch (e) {
      await tgSend(env, msg.chat.id, '⚠️ Ошибка обновления: ' + esc(String((e && e.message) || e)));
    }
    return new Response('ok');
  }

  if (cmd === '/site-reviews') {
    try {
      const info = await siteReviewsPending(env, 5);
      if (!info.rows.length) {
        await tgSend(env, msg.chat.id,
          '💬 <b>Отзывы на сайте</b>\n\nНа проверке: 0 · опубликовано: ' + info.approved +
          '\n\nКогда кто-то оставит отзыв на dom-mc.ru/reviews, он придёт сюда с кнопками «Опубликовать» и «Отклонить».',
          MAIN_KB);
        return new Response('ok');
      }
      await tgSend(env, msg.chat.id,
        '💬 <b>Отзывы на сайте</b>\nНа проверке: <b>' + info.pending + '</b> · опубликовано: ' + info.approved,
        MAIN_KB);
      for (const r of info.rows) {
        await tgSend(env, msg.chat.id,
          '👤 ' + esc(r.name) + ' · ' + '★'.repeat(Number(r.rating) || 5) + '\n' +
          '💬 ' + esc(String(r.text || '').slice(0, 700)) + '\n' +
          '🕒 ' + esc(String(r.created_at || '')),
          {
            inline_keyboard: [[
              { text: '✅ Опубликовать', callback_data: 'srv:a:' + r.id },
              { text: '❌ Отклонить', callback_data: 'srv:r:' + r.id }
            ]]
          });
      }
    } catch (e) {
      await tgSend(env, msg.chat.id, '⚠️ Не удалось получить отзывы: ' + esc(String((e && e.message) || e)));
    }
    return new Response('ok');
  }

  if (cmd === '/price') {
    if (!(await isAllowedAdmin(env, fromId))) { await tgSend(env, msg.chat.id, '⛔ Нет доступа. Попросите владельца выдать доступ.'); return new Response('ok'); }
    const id = Number(arg);
    const price = Number(parts[2]);
    if (!id || !price || price < 1000) {
      await tgSend(env, msg.chat.id, 'Формат: <code>/price 52 4300000</code>\nНомер объекта — из карточки или из сообщения о публикации.', MAIN_KB);
      return new Response('ok');
    }
    try {
      const r = await setObjectPrice(env, id, price);
      // обновляем статическую страницу объекта и сообщаем поисковикам
      let pageUrl = 'https://dom-mc.ru/objects/' + id + '.html';
      try {
        const all = await loadCatalog(env);
        const obj = (all || []).find((o) => Number(o.id) === Number(id));
        if (obj) {
          const page = await saveObjectPage(env, obj, all, 'Бот: новая цена объекта #' + id);
          if (page && page.url) pageUrl = page.url;
          await pingIndexNow([pageUrl]);
        }
      } catch (e) { /* не критично */ }

      await tgSend(env, msg.chat.id,
        '💰 <b>Цена обновлена</b>\n\n' + esc(r.title) + '\n' +
        Number(r.old).toLocaleString('ru-RU') + ' ₽ → <b>' + Number(r.price).toLocaleString('ru-RU') + ' ₽</b>\n\n' +
        pageUrl + '\nЧерез 1–2 минуты появится на сайте.', MAIN_KB);
    } catch (e) {
      await tgSend(env, msg.chat.id, '⚠️ Не получилось: ' + esc(String((e && e.message) || e)));
    }
    return new Response('ok');
  }

  if (cmd === '/sold') {
    if (!isAdmin(env, fromId)) { await tgSend(env, msg.chat.id, '⛔ Снимать объекты может только владелец.'); return new Response('ok'); }
    const id = Number(arg);
    if (!id) {
      try {
        const list = await loadCatalog(env);
        if (!list || !list.length) {
          await tgSend(env, msg.chat.id, 'Каталог пуст — снимать нечего.', MAIN_KB);
          return new Response('ok');
        }
        const money = (n) => (Number(n) ? String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₽' : '');
        const items = list.slice().sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 10);
        const rows = items.map((o) => [{
          text: '#' + o.id + ' · ' + String(o.title || '').slice(0, 32) + (o.price ? ' · ' + money(o.price) : ''),
          callback_data: 'soldask:' + o.id
        }]);
        await tgSend(env, msg.chat.id,
          '🗑 <b>Снять объект с публикации</b>\n\n' +
          'Всего в каталоге: <b>' + list.length + '</b>. Выберите объект — покажу подтверждение.\n' +
          'Или пришлите номер: <code>/sold 52</code>',
          { inline_keyboard: rows });
      } catch (e) {
        await tgSend(env, msg.chat.id, '⚠️ Не удалось прочитать каталог: ' + esc(String((e && e.message) || e)), MAIN_KB);
      }
      return new Response('ok');
    }
    await tgSend(env, msg.chat.id,
      '❓ Снять объект <b>№' + id + '</b> с публикации?\n\n' +
      'Он исчезнет из каталога, фото останутся на диске. Вернуть можно только повторным добавлением.',
      { inline_keyboard: [[
        { text: '✅ Да, снять', callback_data: 'sold:' + id },
        { text: '❌ Отмена', callback_data: 'sold:no' }
      ]] });
    return new Response('ok');
  }

  /* ✏️ Редактирование объекта */
  if (cmd === '/edit') {
    if (!(await isAllowedAdmin(env, fromId))) { await tgSend(env, msg.chat.id, '⛔ Нет доступа. Попросите владельца выдать доступ.'); return new Response('ok'); }
    if (String(arg).toLowerCase() === 'list') {
      const list = await loadCatalog(env);
      const items = list.slice().sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 10);
      const rows = items.map((o) => [{ text: '#' + o.id + ' · ' + String(o.title || '').slice(0, 32), callback_data: 'edit:' + o.id + ':price' }]);
      await tgSend(env, msg.chat.id, '✏️ Выберите объект (кнопка откроет правку цены):', { inline_keyboard: rows });
      return new Response('ok');
    }
    const id = Number(arg);
    if (!id) {
      await tgSend(env, msg.chat.id, 'Формат: <code>/edit 52</code> — правка цены, заголовка или описания.\nСписок объектов: <code>/edit list</code>', MAIN_KB);
      return new Response('ok');
    }
    const list = await loadCatalog(env);
    const o = list.find((x) => Number(x.id) === id);
    if (!o) { await tgSend(env, msg.chat.id, 'Объект №' + id + ' не найден. Список: /edit list', MAIN_KB); return new Response('ok'); }
    await tgSend(env, msg.chat.id,
      '✏️ <b>Объект №' + o.id + '</b>\n' + esc(o.title || '') + '\n' +
      'Цена: ' + (Number(o.price) ? Number(o.price).toLocaleString('ru-RU') + ' ₽' : '—') + '\n\nЧто меняем?',
      {
        inline_keyboard: [[
          { text: '💰 Цена', callback_data: 'edit:' + o.id + ':price' },
          { text: '📝 Заголовок', callback_data: 'edit:' + o.id + ':title' }
        ], [
          { text: '📄 Описание', callback_data: 'edit:' + o.id + ':desc' },
          { text: '🗑 Снять', callback_data: 'soldask:' + o.id }
        ]]
      });
    return new Response('ok');
  }

  /* 📊 Отчёт за период */
  if (cmd === '/report') {
    if (!isAdmin(env, fromId)) { await tgSend(env, msg.chat.id, '⛔ Отчёт доступен только владельцу.'); return new Response('ok'); }
    const p = String(arg || 'day').toLowerCase();
    const period = p === 'week' || p === 'неделя' ? 'week' : p === 'month' || p === 'месяц' ? 'month' : 'day';
    const d = await reportData(env, period);
    const label = period === 'week' ? 'за 7 дней' : period === 'month' ? 'за 30 дней' : 'за сегодня';
    const rows = (d.byStaff || []).map((r) => '• ' + esc(r.name) + ' — ' + r.n + ', закрыто ' + (r.done || 0)).join('\n');
    await tgSend(env, msg.chat.id,
      '📊 <b>Отчёт ' + label + '</b>\n\n' +
      '👀 Посетители: <b>' + d.visits + '</b>\n' +
      '📞 Заявки: <b>' + d.leads + '</b>\n' +
      '🆕 Новых: ' + d.fresh + ' · 🛠 в работе: ' + d.inwork + ' · ✅ закрыто: ' + d.done + '\n' +
      '🎯 Конверсия: <b>' + d.conversion + '%</b>\n\n' +
      '👥 <b>По сотрудникам</b>\n' + (rows || '• пока нет данных') + '\n\n' +
      '<code>/report week</code> · <code>/report month</code>', MAIN_KB);
    return new Response('ok');
  }

  /* 👥 Сотрудники и их заявки */
  if (cmd === '/staff') {
    if (!isAdmin(env, fromId)) { await tgSend(env, msg.chat.id, '⛔ Доступно только владельцу.'); return new Response('ok'); }
    const list = await staffList(env);
    const d = await reportData(env, 'month');
    const staffLines = list.map((s) => '• ' + esc(s.name) + ' · ' + (s.role || 'manager') + (Number(s.active) ? '' : ' · выкл')).join('\n') || '• список пуст';
    const workLines = (d.byStaff || []).map((r) => '• ' + esc(r.name) + ' — ' + r.n + ' заявок, закрыто ' + (r.done || 0)).join('\n') || '• пока нет данных';
    await tgSend(env, msg.chat.id,
      '👥 <b>Сотрудники</b>\n' + staffLines + '\n\n' +
      '📊 <b>Заявки за 30 дней</b>\n' + workLines + '\n\n' +
      'Добавить или изменить — в админке, раздел «Сотрудники».', MAIN_KB);
    return new Response('ok');
  }

  /* 🔔 Карточка заявки с кнопками */
  if (cmd === '/remind') {
    if (!isAdmin(env, fromId)) { await tgSend(env, msg.chat.id, '⛔ Доступно только владельцу.'); return new Response('ok'); }
    const id = Number(arg);
    if (!id) { await tgSend(env, msg.chat.id, 'Формат: <code>/remind 12</code> — пришлю карточку заявки с кнопками.', MAIN_KB); return new Response('ok'); }
    const row = await env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
    if (!row) { await tgSend(env, msg.chat.id, 'Заявка №' + id + ' не найдена.', MAIN_KB); return new Response('ok'); }
    await tgSend(env, msg.chat.id, leadCardText(row, 600), KB(id));
    return new Response('ok');
  }

  /* 💾 Бэкап базы файлом в чат */
  if (cmd === '/backup') {
    if (!isAdmin(env, fromId)) { await tgSend(env, msg.chat.id, '⛔ Бэкап доступен только владельцу.'); return new Response('ok'); }
    try {
      const leads = await env.DB.prepare('SELECT * FROM leads ORDER BY id DESC LIMIT 2000').all();
      let reviews = { results: [] };
      try { reviews = await env.DB.prepare('SELECT * FROM site_reviews ORDER BY id DESC LIMIT 1000').all(); } catch (e) {}
      let objects = [];
      try { objects = await loadCatalog(env); } catch (e) {}
      const staff = await staffList(env);
      const dump = {
        exported_at: new Date().toISOString(),
        site: 'dom-mc.ru',
        leads: leads.results || [],
        site_reviews: reviews.results || [],
        staff: staff,
        objects: objects
      };
      const fname = 'moydom-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      const sent = await tgSendDocument(env, msg.chat.id, fname, JSON.stringify(dump, null, 1),
        '💾 Бэкап: ' + (leads.results || []).length + ' заявок, ' + objects.length + ' объектов');
      if (!sent || !sent.ok) await tgSend(env, msg.chat.id, '⚠️ Не удалось отправить файл. Попробуйте ещё раз.', MAIN_KB);
      await logAction(env, { id: String(fromId), name: 'бот' }, 'backup', 'db', { leads: (leads.results || []).length });
    } catch (e) {
      await tgSend(env, msg.chat.id, '⚠️ Бэкап не получился: ' + esc(String((e && e.message) || e)), MAIN_KB);
    }
    return new Response('ok');
  }

  /* 🔐 Закрыть все сессии админки */
  if (cmd === '/logoutall') {
    if (!isAdmin(env, fromId)) { await tgSend(env, msg.chat.id, '⛔ Доступно только владельцу.'); return new Response('ok'); }
    try {
      const cur = Number(await env.KV.get('auth:epoch').catch(() => 0)) || 1;
      await env.KV.put('auth:epoch', String(cur + 1));
      await logAction(env, { id: String(fromId), name: 'бот' }, 'auth.logout_all', 'sessions', {});
      await tgSend(env, msg.chat.id,
        '🔐 <b>Все сессии админки закрыты</b>\n\nСтарые токены больше не работают.\n' +
        'Для входа откройте dom-mc.ru/admin/ и получите новый код.', MAIN_KB);
    } catch (e) {
      await tgSend(env, msg.chat.id, '⚠️ Не получилось: ' + esc(String((e && e.message) || e)), MAIN_KB);
    }
    return new Response('ok');
  }

  if (cmd === '/pause' || String(msg.text || '').trim() === '⏸ Пауза') {
    if (!isAdmin(env, fromId)) {
      await tgSend(env, msg.chat.id, '⛔ Пауза доступна только владельцу.');
      return new Response('ok');
    }
    await setBotPaused(env, true, fromId);
    await tgSend(env, msg.chat.id,
      '⏸ <b>Бот на паузе</b>\n\n' +
      'Он молчит у всех: команды, кнопки, уведомления. Кроны спят — сводка, напоминания, отзывы, посты в блог.\n\n' +
      'Заявки с сайта продолжают записываться в базу — ничего не потеряется.\n' +
      'Включить обратно: кнопка ниже или <code>/resume</code>',
      { inline_keyboard: [[{ text: '▶️ Включить', callback_data: 'pause:off' }]] });
    return new Response('ok');
  }

  if (cmd === '/maintenance') {
    if (!isAdmin(env, fromId)) {
      await tgSend(env, msg.chat.id, '⛔ Режим обслуживания доступен только владельцу.');
      return new Response('ok');
    }
    const mode = String(arg || '').toLowerCase();
    const on = mode === 'on' || mode === 'вкл' || mode === '1';
    const off = mode === 'off' || mode === 'выкл' || mode === '0';

    if (!on && !off) {
      const cur = await isMaintenance(env);
      await tgSend(env, msg.chat.id,
        '🛠 <b>Режим обслуживания: ' + (cur ? 'включён' : 'выключен') + '</b>\n\n' +
        'Включить: <code>/maintenance on</code>\nВыключить: <code>/maintenance off</code>\n\n' +
        'Когда включён, на сайте показывается заглушка «Сайт на обслуживании», а формы не принимают заявки.',
        { inline_keyboard: [[
          { text: cur ? '✅ Выключить' : '🛠 Включить', callback_data: 'maint:' + (cur ? 'off' : 'on') }
        ]] });
      return new Response('ok');
    }

    try {
      if (on) await env.KV.put('cfg:maintenance', '1');
      else await env.KV.delete('cfg:maintenance');
    } catch (e) { /* не критично */ }

    await tgSend(env, msg.chat.id,
      on
        ? '🛠 <b>Режим обслуживания включён</b>\n\nСайт показывает заглушку, заявки не принимаются.\nВыключить: /maintenance off'
        : '✅ <b>Режим обслуживания выключен</b>\n\nСайт снова работает в обычном режиме.',
      MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/botstats') {
    if (!isAdmin(env, fromId)) {
      await tgSend(env, msg.chat.id, '⛔ Статистику по людям видит только владелец аккаунта.');
      return new Response('ok');
    }
    await tgSend(env, msg.chat.id, await botStatsText(env), MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/invite') {
    if (!isAdmin(env, fromId)) {
      await tgSend(env, msg.chat.id, '⛔ Ссылки-приглашения создаёт только владелец аккаунта.');
      return new Response('ok');
    }

    // /invite Имя Фамилия — персональное приглашение сотрудника (привязка к записи в админке)
    const inviteName = String(msg.text || '').replace(/^\/invite(@\w+)?\s*/i, '').trim();
    if (inviteName) {
      const staffCode = await createStaffInvite(env, { staffId: '', name: inviteName.slice(0, 80), role: 'manager' }, fromId);
      const botName = env.BOT_USERNAME || 'MoyDom_Mariupol_bot';
      const staffLink = 'https://t.me/' + botName + '?start=inv_' + staffCode;
      await tgSend(env, msg.chat.id,
        '👤 <b>Персональное приглашение</b>\n\n' +
        'Кому: <b>' + inviteName + '</b>\nРоль: manager (без прав владельца)\n' +
        'Код: <code>' + staffCode + '</code> — действует 7 дней, одноразовый.\n\n' +
        'Отправьте человеку ссылку ниже. Он нажмёт Start — и привяжется к своей записи в админке.',
        {
          inline_keyboard: [[{ text: '📨 Отправить приглашение', url: 'https://t.me/share/url?url=' + encodeURIComponent(staffLink) + '&text=' + encodeURIComponent('Доступ к админке агентства «Мой Дом»') }]]
        });
      return new Response('ok');
    }

    const code = await createInvite(env, fromId);
    const botUser = env.BOT_USERNAME || 'MoyDom_Mariupol_bot';
    const tgLink = 'https://t.me/' + botUser + '?start=inv_' + code;
    const pageLink = 'https://dom-mc.ru/admin/join.html?c=' + code;
    await tgSend(env, msg.chat.id,
      '🔗 <b>Ссылка-приглашение</b>\n\n' +
      'Код: <code>' + code + '</code> — действует 24 часа, одноразовый.\n\n' +
      '<b>Человек открывает ссылку — и сразу попадает в панель заявок</b> (вход произойдёт автоматически).\n\n' +
      'Страница приглашения: ' + pageLink + '\n' +
      'Доступ к боту — отдельно: пусть нажмёт Start по ссылке ' + tgLink + '\n\n' +
      'Важно: код одноразовый — либо панель, либо бот. Нужны оба — сделайте второе приглашение.',
      {
        inline_keyboard: [
          [{ text: '📨 Отправить приглашение', url: 'https://t.me/share/url?url=' + encodeURIComponent(pageLink) + '&text=' + encodeURIComponent('Доступ к панели агентства «Мой Дом»') }],
          [{ text: 'Открыть страницу приглашения', url: pageLink }]
        ]
      });
    return new Response('ok');
  }

  if (cmd === '/admins') {
    const base = adminIds(env);
    const extra = await extraAdminIds(env);
    await tgSend(env, msg.chat.id,
      '👥 <b>Кто имеет доступ</b>\n\n' +
      'В настройках (ADMIN_IDS): ' + (base.length ? base.map((x) => '<code>' + x + '</code>').join(', ') : '—') + '\n' +
      'Добавлены из бота: ' + (extra.length ? extra.map((x) => '<code>' + x + '</code>').join(', ') : '—') + '\n\n' +
      'Добавить: <code>/adduser 123456789</code>\nУбрать: <code>/deluser 123456789</code>', MAIN_KB);
    return new Response('ok');
  }

  if (cmd === '/adduser' || cmd === '/deluser') {
    if (!isAdmin(env, fromId)) {
      await tgSend(env, msg.chat.id, '⛔ Управлять доступом может только владелец.');
      return new Response('ok');
    }
    const id = String(arg || '').replace(/[^\d]/g, '');
    if (!id || id.length < 5) {
      await tgSend(env, msg.chat.id, 'Пришлите номер так: <code>' + cmd + ' 123456789</code>\nID человек узнаёт в боте командой /id.', MAIN_KB);
      return new Response('ok');
    }
    let extra = await extraAdminIds(env);
    if (cmd === '/adduser') {
      if (adminIds(env).indexOf(id) >= 0 || extra.indexOf(id) >= 0) {
        await tgSend(env, msg.chat.id, 'Этот ID уже в списке.', MAIN_KB);
        return new Response('ok');
      }
      extra = await setExtraAdmins(env, extra.concat([id]));
      await tgSend(env, msg.chat.id,
        '✅ Добавлен доступ для <code>' + id + '</code>.\n\n' +
        'Пусть человек откроет бота и отправит /start — появится меню.\n' +
        'Код входа в панель заявок теперь приходит и ему.\n\n' +
        'Всего с доступом: <b>' + extra.length + '</b> (плюс ' + adminIds(env).length + ' из настроек).', MAIN_KB);
    } else {
      if (adminIds(env).indexOf(id) >= 0) {
        await tgSend(env, msg.chat.id, 'Этот ID прописан в настройках (ADMIN_IDS) — из бота его не убрать, нужно менять wrangler.toml.', MAIN_KB);
        return new Response('ok');
      }
      extra = await setExtraAdmins(env, extra.filter((x) => x !== id));
      await tgSend(env, msg.chat.id, '✅ Доступ для <code>' + id + '</code> закрыт.', MAIN_KB);
    }
    return new Response('ok');
  }

  await tgSend(env, msg.chat.id, 'Неизвестная команда. Список: /help', MAIN_KB);
  return new Response('ok');
}

/* ---------- кнопки под заявкой ---------- */
async function handleCallback(query, env, allowed) {
  const fromId = query.from ? query.from.id : 0;
  const data = query.data || '';
  if (!allowed && !(await isAllowedAdmin(env, fromId))) {
    await tgApi(env, 'answerCallbackQuery', { callback_query_id: query.id, text: 'Нет доступа', show_alert: true });
    return new Response('ok');
  }

  /* 🗑 Удаление заявки: del:<id> — спросить подтверждение, del:ok:<id> — удалить, cancel:<id> — отмена */
  const delMatch = data.match(/^del:(ok:)?(\d+)$/);
  if (delMatch) {
    const id = Number(delMatch[2]);
    const msg = query.message;
    if (!delMatch[1]) {
      await tgApi(env, 'answerCallbackQuery', { callback_query_id: query.id });
      if (msg) {
        const base = String(msg.text || '').replace(/\n<b>Статус:<\/b> .*$/m, '');
        await tgApi(env, 'editMessageText', {
          chat_id: msg.chat.id,
          message_id: msg.message_id,
          text: base + '\n\n🗑 <b>Удалить заявку №' + id + '?</b>\nДействие необратимо — заявка исчезнет из базы и панели.',
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ Да, удалить', callback_data: 'del:ok:' + id },
              { text: '❌ Отмена', callback_data: 'cancel:' + id }
            ]]
          }
        });
      }
      return new Response('ok');
    }
    const res = await env.DB.prepare('DELETE FROM leads WHERE id = ?').bind(id).run();
    const removed = res && res.meta ? res.meta.changes : 0;
    await tgApi(env, 'answerCallbackQuery', {
      callback_query_id: query.id,
      text: removed ? 'Заявка №' + id + ' удалена' : 'Заявка не найдена',
      show_alert: !removed
    });
    if (msg) {
      await tgApi(env, 'editMessageText', {
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: '🗑 <b>Заявка №' + id + '</b> ' + (removed ? 'удалена' : 'не найдена'),
        parse_mode: 'HTML'
      });
    }
    return new Response('ok');
  }

  const cancelMatch = data.match(/^cancel:(\d+)$/);
  if (cancelMatch) {
    const id = Number(cancelMatch[1]);
    await tgApi(env, 'answerCallbackQuery', { callback_query_id: query.id, text: 'Отменено' });
    if (query.message) {
      const row = await env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
      if (row) {
        await tgApi(env, 'editMessageText', {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          text: leadCardText(row, 600),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: KB(id)
        });
      }
    }
    return new Response('ok');
  }

  const m = data.match(/^st:(\d+):(new|inwork|done|spam)$/);
  if (!m) {
    await tgApi(env, 'answerCallbackQuery', { callback_query_id: query.id, text: 'Непонятная кнопка' });
    return new Response('ok');
  }

  const id = Number(m[1]);
  const status = m[2];
  await env.DB.prepare('UPDATE leads SET status = ? WHERE id = ?').bind(status, id).run();
  await tgApi(env, 'answerCallbackQuery', { callback_query_id: query.id, text: 'Статус: ' + (STATUS_RU[status] || status) });

  if (query.message) {
    const msg = query.message;
    const base = String(msg.text || '').replace(/\n<b>Статус:<\/b> .*$/m, '');
    await tgApi(env, 'editMessageText', {
      chat_id: msg.chat.id,
      message_id: msg.message_id,
      text: base + '\n<b>Статус:</b> ' + (STATUS_RU[status] || status),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: status === 'done' ? { inline_keyboard: [] } : KB(id)
    });
  }
  return new Response('ok');
}

/* ---------- текст сводки ---------- */
export async function statsText(env) {
  const t = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE date(created_at) = date('now')").first();
  const w = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE created_at >= date('now','-6 days')").first();
  const fresh = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE status = 'new'").first();
  const tel = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'tel_click' AND created_at >= date('now','-6 days')").first();
  const pages = await env.DB.prepare(
    "SELECT page, COUNT(*) AS n FROM events WHERE type = 'pageview' AND created_at >= date('now','-6 days') GROUP BY page ORDER BY n DESC LIMIT 3"
  ).all();

  const top = (pages.results || []).map((p) => '• ' + esc(p.page || '/') + ' — ' + p.n).join('\n') || '• пока нет данных';

  const doneWeek = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE status = 'done' AND created_at >= date('now','-6 days')").first();
  const byStaff = await env.DB.prepare(
    "SELECT COALESCE(NULLIF(owner_name, ''), 'без ответственного') AS name, COUNT(*) AS n, SUM(status = 'done') AS done " +
    "FROM leads WHERE created_at >= date('now','-6 days') GROUP BY name ORDER BY n DESC"
  ).all();
  const staffBlock = (byStaff.results || [])
    .map((r) => '• ' + esc(r.name) + ' — ' + r.n + ', закрыто ' + (r.done || 0))
    .join('\n');

  let metrika = '';
  try {
    const m = await metrikaSummary(env, 7);
    if (m && !m.error) {
      metrika = '\n📈 <b>Яндекс.Метрика, 7 дней</b>\n' +
        'Визиты: <b>' + m.visits + '</b> · посетители: <b>' + m.users + '</b> · просмотры: <b>' + m.pageviews + '</b>\n';
    } else if (m && m.error) {
      metrika = '\n📈 Метрика: ' + esc(m.error) + '\n';
    }
  } catch (e) {}

  let botLine = '';
  try { botLine = await botUsersLine(env); } catch (e) { botLine = ''; }

  return '📊 <b>Сводка за 7 дней</b>\n\n' +
    'Заявок сегодня: <b>' + (t ? t.n : 0) + '</b>\n' +
    'Заявок за 7 дней: <b>' + (w ? w.n : 0) + '</b>\n' +
    'Новых (не обработано): <b>' + (fresh ? fresh.n : 0) + '</b>\n' +
    'Закрыто за 7 дней: <b>' + (doneWeek ? doneWeek.n : 0) + '</b>\n' +
    'Кликов «позвонить»: <b>' + (tel ? tel.n : 0) + '</b>\n' +
    botLine +
    metrika +
    '\n<b>Топ страниц:</b>\n' + top +
    (staffBlock ? '\n\n👥 <b>Сотрудники, 7 дней</b>\n' + staffBlock : '');
}

/* Ежедневный бэкап базы файлом в Telegram */
export async function dailyBackup(env) {
  if (!env.BOT_TOKEN) return;
  try {
    const leads = await env.DB.prepare('SELECT * FROM leads ORDER BY id DESC LIMIT 2000').all();
    let reviews = { results: [] };
    try { reviews = await env.DB.prepare('SELECT * FROM site_reviews ORDER BY id DESC LIMIT 1000').all(); } catch (e) {}
    let objects = [];
    try { objects = await loadCatalog(env); } catch (e) {}
    const staff = await staffList(env);
    const dump = {
      exported_at: new Date().toISOString(),
      site: 'dom-mc.ru',
      leads: leads.results || [],
      site_reviews: reviews.results || [],
      staff: staff,
      objects: objects
    };
    const fname = 'moydom-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    const text = JSON.stringify(dump, null, 1);
    for (const id of adminIds(env)) {
      await tgSendDocument(env, id, fname, text, '💾 Ежедневный бэкап базы');
    }
  } catch (e) { /* тихо */ }
}

/* ---------- ежедневная сводка по cron ---------- */
export async function dailyDigest(env) {
  if (!env.BOT_TOKEN || !env.ADMIN_IDS) return;
  await tgNotify(env, await statsText(env), MAIN_KB);
}

/* ---------- сервисные ручки (вызываются извне РФ через воркер) ---------- */
function setupAllowed(request, env) {
  const key = new URL(request.url).searchParams.get('key') || '';
  return !!env.WEBHOOK_SECRET && key === env.WEBHOOK_SECRET;
}

/** GET /api/tg/setup?key=<WEBHOOK_SECRET> — ставит вебхук бота на этот воркер */
export async function tgSetup(request, env) {
  if (!setupAllowed(request, env)) return json({ ok: false, error: 'forbidden' }, 403);
  const base = new URL(request.url).origin;

  const set = await tgApi(env, 'setWebhook', {
    url: base + '/api/tg/webhook',
    secret_token: env.WEBHOOK_SECRET,
    drop_pending_updates: true,
    allowed_updates: ['message', 'callback_query']
  });
  const info = await tgApi(env, 'getWebhookInfo', {});
  return json({
    ok: !!(set && set.ok),
    webhook: base + '/api/tg/webhook',
    setWebhook: set,
    info: info ? info.result : null
  });
}

/** GET /api/tg/test?key=<WEBHOOK_SECRET> — тестовое сообщение всем владельцам */
export async function tgTest(request, env) {
  if (!setupAllowed(request, env)) return json({ ok: false, error: 'forbidden' }, 403);
  const rs = await tgNotify(env,
    '✅ <b>Проверка связи</b>\nБот «Мой Дом» на связи. Сюда будут приходить заявки с сайта.\n\n' +
    'Кнопки внизу — меню. Если их не видно, отправьте /start.',
    MAIN_KB);
  return json({ ok: rs.some((r) => r && r.ok), sent: rs.length, response: rs });
}

/** GET /api/tg/profile?key=<WEBHOOK_SECRET> — описание бота и меню команд */
export async function tgProfile(request, env) {
  if (!setupAllowed(request, env)) return json({ ok: false, error: 'forbidden' }, 403);

  const commands = [
    { command: 'leads', description: 'Заявки с сайта' },
    { command: 'stats', description: 'Сводка за 7 дней' },
    { command: 'add', description: 'Добавить объект в каталог' },
    { command: 'post', description: 'Написать пост в блог' },
    { command: 'site', description: 'Открыть сайт' },
    { command: 'help', description: 'Помощь' }
  ];

  const results = {
    setMyCommands: await tgApi(env, 'setMyCommands', { commands: commands }),
    setMyName: await tgApi(env, 'setMyName', { name: 'Мой Дом — заявки' }),
    setMyDescription: await tgApi(env, 'setMyDescription', {
      description: 'Панель агентства недвижимости «Мой Дом»: заявки с сайта dom-mc.ru, статистика и добавление объектов в каталог.'
    }),
    setMyShortDescription: await tgApi(env, 'setMyShortDescription', {
      short_description: 'Заявки и объекты агентства «Мой Дом», Мариуполь'
    })
  };

  const done = {};
  for (const k of Object.keys(results)) done[k] = !!(results[k] && results[k].ok);

  return json({ ok: Object.keys(done).some((k) => done[k]), done: done, raw: results });
}

/** GET /api/tg/diag?key=<WEBHOOK_SECRET> — состояние бота */
export async function tgDiag(request, env) {
  if (!setupAllowed(request, env)) return json({ ok: false, error: 'forbidden' }, 403);
  const me = await tgApi(env, 'getMe', {});
  const info = await tgApi(env, 'getWebhookInfo', {});
  const hook = info && info.result ? {
    url: info.result.url, pending: info.result.pending_update_count,
    last_error: info.result.last_error_message || null, last_error_date: info.result.last_error_date || null
  } : null;
  return json({
    ok: !!(me && me.ok),
    bot: me && me.result ? { id: me.result.id, username: me.result.username } : null,
    webhook: hook,
    admins: await allAdminIds(env),
    adminsFromSettings: adminIds(env),
    adminsAddedInBot: await extraAdminIds(env),
    chat: env.TG_CHAT_ID || null
  });
}

