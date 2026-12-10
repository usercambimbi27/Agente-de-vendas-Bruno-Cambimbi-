// Google Calendar por HTTP (sem a biblioteca googleapis): conta de servico com JWT assinado pelo crypto do Node.
// Segredos so em variaveis de ambiente: GOOGLE_SERVICE_ACCOUNT_JSON e GOOGLE_CALENDAR_ID. Nunca sao registados.
'use strict';
const crypto = require('node:crypto');

let credCache = { raw: null, val: null };
function credenciais() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  if (!raw) return null;
  if (credCache.raw === raw) return credCache.val;
  let val = null;
  try {
    const txt = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const j = JSON.parse(txt);
    if (j.client_email && j.private_key) val = { client_email: j.client_email, private_key: String(j.private_key).replace(/\\n/g, '\n') };
  } catch { val = null; }
  credCache = { raw, val };
  return val;
}
function calendarId() { return process.env.GOOGLE_CALENDAR_ID || ''; }
function configurado() { return !!(credenciais() && calendarId()); }
const base = () => (process.env.FCH_GOOGLE_API_BASE || 'https://www.googleapis.com/calendar/v3').replace(/\/$/, '');
const tokenUrl = () => process.env.FCH_GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';

let tok = { v: null, exp: 0 };
async function token() {
  if (tok.v && Date.now() < tok.exp - 60000) return tok.v;
  const c = credenciais();
  if (!c) throw new Error('Google Calendar nao configurado');
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const claim = b64({ iss: c.client_email, scope: 'https://www.googleapis.com/auth/calendar', aud: tokenUrl(), iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(c.private_key).toString('base64url');
  const res = await fetch(tokenUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Google recusou a autenticacao (${res.status}); verifica GOOGLE_SERVICE_ACCOUNT_JSON`);
  const j = await res.json();
  tok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return tok.v;
}

async function pedido(method, path, body) {
  const t = await token();
  const res = await fetch(base() + path, {
    method,
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Intervalos ocupados do calendario partilhado. Se o Google falhar, lanca erro (nunca assume "livre").
async function ocupados(de, ate) {
  const id = calendarId();
  const r = await pedido('POST', '/freeBusy', { timeMin: de.toISOString(), timeMax: ate.toISOString(), timeZone: 'Africa/Luanda', items: [{ id }] });
  if (r.status !== 200) throw new Error(`Google Calendar (freeBusy) respondeu ${r.status}`);
  const cal = r.data && r.data.calendars && r.data.calendars[id];
  if (!cal || (cal.errors && cal.errors.length)) throw new Error('Google Calendar: sem acesso ao calendario; partilha-o com a conta de servico');
  return (cal.busy || []).map((b) => ({ start: b.start, end: b.end }));
}

// id determinista: repetir o pedido nunca cria dois eventos (o Google responde 409)
function idEvento(consultaId, v) {
  return 'fch' + crypto.createHash('sha1').update(`consulta:${consultaId}:${v}`).digest('hex').slice(0, 24);
}

async function criarEvento(ev) {
  const id = calendarId();
  const r = await pedido('POST', `/calendars/${encodeURIComponent(id)}/events`, {
    id: ev.id,
    summary: ev.titulo,
    description: ev.descricao,
    start: { dateTime: ev.inicio.toISOString(), timeZone: 'Africa/Luanda' },
    end: { dateTime: ev.fim.toISOString(), timeZone: 'Africa/Luanda' },
  });
  if (r.status === 200 || r.status === 409) return { id: ev.id }; // 409 = ja existia com este id
  throw new Error(`Google Calendar (criar evento) respondeu ${r.status}`);
}
async function mudarEvento(eventId, inicio, fim) {
  const r = await pedido('PATCH', `/calendars/${encodeURIComponent(calendarId())}/events/${encodeURIComponent(eventId)}`, {
    start: { dateTime: inicio.toISOString(), timeZone: 'Africa/Luanda' },
    end: { dateTime: fim.toISOString(), timeZone: 'Africa/Luanda' },
  });
  if (r.status !== 200) throw new Error(`Google Calendar (remarcar) respondeu ${r.status}`);
}
async function apagarEvento(eventId) {
  const r = await pedido('DELETE', `/calendars/${encodeURIComponent(calendarId())}/events/${encodeURIComponent(eventId)}`);
  if (![200, 204, 404, 410].includes(r.status)) throw new Error(`Google Calendar (cancelar) respondeu ${r.status}`);
}

module.exports = { configurado, ocupados, criarEvento, mudarEvento, apagarEvento, idEvento };
