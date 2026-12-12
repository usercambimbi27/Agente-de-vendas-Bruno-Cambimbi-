process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Teste de ponta a ponta da Etapa D (Gerir): Postgres real, Groq, WAHA e Web Push simulados.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/gerir.test.js
//
// Cria uma base temporaria (pz_ger_xxxx) e apaga-a no fim. Usa o initDb e o pool do server.js e monta o
// modulo modules/gerir.js com dependencias reais (base de dados) e simuladas (Groq, WAHA, push).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

test('Etapa D: desligada por defeito, relatorios, tarefas, push, uso, copias', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async (t) => {
  // ---- simulacoes
  const waha = [];
  const wahaSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    waha.push({ path: req.url, chatId: body.chatId, text: body.text });
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  });
  let groqChamadas = 0;
  const groqSrv = await listen(async (req, res) => {
    await readBody(req);
    groqChamadas++;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('x-ratelimit-limit-requests', '1000');
    res.setHeader('x-ratelimit-remaining-requests', String(1000 - groqChamadas));
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: JSON.stringify({ relatorio: 'Resumo: tudo calmo.\nNúmeros: zero.', resumo_falado: 'Um. Dois. Três. Quatro. Cinco. Seis. Sete.' }) } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }));
  });
  const pushes = [];
  let pushFalha = null;
  const webpush = {
    setVapidDetails() {},
    generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
    async sendNotification(sub, payload) {
      if (pushFalha) { const e = new Error('gone'); e.statusCode = pushFalha; throw e; }
      pushes.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    },
  };

  // ---- base temporaria
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'pz_ger_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;
  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';
  delete process.env.NOTIFY_NUMBER;
  delete process.env.TEST_NUMBER;
  const srv = require('../server.js');
  await srv.initDb();
  const pool = srv.pool;
  const db = (text, params) => pool.query(text, params);

  // dependencias equivalentes as do server.js
  const getSettings = async () => {
    const { rows } = await db('SELECT key, value FROM settings');
    const s = {};
    for (const r of rows) s[r.key] = r.value;
    return s;
  };
  const setSetting = (k, v) => db('INSERT INTO settings(key, value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]);
  const audit = (actor, action, args, result) => db('INSERT INTO audit_log(actor, action, args, result) VALUES($1,$2,$3::jsonb,$4::jsonb)', [actor, action, JSON.stringify(args ?? null), JSON.stringify(result ?? null)]);
  const sendWhatsApp = async (phone, text) => {
    const r = await fetch(`http://127.0.0.1:${wahaSrv.address().port}/api/sendText`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: phone + '@c.us', text }),
    });
    return r.json();
  };
  let gerir;
  // groq() igual ao do server.js, ja com a linha de integracao da Etapa D
  const groq = async (messages, opts = {}) => {
    const body = { model: opts.model || 'openai/gpt-oss-120b', messages };
    const res = await fetch(`http://127.0.0.1:${groqSrv.address().port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json();
    gerir.registarChat(body.model, data.usage, res.headers);
    return data.choices[0].message;
  };
  const buildReport = async (periodo) => ({ periodo, mensagens_enviadas: { prospeccao: 0 }, leads_quentes: [] });
  const normalizePhone = (p) => String(p || '').replace(/\D/g, '');
  const C = { tz: 'Africa/Luanda', notifyNumber: '', testNumber: '' };
  const env = { GER_VAPID_PUBLIC: 'pub', GER_VAPID_PRIVATE: 'priv', GER_VAPID_SUBJECT: 'mailto:teste@exemplo.ao' };
  const { criarGerir } = require('../modules/gerir.js');
  const novo = () => criarGerir({ db, pool, getSettings, setSetting, audit, groq, buildReport, sendWhatsApp, normalizePhone, C, webpush, env });
  gerir = novo();
  await gerir.migrate();
  await gerir.migrate(); // idempotente

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', (req, res, next) => (req.get('x-app-token') === 'tok' ? next() : res.sendStatus(401)));
  app.use('/api/ger', gerir.router(express));
  const api = http.createServer(app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const call = async (method, path, body, token = 'tok') => {
    const r = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', 'x-app-token': token }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const txt = await r.text();
    let json = null;
    try { json = JSON.parse(txt); } catch { json = txt; }
    return { status: r.status, body: json };
  };

  t.after(async () => {
    api.close();
    wahaSrv.close();
    groqSrv.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  await t.test('desligada por defeito: nada acontece', async () => {
    assert.equal((await call('GET', '/api/ger/config', undefined, 'errado')).status, 401);
    const cfg = await call('GET', '/api/ger/config');
    assert.equal(cfg.body.config.ger_ativo, false);
    assert.equal((await call('GET', '/api/ger/inicio')).status, 409);
    assert.deepEqual(await gerir.notificar('teste', 'a', 'b', '/'), { ok: false, motivo: 'a Etapa D está desligada' });
    assert.equal(await gerir.aoAlerta({ id: 1, phone: '244900000000' }, 'quente', 'x'), false);
    await gerir.cadaMinuto();
    assert.equal((await db('SELECT count(*)::int AS n FROM ger_relatorios')).rows[0].n, 0);
    await groq([{ role: 'user', content: 'oi' }]);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await db('SELECT count(*)::int AS n FROM ger_uso')).rows[0].n, 0, 'nao conta uso desligada');
    const mau = await call('POST', '/api/ger/config', { queue_paused: true });
    assert.equal(mau.status, 400, 'nao mexe em settings de outras etapas');
  });

  await t.test('ligar e subscrever push', async () => {
    const r = await call('POST', '/api/ger/config', { ger_ativo: true, ger_relatorio_hora: '00:00', ger_backup_hora: '00:00' });
    assert.equal(r.status, 200);
    assert.equal(r.body.config.ger_ativo, true);
    assert.equal((await call('GET', '/api/ger/push/chave')).body.chave, 'pub');
    assert.equal((await call('POST', '/api/ger/push/subscrever', { endpoint: 'http://inseguro', keys: { p256dh: 'abcdefgh', auth: 'abcdefgh' } })).status, 400);
    const s = await call('POST', '/api/ger/push/subscrever', { endpoint: 'https://push.exemplo/abc123456', keys: { p256dh: 'BPa1b2c3d4', auth: 'k1k2k3k4' }, dispositivo: 'Android' });
    assert.equal(s.status, 200);
    const n = await call('POST', '/api/ger/push/teste');
    assert.equal(n.body.push, 1);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].payload.titulo, 'Teste do ProspectaZap');
  });

  await t.test('relatorio diario gerado uma unica vez, mesmo com reinicio', async () => {
    const antes = groqChamadas;
    await gerir.cadaMinuto();
    await gerir.cadaMinuto();
    gerir = novo(); // simula reinicio do servidor (memoria limpa)
    await gerir.cadaMinuto();
    const { rows } = await db("SELECT id, estado, texto, resumo_falado FROM ger_relatorios WHERE tipo='diario'");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].estado, 'pronto');
    assert.match(rows[0].texto, /^Resumo:/);
    assert.equal(rows[0].resumo_falado, 'Um. Dois. Três. Quatro. Cinco. Seis.', 'no maximo 6 frases');
    const semanais = (await db("SELECT count(*)::int AS n FROM ger_relatorios WHERE tipo='semanal'")).rows[0].n;
    assert.equal(groqChamadas - antes, 1 + semanais, 'uma chamada a IA por relatorio');
    const avisos = (await db("SELECT count(*)::int AS n FROM ger_notificacoes WHERE tipo='relatorio_pronto'")).rows[0].n;
    assert.equal(avisos, 1 + semanais);
    const ini = await call('GET', '/api/ger/inicio');
    assert.ok(ini.body.relatorio);
    await call('POST', `/api/ger/relatorios/${rows[0].id}/lido`);
    const hist = await call('GET', '/api/ger/relatorios');
    assert.ok(hist.body.some((x) => x.id === rows[0].id && x.lido));
    const m1 = await call('POST', '/api/ger/resumo-matinal');
    const m2 = await call('POST', '/api/ger/resumo-matinal');
    assert.equal(m1.body.texto, m2.body.texto);
    assert.equal((await db("SELECT count(*)::int AS n FROM ger_relatorios WHERE tipo='matinal'")).rows[0].n, 1);
  });

  await t.test('CRM: ferramentas do agente e tarefa vencida notifica uma vez', async () => {
    const { rows: [lead] } = await db("INSERT INTO leads(phone, name, business, status) VALUES('244911111111','Mukwa','Escola','sent') RETURNING id");
    const passado = await gerir.executarFerramenta('ger_criar_tarefa', { texto: 'ligar', vence_em: '2020-01-01T10:00', lead_nome: 'Mukwa' }, {});
    assert.match(passado.error, /já passou/);
    assert.equal(await gerir.executarFerramenta('outra_coisa', {}, {}), undefined);
    const nota = await gerir.executarFerramenta('ger_adicionar_nota', { lead_nome: 'Mukwa', texto: 'Quer demo na segunda' }, {});
    assert.equal(nota.ok, true);
    assert.equal((await gerir.executarFerramenta('ger_etiquetar', { lead_id: lead.id, etiqueta: 'Escola' }, {})).etiqueta, 'escola');
    assert.equal((await gerir.executarFerramenta('ger_definir_valor', { lead_id: lead.id, valor_aoa: 250000 }, {})).ok, true);
    const crm = await call('GET', `/api/ger/leads/${lead.id}/crm`);
    assert.equal(crm.body.lead.valor_aoa, 250000);
    assert.deepEqual(crm.body.etiquetas, ['escola']);
    assert.equal(crm.body.notas.length, 1);

    const futuro = new Date(Date.now() + 3600000);
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Luanda', dateStyle: 'short', timeStyle: 'short' }).format(futuro).replace(' ', 'T');
    const tar = await gerir.executarFerramenta('ger_criar_tarefa', { texto: 'Ligar ao Mukwa', vence_em: local, lead_id: lead.id }, {});
    assert.equal(tar.ok, true);
    await db("UPDATE ger_tarefas SET vence_em = now() - interval '1 minute' WHERE id=$1", [tar.tarefa_id]);
    const antes = pushes.length;
    await gerir.cadaMinuto();
    await gerir.cadaMinuto();
    gerir = novo();
    await gerir.cadaMinuto();
    const doLembrete = pushes.slice(antes).filter((p) => p.payload.tipo === 'tarefa_vencida');
    assert.equal(doLembrete.length, 1);
    assert.match(doLembrete[0].payload.corpo, /Mukwa/);
  });

  await t.test('push falhado: subscricao morta apagada e alternativa por WhatsApp ao dono', async () => {
    C.notifyNumber = '244922222222';
    pushFalha = 410;
    const r = await gerir.notificar('lead_quente', 'Lead quente', 'Mukwa (Escola)', '/');
    pushFalha = null;
    assert.equal(r.push, 0);
    assert.equal(r.whatsapp, true);
    assert.equal((await db('SELECT count(*)::int AS n FROM ger_push_subs')).rows[0].n, 0);
    assert.equal(waha.at(-1).chatId, '244922222222@c.us');
    const handled = await gerir.aoAlerta({ id: 1, phone: '244933333333', name: 'Ana' }, 'humano', 'pediu proposta');
    assert.equal(handled, true);
    assert.match(waha.at(-1).text, /Pede atendimento humano/);
    const d1 = await gerir.notificar('x', 'Uma vez', '', '/', { chave: 'unica' });
    const d2 = await gerir.notificar('x', 'Uma vez', '', '/', { chave: 'unica' });
    assert.equal(d1.ok, true);
    assert.equal(d2.duplicada, true);
    C.notifyNumber = '';
  });

  await t.test('contador de uso bate com as chamadas simuladas', async () => {
    await db('DELETE FROM ger_uso');
    const antes = groqChamadas;
    for (let i = 0; i < 7; i++) await groq([{ role: 'user', content: 'oi' }], { model: 'openai/gpt-oss-20b' });
    await new Promise((r) => setTimeout(r, 300));
    const { rows } = await db("SELECT * FROM ger_uso WHERE modelo='openai/gpt-oss-20b'");
    assert.equal(rows[0].chamadas, groqChamadas - antes);
    assert.equal(rows[0].chamadas, 7);
    assert.equal(Number(rows[0].tokens_in), 700);
    assert.equal(Number(rows[0].tokens_out), 140);
    await call('POST', '/api/ger/uso', { tipo: 'stt', modelo: 'whisper-large-v3-turbo', segundos: 3, estado: 200 });
    await call('POST', '/api/ger/uso', { tipo: 'tts', modelo: 'canopylabs/orpheus-v1-english', caracteres: 120, estado: 200, cabecalhos: { 'x-ratelimit-remaining-requests': '99', 'x-ratelimit-limit-requests': '100' } });
    const uso = await call('GET', '/api/ger/uso');
    const stt = uso.body.hoje.find((x) => x.tipo === 'stt');
    assert.equal(Number(stt.segundos_cobrados), 10, 'minimo de 10 s por transcricao');
    assert.equal(Number(uso.body.hoje.find((x) => x.tipo === 'tts').caracteres), 120);
    assert.ok(typeof uso.body.avaliacao.minutosVoz === 'number');
  });

  await t.test('copia e restauro: pede confirmacao e nunca apaga', async () => {
    await db("INSERT INTO leads(phone, name, status) VALUES('244944444444','Na fila','pending')");
    const c = await call('POST', '/api/ger/backups/agora');
    assert.equal(c.status, 200);
    const lista = await call('GET', '/api/ger/backups');
    const id = lista.body[0].id;
    assert.ok(lista.body[0].resumo.leads >= 2);
    await db("DELETE FROM leads WHERE phone='244944444444'");
    await db("INSERT INTO leads(phone, name, status) VALUES('244955555555','Novo depois da copia','sent')");

    const semConf = await call('POST', `/api/ger/backups/${id}/restaurar`, { confirmar: true });
    assert.equal(semConf.status, 400);
    assert.equal((await db("SELECT count(*)::int AS n FROM leads WHERE phone='244944444444'")).rows[0].n, 0, 'nada restaurado sem confirmacao');

    const prev = await call('POST', `/api/ger/backups/${id}/previsao`);
    assert.equal(prev.body.novos.leads, 1);
    assert.equal((await call('POST', `/api/ger/backups/${id}/restaurar`, { codigo: prev.body.codigo })).status, 400, 'falta confirmar:true');
    const prev2 = await call('POST', `/api/ger/backups/${id}/previsao`);
    const ok = await call('POST', `/api/ger/backups/${id}/restaurar`, { codigo: prev2.body.codigo, confirmar: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.inseridos.leads, 1);
    const { rows: [vol] } = await db("SELECT status FROM leads WHERE phone='244944444444'");
    assert.equal(vol.status, 'cancelled', 'lead da fila volta cancelado para nao ser enviado');
    assert.equal((await db("SELECT count(*)::int AS n FROM leads WHERE phone='244955555555'")).rows[0].n, 1, 'nao apaga o que e mais recente');
    assert.equal((await call('POST', `/api/ger/backups/${id}/restaurar`, { codigo: prev2.body.codigo, confirmar: true })).status, 400, 'codigo so serve uma vez');
    await db("INSERT INTO leads(phone, name) VALUES('244966666666','Depois do restauro')"); // a sequencia continua valida

    const csv = await call('GET', '/api/ger/exportar/leads');
    assert.match(csv.body, /^\ufeff?id;nome;telefone/); // o fetch tira o BOM ao ler o texto
    assert.equal((await call('GET', '/api/ger/exportar/tudo')).status, 400);
    const imp = await call('POST', '/api/ger/backups/importar', { dados: { sistema: 'outro' } });
    assert.equal(imp.status, 400);
  });
});
