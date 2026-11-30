import { json, corsPreflight, readJson, corsHeaders, isMaintenance, isBotPaused } from './lib.js';
import { handleLead, handleEvent } from './leads.js';
import { handleTelegram, dailyDigest, dailyBackup, tgSetup, tgTest, tgDiag, tgProfile } from './bot.js';
import { handleTgQueue } from './tgqueue.js';
import { monitor } from "./monitor.js";
import { remindStale } from './remind.js';
import { releaseScheduled, postRelease } from './release.js';
import { reviewsDry, updateYandexReviews, runReviewsCron } from './reviews.js';
import { handleSiteReview, handleSiteReviewsGet } from './siteReviews.js';
import { redeemInviteForPanel } from './invite.js';
import { ghDiag } from './diag.js';
import {
  adminLogin, adminVerify, adminLogout, adminLogoutAll, adminMe,
  adminLeads, adminUpdateLead, adminStats, adminExport, adminBotStats, requireAdmin, requireOwner
} from './admin.js';
import { adminStaff, adminStaffInvite, adminStaffSend, adminLeadAssign, adminReport, adminAudit } from './team.js';
import { adminObjectsList, adminObjectSave, adminObjectRemove, adminBlogList, adminBlogSave, adminUpload, adminObjectPhoto, adminBlogCover, adminArticleGet, adminArticleSave, adminConfirmStatus, adminObjectPrice, adminObjectCreate, adminBlogCreate } from './adminObjects.js';

const RT = [
  ['/api/status', 'GET', async (request, env) => json({
    maintenance: await isMaintenance(env),
    message: 'Обновляем каталог — вернёмся совсем скоро.'
  }, 200, corsHeaders(request, env))],
  ['/api/lead', 'POST', async (request, env, ctx) => {
    if (await isMaintenance(env)) return json({ ok: false, error: 'maintenance' }, 503, corsHeaders(request, env));
    return handleLead(request, env, ctx);
  }],
  ['/api/event', 'POST', handleEvent],
  ['/api/reviews/site', 'GET', handleSiteReviewsGet],
  ['/api/reviews/site', 'POST', handleSiteReview],
  ['/api/tg/webhook', 'POST', handleTelegram],
  ['/api/tg/queue', 'GET', handleTgQueue],
  ['/api/tg/queue', 'POST', handleTgQueue],
  ['/api/tg/setup', 'GET', tgSetup],
  ['/api/tg/test', 'GET', tgTest],
  ['/api/tg/diag', 'GET', tgDiag],
  ['/api/tg/profile', 'GET', tgProfile],
  ['/api/diag/gh', 'GET', ghDiag],
  ['/api/post/release', 'GET', postRelease],
  ['/api/invite/session', 'POST', async (request, env) => {
    const body = await readJson(request);
    const code = body && body.code ? String(body.code).slice(0, 20) : '';
    const r = await redeemInviteForPanel(env, code);
    return json(r, r.ok ? 200 : 401, corsHeaders(request, env));
  }],
  ['/api/reviews/update', 'GET', async (request, env) => {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') || '';
    if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) return json({ ok: false, error: 'forbidden' }, 403);
    try {
      // ?notify=1 — тот же путь, что у крона, с сообщением в Telegram о новых отзывах
      return json(url.searchParams.get('notify') === '1' ? await runReviewsCron(env) : await updateYandexReviews(env));
    } catch (e) {
      return json({ ok: false, error: String((e && e.message) || e) }, 500);
    }
  }],
  ['/api/reviews/dry', 'GET', async (request, env) => {
    const key = new URL(request.url).searchParams.get('key') || '';
    if (!env.WEBHOOK_SECRET || key !== env.WEBHOOK_SECRET) return json({ ok: false, error: 'forbidden' }, 403);
    return json(await reviewsDry());
  }],
  ['/api/admin/login', 'POST', adminLogin],
  ['/api/admin/verify', 'POST', adminVerify],
  ['/api/admin/logout', 'POST', adminLogout],
  ['/api/admin/logout-all', 'POST', adminLogoutAll],
  ['/api/admin/me', 'GET', adminMe],
  ['/api/admin/leads', 'GET', adminLeads],
  ['/api/admin/lead', 'POST', adminUpdateLead],
  ['/api/admin/stats', 'GET', adminStats],
  ['/api/admin/botstats', 'GET', adminBotStats],
  ['/api/admin/export', 'GET', adminExport],
  ['/api/admin/staff/invite', 'POST', (r, e) => adminStaffInvite(r, e, requireOwner)],
  ['/api/admin/staff/send', 'POST', (r, e) => adminStaffSend(r, e, requireOwner)],
  ['/api/admin/staff', 'GET', (r, e) => adminStaff(r, e, requireAdmin)],
  ['/api/admin/staff', 'POST', (r, e) => adminStaff(r, e, requireOwner)],
  ['/api/admin/lead/assign', 'POST', (r, e) => adminLeadAssign(r, e, requireAdmin)],
  ['/api/admin/report', 'GET', (r, e) => adminReport(r, e, requireAdmin)],
  ['/api/admin/audit', 'GET', (r, e) => adminAudit(r, e, requireOwner)],
  ['/api/admin/objects', 'GET', (r, e) => adminObjectsList(r, e, requireAdmin)],
  ['/api/admin/object/create', 'POST', (r, e) => adminObjectCreate(r, e, requireAdmin)],
  ['/api/admin/object/save', 'POST', (r, e) => adminObjectSave(r, e, requireAdmin)],
  ['/api/admin/object/price', 'POST', (r, e) => adminObjectPrice(r, e, requireAdmin)],
  ['/api/admin/object/remove', 'POST', (r, e) => adminObjectRemove(r, e, requireOwner)],
  ['/api/admin/blog', 'GET', (r, e) => adminBlogList(r, e, requireAdmin)],
  ['/api/admin/blog/save', 'POST', (r, e) => adminBlogSave(r, e, requireAdmin)],
  ['/api/admin/blog/create', 'POST', (r, e) => adminBlogCreate(r, e, requireAdmin)],
  ['/api/admin/upload', 'POST', (r, e) => adminUpload(r, e, requireAdmin)],
  ['/api/admin/object/photo', 'POST', (r, e) => adminObjectPhoto(r, e, requireAdmin)],
  ['/api/admin/blog/cover', 'POST', (r, e) => adminBlogCover(r, e, requireAdmin)],
  ['/api/admin/article', 'GET', (r, e) => adminArticleGet(r, e, requireAdmin)],
  ['/api/admin/article', 'POST', (r, e) => adminArticleSave(r, e, requireAdmin)],
  ['/api/admin/confirm', 'GET', (r, e) => adminConfirmStatus(r, e, requireAdmin)]
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') return corsPreflight(request, env);

    /* Общая защита админских ручек: размер тела и Origin для изменяющих запросов */
    if (path.indexOf('/api/admin/') === 0) {
      const limit = path === '/api/admin/upload' ? 5 * 1024 * 1024 : 300 * 1024;
      const len = Number(request.headers.get('Content-Length') || 0);
      if (len > limit) return json({ ok: false, error: 'too_large' }, 413);
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        const origin = request.headers.get('Origin') || '';
        const list = String(env.SITE_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (origin && list.length && list.indexOf(origin) < 0) {
          return json({ ok: false, error: 'origin' }, 403);
        }
      }
    }

    if (path === '/') return json({ ok: true, service: 'moydom-leads', v: 1 });

    for (const [route, method, handler] of RT) {
      if (path === route && request.method === method) {
        try {
          return await handler(request, env, ctx);
        } catch (e) {
          return json({ ok: false, error: 'server', detail: String((e && e.message) || e) }, 500);
        }
      }
    }
    return json({ ok: false, error: 'not_found' }, 404);
  },

  async scheduled(controller, env, ctx) {
    /* Полная пауза: пока бот усыплён, кроны не выполняются совсем */
    try { if (await isBotPaused(env)) return; } catch (e) {}

    const cron = (controller && controller.cron) || '';
    if (cron === '0 * * * *') {
      ctx.waitUntil(monitor(env).catch(() => null));
    } else if (cron === '0 6 * * *') {
      ctx.waitUntil(releaseScheduled(env).catch(() => null));
      ctx.waitUntil(dailyDigest(env));
      ctx.waitUntil(dailyBackup(env).catch(() => null));
    } else if (cron === '0 4 1,15 * *') {
      // раз в две недели: 1-го и 15-го в 07:00 МСК
      ctx.waitUntil(runReviewsCron(env).catch(() => null));
    } else {
      ctx.waitUntil(remindStale(env));
    }
  }
};
