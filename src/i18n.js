// English for the panel (Ajustes > Idioma). Pages are written in Portuguese; toEnglish() swaps the visible
// text and the readable attributes on the way out. Data (product names, link titles, URLs) is left alone,
// because only text that matches the dictionary or a pattern below is changed.
import { EN, EN_PATTERNS } from "./i18n-en.js";
import { COUNTRY_CODES, countryName } from "./core.js";

// Country names: Portuguese name (as the panel shows it) -> English, from the runtime's own region names.
let countries = null;
function country(name) {
  if (!countries) {
    countries = new Map();
    try {
      const en = new Intl.DisplayNames(["en"], { type: "region" });
      for (const code of COUNTRY_CODES) countries.set(countryName(code), en.of(code) || code);
    } catch { /* no Intl region names: keep Portuguese */ }
  }
  return countries.get(name);
}
// "Brasil, Índia e mais 2" -> "Brazil, India and 2 more"; null if a piece is not a country.
function countryList(text) {
  const m = text.match(/^(.*?)(?: e mais (\d+))?$/);
  const parts = m[1].split(", ").map(country);
  if (parts.some((x) => !x)) return null;
  return parts.join(", ") + (m[2] ? ` and ${m[2]} more` : "");
}
const LOG_WORDS = [[/^venda /, "sale "], [/^reembolso /, "refund "], [/^upsell /, "upsell "], [/ · pedido /g, " · order "], [/ · clique /g, " · click "],
  [/ · sem click ID$/, " · no click ID"], [/ → e-mail \(nenhum celular ativado\)$/, " → email (no phone turned on)"]];

const ATTRS = /\b(placeholder|title|aria-label|alt|data-tip|data-confirm|data-label)="([^"]*)"/g;
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// Numbers, amounts, dates and times become {1}, {2}... so "3 vendas" and "12 vendas" share one entry.
const NUM = /(?:R\$|US\$|€)\s?-?\d+(?:\.\d{3})*(?:,\d+)?|-?\d+(?:[.,:/]\d+)*(?:h|%)?/g;
const has = (k) => Object.prototype.hasOwnProperty.call(EN, k);

/** Translate one piece of plain text; returns null when nothing matches. */
export function enText(text) {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (has(t)) return EN[t];
  const nums = [];
  const shape = t.replace(NUM, (n) => `{${nums.push(n)}}`);
  if (nums.length && has(shape)) return EN[shape].replace(/\{(\d+)\}/g, (_, i) => nums[i - 1] ?? "");
  for (const [re, to] of EN_PATTERNS) {
    const m = t.match(re);
    if (m) {
      const out = typeof to === "function" ? to(...m) : t.replace(re, to);
      // A pattern may carry Portuguese pieces separated by " · " (e.g. the protection summary): translate those too.
      return out.replace(/(?<=: )(.+?)(?=\. Only links)/, (x) => x.split(" · ").map((p) => quiet(p) ?? p).join(" · "));
    }
  }
  const c = country(t);
  if (c) return c;
  // "Bloqueado: Brasil, Índia" / "Só para: Portugal" / "bloqueando: ..." / "só liberados: ..."
  let m = t.match(/^(Bloqueado|Só para|bloqueando|só liberados): (.+)$/);
  if (m && countryList(m[2])) return `${{ Bloqueado: "Blocked", "Só para": "Only in", bloqueando: "blocking", "só liberados": "only allowed" }[m[1]]}: ${countryList(m[2])}`;
  if (countryList(t) && t.includes(", ")) return countryList(t);
  // Chart labels: "Brasil: 3 cliques (50%)", "Computador: 1 clique (10%)"
  m = t.match(/^(.+): ([\d.]+) (clique|cliques) \(([^)]+)\)$/);
  if (m) return `${enText(m[1]) ?? m[1]}: ${m[2]} click${m[3] === "clique" ? "" : "s"} (${m[4]})`;
  // Sales log lines: "venda 49 · Produto · pedido X · clique Y"
  if (/ · pedido /.test(t)) return LOG_WORDS.reduce((acc, [re, to]) => acc.replace(re, to), t);
  // "Rastreado · ClickBank · YouTube", "Resumo · Gringa Ads": translate each piece that we know.
  if (t.includes(" · ")) {
    const parts = t.split(" · ");
    const out = parts.map((p) => (p === "Rastreado" ? "Tracked" : quiet(p) ?? p));
    if (out.some((p, i) => p !== parts[i])) return out.join(" · ");
  }
  if (globalThis.__i18nMissing && /[A-Za-zÀ-ú]{2}/.test(t)) globalThis.__i18nMissing.add(nums.length ? shape : t);
  return null;
}

// Translate a piece without recording it as missing (used for the parts of a longer text).
function quiet(text) {
  const keep = globalThis.__i18nMissing;
  globalThis.__i18nMissing = null;
  try { return enText(text); } finally { globalThis.__i18nMissing = keep; }
}

function swapText(raw) {
  const m = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const out = enText(unesc(m[2]));
  return out === null ? raw : m[1] + esc(out) + m[3];
}

export function toEnglish(html) {
  if (!html) return html;
  return html
    .split(/(<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<textarea[\s\S]*?<\/textarea>|<[^>]+>)/)
    .map((part, i) => {
      if (i % 2 === 0) return part.trim() ? swapText(part) : part;
      if (part.startsWith("<script") || part.startsWith("<style") || part.startsWith("<textarea")) return part;
      if (part.startsWith("<html")) return part.replace('lang="pt-BR"', 'lang="en"');
      return part.replace(ATTRS, (all, name, val) => {
        const out = enText(unesc(val));
        return out === null ? all : `${name}="${esc(out)}"`;
      });
    })
    .join("");
}
