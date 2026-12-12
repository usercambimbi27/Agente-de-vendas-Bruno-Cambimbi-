process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Teste DEPOIS da fusao: confirma que os hooks do INTEGRACAO.md estao ligados ao server.js real.
// Verifica que a fila ordenada por score e as variantes A/B nao saem da janela nem do limite diario.
// Fica saltado enquanto o server.js nao tiver a integracao.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/esc.merge.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const merged = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').includes("require('./modules/esc')");

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

test('server.js fundido: ordem por score dentro da janela e do limite, variante no gerador', {
  skip: (!ADMIN_URL && 'defina TEST_DATABASE_URL') || (!merged && 'server.js ainda sem a integracao da Etapa E'),
}, async (t) => {
  const waha = [];
  const wahaSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    waha.push({ chatId: body.chatId, text: body.text || body.caption });
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  });
  const groqCorpos = [];
  const groqSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    groqCorpos.push(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Texto escrito pela IA' } }] }));
  });

  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'esc_merge_' + Math.random().toString(36).slice(2, 10);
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
  await srv.initDb(); // tem de chamar esc.migrate(db)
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

  await call('POST', '/api/leads', { leads: [
    { phone: '244923000001', name: 'Oficina Central', business: 'Oficina' },
    { phone: '244923000002', name: 'Sabor do Huambo', business: 'Restauração' },
    { phone: '244923000003', name: 'Clínica Sorriso', business: 'Clínica' },
  ] });
  await setting('window_start', '00:00');
  await setting('window_end', '23:59');
  await setting('daily_limit', 1);
  await setting('interval_min', 1);

  assert.equal((await call('PUT', '/api/esc/perfil', { ramos: ['Restauração', 'Clínica'], cidades: ['Huambo'], sinais: [] })).status, 200);
  assert.equal((await call('PUT', '/api/esc/config', { esc_ativo: true, esc_ordenar_por_score: true })).status, 200);
  assert.equal((await call('POST', '/api/esc/ab', { nome: 'Teste fundido', variantes: [{ id: 'a', instrucao: 'pergunta direta' }, { id: 'b', instrucao: 'elogio ao ramo' }] })).status, 200);

  await srv.tick();
  assert.equal(waha.length, 1);
  assert.equal(waha[0].chatId, '244923000002@c.us'); // o de melhor score saiu primeiro, nao o id 1
  const ultimo = groqCorpos[groqCorpos.length - 1];
  assert.match(JSON.stringify(ultimo.messages), /VARIANTE DE TESTE/); // hook do generateOutreach ligado
  const ab = (await call('GET', '/api/esc/ab/ativa')).json;
  assert.equal(ab.variantes.reduce((n, v) => n + v.enviados, 0), 1); // hook registarTexto ligado

  await srv.tick();
  assert.equal(waha.length, 1); // limite diario (1) respeitado

  // fora da janela nao envia, mesmo com o limite livre
  await setting('daily_limit', 50);
  await srv.pool.query("UPDATE messages SET created_at = now() - interval '2 days'");
  const m = new Date().getHours() * 60 + new Date().getMinutes();
  await setting('window_start', m < 720 ? '20:00' : '02:00');
  await setting('window_end', m < 720 ? '21:00' : '03:00');
  await srv.tick();
  assert.equal(waha.length, 1);

  // opted_out nunca recebe, mesmo sendo o segundo melhor score (Clinica: ramo prioritario)
  await srv.pool.query("UPDATE leads SET status='opted_out' WHERE phone='244923000003'");

  // com a janela aberta continua, e salta o opted_out: o proximo e a Oficina
  await setting('window_start', '00:00');
  await setting('window_end', '23:59');
  await srv.tick();
  assert.equal(waha.length, 2);
  assert.equal(waha[1].chatId, '244923000001@c.us');
  assert.ok(!waha.some((w) => w.chatId === '244923000003@c.us'));

  // etapa desligada: volta a ordem original
  await call('PUT', '/api/esc/config', { esc_ativo: false });
  assert.equal((await call('GET', '/api/esc/estado')).json.config.esc_ativo, false);
});
