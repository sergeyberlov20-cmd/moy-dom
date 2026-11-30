/**
 * Админка: объекты каталога и статьи блога (правки уходят коммитом в GitHub).
 */
import { json, clean, corsHeaders, readJson } from './lib.js';
import { ghGet, ghPut, ghDelete, textToBase64, base64ToText, loadCatalog, removeObjectFromCatalog } from './github.js';
import { saveObjectPage, pingIndexNow } from './objectrender.js';
import { logAction } from './team.js';

const DATA = 'js/data.json';

const num = (v, def) => {
  const n = Number(v);
  return isFinite(n) ? n : def;
};

/* ---------- подтверждение опасных действий через Telegram ---------- */
export async function createApproval(env, kind, payload, actor) {
  const id = Math.random().toString(16).slice(2, 10);
  const req = { kind: kind, payload: payload, ts: Date.now(), status: 'pending', by: (actor && actor.name) || 'админка' };
  await env.KV.put('approve:' + id, JSON.stringify(req), { expirationTtl: 600 });

  const label = kind === 'object.remove'
    ? '🗑 Снять объект №' + payload.id + ' с публикации'
    : '🗑 Удалить фото у объекта №' + (payload.id || '');

  try {
    const { tgNotify } = await import('./lib.js');
    await tgNotify(env,
      '<b>Требуется подтверждение</b>\n\n' + label + '\n' +
      'Запросил: ' + String(req.by) + '\n\n' +
      '<i>Нажмите кнопку — действие выполнится и в админке обновится список.</i>',
      { inline_keyboard: [[
        { text: '✅ Подтвердить', callback_data: 'apr:' + id + ':ok' },
        { text: '❌ Отмена', callback_data: 'apr:' + id + ':no' }
      ]] }
    );
  } catch (e) { /* нет связи с Telegram — запрос всё равно в KV */ }

  return { id: id };
}

export async function approveAction(env, id, ok, actor) {
  const raw = await env.KV.get('approve:' + id);
  if (!raw) return { ok: false, error: 'expired' };

  let req = null;
  try { req = JSON.parse(raw); } catch (e) { return { ok: false, error: 'bad' }; }
  if (req.status !== 'pending') return { ok: false, error: 'used', status: req.status };

  if (!ok) {
    req.status = 'rejected';
    req.by = (actor && actor.name) || req.by;
    await env.KV.put('approve:' + id, JSON.stringify(req), { expirationTtl: 600 });
    return { ok: true, status: 'rejected' };
  }

  try {
    if (req.kind === 'object.remove') {
      req.result = await doObjectRemove(env, req.payload.id);
      req.status = 'done';
    } else {
      req.status = 'error';
      req.error = 'unknown kind';
    }
  } catch (e) {
    req.status = 'error';
    req.error = String((e && e.message) || e);
  }
  req.by = (actor && actor.name) || req.by;
  await env.KV.put('approve:' + id, JSON.stringify(req), { expirationTtl: 600 });
  return { ok: true, status: req.status, result: req.result || null, error: req.error || null };
}

export async function adminConfirmStatus(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  const id = clean(new URL(request.url).searchParams.get('id'), 40);
  if (!id) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const raw = await env.KV.get('approve:' + id);
  if (!raw) return json({ ok: true, status: 'expired' }, 200, corsHeaders(request, env));

  let req = null;
  try { req = JSON.parse(raw); } catch (e) { req = { status: 'bad' }; }
  return json({ ok: true, status: req.status, result: req.result || null, error: req.error || null }, 200, corsHeaders(request, env));
}

/* Само удаление объекта (используется и при подтверждении) */
export async function doObjectRemove(env, id) {
  const numId = Number(id);
  const r = await removeObjectFromCatalog(env, numId);
  try {
    const f = await ghGet(env, 'objects/' + numId + '.html');
    if (f) await ghDelete(env, 'objects/' + numId + '.html', 'Админка: объект #' + numId + ' снят', f.sha);
  } catch (e) { /* страницы может не быть */ }
  try { await pingIndexNow(['https://dom-mc.ru/catalog.html']); } catch (e) {}
  await logAction(env, { id: 'admin', name: 'админка' }, 'object.remove', 'object:' + numId, { title: r.title });
  return { id: numId, title: r.title, left: r.left };
}

/* Сотрудник может менять только цену */
export async function adminObjectPrice(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const id = Number(body && body.id);
  const price = Math.max(0, Math.round(Number(body && body.price) || 0));
  if (!id || !price) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const file = await ghGet(env, DATA);
  if (!file) return json({ ok: false, error: 'no_data' }, 500, corsHeaders(request, env));

  const js = JSON.parse(base64ToText(file.content));
  const list = Array.isArray(js) ? js : js.objects;
  const i = list.findIndex((o) => Number(o.id) === id);
  if (i < 0) return json({ ok: false, error: 'not_found' }, 404, corsHeaders(request, env));

  list[i].price = price;
  await ghPut(env, DATA, textToBase64(JSON.stringify(js, null, 2) + '\n'),
    'Админка: цена объекта #' + id + ' — ' + price, file.sha);

  try { await saveObjectPage(env, list[i], list, 'Админка: цена объекта #' + id); } catch (e) {}
  try { await pingIndexNow(['https://dom-mc.ru/objects/' + id + '.html', 'https://dom-mc.ru/catalog.html']); } catch (e) {}

  await logAction(env, { id: 'admin', name: 'админка' }, 'object.price', 'object:' + id, { price: price });
  return json({ ok: true, id: id, price: price }, 200, corsHeaders(request, env));
}

/* ---------- создание объекта ---------- */
export async function adminObjectCreate(request, env, requireAccess) {
  if (!(await requireAccess(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const title = clean(body && body.title, 140);
  const price = Math.round(Number(body && body.price) || 0);
  if (!title || !price) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const file = await ghGet(env, DATA);
  if (!file) return json({ ok: false, error: 'no_data' }, 500, corsHeaders(request, env));

  const js = JSON.parse(base64ToText(file.content));
  const list = Array.isArray(js) ? js : js.objects;
  const id = list.reduce((m, o) => Math.max(m, Number(o.id) || 0), 0) + 1;

  const obj = {
    id: id,
    type: clean(body.type, 40) || 'Квартира',
    deal: clean(body.deal, 30) || 'Продажа',
    title: title,
    price: price,
    address: clean(body.address, 200),
    phone: clean(body.phone, 40),
    rooms: Math.max(0, Math.round(Number(body.rooms) || 0)),
    area: Math.max(0, Number(body.area) || 0),
    floor: Math.max(0, Math.round(Number(body.floor) || 0)),
    floors: Math.max(0, Math.round(Number(body.floors) || 0)),
    lat: Number(body.lat) || 0,
    lon: Number(body.lon) || 0,
    image: '',
    images: [],
    description: clean(body.description, 4000),
    date: new Date().toISOString().slice(0, 10)
  };

  list.unshift(obj);
  await ghPut(env, DATA, textToBase64(JSON.stringify(js, null, 2) + '\n'),
    'Админка: новый объект #' + id + ' — ' + title, file.sha);

  let pageUrl = '';
  try {
    const page = await saveObjectPage(env, obj, list, 'Админка: страница объекта #' + id);
    pageUrl = page && page.url ? page.url : '';
    await pingIndexNow([pageUrl, 'https://dom-mc.ru/catalog.html']);
  } catch (e) { /* страница обновится при следующей правке */ }

  await logAction(env, { id: 'admin', name: 'админка' }, 'object.create', 'object:' + id, { title: title, price: price });
  return json({ ok: true, id: id, object: obj, page: pageUrl }, 200, corsHeaders(request, env));
}

/* ---------- объекты ---------- */
export async function adminObjectsList(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  try {
    const list = await loadCatalog(env);
    const items = list.map((o) => ({
      id: o.id,
      title: o.title || '',
      price: o.price || 0,
      deal: o.deal || '',
      type: o.type || '',
      rooms: o.rooms || 0,
      area: o.area || 0,
      floor: o.floor || 0,
      floors: o.floors || 0,
      address: o.address || '',
      phone: o.phone || '',
      description: o.description || '',
      images: o.images || [],
      image: o.image || ''
    }));
    return json({ ok: true, total: items.length, objects: items }, 200, corsHeaders(request, env));
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e) }, 500, corsHeaders(request, env));
  }
}

export async function adminObjectSave(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const id = Number(body && body.id);
  if (!id) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const patch = (body && body.patch) || {};
  const file = await ghGet(env, DATA);
  if (!file) return json({ ok: false, error: 'no_data' }, 500, corsHeaders(request, env));

  const json2 = JSON.parse(base64ToText(file.content));
  const list = Array.isArray(json2) ? json2 : json2.objects;
  const idx = list.findIndex((o) => Number(o.id) === id);
  if (idx < 0) return json({ ok: false, error: 'not_found' }, 404, corsHeaders(request, env));

  const o = list[idx];
  if (patch.title != null) o.title = clean(patch.title, 140);
  if (patch.address != null) o.address = clean(patch.address, 200);
  if (patch.description != null) o.description = clean(patch.description, 4000);
  if (patch.deal != null) o.deal = clean(patch.deal, 30);
  if (patch.type != null) o.type = clean(patch.type, 40);
  if (patch.phone != null) o.phone = clean(patch.phone, 40);
  if (patch.price != null) o.price = Math.max(0, Math.round(num(patch.price, o.price)));
  if (patch.rooms != null) o.rooms = Math.max(0, Math.round(num(patch.rooms, o.rooms)));
  if (patch.area != null) o.area = Math.max(0, num(patch.area, o.area));
  if (patch.floor != null) o.floor = Math.max(0, Math.round(num(patch.floor, o.floor)));
  if (patch.floors != null) o.floors = Math.max(0, Math.round(num(patch.floors, o.floors)));

  await ghPut(env, DATA, textToBase64(JSON.stringify(json2, null, 2) + '\n'),
    'Админка: объект #' + id + ' — ' + o.title, file.sha);

  let page = null;
  try {
    page = await saveObjectPage(env, o, list, 'Админка: страница объекта #' + id);
    await pingIndexNow([page.url, 'https://dom-mc.ru/catalog.html']);
  } catch (e) { /* страница обновится позже */ }

  await logAction(env, { id: 'admin', name: 'админка' }, 'object.save', 'object:' + id, { title: o.title, price: o.price });
  return json({ ok: true, id: id, page: page ? page.url : null, object: o }, 200, corsHeaders(request, env));
}

export async function adminObjectRemove(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const id = Number(body && body.id);
  if (!id) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  // удаление выполняется только после подтверждения в Telegram
  const ap = await createApproval(env, 'object.remove', { id: id }, { id: 'admin', name: 'админка' });
  return json({ ok: true, needs_confirm: true, id: ap.id }, 202, corsHeaders(request, env));
}

/* ---------- блог ---------- */
const BLOG = 'blog/index.html';
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

function humanDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  return Number(m[3]) + ' ' + MONTHS[Number(m[2]) - 1] + ' ' + m[1];
}

function parseCards(html) {
  const items = [];
  const re = /<article class="blog-card"[\s\S]*?<\/article>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[0];
    const href = (raw.match(/href="(blog-[^"]+)"/) || [])[1] || '';
    const title = ((raw.match(/<h3>[\s\S]*?<\/h3>/) || [''])[0]).replace(/<[^>]+>/g, '').trim();
    const desc = ((raw.match(/<p>([\s\S]*?)<\/p>/) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
    const dt = (raw.match(/<time datetime="([^"]+)"/) || [])[1] || '';
    const dtText = (raw.match(/<time datetime="[^"]+">([^<]+)<\/time>/) || [])[1] || '';
    const tag = (raw.match(/<span class="blog-tag[^"]*">([^<]+)<\/span>/) || [])[1] || '';
    items.push({ start: m.index, end: m.index + raw.length, raw, href, title, desc, date: dt, dateText: dtText, tag });
  }
  return items;
}

function sortCards(html) {
  const cards = parseCards(html);
  if (cards.length < 2) return html;

  for (let i = 1; i < cards.length; i++) {
    const gap = html.slice(cards[i - 1].end, cards[i].start);
    if (gap.trim() !== '') return html;
  }

  const sorted = cards.slice().sort((a, b) => {
    const ta = a.date ? Date.parse(a.date) : 0;
    const tb = b.date ? Date.parse(b.date) : 0;
    return (tb - ta) || (a.start - b.start);
  });

  return html.slice(0, cards[0].start) + sorted.map((c) => c.raw).join('\n\n') + html.slice(cards[cards.length - 1].end);
}

export async function adminBlogList(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  try {
    const f = await ghGet(env, BLOG);
    if (!f) return json({ ok: false, error: 'no_blog' }, 500, corsHeaders(request, env));
    const items = parseCards(base64ToText(f.content)).map((c) => ({
      href: c.href, title: c.title, desc: c.desc, date: c.date, dateText: c.dateText, tag: c.tag,
      cover: ((c.raw.match(/<img[^>]*src="([^"]+)"/) || [])[1] || '').replace(/^\.\.\//, '')
    }));
    return json({ ok: true, total: items.length, items }, 200, corsHeaders(request, env));
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e) }, 500, corsHeaders(request, env));
  }
}

export async function adminBlogSave(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const href = clean(body && body.href, 120);
  if (!href) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const title = body && body.title != null ? clean(body.title, 160) : null;
  const desc = body && body.desc != null ? clean(body.desc, 400) : null;
  const date = body && body.date != null ? clean(body.date, 10) : null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ ok: false, error: 'date' }, 400, corsHeaders(request, env));

  const f = await ghGet(env, BLOG);
  if (!f) return json({ ok: false, error: 'no_blog' }, 500, corsHeaders(request, env));

  let html = base64ToText(f.content);
  const card = parseCards(html).find((c) => c.href === href);
  if (!card) return json({ ok: false, error: 'not_found' }, 404, corsHeaders(request, env));

  let block = card.raw;
  if (title && title !== card.title) {
    block = block.replace(/(<h3>[\s\S]*?<a[^>]*>)([\s\S]*?)(<\/a>)/, (m, a, b, c) => a + title + c);
  }
  if (desc && desc !== card.desc) {
    block = block.replace(/(<p>)([\s\S]*?)(<\/p>)/, (m, a, b, c) => a + desc + c);
  }
  if (date && date !== card.date) {
    block = block.replace(/<time datetime="[^"]+">[^<]*<\/time>/, '<time datetime="' + date + '">' + humanDate(date) + '</time>');
    if (block.indexOf('data-publish=') >= 0) block = block.replace(/data-publish="[^"]*"/, 'data-publish="' + date + '"');
    else block = block.replace('<article class="blog-card"', '<article class="blog-card" data-publish="' + date + '"');
  }

  html = html.slice(0, card.start) + block + html.slice(card.end);
  html = sortCards(html);

  await ghPut(env, BLOG, textToBase64(html), 'Админка: статья ' + href + ' — правка', f.sha);

  if (date) {
    try {
      const pagePath = 'blog/' + href;
      const page = await ghGet(env, pagePath);
      if (page) {
        let phtml = base64ToText(page.content);
        if (phtml.indexOf('data-publish=') >= 0) phtml = phtml.replace(/data-publish="[^"]*"/, 'data-publish="' + date + '"');
        else phtml = phtml.replace('<article class="post"', '<article class="post" data-publish="' + date + '"');
        await ghPut(env, pagePath, textToBase64(phtml), 'Админка: дата публикации ' + href, page.sha);
      }
    } catch (e) { /* страница не критична */ }
  }

  await logAction(env, { id: 'admin', name: 'админка' }, 'blog.save', 'blog:' + href, { title: title, date: date });
  return json({ ok: true, href: href }, 200, corsHeaders(request, env));
}

/* ---------- создание статьи ---------- */
const escH = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function translit(s) {
  const map = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
    к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
    х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
  };
  return String(s || '').toLowerCase().split('').map((ch) => (map[ch] !== undefined ? map[ch] : (/[a-z0-9]/.test(ch) ? ch : '-'))).join('')
    .replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'article';
}

async function buildArticle(env, p) {
  const tpl = await ghGet(env, 'blog/blog-ocenka-kvartiry.html');
  if (!tpl) throw new Error('нет шаблона статьи');
  let s = base64ToText(tpl.content);

  const url = 'https://dom-mc.ru/blog/' + p.slug + '.html';
  const coverRel = '../' + (p.cover || 'images/blog/placeholder.webp');
  const absCover = 'https://dom-mc.ru/' + (p.cover || 'images/blog/placeholder.webp');
  const dateText = humanDate(p.date);
  const title = escH(p.title);
  const desc = escH(p.desc);

  s = s.replace(/<title>[^<]*<\/title>/, '<title>' + title + ' — Блог «Мой Дом»</title>');
  s = s.replace(/(<meta name="description" content=")[^"]*(")/, '$1' + desc + '$2');
  s = s.replace(/(<link rel="canonical" href=")[^"]*(")/, '$1' + url + '$2');
  s = s.replace(/(<meta property="og:title" content=")[^"]*(")/, '$1' + title + '$2');
  s = s.replace(/(<meta property="og:description" content=")[^"]*(")/, '$1' + desc + '$2');
  s = s.replace(/(<meta property="og:url" content=")[^"]*(")/, '$1' + url + '$2');
  s = s.replace(/(<meta property="og:image" content=")[^"]*(")/, '$1' + absCover + '$2');
  s = s.replace(/(<meta name="twitter:title" content=")[^"]*(")/, '$1' + title + '$2');
  s = s.replace(/(<meta name="twitter:description" content=")[^"]*(")/, '$1' + desc + '$2');
  s = s.replace(/(<meta name="twitter:image" content=")[^"]*(")/, '$1' + absCover + '$2');

  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: p.title,
    description: p.desc,
    image: [absCover],
    datePublished: p.date,
    dateModified: p.date,
    inLanguage: 'ru-RU',
    author: { '@type': 'Organization', name: 'Мультицентр недвижимости «Мой Дом»', url: 'https://dom-mc.ru/' },
    publisher: { '@type': 'Organization', name: 'Мультицентр недвижимости «Мой Дом»' },
    mainEntityOfPage: { '@type': 'WebPage', '@id': url }
  };
  s = s.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '<script type="application/ld+json">' + JSON.stringify(ld) + '</script>');

  s = s.replace(/(<h1[^>]*>)[\s\S]*?(<\/h1>)/, '$1' + title + '$2');
  s = s.replace(/<time datetime="[^"]*">[^<]*<\/time>/, '<time datetime="' + p.date + '">' + dateText + '</time>');
  s = s.replace(/(<img class="post-cover"[^>]*src=")[^"]*(")/, '$1' + coverRel + '$2');

  const cut = cutBlock(s, '<div class="post-body">');
  if (cut) s = s.slice(0, cut.innerStart) + '\n' + p.body + '\n    ' + s.slice(cut.innerEnd);
  return s;
}

export async function adminBlogCreate(request, env, requireAccess) {
  if (!(await requireAccess(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const title = clean(body && body.title, 160);
  const desc = clean(body && body.desc, 300);
  const text = sanitizeBody(body && body.body);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String((body && body.date) || '')) ? body.date : new Date().toISOString().slice(0, 10);
  const tag = clean(body && body.tag, 40) || 'Советы';
  const cover = clean(body && body.cover, 200);

  if (!title || !desc || !text) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const slug = 'blog-' + translit(title) + '-' + Date.now().toString(36);
  const pagePath = 'blog/' + slug + '.html';

  let html;
  try {
    html = await buildArticle(env, { slug: slug, title: title, desc: desc, date: date, body: text, cover: cover });
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e) }, 500, corsHeaders(request, env));
  }

  await ghPut(env, pagePath, textToBase64(html), 'Админка: новая статья — ' + title);

  const f = await ghGet(env, BLOG);
  if (!f) return json({ ok: false, error: 'no_blog' }, 500, corsHeaders(request, env));

  let list = base64ToText(f.content);
  const coverCard = cover || 'images/blog/placeholder.webp';
  const card =
    '<article class="blog-card" data-cat="' + escH(tag) + '" data-publish="' + date + '">\n' +
    '      <a class="blog-card-img" href="' + slug + '.html"><img src="../' + coverCard + '" alt="' + title + '" loading="lazy"></a>\n' +
    '      <div class="blog-card-body">\n' +
    '        <div class="blog-meta"><span class="blog-tag green">' + escH(tag) + '</span><time datetime="' + date + '">' + humanDate(date) + '</time></div>\n' +
    '        <h3><a href="' + slug + '.html">' + title + '</a></h3>\n' +
    '        <p>' + desc + '</p>\n' +
    '        <div class="blog-links"><a class="blog-read" href="' + slug + '.html">Читать полностью</a></div>\n' +
    '      </div>\n' +
    '    </article>';

  const first = list.indexOf('<article class="blog-card"');
  if (first < 0) return json({ ok: false, error: 'no_cards' }, 500, corsHeaders(request, env));
  list = list.slice(0, first) + card + '\n\n    ' + list.slice(first);
  list = sortCards(list);

  await ghPut(env, BLOG, textToBase64(list), 'Админка: карточка статьи ' + slug, f.sha);

  try { await pingIndexNow(['https://dom-mc.ru/blog/' + slug + '.html', 'https://dom-mc.ru/blog/']); } catch (e) {}
  await logAction(env, { id: 'admin', name: 'админка' }, 'blog.create', 'blog:' + slug, { title: title, date: date });

  return json({ ok: true, href: slug + '.html', url: 'https://dom-mc.ru/blog/' + slug + '.html' }, 200, corsHeaders(request, env));
}

/* ---------- текст статьи ---------- */
function cutBlock(html, marker) {
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const innerStart = start + marker.length;
  let depth = 1;
  const re = /<div\b|<\/div>/g;
  re.lastIndex = innerStart;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[0] === '</div>') {
      depth--;
      if (depth === 0) return { innerStart: innerStart, innerEnd: m.index };
    } else {
      depth++;
    }
  }
  return null;
}

function sanitizeBody(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
    .slice(0, 60000);
}

export async function adminArticleGet(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));
  const href = clean(new URL(request.url).searchParams.get('href'), 120);
  if (!href) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const page = await ghGet(env, 'blog/' + href);
  if (!page) return json({ ok: false, error: 'not_found' }, 404, corsHeaders(request, env));

  const html = base64ToText(page.content);
  const cut = cutBlock(html, '<div class="post-body">');
  return json({ ok: true, href: href, body: cut ? html.slice(cut.innerStart, cut.innerEnd) : '' }, 200, corsHeaders(request, env));
}

export async function adminArticleSave(request, env, requireAccess) {
  if (!(await requireAccess(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const href = clean(body && body.href, 120);
  const text = sanitizeBody(body && body.body);
  if (!href || !text) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const pagePath = 'blog/' + href;
  const page = await ghGet(env, pagePath);
  if (!page) return json({ ok: false, error: 'not_found' }, 404, corsHeaders(request, env));

  const html = base64ToText(page.content);
  const cut = cutBlock(html, '<div class="post-body">');
  if (!cut) return json({ ok: false, error: 'no_body' }, 400, corsHeaders(request, env));

  const out = html.slice(0, cut.innerStart) + '\n' + text + '\n    ' + html.slice(cut.innerEnd);
  await ghPut(env, pagePath, textToBase64(out), 'Админка: текст статьи ' + href, page.sha);
  await logAction(env, { id: 'admin', name: 'админка' }, 'blog.text', 'blog:' + href, { chars: text.length });

  return json({ ok: true, href: href, chars: text.length }, 200, corsHeaders(request, env));
}

/* ---------- обложка статьи ---------- */
export async function adminBlogCover(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const href = clean(body && body.href, 120);
  const path = clean(body && body.path, 200);
  const thumb = clean(body && body.thumb, 200) || path;
  if (!href || !path) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const f = await ghGet(env, BLOG);
  if (!f) return json({ ok: false, error: 'no_blog' }, 500, corsHeaders(request, env));

  let html = base64ToText(f.content);
  const card = parseCards(html).find((c) => c.href === href);
  if (!card) return json({ ok: false, error: 'not_found' }, 404, corsHeaders(request, env));

  const title = String(card.title || '').replace(/"/g, '');
  const oldCover = ((card.raw.match(/<img[^>]*src="([^"]+)"/) || [])[1] || '').replace(/^\.\.\//, '');
  const img = '<img src="../' + thumb + '" srcset="../' + thumb + ' 640w, ../' + path + ' 1600w" ' +
    'sizes="(max-width: 600px) 92vw, 340px" alt="' + title + '" loading="lazy">';

  let block = card.raw.replace(/<a class="blog-card-img"[^>]*>[\s\S]*?<\/a>/,
    '<a class="blog-card-img" href="' + href + '">' + img + '</a>');

  html = html.slice(0, card.start) + block + html.slice(card.end);
  await ghPut(env, BLOG, textToBase64(html), 'Админка: обложка статьи ' + href, f.sha);

  // обложка в самой статье + соцсети + разметка для поисковиков
  const abs = 'https://dom-mc.ru/' + path;
  try {
    const pagePath = 'blog/' + href;
    const page = await ghGet(env, pagePath);
    if (page) {
      let p = base64ToText(page.content);
      p = p.replace(/(<img class="post-cover"[^>]*src=")[^"]*(")/, '$1../' + path + '$2');
      p = p.replace(/(<meta property="og:image" content=")[^"]*(")/, '$1' + abs + '$2');
      p = p.replace(/(<meta name="twitter:image" content=")[^"]*(")/, '$1' + abs + '$2');
      p = p.replace(/"image":\[[^\]]*\]/, '"image":["' + abs + '"]');
      await ghPut(env, pagePath, textToBase64(p), 'Админка: обложка ' + href, page.sha);
    }
  } catch (e) { /* страница обновится позже */ }

  await logAction(env, { id: 'admin', name: 'админка' }, 'blog.cover', 'blog:' + href, { path: path });

  // старую загруженную обложку убираем, чтобы не копился мусор
  if (oldCover && oldCover.indexOf('images/uploads/') === 0 && oldCover !== path && oldCover !== thumb) {
    try {
      const of = await ghGet(env, oldCover);
      if (of) await ghDelete(env, oldCover, 'Админка: старая обложка ' + href, of.sha);
    } catch (e) { /* не критично */ }
  }

  return json({ ok: true, href: href, cover: path, thumb: thumb }, 200, corsHeaders(request, env));
}

/* ---------- загрузка фото ---------- */
const UPLOAD_DIR = 'images/uploads';

export async function adminUpload(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  if (!body) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));

  const b64 = String(body.data || '').replace(/^data:image\/[a-z+]+;base64,/i, '');
  if (!b64) return json({ ok: false, error: 'no_data' }, 400, corsHeaders(request, env));

  const bytes = Math.floor(b64.length * 3 / 4);
  if (bytes > 900 * 1024) return json({ ok: false, error: 'too_large', kb: Math.round(bytes / 1024) }, 413, corsHeaders(request, env));

  const base = clean(body.name, 60).replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9_-]/gi, '') || 'photo';
  const pathU = UPLOAD_DIR + '/' + base + '-' + Date.now().toString(36) + '.webp';

  await ghPut(env, pathU, b64, 'Админка: фото ' + pathU);
  await logAction(env, { id: 'admin', name: 'админка' }, 'media.upload', pathU, { kb: Math.round(bytes / 1024) });

  return json({ ok: true, path: pathU, url: 'https://dom-mc.ru/' + pathU, kb: Math.round(bytes / 1024) }, 200, corsHeaders(request, env));
}

/* ---------- фото объекта: add | main | remove | delete ---------- */
export async function adminObjectPhoto(request, env, requireAdmin) {
  if (!(await requireAdmin(request, env))) return json({ ok: false, error: 'auth' }, 401, corsHeaders(request, env));

  const body = await readJson(request);
  const id = Number(body && body.id);
  const path0 = clean(body && body.path, 200);
  const action = clean(body && body.action, 20) || 'add';
  if (!id || !path0) return json({ ok: false, error: 'bad_request' }, 400, corsHeaders(request, env));
  if (['add', 'main', 'remove', 'delete'].indexOf(action) < 0) {
    return json({ ok: false, error: 'action' }, 400, corsHeaders(request, env));
  }

  const file = await ghGet(env, DATA);
  if (!file) return json({ ok: false, error: 'no_data' }, 500, corsHeaders(request, env));

  const js = JSON.parse(base64ToText(file.content));
  const list = Array.isArray(js) ? js : js.objects;
  const i = list.findIndex((o) => Number(o.id) === id);
  if (i < 0) return json({ ok: false, error: 'not_found' }, 404, corsHeaders(request, env));

  const o = list[i];
  let images = Array.isArray(o.images) ? o.images.slice() : [];

  if (action === 'add') {
    if (images.indexOf(path0) < 0) images.push(path0);
    if (!o.image) o.image = path0;
  } else if (action === 'main') {
    images = [path0].concat(images.filter((x) => x !== path0));
    o.image = path0;
  } else {
    images = images.filter((x) => x !== path0);
    if (o.image === path0) o.image = images[0] || '';
  }
  o.images = images;

  await ghPut(env, DATA, textToBase64(JSON.stringify(js, null, 2) + '\n'),
    'Админка: фото объекта #' + id + ' (' + action + ')', file.sha);

  try { await saveObjectPage(env, o, list, 'Админка: фото объекта #' + id); } catch (e) { /* обновится при следующей правке */ }
  try { await pingIndexNow(['https://dom-mc.ru/objects/' + id + '.html']); } catch (e) {}

  if (action === 'delete') {
    try {
      const f = await ghGet(env, path0);
      if (f) await ghDelete(env, path0, 'Админка: удалено фото ' + path0, f.sha);
    } catch (e) { /* файла может не быть */ }
  }

  await logAction(env, { id: 'admin', name: 'админка' }, 'object.photo', 'object:' + id, { action: action, path: path0 });
  return json({ ok: true, id: id, image: o.image, images: images }, 200, corsHeaders(request, env));
}