process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Teste de ponta a ponta do backend (Fase 1): Postgres real, Groq e WAHA simuladas.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres npm test
//
// O teste cria uma base de dados temporaria (pz_test_xxxx) e apaga-a no fim; nunca toca na base indicada.
// A transcricao de voz vive na app (server function da Fase 3) e e testada la.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('backend ProspectaZap: controlo do envio, guardas e auditoria', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async (t) => {
  // ---- simulacoes
  const waha = [];
  const wahaSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    waha.push({ path: req.url, chatId: body.chatId, text: body.text || body.caption });
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  });
  let groqCalls = 0;
  const modelos = [];
  let groqHook = null; // devolve { status, headers, body } para simular erros da Groq
  let groqUsage = 0; // tokens que a Groq simulada diz ter gasto
  let lastBodyChars = 0;
  let groqJson = null; // o que a Groq simulada devolve nas respostas em JSON
  const groqSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    groqCalls++;
    modelos.push(body.model);
    lastBodyChars = JSON.stringify(body).length;
    if (groqHook) {
      const h = groqHook(body);
      if (h) {
        res.statusCode = h.status;
        for (const [k, v] of Object.entries(h.headers || {})) res.setHeader(k, v);
        return res.end(h.body || '{}');
      }
    }
    const reply = (message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }], ...(groqUsage ? { usage: { total_tokens: groqUsage } } : {}) })); };
    if (body.response_format) return reply({ role: 'assistant', content: JSON.stringify(groqJson) });
    if (body.tools) {
      const last = body.messages[body.messages.length - 1];
      if (last.role === 'tool') return reply({ role: 'assistant', content: last.content }); // devolve o resultado da ferramenta
      // uma linha "TOOL nome {json}" por ferramenta; varias linhas = varias ferramentas na mesma volta
      const calls = [...(last.content || '').matchAll(/TOOL (\w+) (\{.*\})/g)].map((m, i) => ({
        id: 'c' + i, type: 'function', function: { name: m[1], arguments: m[2] },
      }));
      if (calls.length) return reply({ role: 'assistant', content: null, tool_calls: calls });
      return reply({ role: 'assistant', content: 'ok' });
    }
    return reply({ role: 'assistant', content: 'Texto escrito pela IA' });
  });

  // ---- base de dados temporaria
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'pz_test_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;

  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';
  process.env.WEBHOOK_KEY = 'k';
  process.env.GROQ_TPM = '10000000'; // nos testes, o limitador de tokens so entra nos testes proprios
  process.env.GROQ_API_KEY = 'x';
  process.env.WAHA_URL = `http://127.0.0.1:${wahaSrv.address().port}`;
  process.env.GROQ_URL = `http://127.0.0.1:${groqSrv.address().port}/v1/chat/completions`;
  delete process.env.GROQ_MODEL;
  delete process.env.NOTIFY_NUMBER;
  delete process.env.TEST_NUMBER;
  const srv = require('../server.js');
  await srv.initDb();
  const api = http.createServer(srv.app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;

  t.after(async () => {
    api.close();
    wahaSrv.close();
    groqSrv.close();
    srv.pool.on('error', () => {}); // o DROP ... FORCE pode cortar uma ligacao que ainda esta a fechar
    await srv.pool.end();
    await sleep(200);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  // ---- ajudas
  const call = async (method, path, body, token = 'tok') => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-app-token': token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* texto simples */ }
    return { status: r.status, json };
  };
  // Cada chamada e uma "mensagem do dono"; a Groq simulada executa a ferramenta pedida e devolve o resultado em JSON
  const ag = async (message) => {
    const r = await call('POST', '/api/agent', { message });
    assert.equal(r.status, 200, 'POST /api/agent ' + JSON.stringify(r.json));
    return JSON.parse(r.json.reply);
  };
  const tool = (name, args, prefix = 'Pedido: ') => ag(`${prefix}TOOL ${name} ${JSON.stringify(args)}`);
  // pedir e confirmar na MESMA mensagem do dono (o modelo a tentar confirmar sozinho)
  const sameTurn = (name, args) => ag(`Pedido:\nTOOL ${name} ${JSON.stringify(args)}\nTOOL ${name} ${JSON.stringify({ ...args, confirm: true })}`);
  const addLead = async (phone, name) => {
    await call('POST', '/api/leads', [{ phone, name, business: 'loja' }]);
    const { rows } = await srv.pool.query('SELECT * FROM leads WHERE phone=$1', ['244' + phone]);
    return rows[0];
  };
  const lead = async (id) => (await srv.pool.query('SELECT * FROM leads WHERE id=$1', [id])).rows[0];
  const status = async () => (await call('GET', '/api/status')).json;
  // envelhece as mensagens enviadas (para passar o intervalo) sem as empurrar para "ontem" perto da meia-noite
  const backdate = () => srv.pool.query(
    "UPDATE messages SET created_at = GREATEST(created_at - interval '2 minutes', (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)) WHERE direction='out'",
    [srv.C.tz]);
  const sentTo = (phone) => waha.filter((w) => w.chatId === phone + '@c.us');
  const out = async (leadId) => (await srv.pool.query("SELECT * FROM messages WHERE lead_id=$1 AND direction='out' ORDER BY id", [leadId])).rows;

  await t.test('migracoes idempotentes e rotas novas exigem token', async () => {
    await srv.initDb();
    await srv.initDb();
    const { rows } = await srv.pool.query("SELECT to_regclass('audit_log') AS a");
    assert.ok(rows[0].a);
    assert.equal((await call('GET', '/api/audit', null, null)).status, 401);
    assert.equal((await call('POST', '/api/control/stop', null, 'errado')).status, 401);
  });

  await t.test('set_schedule: valida, persiste, e limite acima de 60 pede confirmacao', async () => {
    for (const bad of [
      { window_start: '25:00' }, { window_end: '9h' }, { daily_limit: 0 }, { daily_limit: 201 },
      { interval_min: 0 }, { window_start: '18:00', window_end: '08:00' }, {},
    ]) {
      const r = await tool('set_schedule', bad);
      assert.ok(r.error, 'devia recusar ' + JSON.stringify(bad));
    }
    let r = await tool('set_schedule', { window_start: '00:00', window_end: '23:59', daily_limit: 30, interval_min: 1 });
    assert.equal(r.ok, true);
    let st = await status();
    assert.equal(st.window, '00:00-23:59');
    assert.equal(st.daily_limit, 30);
    assert.equal(st.interval_min, 1);

    r = await tool('set_schedule', { daily_limit: 100 });
    assert.equal(r.needs_confirmation, true);
    assert.equal((await status()).daily_limit, 30, 'nao muda sem confirmacao');

    // confirm:true na mesma volta que mostrou o resumo: recusado
    r = await sameTurn('set_schedule', { daily_limit: 100 });
    assert.match(r.error, /mensagem seguinte/);
    assert.equal((await status()).daily_limit, 30);

    // mensagem seguinte que nao e uma confirmacao: recusado
    r = await tool('set_schedule', { daily_limit: 100 });
    assert.equal(r.needs_confirmation, true);
    r = await tool('set_schedule', { daily_limit: 100, confirm: true }, 'Mostra-me primeiro. ');
    assert.ok(r.error);
    assert.equal((await status()).daily_limit, 30);

    // mensagem seguinte do dono a confirmar: executa
    r = await tool('set_schedule', { daily_limit: 100, confirm: true }, 'Sim, confirmo. ');
    assert.equal(r.ok, true);
    assert.equal((await status()).daily_limit, 100);
    r = await tool('set_schedule', { daily_limit: 30 });
    assert.equal(r.ok, true);
  });

  const A = await addLead('923000001', 'Ana');
  const B = await addLead('923000002', 'Bruno B');
  const Cc = await addLead('923000003', 'Carla');

  await t.test('pausar: o agendador deixa de enviar; retomar: volta a enviar', async () => {
    let r = await tool('pause_queue', {});
    assert.equal(r.queue_paused, true);
    assert.equal((await status()).queue_paused, true);
    const antes = waha.length;
    await srv.tick();
    assert.equal(waha.length, antes, 'pausada: nao envia nada');
    assert.equal((await lead(A.id)).status, 'pending');

    r = await tool('resume_queue', {});
    assert.equal(r.queue_paused, false);
    await srv.tick();
    assert.equal((await lead(A.id)).status, 'sent', 'retomada: envia o mais antigo');
    assert.equal(sentTo('244923000001').length, 1);
    assert.equal((await out(A.id))[0].source, 'campaign');
  });

  await t.test('cancelar: pede confirmacao e so depois cancela; nenhum cancelado e enviado', async () => {
    await backdate();
    let r = await tool('cancel_lead', { lead_id: A.id });
    assert.ok(r.error, 'so cancela pendentes');

    r = await tool('cancel_pending', {});
    assert.equal(r.needs_confirmation, true);
    assert.match(r.summary, /2/);
    assert.equal((await lead(B.id)).status, 'pending', 'nada cancelado antes de confirmar');

    r = await sameTurn('cancel_pending', {}); // o modelo a confirmar sozinho
    assert.match(r.error, /mensagem seguinte/);
    assert.equal((await lead(B.id)).status, 'pending');

    r = await tool('cancel_pending', { confirm: true }, 'Sim, pode cancelar. ');
    assert.equal(r.cancelados, 2);
    assert.equal((await lead(B.id)).status, 'cancelled');
    assert.equal((await lead(Cc.id)).status, 'cancelled');

    const antes = waha.length;
    await srv.tick();
    assert.equal(waha.length, antes, 'cancelados nao sao enviados');

    r = await tool('restore_lead', { lead_id: Cc.id });
    assert.equal(r.status, 'pending');
    await srv.tick();
    assert.equal((await lead(Cc.id)).status, 'sent');
    assert.equal((await lead(B.id)).status, 'cancelled');
    assert.equal(sentTo('244923000002').length, 0);

    r = await tool('restore_lead', { lead_id: A.id });
    assert.ok(r.error, 'so restaura cancelados');
  });

  await t.test('enviar fora do horario: envia, regista source=manual e nao conta para o limite', async () => {
    const h = new Date().getHours();
    const win = h < 12 ? { window_start: '20:00', window_end: '20:30' } : { window_start: '03:00', window_end: '03:30' };
    let r = await tool('set_schedule', win);
    assert.equal(r.ok, true);
    assert.equal((await status()).in_window, false);

    const D = await addLead('923000004', 'Diogo');
    await backdate();
    const antes = waha.length;
    await srv.tick();
    assert.equal(waha.length, antes, 'fora da janela o agendador nao envia');
    assert.equal((await lead(D.id)).status, 'pending');

    const enviadosHoje = (await status()).sent_today;
    r = await tool('send_message', { lead_id: D.id, text: 'Ola Diogo, tem 5 minutos?' });
    assert.equal(r.ok, true);
    assert.equal(sentTo('244923000004').length, 1);
    assert.equal(sentTo('244923000004')[0].text, 'Ola Diogo, tem 5 minutos?');
    const m = (await out(D.id))[0];
    assert.equal(m.source, 'manual');
    assert.equal(m.counts_in_limit, false);
    assert.equal((await lead(D.id)).status, 'sent');
    assert.equal((await status()).sent_today, enviadosHoje, 'nao conta para o limite diario');

    // a pedido, conta
    const E = await addLead('923000005', 'Eva');
    r = await tool('send_message', { lead_id: E.id, text: 'Ola Eva', count_in_limit: true });
    assert.equal(r.ok, true);
    assert.equal((await status()).sent_today, enviadosHoje + 1);

    // numero novo valido: envia e cria o lead
    r = await tool('send_message', { phone: '923000099', text: 'Ola, e o Bruno da KwanzaTECH.' });
    assert.equal(r.ok, true);
    assert.equal(sentTo('244923000099').length, 1);
  });

  await t.test('guardas: opted_out, cancelled, numero invalido, texto, massa e rascunho da IA', async () => {
    const O = await addLead('923000006', 'Olga');
    await srv.pool.query("UPDATE leads SET status='opted_out' WHERE id=$1", [O.id]);
    const antes = waha.length;

    let r = await tool('send_message', { lead_id: O.id, text: 'Ola Olga' });
    assert.match(r.error, /opted_out/);
    r = await tool('send_message', { lead_id: B.id, text: 'Ola Bruno B' }); // cancelado
    assert.match(r.error, /cancelado/);
    r = await tool('send_now', { lead_id: B.id });
    assert.match(r.error, /cancelado/);
    r = await tool('send_now', { lead_id: O.id });
    assert.match(r.error, /opted_out/);
    r = await tool('send_message', { phone: '12345', text: 'x' });
    assert.match(r.error, /invalido/);
    r = await tool('send_message', { lead_id: 999999, text: 'x' });
    assert.match(r.error, /nao encontrado/);
    r = await tool('send_message', { lead_id: A.id, text: 'a'.repeat(1001) });
    assert.match(r.error, /longo/);
    assert.equal((await call('POST', `/api/leads/${B.id}/send`)).json.ok, false, 'rota antiga tambem respeita a guarda');
    assert.equal((await call('POST', `/api/leads/${O.id}/send`)).json.ok, false);
    assert.equal(waha.length, antes, 'nada foi enviado a bloqueados');

    // massa: mais de 1 lead exige confirmacao
    const F = await addLead('923000007', 'Filipe');
    const G = await addLead('923000008', 'Graca');
    r = await tool('send_message', { lead_ids: [F.id, G.id], text: 'Bom dia, tem 5 minutos?' });
    assert.equal(r.needs_confirmation, true);
    assert.equal(waha.length, antes, 'nada enviado antes de confirmar');
    r = await sameTurn('send_message', { lead_ids: [F.id, G.id], text: 'Bom dia, tem 5 minutos?' });
    assert.match(r.error, /mensagem seguinte/, 'mesma volta: recusado');
    assert.equal(waha.length, antes);
    r = await tool('send_message', { lead_ids: [F.id, G.id, B.id], text: 'Bom dia, tem 5 minutos?' }, 'Envia. ');
    assert.equal(r.needs_confirmation, true);
    assert.equal(r.recusados.length, 1, 'o cancelado e recusado dentro da massa');
    r = await tool('send_message', { lead_ids: [F.id, G.id, B.id], text: 'Bom dia, tem 5 minutos?', confirm: true }, 'Sim, confirmo. ');
    assert.equal(r.enviados, 2);
    assert.equal(sentTo('244923000002').length, 0);
    assert.equal(sentTo('244923000007').length, 1);
    assert.equal(sentTo('244923000008').length, 1);

    // sem texto: a IA escreve e o dono ve o rascunho antes de enviar
    const H = await addLead('923000009', 'Hugo');
    const w0 = waha.length;
    r = await tool('send_message', { lead_id: H.id, instruction: 'convida para uma conversa' });
    assert.equal(r.needs_confirmation, true);
    assert.match(r.summary, /Texto escrito pela IA/);
    assert.equal(waha.length, w0);
    r = await tool('send_message', { lead_id: H.id, instruction: 'convida para uma conversa', confirm: true }, 'Sim, envia. ');
    assert.equal(r.ok, true);
    assert.equal(sentTo('244923000009')[0].text, 'Texto escrito pela IA');
    assert.equal((await out(H.id))[0].source, 'manual');
  });

  await t.test('Parar tudo: suspende envios e respostas automaticas em menos de 2 segundos', async () => {
    await tool('set_auto_reply', { enabled: true });
    await tool('set_schedule', { window_start: '00:00', window_end: '23:59' });
    const t0 = Date.now();
    const r = await call('POST', '/api/control/stop');
    const ms = Date.now() - t0;
    assert.ok(ms < 2000, `demorou ${ms} ms`);
    assert.equal(r.json.queue_paused, true);
    assert.equal(r.json.auto_reply, false);
    const st = await status();
    assert.equal(st.queue_paused, true);
    assert.equal(st.auto_reply, false);

    const P = await addLead('923000010', 'Paulo');
    await backdate();
    const antes = waha.length;
    await srv.tick();
    assert.equal(waha.length, antes);
    assert.equal((await lead(P.id)).status, 'pending');

    const r2 = await call('POST', '/api/control/resume');
    assert.equal(r2.json.queue_paused, false);
    assert.equal(r2.json.auto_reply, true);
    await srv.tick();
    assert.equal((await lead(P.id)).status, 'sent');

    // o mesmo pelo agente
    let a = await tool('stop_everything', {});
    assert.equal(a.queue_paused, true);
    assert.equal((await status()).auto_reply, false);
    a = await tool('resume_everything', {});
    assert.equal(a.auto_reply, true);
  });

  await t.test('auditoria: tudo o que o agente alterou aparece em GET /api/audit', async () => {
    const r = await call('GET', '/api/audit?limit=200');
    assert.equal(r.status, 200);
    const acoes = new Set(r.json.map((x) => x.action));
    for (const a of ['set_schedule', 'pause_queue', 'resume_queue', 'cancel_pending', 'restore_lead', 'send_message', 'stop_everything', 'resume_everything', 'send_now']) {
      assert.ok(acoes.has(a), 'falta na auditoria: ' + a);
    }
    assert.ok(r.json.some((x) => x.actor === 'app' && x.action === 'stop_everything'));
    assert.ok(r.json.every((x) => x.at && x.actor && x.args && x.result));
    assert.ok(!r.json.some((x) => x.result && x.result.needs_confirmation), 'pedidos de confirmacao nao sao accoes');

    const so = await call('GET', '/api/audit?action=send_message');
    assert.ok(so.json.length > 0 && so.json.every((x) => x.action === 'send_message'));
    assert.equal((await call('GET', '/api/audit?since=nao-e-data')).status, 400);
    assert.equal((await call('GET', '/api/audit?action=DROP%20TABLE')).status, 400);

    const g = await tool('get_audit', { periodo: 'hoje' }, 'O que fizeste hoje? ');
    assert.ok(g.total > 0);
    const g2 = await tool('get_audit', { periodo: 'hoje', action: 'send_message' });
    assert.ok(g2.total > 0 && g2.registos.every((x) => x.acao === 'send_message'));
  });

  await t.test('indicacoes: o agente guarda e contacta a pessoa indicada, com guardas', async () => {
    await tool('set_schedule', { window_start: '00:00', window_end: '23:59' });
    const inbound = (id, body) => srv.pool.query("INSERT INTO messages(lead_id, direction, source, body) VALUES($1,'in','whatsapp',$2)", [id, body]);
    const resposta = (referrals) => ({ reply: '', interest: 'morno', wants_human: false, reason: 'x', stage: 'situacao', memory: 'dossier', referrals });
    const porTelefone = async (phone) => (await srv.pool.query('SELECT * FROM leads WHERE phone=$1', ['244' + phone])).rows[0];
    const nAlertas = async () => (await srv.pool.query("SELECT count(*)::int AS n FROM alerts WHERE kind='indicacao'")).rows[0].n;
    const R = await addLead('923600001', 'Rui');
    await srv.pool.query("UPDATE leads SET status='sent', business='Padaria Sol' WHERE id=$1", [R.id]);
    const velho = await addLead('923600010', 'Velho'); // pendente, mais antigo que qualquer indicacao

    // 1. indicacao valida: cria o lead ligado a quem indicou e contacta-o logo
    await inbound(R.id, 'O meu socio Paulo e quem decide. O numero dele e 923 555 111.');
    groqJson = resposta([{ name: 'Paulo', phone: '923 555 111', relation: 'socio' }]);
    const antesHoje = (await status()).sent_today;
    await srv.respond(R.id);
    const P = await porTelefone('923555111');
    assert.ok(P, 'lead criado');
    assert.equal(P.referred_by, R.id);
    assert.match(P.referral_note, /Rui/);
    assert.equal(P.status, 'sent');
    assert.equal(sentTo('244923555111').length, 1);
    assert.equal(sentTo('244923555111')[0].text, 'Texto escrito pela IA');
    assert.equal((await out(P.id))[0].source, 'referral');
    assert.equal((await status()).sent_today, antesHoje + 1, 'conta para o limite diario');
    assert.equal(await nAlertas(), 1);

    // 2. a mesma indicacao repetida nao duplica nem volta a contactar nem volta a avisar
    await inbound(R.id, 'Como disse, o numero do Paulo e 923 555 111.');
    await srv.respond(R.id);
    assert.equal((await srv.pool.query("SELECT count(*)::int AS n FROM leads WHERE phone='244923555111'")).rows[0].n, 1);
    assert.equal(sentTo('244923555111').length, 1);
    assert.equal(await nAlertas(), 1);

    // 3. numero inventado pela IA (que o contacto nao escreveu): ignorado
    await inbound(R.id, 'Fale tambem com a Marta, depois dou-lhe o numero.');
    groqJson = resposta([{ name: 'Marta', phone: '923 777 888', relation: 'gerente' }]);
    await srv.respond(R.id);
    assert.equal(await porTelefone('923777888'), undefined);

    // 4. indicado que ja pediu para sair: nao e contactado
    const Q = await addLead('923444000', 'Quim');
    await srv.pool.query("UPDATE leads SET status='opted_out' WHERE id=$1", [Q.id]);
    await inbound(R.id, 'Fale com o Quim, 923 444 000.');
    groqJson = resposta([{ name: 'Quim', phone: '923444000', relation: 'primo' }]);
    await srv.respond(R.id);
    assert.equal(sentTo('244923444000').length, 0);
    assert.equal((await lead(Q.id)).status, 'opted_out');

    // 5. o proprio numero do contacto: ignorado
    await inbound(R.id, 'O meu numero e 923 600 001.');
    groqJson = resposta([{ name: 'Rui', phone: '923600001', relation: 'eu' }]);
    await srv.respond(R.id);
    assert.equal((await srv.pool.query('SELECT count(*)::int AS n FROM leads WHERE referred_by=$1', [R.id])).rows[0].n, 1);

    // 6. no maximo 3 indicacoes por resposta
    await inbound(R.id, 'Contactos: 923 111 001, 923 111 002, 923 111 003, 923 111 004, 923 111 005.');
    groqJson = resposta([1, 2, 3, 4, 5].map((i) => ({ name: 'P' + i, phone: '92311100' + i, relation: 'colega' })));
    await srv.respond(R.id);
    assert.equal((await srv.pool.query("SELECT count(*)::int AS n FROM leads WHERE phone LIKE '244923111%'")).rows[0].n, 3);

    // 7. fila em pausa: cria, escreve a mensagem, mas nao contacta
    await tool('pause_queue', {});
    await inbound(R.id, 'Tambem o Jose: 923 333 444.');
    groqJson = resposta([{ name: 'Jose', phone: '923 333 444', relation: 'contabilista' }]);
    const w1 = waha.length;
    await srv.respond(R.id);
    const J = await porTelefone('923333444');
    assert.equal(J.status, 'pending');
    assert.ok(J.message, 'mensagem ja escrita');
    assert.equal(waha.length, w1, 'nada enviado com a fila em pausa');
    await tool('resume_queue', {});

    // 8. na fila, a indicacao passa a frente de um lead mais antigo
    assert.ok(velho.id < J.id, 'o lead normal e mais antigo que a indicacao');
    await backdate();
    await srv.tick();
    assert.equal((await lead(J.id)).status, 'sent', 'a indicacao foi primeiro');
    assert.equal((await lead(velho.id)).status, 'pending');
    await backdate();
    await srv.tick();
    assert.equal((await lead(velho.id)).status, 'sent');

    // 9. modo teste: nunca contacta ninguem, so mostra o que detetou
    srv.C.testNumber = '244923600099';
    const T = await addLead('923600099', 'Teste');
    await srv.pool.query("UPDATE leads SET status='sent' WHERE id=$1", [T.id]);
    await inbound(T.id, 'Fale com o Zeca, 923 888 999.');
    groqJson = resposta([{ name: 'Zeca', phone: '923 888 999', relation: 'socio' }]);
    await srv.respond(T.id);
    assert.equal(await porTelefone('923888999'), undefined);
    assert.ok(sentTo('244923600099').some((w) => /indicações detetadas/.test(w.text)));
    srv.C.testNumber = '';

    const aud = (await call('GET', '/api/audit?action=referral')).json;
    assert.ok(aud.length >= 3 && aud.every((x) => x.actor === 'agent'));
  });

  await t.test('ui_actions: so a lista branca, validada no servidor', async () => {
    const acoes = async (msg) => {
      const r = await call('POST', '/api/agent', { message: msg });
      assert.equal(r.status, 200);
      return { ui: r.json.ui_actions, res: JSON.parse(r.json.reply) };
    };
    let x = await acoes('TOOL ui_navigate {"tab":"agente"}');
    assert.deepEqual(x.ui, [{ type: 'navigate', tab: 'agente' }]);
    x = await acoes('TOOL ui_navigate {"tab":"admin"}');
    assert.ok(x.res.error);
    assert.deepEqual(x.ui, []);
    x = await acoes('TOOL ui_open_lead {"lead_id":999999}');
    assert.ok(x.res.error);
    assert.deepEqual(x.ui, []);
    x = await acoes(`TOOL ui_open_lead {"lead_id":${A.id}}\nTOOL ui_refresh {}\nTOOL ui_refresh {}\nTOOL ui_deliver_queue {}`);
    assert.deepEqual(x.ui, [{ type: 'open_lead', lead_id: A.id }, { type: 'refresh' }, { type: 'deliver_queue' }], 'sem repetidos');
    x = await acoes('TOOL pause_queue {}');
    assert.deepEqual(x.ui, [], 'sem ecra, sem accoes');
    await tool('resume_queue', {});
    const aud = (await call('GET', '/api/audit?action=ui_deliver_queue')).json;
    assert.ok(aud.length > 0);
  });

  await t.test('pedidos invalidos ao agente', async () => {
    assert.equal((await call('POST', '/api/agent', {})).status, 400);
    assert.equal((await call('POST', '/api/agent', { message: 'x'.repeat(4001) })).status, 413);
    assert.ok(groqCalls > 0);
    assert.equal(srv.C.model, 'openai/gpt-oss-120b', 'modelo por defeito');
    assert.ok(modelos.every((m) => m === 'openai/gpt-oss-120b'), 'so GPT-OSS: ' + [...new Set(modelos)]);
  });

  await t.test('limite de tokens: espera, repete, troca de modelo e nunca entra em ciclo', async (tt) => {
    tt.after(() => { srv.llmPause.clear(); srv.llmUse.clear(); groqHook = null; groqUsage = 0; srv.LLM.tpm = 1e7; srv.LLM.maxWaitMs = 40000; });
    const msg = [{ role: 'user', content: 'oi' }];
    const M120 = 'openai/gpt-oss-120b';
    const M20 = 'openai/gpt-oss-20b';
    const limpar = () => { srv.llmPause.clear(); srv.llmUse.clear(); groqHook = null; groqUsage = 0; srv.LLM.tpm = 1e7; srv.LLM.maxWaitMs = 40000; modelos.length = 0; };

    // 1. os dois modelos em 429: espera o tempo indicado e depois responde
    limpar();
    let n = 0;
    groqHook = () => (n++ < 2 ? { status: 429, headers: { 'retry-after': '1' }, body: '{"error":{"message":"Rate limit"}}' } : null);
    let t0 = Date.now();
    let m = await srv.groq(msg, { priority: 'reply' });
    assert.equal(m.content, 'Texto escrito pela IA');
    assert.ok(Date.now() - t0 >= 900, 'esperou o retry-after');
    assert.deepEqual(modelos, [M120, M20, M120]);

    // 2. so o 120b limitado: passa logo para o 20b e deixa o 120b em pausa
    limpar();
    groqHook = (b) => (b.model === M120 ? { status: 429, headers: { 'retry-after': '30' } } : null);
    t0 = Date.now();
    await srv.groq(msg);
    await srv.groq(msg);
    assert.ok(Date.now() - t0 < 1500, 'sem esperas');
    assert.deepEqual(modelos, [M120, M20, M20], 'o 120b so foi tentado uma vez');

    // 3. erro do pedido (400): falha logo, sem repetir
    limpar();
    n = 0;
    groqHook = () => { n++; return { status: 400, body: '{"error":{"message":"tool_use_failed"}}' }; };
    t0 = Date.now();
    await assert.rejects(srv.groq(msg), /Groq 400/);
    assert.equal(n, 1);
    assert.ok(Date.now() - t0 < 1000);

    // 4. erro 500: repete e acaba por responder
    limpar();
    n = 0;
    groqHook = () => (n++ < 1 ? { status: 500, body: 'erro' } : null);
    m = await srv.groq(msg);
    assert.equal(m.content, 'Texto escrito pela IA');
    assert.equal(n, 2);

    // 5. o dono nao fica pendurado: passado o tempo maximo, recebe um aviso claro
    limpar();
    srv.LLM.maxWaitMs = 1000;
    for (const mm of [M120, M20]) srv.llmPause.set(mm, Date.now() + 30000);
    t0 = Date.now();
    await assert.rejects(srv.groq(msg, { priority: 'owner' }), (e) => e.busy === true && /daqui a \d+ segundos/.test(e.message));
    assert.ok(Date.now() - t0 < 2500);

    // 6. o dono passa a frente do trabalho em segundo plano
    limpar();
    for (const mm of [M120, M20]) srv.llmPause.set(mm, Date.now() + 1500);
    const ordem = [];
    const pBg = srv.groq(msg, { priority: 'bg' }).then(() => ordem.push('bg'));
    await sleep(150);
    const pOw = srv.groq(msg, { priority: 'owner' }).then(() => ordem.push('owner'));
    await Promise.all([pBg, pOw]);
    assert.deepEqual(ordem, ['owner', 'bg']);

    // 7. orcamento por minuto: depois de gastar o orcamento, um novo pedido espera (aqui: aviso de ocupado)
    limpar();
    srv.LLM.tpm = 1200;
    srv.LLM.maxWaitMs = 1000;
    groqUsage = 1000;
    await srv.groq(msg); // gasta o orcamento do 120b
    await srv.groq(msg); // o 20b tem orcamento proprio
    assert.deepEqual(modelos, [M120, M20]);
    await assert.rejects(srv.groq(msg), (e) => e.busy === true); // os dois gastos: espera

    // 8. pedido grande: encolhe o resultado da ferramenta para caber
    limpar();
    srv.LLM.tpm = 7500;
    const grande = [
      { role: 'system', content: 'sistema' },
      { role: 'user', content: 'faz' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'list_leads', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c', content: 'x'.repeat(60000) },
    ];
    await srv.groq(grande);
    assert.ok(lastBodyChars < 7500 * 3, 'cabe no orcamento: ' + lastBodyChars);
    // sem nada para encolher: erro claro
    await assert.rejects(srv.groq([{ role: 'system', content: 's' }, { role: 'user', content: 'y'.repeat(40000) }]), /demasiado grande/);
    limpar();
  });

  await t.test('acoes grandes: bulk_outreach corre em segundo plano, ao ritmo, com confirmacao', async () => {
    const mk = async (phone, name, business, status = 'pending', message = null) =>
      (await srv.pool.query('INSERT INTO leads(phone, name, business, status, message) VALUES($1,$2,$3,$4,$5) RETURNING id', ['244' + phone, name, business, status, message])).rows[0].id;
    const normal = await mk('923900000', 'Normal', 'Outro ramo'); // pendente mais antigo, sem a etiqueta
    const ids = [];
    for (let i = 1; i <= 7; i++) ids.push(await mk('92390010' + i, 'Mox ' + i, 'Transporte ZxqMoxico', 'pending', i === 3 ? 'Ja tinha mensagem' : null));
    const optout = await mk('923900110', 'Saiu', 'ZxqMoxico', 'opted_out');
    const enviado = await mk('923900111', 'Ja enviado', 'ZxqMoxico', 'sent');
    const prio = async (id) => (await lead(id)).priority;

    // pede confirmacao com a previsao; nada muda antes
    let r = await tool('bulk_outreach', { query: 'zxqmoxico' });
    assert.equal(r.needs_confirmation, true);
    assert.match(r.summary, /7 leads/);
    assert.match(r.summary, /dia/);
    assert.equal(await prio(ids[0]), 0);
    r = await sameTurn('bulk_outreach', { query: 'zxqmoxico' });
    assert.match(r.error, /mensagem seguinte/);
    assert.equal((await srv.pool.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n, 0);

    r = await tool('bulk_outreach', { query: 'zxqmoxico', confirm: true }, 'Sim, confirmo. ');
    assert.equal(r.ok, true);
    assert.equal(r.total, 7, 'so pendentes: sem o que pediu para sair nem o ja enviado');
    for (const id of ids) assert.equal(await prio(id), 1);
    assert.equal(await prio(normal), 0);
    assert.equal(await prio(optout), 0);
    assert.equal(await prio(enviado), 0);
    const jobId = r.job_id;

    r = await tool('bulk_outreach', { query: 'ZXQMOXICO' });
    assert.match(r.error, /em curso/);

    // com a fila em pausa o trabalho nao avanca
    await tool('pause_queue', {});
    assert.equal(await srv.jobStep(), false);
    let st = await tool('job_status', {});
    assert.equal(st.a_preparar, 7);
    await tool('resume_queue', {});

    // um lead de cada vez, ate acabar
    for (let i = 0; i < 7; i++) assert.equal(await srv.jobStep(), true);
    assert.equal(await srv.jobStep(), false, 'nada mais a fazer');
    st = await tool('job_status', { job_id: jobId });
    assert.equal(st.estado, 'done');
    assert.equal(st.mensagens_prontas, 6);
    assert.equal(st.ja_tinham_mensagem_ou_mudaram, 1);
    assert.equal(st.falhadas, 0);
    assert.equal((await lead(ids[0])).message, 'Texto escrito pela IA');
    assert.equal((await lead(ids[2])).message, 'Ja tinha mensagem');

    // o envio continua ao ritmo seguro, mas os leads da acao passam a frente do mais antigo
    await backdate();
    await srv.tick();
    const enviados = (await srv.pool.query("SELECT id FROM leads WHERE id = ANY($1::int[]) AND status='sent'", [ids])).rows;
    assert.equal(enviados.length, 1, 'um por vez');
    assert.equal((await lead(normal)).status, 'pending');

    // cancelar: tira os leads da frente da fila
    const a1 = await mk('923900201', 'A1', 'ZxqAlfa');
    const a2 = await mk('923900202', 'A2', 'ZxqAlfa');
    await tool('bulk_outreach', { query: 'zxqalfa' });
    r = await tool('bulk_outreach', { query: 'zxqalfa', confirm: true }, 'Sim, pode. ');
    assert.equal(await prio(a1), 1);
    r = await tool('cancel_job', { job_id: r.job_id });
    assert.equal(r.estado, 'cancelled');
    assert.equal(await prio(a1), 0);
    assert.equal(await prio(a2), 0);
    assert.equal(await srv.jobStep(), false);

    // se a IA falhar num lead, o trabalho continua e conta a falha
    const b1 = await mk('923900301', 'B1', 'ZxqBeta');
    await tool('bulk_outreach', { query: 'zxqbeta' });
    r = await tool('bulk_outreach', { query: 'zxqbeta', confirm: true }, 'Sim, confirmo. ');
    groqHook = () => ({ status: 400, body: '{"error":{"message":"x"}}' });
    assert.equal(await srv.jobStep(), true);
    groqHook = null;
    st = await tool('job_status', { job_id: r.job_id });
    assert.equal(st.estado, 'done');
    assert.equal(st.falhadas, 1);
    assert.equal((await lead(b1)).message, null);

    const acoes = new Set((await call('GET', '/api/audit?limit=200')).json.map((x) => x.action));
    assert.ok(acoes.has('bulk_outreach') && acoes.has('cancel_job') && acoes.has('job_done'));
  });

  await t.test('transcricao de voz', { todo: 'server function da app (Fase 3)' }, () => {});
});
