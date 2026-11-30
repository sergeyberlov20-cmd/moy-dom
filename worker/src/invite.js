/**
 * Приглашения.
 *  - обычное: владелец создаёт код, человек жмёт Start — получает доступ к панели (без прав владельца);
 *  - персональное (staff): код привязан к записи сотрудника (имя + роль). Когда человек жмёт Start,
 *    его Telegram привязывается к этой записи — и он «садится на своё место».
 * Код одноразовый.
 */
import { randomHex, adminIds, extraAdminIds, setExtraAdmins } from './lib.js';

const TTL = 60 * 60 * 24;          // обычное приглашение — 24 часа
const TTL_STAFF = 60 * 60 * 24 * 7; // персональное — 7 дней (человек может открыть позже)

const key = (code) => 'invite:' + code;
const normalize = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

function staffRole(role) {
  return String(role || '').toLowerCase() === 'editor' ? 'editor' : 'manager';
}

/* ---------- создание ---------- */
export async function createInvite(env, byUserId) {
  const code = normalize(randomHex(4));
  await env.KV.put(key(code), JSON.stringify({ kind: 'admin', by: String(byUserId), at: Date.now() }), { expirationTtl: TTL });
  return code;
}

export async function createStaffInvite(env, opts, byUserId) {
  const o = opts || {};
  const code = normalize(randomHex(4));
  const payload = {
    kind: 'staff',
    staffId: String(o.staffId || ''),
    name: String(o.name || 'Сотрудник').slice(0, 80),
    role: staffRole(o.role),
    offer: String(o.offer || '').slice(0, 1200),   // персональное предложение человеку
    by: String(byUserId || ''),
    at: Date.now()
  };
  await env.KV.put(key(code), JSON.stringify(payload), { expirationTtl: TTL_STAFF });
  return code;
}

/* ---------- принятие (бот: /start inv_КОД) ---------- */
export async function acceptInvite(env, code, userId) {
  const c = normalize(code);
  if (!c) return { ok: false, reason: 'empty' };

  const raw = await env.KV.get(key(c));
  if (!raw) return { ok: false, reason: 'invalid' };

  let payload = null;
  try { payload = JSON.parse(raw); } catch (e) { payload = null; }

  const id = String(userId);

  /* персональное приглашение сотрудника */
  if (payload && payload.kind === 'staff') {
    const name = String(payload.name || 'Сотрудник');
    const role = staffRole(payload.role);

    try {
      await env.DB.prepare(
        'INSERT INTO staff (id, name, role, active) VALUES (?, ?, ?, 1) ' +
        'ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role, active = 1'
      ).bind(id, name, role).run();

      // заглушку (незанятую запись) выключаем, чтобы не было двух одинаковых людей
      if (payload.staffId && String(payload.staffId) !== id) {
        await env.DB.prepare('UPDATE staff SET active = 0 WHERE id = ?').bind(String(payload.staffId)).run();
      }
    } catch (e) { /* база недоступна — доступ всё равно выдаём */ }

    if (adminIds(env).indexOf(id) < 0) {
      const extra = await extraAdminIds(env);
      if (extra.indexOf(id) < 0) await setExtraAdmins(env, extra.concat([id]));
    }

    await env.KV.delete(key(c));
    return { ok: true, bound: true, name: name, role: role, code: c, offer: String(payload.offer || '') };
  }

  /* обычное приглашение: доступ без прав владельца */
  if (adminIds(env).indexOf(id) >= 0) {
    await env.KV.delete(key(c));
    return { ok: true, already: true, code: c };
  }

  const extra = await extraAdminIds(env);
  if (extra.indexOf(id) < 0) await setExtraAdmins(env, extra.concat([id]));
  await env.KV.delete(key(c));
  return { ok: true, already: false, code: c };
}

/**
 * Обмен приглашения на сессию панели: человек открывает ссылку и сразу попадает в админку.
 * Код одноразовый (после обмена удаляется).
 */
export async function redeemInviteForPanel(env, code) {
  const c = normalize(code);
  if (!c) return { ok: false, error: 'empty' };

  const raw = await env.KV.get(key(c));
  if (!raw) return { ok: false, error: 'invalid' };

  const token = randomHex(32);
  let ep = 1;
  try { ep = Number(await env.KV.get('auth:epoch')) || 1; } catch (e) { ep = 1; }
  // приглашённый получает роль «сотрудник»: может брать заявки и смотреть каталог, но не удалять
  await env.KV.put('sess:' + token, JSON.stringify({ ts: Date.now(), ip: null, ua: 'invite', epoch: ep, role: 'staff' }), { expirationTtl: 60 * 60 * 24 * 30 });
  await env.KV.delete(key(c));
  return { ok: true, token: token };
}

/** Проверка кода без сжигания — для страницы /admin/join.html */
export async function peekInvite(env, code) {
  const c = normalize(code);
  if (!c) return false;
  return !!(await env.KV.get(key(c)));
}