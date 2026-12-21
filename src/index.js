// Personal branded-link shortener on Cloudflare Workers + D1.
//
// The panel answers on the panel host (APP_HOST, or any *.workers.dev host when
// APP_HOST is not set). Every other host this Worker receives is a short-link
// domain: it only serves redirects.

import { toEnglish } from "./i18n.js";
import { ASSETS } from "./assets.js";
import * as core from "./core.js";
import { MIGRATIONS, SCHEMA } from "./schema.js";
import {
  checkPassword, cookie, domainToken, hashPassword, newId, parseCookies, randomToken,
  readSession, safeEqual, signSession,
} from "./security.js";
import * as V from "./views.js";
import * as TR from "./tracker-routes.js";
import * as ST from "./settings.js";
import * as GA from "./googleads.js";
import * as YT from "./youtube.js";
import * as INS from "./insights.js";
import { cleanParam, LINK_SOURCES, NETWORKS } from "./tracker.js";

const SESSION_DAYS = 30;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX = 10;
const ASSET_VERSION = Object.values(ASSETS).map((a) => a.etag).join("").slice(0, 10);
const TZ = "America/Sao_Paulo";

const decodePath = (p) => {
  try { return decodeURIComponent(p); } catch { return p; }
};
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const isUnique = (e) => /UNIQUE constraint failed/i.test(String(e?.message || e));
const isForeignKey = (e) => /FOREIGN KEY constraint failed/i.test(String(e?.message || e));

let schemaReady = null;
let schemaV = null;
function schemaVersion() {
  if (schemaV) return schemaV;
  let h = 5381;
  for (const ch of SCHEMA.join(";") + "|" + MIGRATIONS.join(";")) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return (schemaV = `${SCHEMA.length}.${MIGRATIONS.length}.${h.toString(36)}`);
}

// Logged in the event log (Ajustes → Registro) so a failure can be traced later.
async function logError(env, req, e) {
  try {
    const u = new URL(req.url);
    const msg = String(e?.message || e).slice(0, 300);
    await env.DB.prepare("insert into tk_events (at, network, outcome, detail) values (?, 'app', 'erro', ?)")
      .bind(now(), `${req.method} ${u.pathname} · ${msg}`).run();
  } catch { /* the database itself may be what failed */ }
}

const ERROR_PAGE = (again) => `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${again ? `<meta http-equiv="refresh" content="3;url=${again}">` : ""}
<title>Gringa Ads</title><link rel="stylesheet" href="/static/app.css?v=${ASSET_VERSION}"></head>
<body class="err-page"><main class="err-box"><img src="/static/gr-192.png" alt="" width="64" height="64">
<h1>Não carregou desta vez</h1><p>${again ? "Tentando de novo sozinho…" : "O servidor demorou para responder. Tente de novo em alguns segundos."}</p>
<a class="btn btn-primary" href="${again || "/"}">Tentar de novo</a></main></body></html>`;
async function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      // One cheap read on each cold start; the full setup only runs when the schema changed.
      const ver = schemaVersion();
      try {
        const row = await db.prepare("select value from settings where key = 'schema_v'").first();
        if (row && row.value === ver) return;
      } catch { /* first run: settings does not exist yet */ }
      await db.batch(SCHEMA.map((s) => db.prepare(s)));
      for (const m of MIGRATIONS) {
        try {
          await db.prepare(m).run();
        } catch (e) {
          if (!/duplicate column/i.test(String(e?.message || e))) throw e;
        }
      }
      await db.prepare("insert into settings (key, value) values ('schema_v', ?) on conflict(key) do update set value = excluded.value").bind(ver).run();
    })().catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

let secretCache = null;
async function getSecret(db) {
  if (secretCache) return secretCache;
  secretCache = await readSecret(db);
  return secretCache;
}
async function readSecret(db) {
  const row = await db.prepare("select value from settings where key = 'secret'").first();
  if (row) return row.value;
  // First run: generate and keep a signing secret. No setup step for the owner.
  await db.prepare("insert or ignore into settings (key, value) values ('secret', ?)").bind(randomToken(48)).run();
  return (await db.prepare("select value from settings where key = 'secret'").first()).value;
}

class Ctx {
  constructor(req, env, exec) {
    this.req = req;
    this.env = env;
    this.exec = exec;
    this.db = env.DB;
    this.url = new URL(req.url);
    this.host = this.url.hostname.toLowerCase();
    this.scheme = this.url.protocol.replace(":", "");
    this.secure = this.scheme === "https";
    this.cookies = parseCookies(req.headers.get("Cookie"));
    this.setCookies = [];
    this.assetVersion = ASSET_VERSION;
    this.flashes = [];
  }

  get ip() {
    return this.req.headers.get("CF-Connecting-IP") || "local";
  }

  /** The configured panel host (APP_HOST), or this host when it is the workers.dev address. */
  panelHost() {
    const configured = (this.env.APP_HOST || "").toLowerCase().trim();
    if (configured) return configured;
    return this.isBackupPanel() ? this.host : null;
  }

  // The *.workers.dev address always keeps the panel, so a domain mistake can never lock the owner out.
  isBackupPanel() {
    return this.host.endsWith(".workers.dev") || this.host === "localhost";
  }

  isPanel() {
    return this.host === this.panelHost() || this.isBackupPanel();
  }

  async form() {
    if (!this._form) {
      const ct = this.req.headers.get("Content-Type") || "";
      this._form = ct.includes("form") ? await this.req.formData() : new FormData();
    }
    return this._form;
  }

  flash(cat, msg) {
    const list = this._pendingFlash || [];
    list.push([cat, msg]);
    this._pendingFlash = list;
  }

  respond(body, status = 200, headers = {}) {
    const h = new Headers(headers);
    if (!h.has("Content-Type")) h.set("Content-Type", "text/html; charset=utf-8");
    // Panel in English (Ajustes > Idioma): the page is written in Portuguese and translated on the way out.
    if (this.lang === "en" && typeof body === "string" && h.get("Content-Type").startsWith("text/")) body = toEnglish(body);
    else if (globalThis.__i18nMissing && typeof body === "string") toEnglish(body); // dev only: list text still missing a translation
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
    h.set("X-Frame-Options", "DENY");
    h.set("Content-Security-Policy",
      "default-src 'self'; img-src 'self' data: https://i.ytimg.com; style-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'");
    if (!h.has("Cache-Control")) h.set("Cache-Control", "no-store");
    if (this._pendingFlash) {
      this.setCookies.push(cookie("flash", JSON.stringify(this._pendingFlash), { secure: this.secure, maxAge: 60 }));
    } else if (this.cookies.flash !== undefined && this._flashRead) {
      this.setCookies.push(cookie("flash", "", { secure: this.secure, maxAge: 0 }));
    }
    for (const c of this.setCookies) h.append("Set-Cookie", c);
    return new Response(body, { status, headers: h });
  }

  redirect(location, status = 303) {
    return this.respond(null, status, { Location: location });
  }

  readFlashes() {
    this._flashRead = true;
    try {
      this.flashes = JSON.parse(this.cookies.flash || "[]");
    } catch {
      this.flashes = [];
    }
  }

  csrfToken() {
    if (!this._csrf) {
      this._csrf = this.cookies.csrf || randomToken(24);
      if (!this.cookies.csrf) {
        this.setCookies.push(cookie("csrf", this._csrf, { secure: this.secure, maxAge: 60 * 60 * 24 * 30 }));
      }
    }
    return this._csrf;
  }

  view() {
    this.readFlashes();
    return { csrf: this.csrfToken(), flashes: this.flashes, scheme: this.scheme, assetVersion: ASSET_VERSION, path: this.url.pathname, query: this.url.searchParams };
  }
}

// ---------------------------------------------------------------- the redirect

// A click needs the domain, the link, the anti-robot switch and the owner's blocked IPs. They come in ONE query,
// and the answer is kept for a short while in this isolate and in the Cloudflare datacenter nearest the visitor,
// so most clicks never travel to the database (which sits far away, in the US).
const SHORT_TTL_S = 30;
const shortMem = new Map();
// The key lives on the link's own host (a hostname of this account), under a path no link can have.
const shortKey = (host, slug) => `https://${host}/__cutti_cache__/${encodeURIComponent(slug || "-")}`;
const edgeCache = () => (typeof caches !== "undefined" && caches.default ? caches.default : null);

async function lookupShort(c, slug) {
  const key = shortKey(c.host, slug);
  const mem = shortMem.get(key);
  if (mem && mem.exp > Date.now()) return mem.v;
  const cache = edgeCache();
  if (cache) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) {
      const v = await hit.json();
      shortMem.set(key, { v, exp: Date.now() + SHORT_TTL_S * 1000 });
      return v;
    }
  }
  const row = await c.db.prepare(
    `select d.id as d_id, d.active as d_active, d.not_found_url as d_nf,
       (select value from settings where key = 'tk_antibot') as d_antibot,
       l.*, (select group_concat(ip) from ip_blocks b where b.user_id = l.user_id) as blocked_ips
     from domains d left join links l on l.id = coalesce(
       (select x.id from links x where x.domain_id = d.id and x.slashtag_lower = ?1),
       -- a backup domain also answers the links of the owner's other domains (the default one first)
       case when d.mirror = 1 then (select x.id from links x join domains o on o.id = x.domain_id
         where x.slashtag_lower = ?1 and o.user_id = d.user_id and o.id <> d.id order by o.is_default desc, x.created_at limit 1) end)
     where d.full_name = ?2`,
  ).bind(slug, c.host).first();
  if (!row) return null;
  const { d_id, d_active, d_nf, d_antibot, ...rest } = row;
  const v = { domain: { id: d_id, active: d_active, not_found_url: d_nf, antibot: d_antibot }, link: rest.id ? rest : null };
  if (v.domain.active) {
    shortMem.set(key, { v, exp: Date.now() + SHORT_TTL_S * 1000 });
    if (shortMem.size > 2000) shortMem.delete(shortMem.keys().next().value);
    if (cache) c.exec.waitUntil(cache.put(key, new Response(JSON.stringify(v), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${SHORT_TTL_S}` },
    })).catch(() => {}));
  }
  return v;
}

/** After a change in the panel: forget what this isolate kept, and the edge copies of the links touched here. */
function forgetShort(c, pairs = []) {
  shortMem.clear();
  const cache = edgeCache();
  if (cache) for (const [host, slug] of pairs) c.exec.waitUntil(cache.delete(shortKey(host, String(slug).toLowerCase())).catch(() => {}));
}

// The domain's own home page (no back-half): "Honest Product Reviews", with the YouTube videos the owner
// registered in Vídeos. Kept 10 minutes per host.
const homeMem = new Map();
async function reviewsHome(c) {
  const hit = homeMem.get(c.host);
  let page = hit && hit.exp > Date.now() ? hit.page : null;
  if (!page) {
    const d = await c.db.prepare("select id, user_id, active from domains where full_name = ?").bind(c.host).first();
    if (!d) return c.respond(V.publicNotFound(ASSET_VERSION), 404);
    if (!d.active) {
      const ts = now();
      await c.db.prepare("update domains set active = 1, verified_at = ?, last_check_error = null, updated_at = ? where id = ?").bind(ts, ts, d.id).run();
    }
    const vids = (await c.db.prepare(`select v.id, v.title, v.thumb from yt_videos v
      where v.missing = 0 and v.title <> '' and v.id in (select l.video_id from links l where l.user_id = ? and l.video_id is not null and coalesce(l.video_hidden, 0) = 0)
      order by coalesce(v.published_at, '') desc limit 24`).bind(d.user_id).all()).results;
    page = V.publicReviewsHome(ASSET_VERSION, vids);
    homeMem.set(c.host, { page, exp: Date.now() + 10 * 6e4 });
  }
  return c.respond(page, 200, { "Cache-Control": "public, max-age=600" });
}

async function serveShort(c, slashtag) {
  const { db } = c;
  if (!["GET", "HEAD"].includes(c.req.method)) return c.respond("Método não permitido", 405, { "Content-Type": "text/plain" });

  if (slashtag === ".well-known/shortlinks-verify") {
    const d = await db.prepare("select id from domains where full_name = ?").bind(c.host).first();
    if (!d) return c.respond(V.publicNotFound(ASSET_VERSION), 404);
    return new Response(await domainToken(c.secret, c.host), {
      headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
    });
  }
  if (!slashtag) return reviewsHome(c);
  const found = await lookupShort(c, slashtag && !slashtag.includes("/") ? slashtag.toLowerCase() : "");
  if (!found) return c.respond(V.publicNotFound(ASSET_VERSION), 404);
  const { domain } = found;
  if (!domain.active) {
    // A request reached this Worker on this host: Cloudflare is routing it here.
    const ts = now();
    await db.prepare("update domains set active = 1, verified_at = ?, last_check_error = null, updated_at = ? where id = ?")
      .bind(ts, ts, domain.id).run();
  }
  const link = found.link ? { ...found.link } : null;
  if (!link) {
    if (domain.not_found_url) {
      return new Response(null, { status: 302, headers: { Location: domain.not_found_url, "Cache-Control": "private, no-store" } });
    }
    return c.respond(V.publicNotFound(ASSET_VERSION), 404);
  }
  link.ip_blocked = !!link.blocked_ips && link.blocked_ips.split(",").includes(c.req.headers.get("CF-Connecting-IP") || "");

  // Cloudflare fills request.cf; the header is only a fallback for local runs.
  const country = (c.req.cf?.country || (c.req.cf ? "" : c.req.headers.get("CF-IPCountry")) || "").toUpperCase().slice(0, 2) || null;

  let target = link.destination;
  if (link.forward_parameters) target = core.forwardQuery(target, c.url.search);
  const ua = (c.req.headers.get("User-Agent") || "").slice(0, 400);
  const cfNet = c.req.cf || { asn: Number(c.req.headers.get("X-Test-ASN")) || 0 };
  const kind = core.botKind(ua, cfNet);
  const blockBot = kind === "bad" && domain.antibot !== "0";
  // "Barrar VPN" on this link: VPN/proxy networks see the same "not here" page as a blocked country.
  const blockVpn = !blockBot && link.block_vpn && kind !== "good" && core.isVpnNetwork(cfNet);
  // An IP the owner blocked sees the same "Oi Curioso!" page (Google and ad reviewers are never blocked this way).
  const blockIp = !blockBot && !blockVpn && link.ip_blocked && kind !== "good";
  const allowed = core.geoAllows(link.geo_mode, link.geo_countries, country) && !blockVpn && !blockIp;

  if (c.req.method === "GET") {
    const purpose = c.req.headers.get("Purpose") || c.req.headers.get("Sec-Purpose") || "";
    const bot = kind !== "human" || purpose.startsWith("prefetch");
    let ref = null;
    try {
      ref = new URL(c.req.headers.get("Referer") || "").hostname || null;
    } catch { /* no referrer */ }
    const ts = now();
    const { device, os } = core.parseDevice(ua);
    // State and city are kept for every visit (for the stats). IP and network only for robots, VPNs and
    // visits stopped by a rule; the IP of people who get through is never stored.
    const cf = c.req.cf || {};
    const place = {
      city: (cf.city || c.req.headers.get("X-Test-City") || "").slice(0, 80) || null,
      region: (cf.region || c.req.headers.get("X-Test-Region") || "").slice(0, 80) || null,
    };
    const rob = bot || blockVpn || !allowed ? {
      ip: (c.req.headers.get("CF-Connecting-IP") || "").slice(0, 64) || null,
      asn: Number(cf.asn || c.req.headers.get("X-Test-ASN")) || null,
      org: (cf.asOrganization || c.req.headers.get("X-Test-Org") || "").slice(0, 120) || null,
    } : {};
    const writes = [db.prepare(
      "insert into clicks (link_id, at, referrer_host, user_agent, is_bot, country, device, os, blocked, ip, city, region, asn, as_org) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).bind(link.id, ts, ref, ua, bot ? 1 : 0, country, device, os, blockBot ? 2 : blockVpn ? 3 : blockIp ? 4 : allowed ? 0 : 1,
      rob.ip ?? null, place.city, place.region, rob.asn ?? null, rob.org ?? null)];
    if (!bot && allowed) {
      writes.push(db.prepare("update links set clicks = clicks + 1, last_click_at = ? where id = ?").bind(ts, link.id));
      if (link.track) {
        const t = TR.trackClick(c, link, { country, device });
        target = t.target;
        writes.push(t.write);
      }
    }
    // Record after answering: the visitor never waits for the database.
    c.exec.waitUntil(db.batch(writes).catch((e) => console.error("click not recorded", e)));
  }
  if (blockBot) {
    return new Response("Acesso não permitido.", {
      status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
    });
  }
  if (!allowed) {
    return new Response(V.geoBlocked(ASSET_VERSION), {
      status: 403,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
    });
  }
  return new Response(null, {
    status: 302,
    headers: { Location: target, "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });
}

// ---------------------------------------------------------------- panel helpers

async function currentUser(c) {
  const s = await readSession(c.secret, c.cookies.s);
  if (!s) return null;
  if (c.req.method !== "GET") {
    const u = await c.db.prepare("select u.*, (select value from settings where key = 'tk_lang') as ui_lang from users u where u.id = ?").bind(s.uid).first();
    if (u) c.lang = u.ui_lang === "en" ? "en" : "pt";
    return u;
  }
  // Page loads: the user and the settings every page reads come back in one trip to the database.
  const [u, st] = await c.db.batch([
    c.db.prepare("select * from users where id = ?").bind(s.uid),
    c.db.prepare("select key, value from settings where key like 'tk_%'"),
  ]);
  c.settingsRows = st.results;
  c.lang = st.results.find((r) => r.key === "tk_lang")?.value === "en" ? "en" : "pt";
  return u.results?.[0] || null;
}

async function startSession(c, uid) {
  const value = await signSession(c.secret, { uid, exp: Date.now() + SESSION_DAYS * 864e5 });
  c.setCookies.push(cookie("s", value, { secure: c.secure, maxAge: SESSION_DAYS * 86400 }));
}

async function userDomains(c, activeOnly = false) {
  const sql = "select * from domains where user_id = ?" + (activeOnly ? " and active = 1" : "")
    + " order by is_default desc, type desc, full_name";
  return (await c.db.prepare(sql).bind(c.user.id).all()).results;
}

async function getLink(c, id) {
  return c.db.prepare(
    "select l.*, d.full_name as domain_name from links l join domains d on d.id = l.domain_id where l.id = ? and l.user_id = ?",
  ).bind(id, c.user.id).first();
}

async function getDomain(c, id) {
  return c.db.prepare("select * from domains where id = ? and user_id = ?").bind(id, c.user.id).first();
}

async function readLinkForm(c) {
  const f = await c.form();
  const values = {};
  for (const k of ["destination", "domain_id", "slashtag", "title", "utm_source", "utm_medium", "utm_campaign"]) {
    values[k] = String(f.get(k) ?? "");
  }
  const errors = {};
  let dest = null;
  let slug = null;
  try {
    dest = core.cleanDestination(values.destination);
    dest = core.addUtm(dest, { source: values.utm_source, medium: values.utm_medium, campaign: values.utm_campaign });
    if (dest.length > core.DEST_MAX) throw new core.ValidationError("destination", "Com as UTMs o destino passa de 2.048 caracteres.");
  } catch (e) {
    if (!(e instanceof core.ValidationError)) throw e;
    errors[e.field] = e.message;
  }
  try {
    slug = core.cleanSlug(values.slashtag);
  } catch (e) {
    if (!(e instanceof core.ValidationError)) throw e;
    errors[e.field] = e.message;
  }
  const domain = await c.db.prepare("select * from domains where id = ? and user_id = ? and active = 1")
    .bind(values.domain_id, c.user.id).first();
  if (!domain) errors.domain_id = "Escolha um domínio ativo.";
  const title = values.title.trim().slice(0, 200) || null;
  values.geo_mode = String(f.get("geo_mode") || "off");
  values.geo_countries = f.getAll("geo_countries").map(String).join(",");
  let geo = { mode: "off", countries: "" };
  try {
    geo = core.cleanGeo(values.geo_mode, f.getAll("geo_countries"));
  } catch (e) {
    if (!(e instanceof core.ValidationError)) throw e;
    errors[e.field] = e.message;
  }
  values.block_vpn = f.get("block_vpn") ? "1" : "";
  values.video_url = String(f.get("video_url") || "").trim().slice(0, 300);
  const videoId = YT.parseVideoId(values.video_url);
  if (videoId === null) errors.video_url = "Esse endereço não é de um vídeo do YouTube.";
  values.track = f.get("track") ? "1" : "";
  values.network = NETWORKS[String(f.get("network"))] ? String(f.get("network")) : "other";
  values.sub_param = String(f.get("sub_param") || "");
  values.track_source = LINK_SOURCES.includes(String(f.get("track_source"))) ? String(f.get("track_source")) : "ads";
  const track = { on: values.track ? 1 : 0, network: values.network, sub_param: cleanParam(values.sub_param), source: values.track_source };
  if (track.on && !track.sub_param) errors.sub_param = "Use só letras, números, ponto, hífen ou sublinhado (ex.: tid).";
  return { values, errors, dest, slug, domain, title, geo, track, vpn: values.block_vpn ? 1 : 0, video: videoId || null };
}

async function listLinks(c, q = "", domainFilter = "") {
  let sql = "select l.*, d.full_name as domain_name from links l join domains d on d.id = l.domain_id where l.user_id = ?";
  const args = [c.user.id];
  if (q) {
    const like = `%${q.replace(/[%_]/g, "")}%`;
    sql += " and (l.title like ? or l.slashtag like ? or l.destination like ?)";
    args.push(like, like, like);
  }
  if (domainFilter) {
    sql += " and l.domain_id = ?";
    args.push(domainFilter);
  }
  sql += " order by l.created_at desc, l.rowid desc limit 500";
  return (await c.db.prepare(sql).bind(...args).all()).results;
}

function dayKey(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// ---------------------------------------------------------------- panel routes

async function setup(c) {
  if (await c.db.prepare("select 1 from users limit 1").first()) return c.redirect("/login");
  if (c.req.method === "GET") return c.respond(V.setupView(c.view(), {}));
  const f = await c.form();
  const email = String(f.get("email") || "").trim().toLowerCase();
  const pw = String(f.get("password") || "");
  const errors = {};
  if (!email.includes("@") || email.length > 254) errors.email = "Digite um e-mail válido.";
  if (pw.length < 12) errors.password = "Use pelo menos 12 caracteres.";
  if (Object.keys(errors).length) return c.respond(V.setupView(c.view(), { errors, email }), 422);
  const uid = newId();
  const ts = now();
  const host = c.panelHost();
  try {
    // "where not exists" makes the owner unique even if two setups race.
    const res = await c.db.prepare(
      "insert into users (id, email, password_hash, created_at, updated_at) select ?,?,?,?,? where not exists (select 1 from users)",
    ).bind(uid, email, await hashPassword(pw), ts, ts).run();
    if (!res.meta?.changes) return c.redirect("/login");
    await c.db.prepare(
      "insert or ignore into domains (id, user_id, full_name, type, active, is_default, verified_at, created_at, updated_at) values (?,?,?, 'service', 1, 1, ?,?,?)",
    ).bind(newId(), uid, host, ts, ts, ts).run();
  } catch (e) {
    if (isUnique(e)) return c.redirect("/login");
    throw e;
  }
  await startSession(c, uid);
  return c.redirect("/links");
}

async function login(c) {
  if (!(await c.db.prepare("select 1 from users limit 1").first())) return c.redirect("/setup");
  if (c.req.method === "GET") return c.respond(V.loginView(c.view(), {}));
  const f = await c.form();
  const email = String(f.get("email") || "").trim().toLowerCase();
  const since = Date.now() - LOGIN_WINDOW_MS;
  await c.db.prepare("delete from login_attempts where at < ?").bind(since).run();
  const tries = (await c.db.prepare("select count(*) as n from login_attempts where ip = ? and at >= ?").bind(c.ip, since).first()).n;
  if (tries >= LOGIN_MAX) {
    return c.respond(V.loginView(c.view(), { error: "Muitas tentativas. Espere 15 minutos e tente de novo.", email }), 429);
  }
  const user = await c.db.prepare("select * from users where email = ?").bind(email).first();
  if (user && (await checkPassword(String(f.get("password") || ""), user.password_hash))) {
    await c.db.prepare("delete from login_attempts where ip = ?").bind(c.ip).run();
    await startSession(c, user.id);
    let next = c.url.searchParams.get("next") || "";
    if (!next.startsWith("/") || next.startsWith("//")) next = "/links";
    return c.redirect(next);
  }
  await c.db.prepare("insert into login_attempts (ip, at) values (?, ?)").bind(c.ip, Date.now()).run();
  return c.respond(V.loginView(c.view(), { error: "E-mail ou senha incorretos.", email }), 401);
}

async function linksPage(c) {
  const q = (c.url.searchParams.get("q") || "").trim();
  const domainFilter = c.url.searchParams.get("domain") || "";
  const [rows, tot, domains, activeDomains] = await Promise.all([
    listLinks(c, q, domainFilter),
    c.db.prepare("select count(*) as n, coalesce(sum(clicks), 0) as clicks from links where user_id = ?").bind(c.user.id).first(),
    userDomains(c),
    userDomains(c, true),
  ]);
  const sales = await TR.linkSales(c, rows.filter((l) => l.track).map((l) => l.id));
  for (const l of rows) l.sales = sales.get(l.id) || null;
  const total = tot.n;
  return c.respond(V.linksView(c.view(), {
    rows, total, totalClicks: tot.clicks, q, domainFilter, domains, activeDomains,
    newId: c.url.searchParams.get("new"),
  }));
}

async function createLink(c) {
  const { values, errors, dest, slug, domain, title, geo, track, vpn, video } = await readLinkForm(c);
  if (!Object.keys(errors).length) {
    const ts = now();
    const id = newId();
    const tries = slug ? 1 : 5;
    for (let i = 0; i < tries; i++) {
      const s = slug || core.randomSlug();
      try {
        await c.db.prepare(
          "insert into links (id, user_id, domain_id, slashtag, slashtag_lower, destination, title, geo_mode, geo_countries, block_vpn, video_id, track, network, sub_param, track_source, created_at, updated_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ).bind(id, c.user.id, domain.id, s, s.toLowerCase(), dest, title, geo.mode, geo.countries, vpn, video, track.on, track.on ? track.network : null, track.on ? track.sub_param : null, track.source, ts, ts).run();
        c.touchedLinks = [[domain.full_name, s]];
        c.flash("success", "Link criado.");
        return c.redirect(`/links?new=${id}`);
      } catch (e) {
        if (!isUnique(e)) throw e;
      }
    }
    if (slug) errors.slashtag = `/${slug} já está em uso em ${domain.full_name}.`;
    else errors.form = "Não consegui gerar um final livre. Tente de novo.";
  }
  const rows = await listLinks(c);
  return c.respond(V.linksView(c.view(), {
    rows, total: rows.length, totalClicks: rows.reduce((a, l) => a + (l.clicks || 0), 0), q: "", domainFilter: "", domains: await userDomains(c),
    activeDomains: await userDomains(c, true), newId: null, formValues: values, formErrors: errors, openDrawer: true,
  }), 422);
}

// Block or unblock one IP for all of the owner's links.
async function ipBlockPost(c) {
  const f = await c.form();
  const ip = String(f.get("ip") || "").trim().slice(0, 64);
  const back = String(f.get("back") || "/settings");
  const safeBack = /^\/(links\/[\w-]+|settings(\?ips=1)?)$/.test(back) ? back : "/settings";
  if (!/^[0-9a-fA-F:.]{3,64}$/.test(ip)) { c.flash("error", "IP inválido."); return c.redirect(safeBack); }
  if (f.get("action") === "unblock") {
    await c.db.prepare("delete from ip_blocks where user_id = ? and ip = ?").bind(c.user.id, ip).run();
    c.flash("success", `IP ${ip} desbloqueado.`);
  } else {
    await c.db.prepare("insert or ignore into ip_blocks (user_id, ip, note, created_at) values (?,?,?,?)")
      .bind(c.user.id, ip, String(f.get("note") || "").slice(0, 120) || null, now()).run();
    c.flash("success", `IP ${ip} bloqueado em todos os seus links.`);
  }
  return c.redirect(safeBack);
}

async function editLink(c, id) {
  const link = await getLink(c, id);
  if (!link) return notFound(c);
  let values = {
    destination: link.destination, slashtag: link.slashtag, title: link.title || "", domain_id: link.domain_id,
    geo_mode: link.geo_mode || "off", geo_countries: link.geo_countries || "", block_vpn: link.block_vpn ? "1" : "", video_url: link.video_id ? `https://youtu.be/${link.video_id}` : "",
    track: link.track ? "1" : "", network: link.network || "clickbank", sub_param: link.sub_param || "", track_source: link.track_source || "ads",
  };
  let errors = {};
  if (c.req.method === "POST") {
    const r = await readLinkForm(c);
    values = r.values;
    errors = r.errors;
    if (!r.slug && !errors.slashtag) errors.slashtag = "O final do link não pode ficar vazio.";
    if (!Object.keys(errors).length) {
      try {
        await c.db.prepare(
          "update links set destination = ?, slashtag = ?, slashtag_lower = ?, title = ?, domain_id = ?, geo_mode = ?, geo_countries = ?, block_vpn = ?, video_id = ?, video_hidden = case when ? is null then video_hidden else 0 end, track = ?, network = ?, sub_param = ?, track_source = ?, updated_at = ? where id = ? and user_id = ?",
        ).bind(r.dest, r.slug, r.slug.toLowerCase(), r.title, r.domain.id, r.geo.mode, r.geo.countries, r.vpn, r.video, r.video, r.track.on,
          r.track.on ? r.track.network : null, r.track.on ? r.track.sub_param : null, r.track.source, now(), id, c.user.id).run();
        c.touchedLinks = [[link.domain_name, link.slashtag], [r.domain.full_name, r.slug]];
        c.flash("success", "Alterações salvas.");
        return c.redirect("/links");
      } catch (e) {
        if (!isUnique(e)) throw e;
        errors.slashtag = `/${r.slug} já está em uso em ${r.domain.full_name}.`;
      }
    }
  }
  return c.respond(V.editView(c.view(), { link, values, errors, activeDomains: await userDomains(c, true) }),
    Object.keys(errors).length ? 422 : 200);
}

async function deleteLink(c, id) {
  const link = await getLink(c, id);
  if (!link) return notFound(c);
  await c.db.prepare("delete from links where id = ? and user_id = ?").bind(id, c.user.id).run();
  c.touchedLinks = [[link.domain_name, link.slashtag]];
  c.flash("success", `Link /${link.slashtag} apagado.`);
  return c.redirect("/links");
}

async function linkStats(c, id) {
  const link = await getLink(c, id);
  if (!link) return notFound(c);
  const today = new Date();
  const keys = [];
  for (let i = 29; i >= 0; i--) keys.push(dayKey(new Date(today.getTime() - i * 864e5)));
  const since = new Date(today.getTime() - 31 * 864e5).toISOString();
  const rows = (await c.db.prepare("select at from clicks where link_id = ? and is_bot = 0 and blocked = 0 and at >= ?")
    .bind(id, since).all()).results;
  const counts = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const r of rows) {
    const k = dayKey(new Date(r.at));
    if (k in counts) counts[k]++;
  }
  const days = keys.map((k) => [`${k.slice(8, 10)}/${k.slice(5, 7)}`, counts[k]]);
  // Period for the breakdown cards (Países, Aparelho, ... , De onde vieram). Opened from "Cliques por
  // produto" it follows that page's period; otherwise it starts on "Tudo".
  const PER = ["today", "yesterday", "7d", "30d", "all"];
  const fromP = c.url.searchParams.get("from") === "clicks" ? c.url.searchParams.get("p") : "";
  const per = PER.includes(c.url.searchParams.get("per")) ? c.url.searchParams.get("per") : PER.includes(fromP) ? fromP : "all";
  const spMidnight = (daysAgo) => {
    const d = new Date(Date.now() - 3 * 36e5 - daysAgo * 864e5).toISOString().slice(0, 10);
    return new Date(`${d}T03:00:00Z`).toISOString();
  };
  const win = { today: [spMidnight(0), null], yesterday: [spMidnight(1), spMidnight(0)], "7d": [spMidnight(6), null], "30d": [spMidnight(29), null], all: [null, null] }[per];
  const W = `${win[0] ? " and at >= ?" : ""}${win[1] ? " and at < ?" : ""}`;
  const wb = [win[0], win[1]].filter(Boolean);
  const refs = (await c.db.prepare(
    `select coalesce(referrer_host, 'Direto ou desconhecido') as ref, count(*) as n from clicks where link_id = ? and is_bot = 0 and blocked = 0${W} group by ref order by n desc limit 10`,
  ).bind(id, ...wb).all()).results;
  const perClicks = (await c.db.prepare(`select count(*) as n from clicks where link_id = ? and is_bot = 0 and blocked = 0${W}`).bind(id, ...wb).first()).n;
  const bots = (await c.db.prepare("select count(*) as n from clicks where link_id = ? and is_bot = 1 and blocked <> 2").bind(id).first()).n;
  const robotsBlocked = (await c.db.prepare("select count(*) as n from clicks where link_id = ? and blocked = 2").bind(id).first()).n;
  const vpnBlocked = (await c.db.prepare("select count(*) as n from clicks where link_id = ? and blocked = 3").bind(id).first()).n;
  const robots = (await c.db.prepare(
    "select at, ip, city, region, country, asn, as_org, user_agent, blocked from clicks where link_id = ? and (is_bot = 1 or blocked = 3) order by id desc limit 50",
  ).bind(id).all()).results;
  const blocked = (await c.db.prepare("select count(*) as n from clicks where link_id = ? and is_bot = 0 and blocked = 1").bind(id).first()).n;
  const ipBlockedHits = (await c.db.prepare("select count(*) as n from clicks where link_id = ? and blocked = 4").bind(id).first()).n;
  const myBlocks = new Set((await c.db.prepare("select ip from ip_blocks where user_id = ?").bind(c.user.id).all()).results.map((r) => r.ip));
  // People stopped by the country rule: when, from where, on what (no IP: these are people).
  const blockedList = (await c.db.prepare(
    "select at, ip, city, region, country, as_org, device, os, blocked from clicks where link_id = ? and is_bot = 0 and blocked in (1, 4) order by id desc limit 50",
  ).bind(id).all()).results;
  const breakdown = async (col) => (await c.db.prepare(
    `select coalesce(${col}, '') as k, count(*) as n from clicks where link_id = ? and is_bot = 0 and blocked = 0${W} group by k order by n desc limit 10`,
  ).bind(id, ...wb).all()).results;
  const countries = (await breakdown("country")).map((r) => ({ label: core.countryName(r.k), n: r.n, flag: r.k }));
  const devices = (await breakdown("device")).map((r) => ({ label: core.DEVICE_LABELS[r.k] || "Desconhecido", n: r.n, kind: r.k || "unknown" }));
  const systems = (await breakdown("os")).map((r) => ({ label: r.k || "Desconhecido", n: r.n }));
  const [states, cities] = (await c.db.batch([
    c.db.prepare(`select region as label, country, count(*) as n from clicks where link_id = ? and is_bot = 0 and blocked = 0 and region is not null${W} group by region, country order by n desc limit 10`).bind(id, ...wb),
    c.db.prepare(`select city, region, count(*) as n from clicks where link_id = ? and is_bot = 0 and blocked = 0 and city is not null${W} group by city, region order by n desc limit 10`).bind(id, ...wb),
  ])).map((r) => r.results);
  const placed = (await c.db.prepare(`select count(*) as n from clicks where link_id = ? and is_bot = 0 and blocked = 0 and (city is not null or region is not null)${W}`).bind(id, ...wb).first()).n;
  const last30 = days.reduce((a, [, n]) => a + n, 0);
  // the last day of the 30-day window is today (São Paulo time), the one before is yesterday
  const clicksToday = days.length ? days[days.length - 1][1] : 0;
  const clicksYesterday = days.length > 1 ? days[days.length - 2][1] : 0;
  const sales = (await TR.linkSales(c, [id])).get(id) || null;
  return c.respond(V.statsView(c.view(), {
    link, sales, days, peak: Math.max(1, ...days.map(([, n]) => n)), refs, bots, blocked, blockedList, ipBlockedHits, myBlocks, robotsBlocked, vpnBlocked, robots, last30, today: clicksToday, yesterday: clicksYesterday, countries, devices, systems, per, perClicks, states, cities: cities.map((r) => ({ label: r.region ? `${r.city} · ${r.region}` : r.city, n: r.n })), placed,
  }));
}

async function domainsPage(c, error = null, value = "", status = 200) {
  const counts = Object.fromEntries((await c.db.prepare(
    "select domain_id, count(*) as n from links where user_id = ? group by domain_id",
  ).bind(c.user.id).all()).results.map((r) => [r.domain_id, r.n]));
  return c.respond(V.domainsView(c.view(), {
    domains: await userDomains(c), counts, error, value, panelHost: c.panelHost(),
  }), status);
}

async function addDomain(c) {
  const f = await c.form();
  const value = String(f.get("domain") || "");
  let name;
  try {
    name = core.cleanDomain(value);
  } catch (e) {
    return domainsPage(c, e.message, value, 422);
  }
  if (name === c.panelHost() || (name.endsWith(".workers.dev"))) {
    return domainsPage(c, "Esse é o endereço do painel; use outro domínio para os links.", value, 422);
  }
  const ts = now();
  try {
    await c.db.prepare(
      "insert into domains (id, user_id, full_name, type, active, created_at, updated_at) values (?,?,?, 'user', 0, ?, ?)",
    ).bind(newId(), c.user.id, name, ts, ts).run();
  } catch (e) {
    if (isUnique(e)) return domainsPage(c, "Esse domínio já está na sua lista.", value, 422);
    throw e;
  }
  c.flash("success", `${name} adicionado. Conecte-o ao app na Cloudflare e clique em Verificar.`);
  return c.redirect("/domains");
}

async function verifyDomain(c, id) {
  const d = await getDomain(c, id);
  if (!d) return notFound(c);
  const expected = await domainToken(c.secret, d.full_name);
  let ok = false;
  let reason = "sem resposta";
  try {
    const fetcher = c.env.__testFetch || fetch; // test hook only
    const r = await fetcher(`https://${d.full_name}/.well-known/shortlinks-verify`, {
      headers: { "User-Agent": "shortlinks-verify" }, redirect: "manual",
    });
    const body = (await r.text()).trim();
    ok = r.status === 200 && safeEqual(body, expected);
    reason = ok ? "" : `respondeu ${r.status}`;
  } catch (e) {
    reason = e?.name || "erro de conexão";
  }
  // The Worker may have activated it already when the check request arrived.
  const fresh = await getDomain(c, id);
  const ts = now();
  if (ok || fresh.active) {
    await c.db.prepare("update domains set active = 1, verified_at = coalesce(verified_at, ?), last_check_error = null, updated_at = ? where id = ?")
      .bind(ts, ts, id).run();
    c.flash("success", `${d.full_name} verificado e ativo.`);
  } else {
    // A Worker on *.workers.dev can get a 52x when it calls its own custom domain; a real visit settles it.
    const msg = `Não consegui confirmar daqui (${reason}). Abra https://${d.full_name} uma vez no navegador e recarregue esta página: a primeira visita ativa o domínio. Se não abrir, confira se ele está em Custom domain na Cloudflare.`;
    await c.db.prepare("update domains set last_check_error = ?, updated_at = ? where id = ?").bind(msg, ts, id).run();
    c.flash("error", msg);
  }
  return c.redirect("/domains");
}

async function defaultDomain(c, id) {
  const d = await getDomain(c, id);
  if (!d) return notFound(c);
  if (!d.active) {
    c.flash("error", "Verifique o domínio antes de torná-lo padrão.");
    return c.redirect("/domains");
  }
  await c.db.batch([
    c.db.prepare("update domains set is_default = 0 where user_id = ?").bind(c.user.id),
    c.db.prepare("update domains set is_default = 1 where id = ?").bind(id),
  ]);
  c.flash("success", `${d.full_name} agora é o domínio padrão.`);
  return c.redirect("/domains");
}

async function mirrorDomain(c, id) {
  const d = await getDomain(c, id);
  if (!d) return notFound(c);
  if (!d.active) {
    c.flash("error", "Verifique o domínio antes de usá-lo como reserva.");
    return c.redirect("/domains");
  }
  const on = d.mirror ? 0 : 1;
  await c.db.prepare("update domains set mirror = ?, updated_at = ? where id = ?").bind(on, now(), id).run();
  forgetShort(c);
  c.flash("success", on ? `${d.full_name} agora é reserva: todos os seus links também abrem nele, com o mesmo final.`
    : `${d.full_name} deixou de ser reserva. Só os links criados nele abrem lá.`);
  return c.redirect("/domains");
}

async function fallbackDomain(c, id) {
  const d = await getDomain(c, id);
  if (!d) return notFound(c);
  const raw = String((await c.form()).get("not_found_url") || "").trim();
  let url = null;
  try {
    url = raw ? core.cleanDestination(raw) : null;
  } catch (e) {
    c.flash("error", e.message);
    return c.redirect("/domains");
  }
  await c.db.prepare("update domains set not_found_url = ?, updated_at = ? where id = ?").bind(url, now(), id).run();
  c.flash("success", "Página de fallback salva.");
  return c.redirect("/domains");
}

async function deleteDomain(c, id) {
  const d = await getDomain(c, id);
  if (!d) return notFound(c);
  if (d.type === "service") {
    c.flash("error", "O domínio do painel não pode ser removido.");
    return c.redirect("/domains");
  }
  try {
    await c.db.prepare("delete from domains where id = ?").bind(id).run();
  } catch (e) {
    if (!isForeignKey(e)) throw e;
    c.flash("error", `${d.full_name} ainda tem links. Apague ou mova os links antes.`);
    return c.redirect("/domains");
  }
  if (d.is_default) {
    await c.db.prepare("update domains set is_default = 1 where user_id = ? and type = 'service'").bind(c.user.id).run();
  }
  c.flash("success", `${d.full_name} removido.`);
  return c.redirect("/domains");
}

function notFound(c) {
  return c.respond(V.publicNotFound(ASSET_VERSION), 404);
}

function serveAsset(c, name) {
  const a = ASSETS[name];
  if (!a) return notFound(c);
  const body = a.b64 ? Uint8Array.from(atob(a.body), (ch) => ch.charCodeAt(0)) : a.body;
  return new Response(body, {
    headers: { "Content-Type": a.type, "Cache-Control": "public, max-age=31536000, immutable", ETag: `"${a.etag}"` },
  });
}

// ---------------------------------------------------------------- router

const PANEL_ROUTES = [
  ["GET", /^\/links$/, linksPage],
  ["POST", /^\/links$/, createLink],
  ["GET", /^\/links\/([\w-]+)\/edit$/, editLink],
  ["POST", /^\/links\/([\w-]+)\/edit$/, editLink],
  ["POST", /^\/links\/([\w-]+)\/delete$/, deleteLink],
  ["GET", /^\/links\/([\w-]+)$/, linkStats],
  ["GET", /^\/results$/, TR.resultsPage],
  ["GET", /^\/sales$/, TR.salesPage],
  ["GET", /^\/products$/, TR.productsPage],
  ["POST", /^\/products$/, TR.productsPost],
  ["GET", /^\/clicks$/, TR.clicksPage],
  ["GET", /^\/videos$/, YT.videosPage],
  ["POST", /^\/videos$/, YT.videosPost],
  ["POST", /^\/insights$/, INS.insightsPost],
  ["GET", /^\/platforms$/, TR.platformsPage],
  ["POST", /^\/platforms$/, TR.platformsPost],
  ["GET", /^\/platforms\/setup$/, TR.platformsSetupPage],
  ["POST", /^\/sales\/([\w-]+)\/delete$/, TR.deleteSale],
  ["POST", /^\/ip-blocks$/, ipBlockPost],
  ["POST", /^\/push\/sync$/, TR.pushSync],
  ["GET", /^\/push\/key$/, TR.pushKey],
  ["GET", /^\/settings$/, ST.settingsPage],
  ["POST", /^\/settings\/(currency|refunds|mute|rate|email|antibot|verse|lang)$/, ST.settingsPost],
  ["GET", /^\/settings\/password$/, (c) => ST.passwordPage(c)],
  ["POST", /^\/settings\/password$/, ST.passwordPost],
  ["GET", /^\/tracking$/, (c) => TR.trackingPage(c)],
  ["GET", /^\/tracking\/google\/connect$/, GA.googleConnect],
  ["GET", /^\/tracking\/google\/callback$/, GA.googleCallback],
  ["POST", /^\/tracking\/google\/(credentials|customer|sync|disconnect|forget)$/, GA.googlePost],
  ["GET", /^\/integrations$/, (c) => TR.integrationsPage(c)],
  ["POST", /^\/integrations\/(settings|awesome-token|tracking-settings|key|newsbreak-csv|cost|telegram|notify-test|notify-prefs|templates|push-subscribe|push-delete-[\w-]+)$/, TR.integrationsPost],
  ["GET", /^\/domains$/, (c) => domainsPage(c)],
  ["POST", /^\/domains$/, addDomain],
  ["POST", /^\/domains\/([\w-]+)\/verify$/, verifyDomain],
  ["POST", /^\/domains\/([\w-]+)\/default$/, defaultDomain],
  ["POST", /^\/domains\/([\w-]+)\/fallback$/, fallbackDomain],
  ["POST", /^\/domains\/([\w-]+)\/mirror$/, mirrorDomain],
  ["POST", /^\/domains\/([\w-]+)\/delete$/, deleteDomain],
];

async function handle(req, env, exec) {
  const c = new Ctx(req, env, exec);
  const path = c.url.pathname;
  if (path.startsWith("/static/")) return serveAsset(c, path.slice(8));
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain" } });

  await ensureSchema(c.db);
  c.secret = await getSecret(c.db);

  if (!c.isPanel() && path === "/favicon.ico") return serveAsset(c, "cutti-fav-32.png");
  if (!c.isPanel()) return serveShort(c, decodePath(path.slice(1)));

  if (path === "/health") return new Response("ok", { headers: { "Content-Type": "text/plain" } });

  // Machine endpoints: the secret key in the path is the credential, so no session or CSRF.
  if (path === "/t.js") return TR.presellScript();
  if (path === "/apple-touch-icon.png" || path === "/apple-touch-icon-precomposed.png") {
    const a = ASSETS["gr-apple-180.png"];
    return new Response(Uint8Array.from(atob(a.body), (ch) => ch.charCodeAt(0)), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
  }
  if (path === "/sw.js") {
    return new Response(ASSETS["sw.js"].body, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" } });
  }
  // The phone's service worker reports a new push address after Apple/Google rotated it (no session there).
  if (path === "/push/renew" && req.method === "POST") return TR.pushRenew(c);
  let m = path.match(/^\/pb\/([\w-]+)(?:\/([a-z0-9]+))?\/?$/);
  if (m) return TR.postback(c, m[1], m[2] || "other");
  m = path.match(/^\/cost\/([\w-]+)\/google$/);
  if (m) return TR.googleCost(c, m[1]);
  m = path.match(/^\/cost\/([\w-]+)\/google\/ack$/);
  if (m) return TR.googleAck(c, m[1]);
  m = path.match(/^\/export\/([\w-]+)\/google\.csv$/);
  if (m) return TR.googleConversionsCsv(c, m[1]);

  if (req.method === "POST") {
    const sent = (await c.form()).get("csrf");
    if (!sent || !c.cookies.csrf || !safeEqual(sent, c.cookies.csrf)) {
      return c.respond("Sessão expirada. Recarregue a página e tente de novo.", 400, { "Content-Type": "text/plain; charset=utf-8" });
    }
  }

  if (path === "/setup") return setup(c);
  if (path === "/login") return login(c);
  if (path === "/logout" && req.method === "POST") {
    c.setCookies.push(cookie("s", "", { secure: c.secure, maxAge: 0 }));
    return c.redirect("/login");
  }
  if (path === "/") return c.redirect("/links");

  for (const [method, re, fn] of PANEL_ROUTES) {
    const m = path.match(re);
    if (m && method === req.method) {
      c.user = await currentUser(c);
      if (!c.user) {
        if (method !== "GET") return c.redirect("/login");
        return c.redirect(`/login?next=${encodeURIComponent(path + c.url.search)}`);
      }
      const res = await fn(c, m[1]);
      if (method === "POST") forgetShort(c, c.touchedLinks || []);
      return res;
    }
  }
  // Anything else on the panel host is a short link on the panel's own domain.
  return serveShort(c, decodePath(path.slice(1)));
}

export default {
  // Every 30 minutes: Google Ads cost and any sale that did not reach Google yet.
  async scheduled(event, env, exec) {
    const c = new Ctx(new Request(`https://${env.APP_HOST || "localhost"}/`), env, exec);
    await ensureSchema(c.db);
    c.secret = await getSecret(c.db);
    exec.waitUntil(GA.scheduledSync(c));
    exec.waitUntil(YT.scheduledVideos(c).catch((e) => console.error("youtube", e)));
    exec.waitUntil(INS.scheduled(c).catch((e) => console.error("insights", e)));
  },
  async fetch(req, env, exec) {
    const safe = req.method === "GET" || req.method === "HEAD";
    try {
      return await handle(req, env, exec);
    } catch (e) {
      console.error(e);
      // Most failures are a database hiccup; a read can simply be tried again.
      if (safe) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          return await handle(req, env, exec);
        } catch (e2) {
          console.error(e2);
          e = e2;
        }
      }
      exec.waitUntil(logError(env, req, e));
      const u = new URL(req.url);
      const page = safe && /text\/html/.test(req.headers.get("Accept") || "");
      if (!page) {
        return new Response("Algo deu errado. Tente de novo em instantes.", {
          status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      // Reload once on its own; after that, wait for a tap so it never loops.
      let again = "";
      if (!u.searchParams.has("_r")) {
        u.searchParams.set("_r", "1");
        again = (u.pathname + u.search).replace(/&/g, "&amp;");
      }
      return new Response(ERROR_PAGE(again), {
        status: 500, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
  },
};
