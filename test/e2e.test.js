// Teste de ponta a ponta do backend (Fases 1, 2 e 3): Postgres real, Groq e WAHA simuladas.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres npm test
//
// O teste cria uma base de dados temporaria (pz_test_xxxx) e apaga-a no fim; nunca toca na base indicada.
// A transcricao de voz vive na app (server function da Fase 3); o teste dela esta em app/src/lib/voz.server.test.ts.
// Aqui a Fase 3 testa o modo de voz do agente (POST /api/agent com voice:true).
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
  const corpos = [];
  const groqSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    groqCalls++;
    modelos.push(body.model);
    corpos.push(body);
    const reply = (message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }] })); };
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
    await srv.pool.end();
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
  const backdate = () => srv.pool.query("UPDATE messages SET created_at = created_at - interval '2 minutes' WHERE direction='out'");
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
    assert.ok(g.registos.some((x) => x.acao === 'send_message'));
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

  await t.test('modo de voz: modelo rapido, escalada para o 120b e flag de confirmacao', async () => {
    const voz = async (message) => {
      const antes = corpos.length;
      const r = await call('POST', '/api/agent', { message, voice: true });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return { json: r.json, corpos: corpos.slice(antes) };
    };
    // conversa simples: 20b, raciocinio escondido, 220 tokens, regras de voz no prompt
    let x = await voz('Ola, bom dia');
    assert.equal(x.corpos.length, 1);
    assert.equal(x.corpos[0].model, 'openai/gpt-oss-20b');
    assert.equal(x.corpos[0].max_tokens, 220);
    assert.equal(x.corpos[0].reasoning_effort, 'low');
    assert.equal(x.corpos[0].reasoning_format, 'hidden');
    assert.ok(x.corpos[0].messages[0].content.includes('MODO VOZ'));
    assert.equal(x.json.needs_confirmation, false);
    // pedido com cara de comando ou relatorio: vai logo para o 120b
    x = await voz('Da-me o relatorio de hoje');
    assert.ok(x.corpos.every((b) => b.model === 'openai/gpt-oss-120b'));
    // o 20b pediu uma ferramenta: nada executado, a volta e refeita com o 120b
    x = await voz('Ola TOOL ui_refresh {}');
    assert.deepEqual(x.corpos.map((b) => b.model), ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'openai/gpt-oss-120b']);
    assert.deepEqual(x.json.ui_actions, [{ type: 'refresh' }]);
    // barge-in: o que o dono cortou a meio segue como contexto, sem mexer na mensagem dele (as guardas leem so a mensagem)
    {
      const antes2 = corpos.length;
      const r = await call('POST', '/api/agent', { message: 'Ola', voice: true, interrupted: 'Tens trinta leads na fila' });
      assert.equal(r.status, 200);
      assert.ok(corpos[antes2].messages.some((m) => m.role === 'system' && m.content.includes('Tens trinta leads na fila')));
      assert.equal(corpos[antes2].messages[corpos[antes2].messages.length - 1].content, 'Ola');
    }
    // sem voice:true o comportamento antigo mantem-se (sem MODO VOZ, sem max_tokens, sem reasoning_format)
    const antes = corpos.length;
    await call('POST', '/api/agent', { message: 'Ola' });
    const b = corpos[antes];
    assert.ok(!b.messages[0].content.includes('MODO VOZ'));
    assert.equal(b.max_tokens, undefined);
    assert.equal(b.reasoning_format, undefined);
    // accao em massa em voz: a resposta traz needs_confirmation e nada muda
    const limite = (await status()).daily_limit;
    x = await voz('Poe o limite diario em cem TOOL set_schedule {"daily_limit":100}');
    assert.equal(x.json.needs_confirmation, true);
    assert.equal((await status()).daily_limit, limite, 'sem confirmacao nada muda');
  });

  await t.test('pedidos invalidos ao agente', async () => {
    assert.equal((await call('POST', '/api/agent', {})).status, 400);
    assert.equal((await call('POST', '/api/agent', { message: 'x'.repeat(4001) })).status, 413);
    assert.ok(groqCalls > 0);
    assert.equal(srv.C.model, 'openai/gpt-oss-120b', 'modelo por defeito');
    assert.ok(modelos.every((m) => m === 'openai/gpt-oss-120b' || m === 'openai/gpt-oss-20b'), 'so GPT-OSS: ' + [...new Set(modelos)]);
  });

});
