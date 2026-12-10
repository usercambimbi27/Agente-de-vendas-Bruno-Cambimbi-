'use strict';
// Etapa E (esc_): utilitarios puros, sem acesso a base de dados nem a rede.
const crypto = require('crypto');

function norm(t) {
  return String(t == null ? '' : t)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

// inteiro dentro de [min, max]; devolve def se nao for numero
function num(v, def, min, max) {
  const n = Number(v);
  return Number.isFinite(n) ? clamp(Math.round(n), min, max) : def;
}

// 0.1234 -> 12.3
const pct = (x) => Math.round(x * 1000) / 10;

// indice determinista: o mesmo (chave, n) da sempre o mesmo resultado
function hashIndex(chave, n) {
  const h = crypto.createHash('sha256').update(String(chave)).digest();
  return h.readUInt32BE(0) % n;
}

// intervalo de confianca de Wilson (95%) para uma proporcao k/n
function wilson(k, n, z = 1.96) {
  if (!n) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

// teste z de duas proporcoes (positivo se a taxa 1 for maior)
function twoPropZ(k1, n1, k2, n2) {
  if (!n1 || !n2) return 0;
  const p = (k1 + k2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  return se === 0 ? 0 : (k1 / n1 - k2 / n2) / se;
}

// lista de textos curtos, sem repetidos
function normalizarLista(v, maxItens = 30, maxLen = 60) {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  for (const x of v) {
    const t = String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, maxLen);
    const k = norm(t);
    if (!t || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= maxItens) break;
  }
  return out;
}

// texto simples: sem markdown nem emojis, tamanho limitado
function limparTexto(s, max) {
  return String(s == null ? '' : s)
    .replace(/[*_`#>]+/g, '')
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

const ativo = (s) => !!s && s.esc_ativo === true;

module.exports = { norm, clamp, num, pct, hashIndex, wilson, twoPropZ, normalizarLista, limparTexto, ativo };
