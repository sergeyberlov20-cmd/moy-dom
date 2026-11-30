/**
 * Команда: сотрудники, ответственные в заявках, журнал действий, отчёты.
 */
import { json, clean, corsHeaders, readJson, tgSend } from './lib.js';
import { createStaffInvite } from './invite.js';

const ROLES = ['owner', 'manager', 'editor'];

/* ---------- журнал действий ---------- */
export async function logAction(env, actor, action, target, meta) {
  try {
    await env.DB.prepare(
      'INSERT INTO audit (actor_id, actor_name, action, target, meta) VALUES (?, ?, ?, ?, ?)'
    ).bind(
      String((actor && actor.id) || ''),
      String((actor && actor.name) || ''),
      String(action || ''),
      String(target || ''),
      meta ? JSON.stringify(meta) : ''
    ).run();
  } catch (e) { /* журнал не должен ломать действие */ }
}

/* ---------- сотрудники ---------- */
export async function staffList(env) {
  try {
    const r = await env.DB.prepare('SELECT id, name, role, active, created_at FROM staff ORDER BY active DESC, name').all();
    return (r && r.results) || [];
  } catch (e) { return []; }
}

export async function staffName(env, userId) {
  try {
    const r = await env.DB.prepare('SELECT name FROM staff WHERE id = ?').bind(String(userId)).first();
    return (r && r.name) || '';
  } catch (e) { return ''; }
}

export async function ensureStaff(env, id, name, role) {
  try {
    await env.DB.prepare(
      'INSERT INTO staff (id, name, role, active) VALUES (?, ?, ?, 1) ' +
      'ON CONFLICT(id) DO UPDATE SET name = excluded.name'
    ).bind(String(id), String(name || 'Сотрудник'), ROLES.indexOf(role) >= 0 ? role : 'manager').run();
  } catch (e) { /* не критично */ }
}

/* ---------- назначение заявки ---------- */
export async function assignLead(env, id, ownerId, ownerName, actor, action) {
  const leadId = Number(id);
  if (!leadId) throw new Error('bad id');

  if (!ownerId) {
    await env.DB.prepare('UPDATE leads SET owner_id = NULL, owner_name = NULL, taken_at = NULL WHERE id = ?').bind(leadId).run();
  } else {
    await env.DB.prepare(
      "UPDATE leads SET owner_id = ?, owner_name = ?, taken_at = datetime('now'), " +
      "status = CASE WHEN status = 'new' THEN 'inwork' ELSE status END WHERE id = ?"
    ).bind(String(ownerId), String(ownerName || ''), leadId).run();
  }

  await logAction(env, actor, action || (ownerId ? 'lead.take' : 'lead.release'), 'lead:' + leadId, { owner: ownerName || null });
  return await env.DB.prepare('SELECT id, status, owner_id, owner_name FROM leads WHERE id = ?').bind(leadId).first();
}

/* ---------- отчёт за период ---------- */
export async function reportData(env, period) {
  const p = period === 'month' ? 'month' : period === 'week' ? 'week' : 'day';
  const since = p === 'month' ? '-29 days' : p === 'week' ? '-6 days' : '0 days';

  const lead = await env.DB.prepare(
    "SELECT COUNT(*) AS n, SUM(status = 'done') AS done, SUM(status = 'new') AS fresh, SUM(status = 'inwork') AS inwork " +
    "FROM leads WHERE created_at >= date('now', ?)"
  ).bind(since).first();

  const visits = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE type = 'pageview' AND created_at >= date('now', ?)"
  ).bind(since).first();

  const byStaff = await env.DB.prepare(
    "SELECT COALESCE(NULLIF(owner_name, ''), 'без ответственного') AS name, COUNT(*) AS n, SUM(status = 'done') AS done " +
    "FROM leads WHERE created_at >= date('now', ?) GROUP BY name ORDER BY n DESC"
  ).bind(since).all();

  const byDay = await env.DB.prepare(
    "SELECT date(created_at) AS d, COUNT(*) AS n FROM leads WHERE created_at >= date('now', ?) GROUP BY d ORDER BY d"
  ).bind(since).all();

  const total = (lead && lead.n) || 0;
  const done = (lead && lead.done) || 0;
  const views = (visits && visits.n) || 0;

  return {
    period: p,
    leads: total,
    done: done,
    fresh: (lead && lead.fresh) || 0,
    inwork: (lead && lead.inwork) || 0,
    visits: views,
    conversion: views ? Math.round((total / views) * 1000) / 10 : 0,
    byStaff: (byStaff && byStaff.results) || [],
    byDay: (byDay && byDay.results) || []
  };
}

/* ---------- API для админки ---------- */
export async function adminStaff(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  if (request.method === 'GET') {
    return json({ ok: true, staff: await staffList(env) }, 200, corsHeaders(request, env));
  }

  const body = await readJson(request);
  const id = clean(body && body.id, 40);
  const name = clean(body && body.name, 80);
  if (!id || !name) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const role = ROLES.indexOf(clean(body && body.role, 20)) >= 0 ? body.role : 'manager';
  const active = body && body.active === false ? 0 : 1;

  await env.DB.prepare(
    'INSERT INTO staff (id, name, role, active) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role, active = excluded.active'
  ).bind(id, name, role, active).run();

  await logAction(env, { id: 'admin', name: 'админка' }, 'staff.save', 'staff:' + id, { name, role, active });
  return json({ ok: true, staff: await staffList(env) }, 200, corsHeaders(request, env));
}

/* ---------- персональное приглашение сотрудника ---------- */
export async function adminStaffInvite(request, env, requireOwner) {
  if (!(await requireOwner(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, corsHeaders(request, env));

  const body = await readJson(request);
  const name = clean(body && body.name, 80);
  if (!name) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const role = clean(body && body.role, 20) === 'editor' ? 'editor' : 'manager';
  const staffId = clean(body && body.id, 40);
  const offer = String((body && body.offer) || '').slice(0, 1200);

  // уже привязан к Telegram — приглашение не требуется
  if (staffId && /^\d{5,20}$/.test(staffId)) {
    return json({ ok: false, error: 'already_bound', hint: 'Сотрудник уже привязан к Telegram — вход в панель доступен.' }, 409, corsHeaders(request, env));
  }

  const code = await createStaffInvite(env, { staffId: staffId, name: name, role: role, offer: offer }, 'admin');
  const bot = env.BOT_USERNAME || 'MoyDom_Mariupol_bot';

  return json({
    ok: true,
    code: code,
    name: name,
    role: role,
    offer: offer,
    link_tg: 'https://t.me/' + bot + '?start=inv_' + code,
    link_web: 'https://dom-mc.ru/admin/join.html?c=' + code,
    ttl_hours: 168
  }, 200, corsHeaders(request, env));
}

/**
 * Отправить приглашение человеку прямо в Telegram (если известен его Telegram ID).
 * Тело: { to: '123456789', text: '...' }
 */
export async function adminStaffSend(request, env, requireOwner) {
  if (!(await requireOwner(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, corsHeaders(request, env));

  const body = await readJson(request);
  const to = clean(body && body.to, 40);
  const text = String((body && body.text) || '').slice(0, 3500);

  if (!to) return json({ ok: false, error: 'no_tg', hint: 'У сотрудника нет Telegram ID — отправьте ссылку вручную.' }, 400, corsHeaders(request, env));
  if (!/^\d{5,20}$/.test(to)) return json({ ok: false, error: 'bad_tg', hint: 'Telegram ID должен быть числом.' }, 400, corsHeaders(request, env));
  if (!text.trim()) return json({ ok: false, error: 'empty' }, 400, corsHeaders(request, env));

  const r = await tgSend(env, to, text);
  if (!r || !r.ok) {
    // текст мог содержать символы, ломающие HTML-разметку — пробуем без неё
    let plain = null;
    try {
      plain = await tgSend(env, to, text.replace(/[<>&]/g, function (ch) {
        return ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&amp;';
      }));
    } catch (e) { plain = null; }
    if (!plain || !plain.ok) {
      return json({ ok: false, error: 'tg_failed', hint: 'Telegram не принял сообщение: человек ещё не писал боту.' }, 502, corsHeaders(request, env));
    }
  }

  await logAction(env, { id: 'admin', name: 'админка' }, 'staff.send', 'tg:' + to, {});
  return json({ ok: true }, 200, corsHeaders(request, env));
}

export async function adminLeadAssign(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const id = Number(body && body.id);
  if (!id) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const ownerId = clean(body && body.owner_id, 40);
  const ownerName = clean(body && body.owner_name, 80);
  const row = await assignLead(env, id, ownerId, ownerName, { id: 'admin', name: 'админка' });
  return json({ ok: true, lead: row }, 200, corsHeaders(request, env));
}

export async function adminReport(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  const period = new URL(request.url).searchParams.get('period') || 'day';
  return json(Object.assign({ ok: true }, await reportData(env, period)), 200, corsHeaders(request, env));
}

export async function adminAudit(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  const r = await env.DB.prepare('SELECT id, created_at, actor_name, action, target, meta FROM audit ORDER BY id DESC LIMIT 100').all();
  return json({ ok: true, items: (r && r.results) || [] }, 200, corsHeaders(request, env));
}