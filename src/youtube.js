// YouTube videos ranked by what they sell. Each organic link (origin "YouTube") can point to its video; with a free
// YouTube Data API key the panel pulls the title, thumbnail and views, and puts them next to clicks and sales.
import * as T from "./tracker.js";
import * as GA from "./googleads.js";
import { getSettings, readRange, setSetting } from "./tracker-routes.js";
import { csrfField, fieldError, html, page, raw } from "./views.js";

const API = "https://www.googleapis.com/youtube/v3/videos";
const STALE_MS = 6 * 3600 * 1000;

/** The 11-character video id from any YouTube address (watch, youtu.be, shorts, live, embed) or the bare id. */
export function parseVideoId(input) {
  const s = String(input || "").trim();
  if (!s) return "";
  if (/^[\w-]{11}$/.test(s)) return s;
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  if (host === "youtu.be") return /^[\w-]{11}$/.test(u.pathname.slice(1, 12)) ? u.pathname.slice(1, 12) : null;
  if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
  const v = u.searchParams.get("v");
  if (v && /^[\w-]{11}$/.test(v)) return v;
  const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/);
  return m ? m[1] : null;
}

async function apiKey(c, s) {
  if (!s.yt_key) return "";
  return (await GA.unseal(c.secret, s.yt_key).catch(() => "")) || "";
}

/** Fetch title, thumbnail and counts for these videos (50 per call) and keep them. Returns an error text or "". */
export async function refreshVideos(c, key, ids, fetcher = c.env.__ytFetch || fetch) {
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    let data;
    try {
      const r = await fetcher(`${API}?part=snippet,statistics&id=${part.join(",")}&key=${encodeURIComponent(key)}`);
      data = await r.json();
      if (!r.ok) return data?.error?.message || `YouTube respondeu ${r.status}`;
    } catch (e) {
      return `não consegui falar com o YouTube (${e?.name || "erro"})`;
    }
    const ts = new Date().toISOString();
    const found = new Set();
    const stmts = (data.items || []).map((v) => {
      found.add(v.id);
      const sn = v.snippet || {}, st = v.statistics || {};
      const thumb = sn.thumbnails?.medium?.url || sn.thumbnails?.default?.url || "";
      return c.db.prepare(
        `insert into yt_videos (id, title, channel, thumb, views, likes, comments, published_at, fetched_at) values (?,?,?,?,?,?,?,?,?)
         on conflict(id) do update set title = excluded.title, channel = excluded.channel, thumb = excluded.thumb, views = excluded.views,
         likes = excluded.likes, comments = excluded.comments, published_at = excluded.published_at, fetched_at = excluded.fetched_at, missing = 0`,
      ).bind(v.id, String(sn.title || "").slice(0, 200), String(sn.channelTitle || "").slice(0, 120), thumb,
        Number(st.viewCount) || 0, Number(st.likeCount) || 0, Number(st.commentCount) || 0, sn.publishedAt || null, ts);
    });
    // Videos YouTube no longer knows (deleted, private): remember the try so we do not ask every time.
    for (const id of part) if (!found.has(id)) {
      stmts.push(c.db.prepare("insert into yt_videos (id, title, fetched_at, missing) values (?, '', ?, 1) on conflict(id) do update set fetched_at = excluded.fetched_at, missing = 1").bind(id, ts));
    }
    if (stmts.length) await c.db.batch(stmts);
  }
  return "";
}

/** Every half hour (cron): refresh videos older than 6 hours. */
export async function scheduledVideos(c) {
  const s = await getSettings(c.db, c);
  const key = await apiKey(c, s);
  if (!key) return;
  const old = new Date(Date.now() - STALE_MS).toISOString();
  const ids = (await c.db.prepare(
    "select distinct l.video_id as id from links l left join yt_videos v on v.id = l.video_id where l.video_id is not null and (v.fetched_at is null or v.fetched_at < ?)",
  ).bind(old).all()).results.map((r) => r.id);
  if (ids.length) await refreshVideos(c, key, ids);
}

const sumRev = (type, cents) => (type === "refund" || type === "chargeback" ? -cents : cents);

export async function videosPage(c, extra = {}, status = 200) {
  const s = await getSettings(c.db, c);
  const range = readRange(c.url.searchParams, "7d");
  const key = await apiKey(c, s);
  // One trip brings the links with when each video's data was last fetched.
  const linkRows = (await c.db.prepare(
    "select l.id, l.title, l.slashtag, l.video_id, d.full_name as host, v.fetched_at as v_fetched_at from links l join domains d on d.id = l.domain_id left join yt_videos v on v.id = l.video_id where l.user_id = ? and (l.track_source = 'youtube' or l.video_id is not null) and coalesce(l.video_hidden, 0) = 0 order by l.created_at desc",
  ).bind(c.user.id).all()).results;
  const links = linkRows.map(({ v_fetched_at, ...l }) => l);
  const ids = [...new Set(links.map((l) => l.video_id).filter(Boolean))];
  const known = new Map(linkRows.filter((r) => r.video_id && r.v_fetched_at).map((r) => [r.video_id, r.v_fetched_at]));
  let ytError = "";
  if (key && ids.length) {
    const never = ids.filter((id) => !known.get(id));
    const stale = ids.filter((id) => known.get(id) && Date.parse(known.get(id)) < Date.now() - STALE_MS);
    if (never.length) ytError = await refreshVideos(c, key, never); // first time: wait, so the page has them
    if (stale.length) c.exec.waitUntil(refreshVideos(c, key, stale).catch(() => {}));
  }
  // Second trip: the saved video data plus clicks and sales, all in one batch.
  const lid = links.map((l) => l.id);
  const ph = lid.map(() => "?").join(",");
  const stmts = [];
  if (ids.length) stmts.push(c.db.prepare(`select * from yt_videos where id in (${ids.map(() => "?").join(",")})`).bind(...ids));
  if (lid.length) stmts.push(
    c.db.prepare(`select link_id, count(*) as n from clicks where link_id in (${ph}) and at >= ? and at < ? and is_bot = 0 and blocked = 0 group by link_id`).bind(...lid, range.start, range.end),
    c.db.prepare(`select k.link_id, v.type, v.currency, sum(v.amount_cents) as cents, count(*) as n from tk_conversions v join tk_clicks k on k.id = v.click_id
      where k.link_id in (${ph}) and v.at >= ? and v.at < ? group by k.link_id, v.type, v.currency`).bind(...lid, range.start, range.end),
    c.db.prepare(`select k.link_id, v.type, v.currency, sum(v.amount_cents) as cents from tk_conversions v join tk_clicks k on k.id = v.click_id
      where k.link_id in (${ph}) group by k.link_id, v.type, v.currency`).bind(...lid),
    c.db.prepare(`select link_id, count(*) as n from clicks where link_id in (${ph}) and is_bot = 0 and blocked = 0 group by link_id`).bind(...lid),
  );
  const res = stmts.length ? (await c.db.batch(stmts)).map((r) => r.results || []) : [];
  const vids = new Map((ids.length ? res.shift() : []).map((v) => [v.id, v]));
  const [clickRows, saleRows, lifeRows, lifeClickRows] = lid.length ? res : [[], [], [], []];
  const conv = (cents, cur) => T.convert(cents || 0, cur, s.currency, s);
  const rows = links.map((l) => {
    const v = l.video_id ? vids.get(l.video_id) : null;
    const r = { ...l, video: v && !v.missing ? v : null, missing: !!v?.missing, clicks: 0, sales: 0, revenue: 0, lifeRevenue: 0, lifeClicks: 0 };
    for (const x of clickRows) if (x.link_id === l.id) r.clicks = x.n;
    for (const x of lifeClickRows) if (x.link_id === l.id) r.lifeClicks = x.n;
    for (const x of saleRows) if (x.link_id === l.id) {
      r.revenue += sumRev(x.type, conv(x.cents, x.currency));
      if (x.type === "sale" || x.type === "upsell") r.sales += x.n;
    }
    for (const x of lifeRows) if (x.link_id === l.id) r.lifeRevenue += sumRev(x.type, conv(x.cents, x.currency));
    return r;
  }).sort((a, b) => b.revenue - a.revenue || b.clicks - a.clicks || (b.video?.views || 0) - (a.video?.views || 0));
  return c.respond(videosView(c.view(), { s, range, rows, hasKey: !!key, ytError, ...extra }), status);
}

export async function videosPost(c) {
  const f = await c.form();
  const action = String(f.get("action") || "");
  if (action === "key-remove") {
    await setSetting(c.db, "yt_key", "");
    c.flash("success", "Chave do YouTube removida.");
    return c.redirect("/videos");
  }
  if (action === "remove") {
    const id = String(f.get("link") || "");
    const r = await c.db.prepare("update links set video_id = null, video_hidden = 1, updated_at = ? where id = ? and user_id = ?")
      .bind(new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), id, c.user.id).run();
    c.flash(r.meta?.changes ? "success" : "error", r.meta?.changes ? "Vídeo removido da lista. O link continua funcionando normalmente." : "Esse link não existe mais.");
    return c.redirect("/videos");
  }
  if (action === "refresh") {
    const s = await getSettings(c.db, c);
    const key = await apiKey(c, s);
    const ids = (await c.db.prepare("select distinct video_id as id from links where user_id = ? and video_id is not null").bind(c.user.id).all()).results.map((r) => r.id);
    const err = key && ids.length ? await refreshVideos(c, key, ids) : "";
    c.flash(err ? "error" : "success", err ? `YouTube: ${err}` : "Números dos vídeos atualizados.");
    return c.redirect("/videos");
  }
  // save the key: test it on a known public video first
  const key = String(f.get("key") || "").trim();
  if (!/^AIza[\w-]{30,45}$/.test(key)) return videosPage(c, { keyError: "Isso não parece uma chave da API do Google (começa com AIza…)." }, 422);
  try {
    const r = await (c.env.__ytFetch || fetch)(`${API}?part=id&id=dQw4w9WgXcQ&key=${encodeURIComponent(key)}`);
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      const msg = d?.error?.message || `erro ${r.status}`;
      const hint = /not been used|disabled/i.test(msg) ? " Ative a “YouTube Data API v3” no projeto (passo 3) e espere 1 ou 2 minutos." : "";
      return videosPage(c, { keyError: `O YouTube recusou a chave: ${msg}.${hint}` }, 422);
    }
  } catch {
    return videosPage(c, { keyError: "Não consegui falar com o YouTube agora. Tente de novo." }, 422);
  }
  await setSetting(c.db, "yt_key", await GA.seal(c.secret, key));
  c.flash("success", "Chave salva. Os vídeos já estão sendo puxados do YouTube.");
  return c.redirect("/videos");
}

const n = (x) => Number(x || 0).toLocaleString("pt-BR");

export function videosView(c, { s, range, rows, hasKey, ytError = "", keyError = "" }) {
  const cur = s.currency;
  const m = (cents) => T.fmtMoney(cents, cur);
  const opt = (v, l) => html`<option value="${v}" ${range.preset === v ? raw("selected") : ""}>${l}</option>`;
  const withVideo = rows.filter((r) => r.video_id).length;
  return page({ ...c, section: "videos" }, "Vídeos", html`
<header class="page-head">
  <div><h1 class="h-xl">Vídeos do YouTube</h1>
  <p class="muted">Quanto cada vídeo vende. Cliques, vendas e faturamento no período; views e “por mil views” desde o começo.</p></div>
  <form class="filters" method="get" data-range>
    <label class="sr-only" for="p">Período</label>
    <select id="p" name="p" data-range-preset>${opt("today", "Hoje")}${opt("yesterday", "Ontem")}${opt("7d", "Últimos 7 dias")}${opt("30d", "Últimos 30 dias")}${opt("month", "Este mês")}${opt("all", "Tudo")}</select>
    <noscript><button class="btn btn-secondary" type="submit">Ver</button></noscript>
  </form>
</header>
<div class="vid-gap"></div>
${ytError ? html`<div class="alert alert-error" role="alert">YouTube: ${ytError}</div>` : ""}
${!hasKey ? keyCard(c, keyError) : ""}
${rows.length ? html`
<ul class="card vid-list">${rows.map((r, i) => {
  const views = r.video?.views || 0;
  const perK = views >= 100 ? Math.round((r.lifeRevenue / views) * 1000) : null;
  const ctr = views >= 100 ? (r.lifeClicks / views) * 100 : null;
  const convRate = r.clicks ? (r.sales / r.clicks) * 100 : null;
  return html`<li class="vid">
    <span class="vid-rank">${i + 1}</span>
    ${r.video?.thumb ? html`<img class="vid-thumb" src="${r.video.thumb}" alt="" loading="lazy" referrerpolicy="no-referrer">` : html`<span class="vid-thumb vid-thumb-empty" aria-hidden="true">▶</span>`}
    <div class="vid-main">
      <a class="vid-title" href="/links/${r.id}">${r.video?.title || r.title || r.slashtag}</a>
      <span class="hint">${r.host}/${r.slashtag}${r.video ? ` · ${n(views)} views` : r.missing ? " · vídeo não encontrado no YouTube" : r.video_id ? "" : " · sem vídeo ligado"}${r.video_id ? html` · <a href="https://youtu.be/${r.video_id}" target="_blank" rel="noopener">abrir</a>` : html` · <a href="/links/${r.id}/edit">ligar vídeo</a>`}</span>
      <div class="vid-stats">
        <span><strong>${n(r.clicks)}</strong> cliques</span>
        <span><strong>${n(r.sales)}</strong> vendas</span>
        <span><strong>${m(r.revenue)}</strong></span>
        ${convRate != null ? html`<span>${convRate.toFixed(1).replace(".", ",")}% conversão</span>` : ""}
        ${perK != null ? html`<span title="Faturamento total dividido pelas views, vezes mil"><strong>${m(perK)}</strong> por mil views</span>` : ""}
        ${ctr != null ? html`<span title="Cliques totais no link divididos pelas views">${ctr.toFixed(ctr < 1 ? 2 : 1).replace(".", ",")}% clicam no link</span>` : ""}
      </div>
      <form method="post" action="/videos" class="vid-remove" data-confirm="Remover este vídeo da lista? O link continua funcionando; só sai daqui.">
        ${csrfField(c)}<input type="hidden" name="action" value="remove"><input type="hidden" name="link" value="${r.id}">
        <button class="btn btn-ghost btn-xs danger-text" type="submit" aria-label="Remover ${r.video?.title || r.title || r.slashtag} da lista">Remover</button>
      </form>
    </div>
  </li>`;
})}</ul>
${hasKey && withVideo ? html`<form method="post" action="/videos" class="vid-foot">${csrfField(c)}<input type="hidden" name="action" value="refresh"><button class="btn btn-secondary btn-sm" type="submit">Atualizar números do YouTube</button><span class="hint">Atualiza sozinho a cada 6 horas.</span></form>` : ""}
${hasKey ? html`<form method="post" action="/videos" class="vid-foot">${csrfField(c)}<input type="hidden" name="action" value="key-remove"><button class="btn btn-ghost btn-xs danger-text" type="submit">Remover chave do YouTube</button></form>` : ""}`
  : html`<section class="card pad">
    <h2 class="h-md">Nenhum link de vídeo ainda</h2>
    <p class="muted">Crie um link no Gerenciador de Links para cada vídeo: ligue <strong>Rastrear vendas</strong>, escolha a origem <strong>YouTube</strong> e cole o endereço do vídeo no campo “Vídeo do YouTube”. Coloque esse link na descrição do vídeo.</p>
    <a class="btn btn-primary" href="/links">Criar link de vídeo</a></section>`}`);
}

function keyCard(c, keyError) {
  return html`<section class="card pad yt-key">
  <h2 class="h-md">Ligar ao YouTube (grátis)</h2>
  <p class="muted">Para mostrar título, miniatura e views, o painel precisa de uma chave da API do YouTube. É grátis e leva uns 5 minutos.</p>
  <ol class="steps">
    <li>Abra <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">console.cloud.google.com</a> com a sua conta Google e crie um projeto (qualquer nome, ex.: “Gringa Ads”).</li>
    <li>No projeto, vá em <strong>APIs e serviços → Biblioteca</strong>.</li>
    <li>Procure <strong>YouTube Data API v3</strong> e clique em <strong>Ativar</strong>.</li>
    <li>Vá em <strong>APIs e serviços → Credenciais → Criar credenciais → Chave de API</strong>.</li>
    <li>Copie a chave (começa com <code>AIza</code>) e cole aqui. Se quiser, em “Restringir chave”, limite à YouTube Data API v3.</li>
  </ol>
  <form method="post" action="/videos" class="stack" novalidate>
    ${csrfField(c)}<input type="hidden" name="action" value="key-save">
    <div class="field">
      <label for="yt-key">Chave da API do YouTube</label>
      <input id="yt-key" name="key" autocomplete="off" spellcheck="false" placeholder="AIza…" ${keyError ? raw('aria-invalid="true" aria-describedby="yt-err"') : ""}>
      ${fieldError("yt-err", keyError)}
    </div>
    <button class="btn btn-primary" type="submit">Salvar chave</button>
  </form>
</section>`;
}
