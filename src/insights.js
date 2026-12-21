// "Resumo inteligente" (Claude reads the numbers and writes what matters) and "Alertas" (rules that watch the
// links every 30 minutes: promising country, clicks without sales, clicks that dropped, robot waves).
// Alerts need no key; the summary uses the owner's own Anthropic API key, kept sealed like the other keys.
import * as T from "./tracker.js";
import * as GA from "./googleads.js";
import { countryName } from "./core.js";
import { getSettings, notify, setSetting, settingStmt } from "./tracker-routes.js";
import { csrfField, html, raw } from "./views.js";

const SP = 3; // São Paulo is UTC-3 all year
const API = "https://api.anthropic.com/v1/messages";
const MODEL = "claude-sonnet-5-5";
const TEST_MODEL = "claude-haiku-5-5";
const KEY_RE = /^sk-ant-[\w-]{20,200}$/;

const spNow = () => new Date(Date.now() - SP * 36e5);
const spDate = (offsetDays = 0) => new Date(Date.now() - SP * 36e5 - offsetDays * 864e5).toISOString().slice(0, 10);
const utc0 = (d) => `${d}T0${SP}:00:00.000Z`; // midnight in São Paulo, as stored (ISO UTC)
const nowIso = () => new Date().toISOString();
const sumRev = (type, cents) => (type === "refund" || type === "chargeback" ? -cents : cents);
const brl = (cents) => `R$ ${(cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const label = (l) => l.title || l.slashtag;

async function apiKey(c, s) {
  if (!s.ai_key) return "";
  return (await GA.unseal(c.secret, s.ai_key).catch(() => "")) || "";
}

async function askClaude(c, key, { system, prompt, model = MODEL, maxTokens = 900 }) {
  const f = c.env.__aiFetch || fetch;
  const r = await f(API, {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(45000),
  });
  if (!r.ok) {
    let said = "";
    try { said = ((await r.json())?.error?.message || "").slice(0, 200); } catch { /* no body */ }
    const e = new Error(`HTTP ${r.status}${said ? ` — ${said}` : ""}`);
    e.status = r.status;
    throw e;
  }
  const j = await r.json();
  return (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
}

// ---------------------------------------------------------------- the numbers Claude reads

async function snapshot(c, s) {
  const today = spDate(0), yday = spDate(1), d7 = spDate(6), d30 = spDate(29);
  const links = (await c.db.prepare("select id, title, slashtag, track from links").all()).results;
  const byId = Object.fromEntries(links.map((l) => [l.id, l]));
  const [clk, clkC, bots, sales] = (await c.db.batch([
    c.db.prepare(`select link_id, case when at >= ? then 'hoje' when at >= ? then 'ontem' else '7d' end as d, count(*) as n
      from clicks where is_bot = 0 and blocked = 0 and at >= ? group by link_id, d`).bind(utc0(today), utc0(yday), utc0(d7)),
    c.db.prepare(`select coalesce(country, '') as cc, case when at >= ? then 'hoje' when at >= ? then 'ontem' else '7d' end as d, count(*) as n
      from clicks where is_bot = 0 and blocked = 0 and at >= ? group by cc, d`).bind(utc0(today), utc0(yday), utc0(d7)),
    c.db.prepare(`select count(*) as n from clicks where (is_bot = 1 or blocked in (2, 3)) and at >= ?`).bind(utc0(yday)),
    c.db.prepare(`select v.type, v.amount_cents as cents, v.currency, v.at, v.product, v.network, coalesce(v.country, k.country) as cc, k.link_id
      from tk_conversions v left join tk_clicks k on k.id = v.click_id where v.at >= ?`).bind(utc0(d30)),
  ])).map((r) => r.results);
  const day = (iso) => (iso >= utc0(today) ? "hoje" : iso >= utc0(yday) ? "ontem" : iso >= utc0(d7) ? "7d" : "30d");
  const prod = {};
  const P = (name) => (prod[name] ||= { cliques: { hoje: 0, ontem: 0, "7d": 0 }, vendas: { hoje: 0, ontem: 0, "7d": 0, "30d": 0 }, faturamento_7d: 0 });
  for (const r of clk) if (byId[r.link_id]) P(label(byId[r.link_id])).cliques[r.d] += r.n;
  const countries = {};
  const C = (cc) => (countries[cc || "??"] ||= { pais: cc ? countryName(cc) : "desconhecido", cliques: { hoje: 0, ontem: 0, "7d": 0 }, vendas_30d: 0 });
  for (const r of clkC) C(r.cc).cliques[r.d] += r.n;
  const totals = { hoje: { vendas: 0, faturamento: 0, reembolsos: 0 }, ontem: { vendas: 0, faturamento: 0, reembolsos: 0 } };
  for (const v of sales) {
    const d = day(v.at);
    const cents = T.convert(v.cents || 0, v.currency, "BRL", s);
    const name = v.link_id && byId[v.link_id] ? label(byId[v.link_id]) : (v.product || `venda sem link (${v.network})`);
    const isSale = v.type === "sale" || v.type === "upsell";
    if (isSale) { P(name).vendas[d] += 1; C(v.cc).vendas_30d += 1; }
    if (d !== "30d") P(name).faturamento_7d += sumRev(v.type, cents);
    if (totals[d]) {
      if (isSale) totals[d].vendas += 1; else totals[d].reembolsos += 1;
      totals[d].faturamento += sumRev(v.type, cents);
    }
  }
  const money = (o) => ({ ...o, faturamento: brl(o.faturamento) });
  const produtos = Object.entries(prod)
    .map(([nome, x]) => ({ nome, ...x, cliques: { ...x.cliques, "7d_total": x.cliques.hoje + x.cliques.ontem + x.cliques["7d"] }, faturamento_7d: brl(x.faturamento_7d) }))
    .sort((a, b) => b.cliques["7d_total"] - a.cliques["7d_total"]).slice(0, 15);
  const paises = Object.values(countries).sort((a, b) => (b.cliques.hoje + b.cliques.ontem + b.cliques["7d"]) - (a.cliques.hoje + a.cliques.ontem + a.cliques["7d"])).slice(0, 10);
  const alerts = (await c.db.prepare("select at, title, body from ai_alerts order by at desc limit 8").all()).results;
  return {
    agora: `${today} ${spNow().toISOString().slice(11, 16)} (horário de Brasília)`,
    obs: "'hoje' é o dia até agora; '7d' são os 5 dias antes de ontem; cliques são só de pessoas (sem robôs nem bloqueados).",
    totais: { hoje: money(totals.hoje), ontem: money(totals.ontem), cliques_de_robos_desde_ontem: bots[0]?.n || 0 },
    produtos, paises, alertas_recentes: alerts,
  };
}

const SYSTEM = `Você é o analista do Gringa Ads, painel de um afiliado brasileiro que vende produtos dos EUA (nutra e digitais) com vídeos de review no YouTube e anúncios. Recebe os números dele em JSON.
Escreva em português do Brasil, direto, como um sócio experiente falando no WhatsApp.
Formato: de 3 a 5 tópicos, cada um começando com "• ", em uma ou duas frases curtas. Cada tópico cita pelo menos um número dos dados e termina com uma ação concreta (ex.: subir mais vídeos do produto X, conferir a página do produto Y, testar o país Z).
Prioridade: o que mudou de ontem para hoje, produtos com muitos cliques e nenhuma venda, produtos que vendem bem, países que se destacam.
Nunca invente números nem produtos que não estão nos dados. Se houver poucos dados, diga isso em um tópico. Sem introdução, sem título, sem conclusão.`;

export async function generateSummary(c, s = null) {
  s ||= await getSettings(c.db, c);
  const key = await apiKey(c, s);
  if (!key) return { error: "sem chave" };
  try {
    const data = await snapshot(c, s);
    const text = await askClaude(c, key, { system: SYSTEM, prompt: `Números do painel:\n${JSON.stringify(data)}` });
    if (!text) throw new Error("resposta vazia");
    await c.db.batch([["ai_summary", text.slice(0, 4000)], ["ai_summary_at", nowIso()], ["ai_err", ""]].map(([k, v]) => stmt(c.db, k, v)));
    return { text };
  } catch (e) {
    const err = e?.name === "TimeoutError" ? "o Claude demorou para responder" : String(e?.message || e).slice(0, 240);
    await setSetting(c.db, "ai_err", err);
    return { error: err };
  }
}

const stmt = (db, k, v) => settingStmt(db, k, v);

// ---------------------------------------------------------------- alerts

async function sendAlert(c, s, a) {
  const r = await c.db.prepare("insert or ignore into ai_alerts (key, at, kind, title, body, link_id) values (?, ?, ?, ?, ?, ?)")
    .bind(a.key, nowIso(), a.kind, a.title, a.body, a.link || null).run();
  if (!r.meta?.changes) return false; // already sent
  await notify(c.db, s, { title: a.title, body: a.body, url: a.link ? `/links/${a.link}?per=today` : "/results" }, c.env.__notifyFetch || fetch, { telegramOnly: true })
    .catch((e) => console.error("alert notify", e));
  return true;
}

/** Runs from the cron. Returns the alerts that were sent this time. */
export async function checkAlerts(c, s = null) {
  s ||= await getSettings(c.db, c);
  if (!s.alerts_on) return [];
  await setSetting(c.db, "ai_alerts_at", nowIso()); // shown on the Dashboard: "última conferência"
  const today = spDate(0), yday = spDate(1);
  const hour = Number(spNow().toISOString().slice(11, 13));
  const out = [];
  const links = (await c.db.prepare("select id, title, slashtag, track from links").all()).results;
  const byId = Object.fromEntries(links.map((l) => [l.id, l]));

  // 1. Promising country: 5+ clicks from people today from a country that sent under 3 in the 30 days before.
  //    Brazil is left out (your own tests come from there).
  const [nowC, pastC, newSales, pastSales] = (await c.db.batch([
    c.db.prepare(`select country as cc, count(*) as n, group_concat(distinct link_id) as ids from clicks
      where is_bot = 0 and blocked = 0 and country is not null and country <> 'BR' and at >= ? group by country having n >= 5`).bind(utc0(today)),
    c.db.prepare(`select country as cc, count(*) as n from clicks where is_bot = 0 and blocked = 0 and country is not null
      and at >= ? and at < ? group by country`).bind(utc0(spDate(30)), utc0(today)),
    c.db.prepare(`select coalesce(v.country, k.country) as cc, count(*) as n from tk_conversions v left join tk_clicks k on k.id = v.click_id
      where v.type in ('sale','upsell') and v.at >= ? and coalesce(v.country, k.country) is not null group by cc`).bind(utc0(today)),
    c.db.prepare(`select coalesce(v.country, k.country) as cc, count(*) as n from tk_conversions v left join tk_clicks k on k.id = v.click_id
      where v.type in ('sale','upsell') and v.at >= ? and v.at < ? group by cc`).bind(utc0(spDate(30)), utc0(today)),
  ])).map((r) => r.results);
  const past = Object.fromEntries(pastC.map((r) => [r.cc, r.n]));
  for (const r of nowC) {
    if ((past[r.cc] || 0) >= 3) continue;
    const names = String(r.ids || "").split(",").map((id) => byId[id]).filter(Boolean).map(label).slice(0, 3);
    const a = { key: `country:${r.cc}:${today}`, kind: "country", title: `🌎 País promissor: ${countryName(r.cc)}`,
      body: `${countryName(r.cc)} mandou ${r.n} cliques hoje${names.length ? ` (${names.join(", ")})` : ""} e quase não aparecia nos seus links. Pode valer testar vídeos ou anúncios para lá.` };
    if (await sendAlert(c, s, a)) out.push(a);
  }
  const pastS = Object.fromEntries(pastSales.map((r) => [r.cc, r.n]));
  for (const r of newSales) {
    if (r.cc === "BR" || (pastS[r.cc] || 0) > 0) continue;
    const a = { key: `firstsale:${r.cc}:${today}`, kind: "country", title: `💰 Venda de um país novo: ${countryName(r.cc)}`,
      body: `Primeira venda em 30 dias vinda desse país${r.n > 1 ? ` (${r.n} vendas hoje)` : ""}. Um país novo comprando pode ser um bom sinal para explorar.` };
    if (await sendAlert(c, s, a)) out.push(a);
  }

  // 2. Clicks without sales: a tracked link with 40+ clicks in 3 days and no sale, that sold in the 30 days before.
  const [c3, s3, s30] = (await c.db.batch([
    c.db.prepare(`select link_id, count(*) as n from clicks where is_bot = 0 and blocked = 0 and at >= ? group by link_id having n >= 40`).bind(utc0(spDate(2))),
    c.db.prepare(`select k.link_id, count(*) as n from tk_conversions v join tk_clicks k on k.id = v.click_id
      where v.type in ('sale','upsell') and v.at >= ? group by k.link_id`).bind(utc0(spDate(2))),
    c.db.prepare(`select k.link_id, count(*) as n from tk_conversions v join tk_clicks k on k.id = v.click_id
      where v.type in ('sale','upsell') and v.at >= ? and v.at < ? group by k.link_id`).bind(utc0(spDate(32)), utc0(spDate(2))),
  ])).map((r) => r.results);
  const sold3 = new Set(s3.map((r) => r.link_id));
  const sold30 = new Set(s30.map((r) => r.link_id));
  const block3 = Math.floor(Date.parse(`${today}T00:00:00Z`) / (3 * 864e5));
  for (const r of c3) {
    const l = byId[r.link_id];
    if (!l || !l.track || sold3.has(r.link_id) || !sold30.has(r.link_id)) continue;
    const a = { key: `nosale:${r.link_id}:${block3}`, kind: "nosale", link: r.link_id, title: `⚠️ ${label(l)}: cliques sem venda`,
      body: `${r.n} cliques nos últimos 3 dias e nenhuma venda, e antes ele vendia. Confira se a página do produto e o link de afiliado estão funcionando.` };
    if (await sendAlert(c, s, a)) out.push(a);
  }

  // 3. Clicks dropped (checked from 9h): yesterday under 30% of the average of the 7 days before, average 10+/day.
  if (hour >= 9) {
    const [yd, wk] = (await c.db.batch([
      c.db.prepare(`select link_id, count(*) as n from clicks where is_bot = 0 and blocked = 0 and at >= ? and at < ? group by link_id`).bind(utc0(yday), utc0(today)),
      c.db.prepare(`select link_id, count(*) as n from clicks where is_bot = 0 and blocked = 0 and at >= ? and at < ? group by link_id having n >= 70`).bind(utc0(spDate(8)), utc0(yday)),
    ])).map((r) => r.results);
    const y = Object.fromEntries(yd.map((r) => [r.link_id, r.n]));
    for (const r of wk) {
      const l = byId[r.link_id];
      const avg = r.n / 7, got = y[r.link_id] || 0;
      if (!l || got >= avg * 0.3) continue;
      const a = { key: `drop:${r.link_id}:${today}`, kind: "drop", link: r.link_id, title: `📉 ${label(l)}: cliques caíram`,
        body: `${got} ${got === 1 ? "clique" : "cliques"} ontem, contra uma média de ${Math.round(avg)} por dia na semana. O vídeo pode ter caído na busca ou o link saiu da descrição.` };
      if (await sendAlert(c, s, a)) out.push(a);
    }
  }

  // 4. Robot wave: 25+ robot visits in the last hour on one link, more than twice the people.
  const hourAgo = new Date(Date.now() - 36e5).toISOString();
  const waves = (await c.db.prepare(`select link_id, sum(case when is_bot = 1 or blocked in (2, 3) then 1 else 0 end) as bots,
      sum(case when is_bot = 0 and blocked = 0 then 1 else 0 end) as people from clicks where at >= ? group by link_id having bots >= 25`).bind(hourAgo).all()).results;
  for (const r of waves) {
    const l = byId[r.link_id];
    if (!l || r.bots <= r.people * 2) continue;
    const a = { key: `bots:${r.link_id}:${today}`, kind: "bots", link: r.link_id, title: `🤖 Onda de robôs em ${label(l)}`,
      body: `${r.bots} acessos de robôs ou VPN na última hora (e ${r.people} de pessoas). O filtro já está barrando; se continuar, veja os IPs nas estatísticas do link.` };
    if (await sendAlert(c, s, a)) out.push(a);
  }
  return out;
}

/** Cron (every 30 min): alerts, the Google blocklist check (every 6 h), and the morning summary at 8h (once a day) when there is a key. */
export async function scheduled(c) {
  const s = await getSettings(c.db, c);
  await checkAlerts(c, s).catch((e) => console.error("alerts", e));
  if (s.sb_key && (!s.sb_at || Date.now() - Date.parse(s.sb_at) >= SB_EVERY - 5 * 6e4)) {
    await checkBlocklist(c, s).catch((e) => console.error("blocklist", e));
  }
  const hour = Number(spNow().toISOString().slice(11, 13));
  if (s.ai_key && s.morning_on && hour >= 8 && s.ai_morning_day !== spDate(0)) {
    await setSetting(c.db, "ai_morning_day", spDate(0));
    const r = await generateSummary(c, s);
    if (r.text) {
      // only on Telegram (the whole text fits there; the phone notice would cut it)
      await notify(c.db, s, { title: "☀️ Resumo do dia — Gringa Ads", body: r.text, url: "/results" }, c.env.__notifyFetch || fetch, { telegramOnly: true })
        .catch((e) => console.error("summary notify", e));
    }
  }
}

// ---------------------------------------------------------------- Google blocklist (Safe Browsing)
// Every 6 hours: your domains, every short link and every destination are checked against Google's list of
// dangerous sites (the list Chrome, Gmail and YouTube use). A new match is sent to Telegram at once.

const SB_API = "https://safebrowsing.googleapis.com/v4/threatMatches:find";
const SB_KEY_RE = /^AIza[\w-]{30,60}$/;
const SB_EVERY = 6 * 36e5;
const THREAT = { MALWARE: "vírus (malware)", SOCIAL_ENGINEERING: "golpe / página enganosa", UNWANTED_SOFTWARE: "programa indesejado", POTENTIALLY_HARMFUL_APPLICATION: "app perigoso" };

async function sbKey(c, s) {
  if (!s.sb_key) return "";
  return (await GA.unseal(c.secret, s.sb_key).catch(() => "")) || "";
}

async function sbLookup(c, key, urls) {
  const f = c.env.__sbFetch || fetch;
  const found = [];
  for (let i = 0; i < urls.length; i += 500) {
    const r = await f(`${SB_API}?key=${encodeURIComponent(key)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client: { clientId: "gringa-ads", clientVersion: "1.0" },
        threatInfo: { threatTypes: Object.keys(THREAT), platformTypes: ["ANY_PLATFORM"], threatEntryTypes: ["URL"],
          threatEntries: urls.slice(i, i + 500).map((url) => ({ url })) },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      let said = "";
      try { said = ((await r.json())?.error?.message || "").slice(0, 200); } catch { /* no body */ }
      const e = new Error(`HTTP ${r.status}${said ? ` — ${said}` : ""}`);
      e.status = r.status;
      throw e;
    }
    found.push(...(((await r.json()).matches) || []).map((m) => ({ url: m.threat?.url, type: m.threatType })));
  }
  return found;
}

/** What gets checked: each active domain, each short link, each destination (with the link it belongs to). */
async function sbTargets(c) {
  const [domains, links] = (await c.db.batch([
    c.db.prepare("select full_name from domains where active = 1"),
    c.db.prepare("select l.id, l.title, l.slashtag, l.destination, d.full_name as host from links l join domains d on d.id = l.domain_id"),
  ])).map((r) => r.results);
  const map = new Map(); // url -> { kind, link }
  for (const d of domains) map.set(`https://${d.full_name}/`, { kind: "domain", name: d.full_name });
  for (const l of links) {
    if (!map.has(l.destination)) map.set(l.destination, { kind: "dest", link: l.id, name: label(l) });
    map.set(`https://${l.host}/${l.slashtag}`, { kind: "short", link: l.id, name: label(l) });
  }
  return map;
}

/** Runs the check now. Returns { n, flags } or { error }. */
export async function checkBlocklist(c, s = null) {
  s ||= await getSettings(c.db, c);
  const key = await sbKey(c, s);
  if (!key) return { error: "sem chave" };
  const targets = await sbTargets(c);
  let found;
  try {
    found = await sbLookup(c, key, [...targets.keys()]);
  } catch (e) {
    const err = e?.name === "TimeoutError" ? "o Google demorou para responder" : String(e?.message || e).slice(0, 240);
    await setSetting(c.db, "sb_err", err);
    await setSetting(c.db, "sb_at", nowIso());
    return { error: err };
  }
  const byUrl = new Map();
  for (const m of found) if (m.url && !byUrl.has(m.url)) byUrl.set(m.url, { url: m.url, type: m.type, ...(targets.get(m.url) || { kind: "dest", name: m.url }) });
  const flags = [...byUrl.values()];
  const before = new Set((s.sb_flags || []).map((x) => x.url));
  const now = new Set(flags.map((x) => x.url));
  for (const x of flags) {
    if (before.has(x.url)) continue;
    const why = THREAT[x.type] || x.type;
    const title = x.kind === "domain" ? `🚨 Seu domínio ${x.name} entrou na lista de bloqueio do Google`
      : x.kind === "short" ? `🚨 Link ${x.name} entrou na lista de bloqueio do Google` : `🚨 A página do produto ${x.name} foi marcada pelo Google`;
    const body = x.kind === "dest"
      ? `O Google marcou o destino como ${why}: ${x.url}. Quem clicar vê um aviso vermelho no Chrome. Troque o destino desse link por outra página do produto e evite promover essa oferta até resolver.`
      : `Motivo: ${why}. O Chrome mostra uma tela vermelha de aviso e o YouTube pode bloquear todos os links com esse domínio. Veja qual link levou a isso e peça a revisão no Google Search Console (Segurança e ações manuais → Problemas de segurança). Se tiver um domínio reserva, troque nos vídeos mais importantes.`;
    await sendAlert(c, s, { key: `sb:${x.url}:${spDate(0)}`, kind: "blocklist", link: x.link, title, body });
  }
  const cleared = (s.sb_flags || []).filter((x) => !now.has(x.url));
  for (const x of cleared) {
    await notify(c.db, s, { title: "✅ Saiu da lista de bloqueio do Google", body: `${x.kind === "domain" ? `O domínio ${x.name}` : `O endereço de ${x.name}`} não está mais na lista: ${x.url}`, url: "/integrations#bloqueio" },
      c.env.__notifyFetch || fetch, { telegramOnly: true }).catch((e) => console.error("sb notify", e));
  }
  await c.db.batch([["sb_flags", JSON.stringify(flags)], ["sb_n", String(targets.size)], ["sb_at", nowIso()], ["sb_err", ""]].map(([k, v]) => stmt(c.db, k, v)));
  return { n: targets.size, flags };
}

// ---------------------------------------------------------------- dashboard cards

const fmtWhen = (iso) => {
  const d = new Date(Date.parse(iso) - SP * 36e5).toISOString();
  return `${d.slice(8, 10)}/${d.slice(5, 7)} às ${d.slice(11, 16)}`;
};

export async function dashboardCards(ctx, c, s) {
  const lines = String(s.ai_summary || "").split("\n").map((x) => x.replace(/^\s*[•\-*]\s*/, "").trim()).filter(Boolean);
  const summary = s.ai_key ? html`<section class="card pad ai-card" aria-labelledby="ai-title">
  <div class="ai-head">
    <h2 id="ai-title" class="h-lg"><span aria-hidden="true">✨</span> Resumo inteligente</h2>
    <form method="post" action="/insights" class="ai-refresh">${csrfField(c)}<input type="hidden" name="action" value="refresh">
      <button class="btn btn-secondary btn-sm" type="submit" data-busy="Analisando…">${lines.length ? "Analisar de novo" : "Gerar resumo"}</button></form>
  </div>
  ${lines.length ? html`<ul class="ai-list">${lines.map((x) => html`<li>${x}</li>`)}</ul>
    <p class="hint">Feito pelo Claude em ${fmtWhen(s.ai_summary_at)}, com os números do painel. Confira antes de decidir.</p>`
    : html`<p class="muted">Toque em “Gerar resumo” e o Claude lê seus cliques e vendas de hoje, ontem e da semana e diz o que merece atenção.</p>`}
  ${s.ai_err ? html`<p class="hint danger-text">Última tentativa falhou: ${s.ai_err}</p>` : ""}
</section>` : "";

  return summary; // alerts go only to Telegram (the owner asked for no alerts card on the Dashboard)
}

// ---------------------------------------------------------------- settings (Avisos e moeda)

export function settingsSection(c, s) {
  return html`<section class="card pad narrow" id="claude">
  <h2 class="h-lg">Claude: resumo inteligente e alertas</h2>
  <form method="post" action="/insights" class="stack" novalidate>
    ${csrfField(c)}<input type="hidden" name="action" value="options">
    <label class="check"><input type="checkbox" name="alerts_on" value="1" ${s.alerts_on ? raw("checked") : ""}> Alertas no Telegram
      <span class="hint">País promissor, primeira venda de um país, cliques sem venda, queda de cliques e onda de robôs. Chegam só no Telegram. Não precisa de chave.</span></label>
    <label class="check"><input type="checkbox" name="morning_on" value="1" ${s.morning_on ? raw("checked") : ""}> Resumo inteligente toda manhã, às 8h
      <span class="hint">O Claude analisa o dia anterior e manda o resumo completo no Telegram. Precisa da chave abaixo e do Telegram conectado.</span></label>
    <div class="row-end"><button class="btn btn-primary" type="submit">Salvar</button></div>
  </form>
  <form method="post" action="/insights" class="field-row" novalidate>
    ${csrfField(c)}<input type="hidden" name="action" value="key-save">
    <div class="field grow"><label for="ai-key">Chave da API do Claude ${s.ai_key ? html`<span class="badge badge-accent">salva</span>` : ""}</label>
      <input id="ai-key" name="key" type="password" autocomplete="off" spellcheck="false" placeholder="${s.ai_key ? "chave salva — cole outra para trocar" : "sk-ant-…"}">
      <p class="hint">Crie em <strong>platform.claude.com</strong> → API Keys → Create Key, e copie a chave inteira (começa com sk-ant-). O uso da API é cobrado à parte da assinatura do Claude, por análise; dá para pôr um limite de gasto lá mesmo, em Limits. Os números do painel são enviados ao Claude só na hora da análise.</p></div>
    <div class="field field-end"><button class="btn btn-secondary" type="submit">Salvar e testar</button></div>
  </form>
  ${s.ai_key ? html`<form method="post" action="/insights">${csrfField(c)}<input type="hidden" name="action" value="key-remove">
    <button class="btn btn-ghost btn-sm danger-text" type="submit">Remover chave</button></form>` : ""}
</section>
${blocklistSection(c, s)}`;
}

function blocklistSection(c, s) {
  const flags = s.sb_flags || [];
  const kind = (x) => (x.kind === "domain" ? "Domínio" : x.kind === "short" ? "Link curto" : "Página do produto");
  return html`<section class="card pad narrow" id="bloqueio">
  <h2 class="h-lg">Lista de bloqueio do Google</h2>
  <p class="muted">A cada 6 horas, seus domínios, todos os links curtos e as páginas de destino são conferidos na lista de sites perigosos do Google (a mesma que o Chrome, o Gmail e o YouTube usam). Se algum entrar, chega um alerta no Telegram na hora.</p>
  ${s.sb_key ? (flags.length
    ? html`<div class="sb-status sb-bad" role="alert"><strong>🚨 ${flags.length === 1 ? "1 endereço está" : `${flags.length} endereços estão`} na lista do Google</strong>
        <ul class="sb-list">${flags.map((x) => html`<li><span class="badge badge-danger">${kind(x)}</span> ${x.name} — ${THREAT[x.type] || x.type}<br><span class="hint mono">${x.url}</span></li>`)}</ul></div>`
    : s.sb_at && !s.sb_err ? html`<div class="sb-status sb-ok"><strong>✅ Tudo limpo</strong> — ${s.sb_n} ${s.sb_n === 1 ? "endereço conferido" : "endereços conferidos"} em ${fmtWhen(s.sb_at)}.</div>` : "")
    : ""}
  ${s.sb_err ? html`<p class="hint danger-text">Última conferência falhou: ${s.sb_err}</p>` : ""}
  ${s.sb_key ? html`<form method="post" action="/insights">${csrfField(c)}<input type="hidden" name="action" value="sb-check">
    <button class="btn btn-secondary btn-sm" type="submit" data-busy="Conferindo…">Conferir agora</button></form>` : ""}
  <form method="post" action="/insights" class="field-row" novalidate>
    ${csrfField(c)}<input type="hidden" name="action" value="sb-save">
    <div class="field grow"><label for="sb-key">Chave da Google Safe Browsing API ${s.sb_key ? html`<span class="badge badge-accent">salva</span>` : ""}</label>
      <input id="sb-key" name="key" type="password" autocomplete="off" spellcheck="false" placeholder="${s.sb_key ? "chave salva — cole outra para trocar" : "AIza…"}">
      <p class="hint">Gratuita. Em <strong>console.cloud.google.com</strong>: crie um projeto → APIs e serviços → Biblioteca → procure <strong>Safe Browsing API</strong> → Ativar → Credenciais → Criar credenciais → Chave de API. Copie a chave (começa com AIza). Só os endereços dos links são enviados ao Google.</p></div>
    <div class="field field-end"><button class="btn btn-secondary" type="submit">Salvar e testar</button></div>
  </form>
  ${s.sb_key ? html`<form method="post" action="/insights">${csrfField(c)}<input type="hidden" name="action" value="sb-remove">
    <button class="btn btn-ghost btn-sm danger-text" type="submit">Remover chave</button></form>` : ""}
</section>`;
}

export async function insightsPost(c) {
  const f = await c.form();
  const action = String(f.get("action") || "");
  const back = action === "refresh" ? "/results" : action.startsWith("sb-") ? "/integrations#bloqueio" : "/integrations#claude";
  if (action === "options") {
    await setSetting(c.db, "alerts_on", f.get("alerts_on") ? "1" : "0");
    await setSetting(c.db, "morning_on", f.get("morning_on") ? "1" : "0");
    c.flash("success", "Preferências do Claude salvas.");
  } else if (action === "key-remove") {
    await c.db.batch([["ai_key", ""], ["ai_summary", ""], ["ai_err", ""]].map(([k, v]) => stmt(c.db, k, v)));
    c.flash("success", "Chave do Claude removida.");
  } else if (action === "key-save") {
    const key = String(f.get("key") || "").trim();
    if (!KEY_RE.test(key)) {
      c.flash("error", "Isso não parece uma chave da API do Claude. Ela começa com sk-ant- e é bem comprida; copie inteira em platform.claude.com → API Keys.");
      return c.redirect(back);
    }
    try {
      await askClaude(c, key, { system: "Responda só: ok", prompt: "teste", model: TEST_MODEL, maxTokens: 5 });
      await setSetting(c.db, "ai_key", await GA.seal(c.secret, key));
      await setSetting(c.db, "ai_err", "");
      c.flash("success", "Chave funcionando. O resumo inteligente já aparece no Resumo.");
    } catch (e) {
      const st = e?.status;
      c.flash("error", st === 401 ? "O Claude recusou essa chave. Confira se copiou inteira, ou crie outra em platform.claude.com → API Keys."
        : st === 400 && /credit|balance/i.test(e.message) ? "A chave está certa, mas a conta da API está sem crédito. Adicione crédito em platform.claude.com → Billing e salve de novo."
          : `Não deu para testar a chave agora (${e?.name === "TimeoutError" ? "o Claude demorou" : e.message}). Tente de novo em alguns minutos.`);
    }
  } else if (action === "sb-remove") {
    await c.db.batch([["sb_key", ""], ["sb_flags", "[]"], ["sb_err", ""], ["sb_at", ""], ["sb_n", "0"]].map(([k, v]) => stmt(c.db, k, v)));
    c.flash("success", "Chave do Safe Browsing removida. A conferência parou.");
  } else if (action === "sb-save") {
    const key = String(f.get("key") || "").trim();
    if (!SB_KEY_RE.test(key)) {
      c.flash("error", "Isso não parece uma chave de API do Google. Ela começa com AIza; copie inteira em console.cloud.google.com → Credenciais.");
      return c.redirect(back);
    }
    try {
      await sbLookup(c, key, ["https://www.google.com/"]);
      await setSetting(c.db, "sb_key", await GA.seal(c.secret, key));
      const r = await checkBlocklist(c);
      c.flash(r.error ? "error" : r.flags.length ? "error" : "success", r.error ? `Chave salva, mas a conferência falhou: ${r.error}`
        : r.flags.length ? `Chave funcionando. Atenção: ${r.flags.length} ${r.flags.length === 1 ? "endereço está" : "endereços estão"} na lista do Google (veja abaixo).`
          : `Chave funcionando. ${r.n} endereços conferidos: tudo limpo.`);
    } catch (e) {
      const m = String(e?.message || "");
      c.flash("error", /not valid|API_KEY_INVALID/i.test(m) ? "O Google recusou essa chave. Confira se copiou inteira."
        : /has not been used|disabled|SERVICE_DISABLED/i.test(m) ? "A chave existe, mas a Safe Browsing API não está ativada nesse projeto. Ative em APIs e serviços → Biblioteca → Safe Browsing API e salve de novo (pode levar alguns minutos)."
          : e?.status === 403 ? `O Google bloqueou essa chave (${m}). Se você pôs restrições na chave, libere a Safe Browsing API nela.`
            : `Não deu para testar a chave agora (${e?.name === "TimeoutError" ? "o Google demorou" : m}). Tente de novo em alguns minutos.`);
    }
  } else if (action === "sb-check") {
    const r = await checkBlocklist(c);
    c.flash(r.error ? "error" : r.flags.length ? "error" : "success", r.error ? `Não deu para conferir: ${r.error}`
      : r.flags.length ? `${r.flags.length} ${r.flags.length === 1 ? "endereço está" : "endereços estão"} na lista do Google.` : `${r.n} endereços conferidos: tudo limpo.`);
  } else if (action === "refresh") {
    const r = await generateSummary(c);
    c.flash(r.text ? "success" : "error", r.text ? "Resumo atualizado." : `Não deu para gerar o resumo: ${r.error}.`);
  }
  return c.redirect(back);
}
