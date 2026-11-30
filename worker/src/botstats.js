/**
 * Учёт тех, кто пользуется ботом: кто писал, когда, сколько раз, есть ли доступ.
 * Владельцы и сотрудники с доступом в панель из списка скрыты — показываем только клиентов.
 */
import { esc, allAdminIds } from './lib.js';

/* ID, которых не показываем в списке пользователей бота (мы сами) */
async function hiddenIds(env) {
  try {
    return (await allAdminIds(env)).map(String);
  } catch (e) {
    return [];
  }
}

function visibleOnly(rows, hide) {
  return (rows || []).filter(function (u) { return hide.indexOf(String(u.user_id)) < 0; });
}

/* Кол-во по датам считаем в JS — список небольшой, зато фильтр надёжный */
function utcDay(s) { return String(s || '').slice(0, 10); }
function todayUtc() { return new Date().toISOString().slice(0, 10); }
function daysAgoUtc(n) {
  const d = new Date(Date.now() - n * 86400000);
  return d.toISOString().slice(0, 10);
}

/* Отметить активность пользователя (вызывается на каждое сообщение и нажатие кнопки) */
export async function touchBotUser(env, from, opts) {
  if (!from || !from.id) return;
  const id = String(from.id);
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 60);
  const username = from.username ? '@' + from.username : '';
  const isCmd = opts && opts.command ? 1 : 0;
  const allowed = opts && opts.allowed ? 1 : 0;

  try {
    await env.DB.prepare(
      "INSERT INTO bot_users (user_id, name, username, messages, commands, allowed, first_seen, last_seen) " +
      "VALUES (?, ?, ?, 1, ?, ?, datetime('now'), datetime('now')) " +
      "ON CONFLICT(user_id) DO UPDATE SET " +
      "messages = messages + 1, " +
      "commands = commands + excluded.commands, " +
      "name = excluded.name, " +
      "username = excluded.username, " +
      "allowed = excluded.allowed, " +
      "last_seen = datetime('now')"
    ).bind(id, name, username, isCmd, allowed).run();
  } catch (e) {
    /* статистика не должна ломать работу бота */
  }
}

/* Короткая строка для утренней сводки */
export async function botUsersLine(env) {
  let rows = [];
  try {
    const r = await env.DB.prepare('SELECT user_id, allowed, last_seen FROM bot_users').all();
    rows = visibleOnly(r.results, await hiddenIds(env));
  } catch (e) { rows = []; }
  if (!rows.length) return '';
  const withAccess = rows.filter(function (u) { return Number(u.allowed); }).length;
  const since = daysAgoUtc(6);
  const week = rows.filter(function (u) { return utcDay(u.last_seen) >= since; }).length;
  return '👥 Пользуются ботом: <b>' + rows.length + '</b> (с доступом: ' + withAccess + ', активны за 7 дней: ' + week + ')\n';
}

/* Подробная сводка по команде /botstats */
export async function botStatsText(env) {
  let all = [];
  try {
    const r = await env.DB.prepare(
      'SELECT user_id, name, username, messages, commands, allowed, first_seen, last_seen ' +
      'FROM bot_users ORDER BY last_seen DESC'
    ).all();
    all = visibleOnly(r.results, await hiddenIds(env));
  } catch (e) { all = []; }

  if (!all.length) {
    return '👥 <b>Пользователи бота</b>\n\nПока никто не писал боту.';
  }

  const withAccess = all.filter(function (u) { return Number(u.allowed); }).length;
  const today = todayUtc();
  const since = daysAgoUtc(6);
  const todayN = all.filter(function (u) { return utcDay(u.last_seen) === today; }).length;
  const weekN = all.filter(function (u) { return utcDay(u.last_seen) >= since; }).length;
  let msgs = 0, cmds = 0;
  all.forEach(function (u) { msgs += Number(u.messages) || 0; cmds += Number(u.commands) || 0; });

  const rows = all.slice(0, 12);
  const list = rows.map((u) => {
    const who = esc(u.name || 'без имени') + (u.username ? ' ' + esc(u.username) : '');
    const mark = u.allowed ? '✅' : '⛔';
    return mark + ' ' + who + ' — <code>' + esc(u.user_id) + '</code>\n' +
      '   сообщений: ' + (u.messages || 0) + ', команд: ' + (u.commands || 0) + ', был: ' + esc(u.last_seen) + ' UTC';
  }).join('\n');

  return '👥 <b>Пользователи бота</b>\n\n' +
    'Всего писавших: <b>' + all.length + '</b>\n' +
    'С доступом: <b>' + withAccess + '</b> · без доступа: ' + (all.length - withAccess) + '\n' +
    'Активны сегодня: <b>' + todayN + '</b> · за 7 дней: <b>' + weekN + '</b>\n' +
    'Сообщений всего: ' + msgs + ' · команд: ' + cmds + '\n\n' +
    '<b>Последние ' + rows.length + ':</b>\n' + list;
}
