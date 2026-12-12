process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Teste DEPOIS da fusao (Parte 2): o pos-venda envia pelo sendManual REAL do server.js, so com aprovacao,
// e respeita pausa, janela, limite diario e leads bloqueados. Saltado enquanto o server.js nao tiver a integracao.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/esc2.merge.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const merged = src.includes("require('./modules/esc')") && /esc\.init\(\{[^}]*blockedReason/s.test(src);

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

test('server.js fundido: pos-venda com aprovacao, pelo sendManual real e com as guardas', {
  skip: (!ADMIN_URL && 'defina TEST_DATABASE_URL') || (!merged && 'server.js ainda sem a integracao da Parte 2 (esc.init com blockedReason)'),
}, async (t) => {
  const waha = [];
  const wahaSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    waha.push({ chatId: body.chatId, text: body.text });
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  });
  const groqSrv = await listen(async (req, res) => {
    await readBody(req);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Olá, obrigado por confiar em nós. Qualquer dúvida estamos aqui.' } }] }));
  });

  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'esc2_merge_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;
  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';
  process.env.WEBHOOK_KEY = 'k';
  process.env.GROQ_API_KEY = 'x';
  process.env.WAHA_URL = `http://127.0.0.1:${wahaSrv.address().port}`;
  process.env.GROQ_URL = `http://127.0.0.1:${groqSrv.address().port}/v1/chat/completions`;
  delete process.env.NOTIFY_NUMBER;
  delete process.env.TEST_NUMBER;
  const srv = require('../server.js');
  const esc = require('../modules/esc');
  await srv.initDb();
  const api = http.createServer(srv.app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'x-app-token': 'tok' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const setting = (k, v) => srv.pool.query('INSERT INTO settings(key, value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]);

  t.after(async () => {
    api.close(); wahaSrv.close(); groqSrv.close();
    await srv.pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await admin.end();
  });

  await setting('window_start', '00:00');
  await setting('window_end', '23:59');
  await setting('daily_limit', 50);
  await call('POST', '/api/leads', { leads: [
    { phone: '244924000001', name: 'Cliente Um', business: 'Restauração' },
    { phone: '244924000002', name: 'Cliente Dois', business: 'Clínica' },
  ] });
  await srv.pool.query("UPDATE leads SET status='replied'");
  const ids = (await srv.pool.query('SELECT id FROM leads ORDER BY id')).rows.map((r) => r.id);
  assert.equal((await call('PUT', '/api/esc/config', { esc_ativo: true, esc_posvenda_ativo: true })).status, 200);

  for (const id of ids) assert.equal((await call('POST', '/api/esc/posvenda/ganho', { lead_id: id })).status, 200);
  await esc.tick(); // prepara os rascunhos (nunca envia)
  assert.equal(waha.length, 0);
  const lista = (await call('GET', '/api/esc/posvenda')).json;
  const rascunho = (v) => v.passos.find((p) => p.estado === 'rascunho');
  assert.ok(rascunho(lista[0]) && rascunho(lista[1]));

  // pausa global trava
  await setting('queue_paused', true);
  assert.equal((await call('POST', `/api/esc/posvenda/passos/${rascunho(lista[1]).id}/aprovar`, {})).status, 400);
  await setting('queue_paused', false);
  assert.equal(waha.length, 0);

  // aprovado: sai pelo sendManual real e conta para o limite diario
  const r = await call('POST', `/api/esc/posvenda/passos/${rascunho(lista[1]).id}/aprovar`, {});
  assert.equal(r.status, 200);
  assert.equal(waha.length, 1);
  assert.equal((await srv.pool.query("SELECT counts_in_limit FROM messages WHERE direction='out' AND source='manual' ORDER BY id DESC LIMIT 1")).rows[0].counts_in_limit, true);

  // opted_out: o proprio sendManual e as guardas recusam
  await srv.pool.query("UPDATE leads SET status='opted_out' WHERE id=$1", [lista[0].lead_id]);
  assert.equal((await call('POST', `/api/esc/posvenda/passos/${rascunho(lista[0]).id}/aprovar`, {})).status, 400);
  assert.equal(waha.length, 1);

  // limite diario
  await setting('daily_limit', 1);
  const outro = (await call('GET', '/api/esc/posvenda')).json.find((v) => v.lead_id === lista[1].lead_id);
  await srv.pool.query("UPDATE esc_posvenda_passos SET devido_em = now() - interval '1 hour' WHERE posvenda_id=$1 AND tipo='feedback'", [outro.id]);
  await esc.tick();
  const fb = (await call('GET', '/api/esc/posvenda')).json.find((v) => v.lead_id === lista[1].lead_id).passos.find((p) => p.tipo === 'feedback');
  assert.equal(fb.estado, 'rascunho');
  assert.equal((await call('POST', `/api/esc/posvenda/passos/${fb.id}/aprovar`, {})).status, 400); // 1 de 1 ja usado hoje
  assert.equal(waha.length, 1);
});
