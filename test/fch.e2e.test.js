process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
process.env.GROQ_TPM = '10000000'; // nos testes o limitador de tokens do Groq so entra nos testes proprios
// Teste de ponta a ponta da Etapa C: Postgres real, Groq, WAHA e Google Calendar simulados.
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres npm run test:fch
// Cria uma base temporaria (fch_test_xxxx) e apaga-a no fim. Nao precisa do server.js: monta as dependencias
// (getSettings, sendManual, etc.) com a mesma semantica do server.js, para testar o modulo isolado.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const listen = (h) => new Promise((r) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => r(s)); });
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('Etapa C (Fechar): supervisao, agenda, propostas, objecoes e briefing', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async (t) => {
  // ---------------- simulacoes
  const waha = [];
  const wahaSrv = await listen(async (req, res) => {
    waha.push({ path: req.url, body: JSON.parse((await readBody(req)) || '{}') });
    res.setHeader('Content-Type', 'application/json'); res.end('{}');
  });
  const textos = () => waha.filter((w) => w.path === '/api/sendText');
  const ficheiros = () => waha.filter((w) => w.path === '/api/sendFile');

  const groqSrv = await listen(async (req, res) => {
    const b = JSON.parse((await readBody(req)) || '{}');
    const sys = (b.messages[0] && b.messages[0].content) || '';
    let content = 'Resposta de teste';
    if (/briefing/i.test(sys)) content = JSON.stringify({ linhas: ['Dono de uma clínica.', 'Quer responder mais depressa; acha caro.', 'Propor consulta.'], sugestoes: ['Posso mostrar-lhe como funciona numa consulta curta?', 'O investimento é de 500000 Kz por mês.'], objecao: 'preco' });
    else if (/resumem a necessidade/i.test(sys)) content = 'A clínica quer atender os pedidos de marcação mais depressa.';
    else if (/nova resposta/i.test(sys)) content = 'Nova versão do texto';
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
  });

  const gstate = { busy: [], eventos: new Map(), falha: false, freebusyCalls: 0 };
  const googleSrv = await listen(async (req, res) => {
    let body = {}; try { body = JSON.parse((await readBody(req)) || '{}'); } catch { /* o pedido de token vem em formato de formulario */ }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/token') return res.end(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
    if (req.url === '/freeBusy') {
      gstate.freebusyCalls++;
      if (gstate.falha) { res.statusCode = 500; return res.end('{}'); }
      const id = body.items[0].id;
      return res.end(JSON.stringify({ calendars: { [id]: { busy: gstate.busy } } }));
    }
    const m = /^\/calendars\/[^/]+\/events(?:\/([^/]+))?$/.exec(req.url);
    if (m && req.method === 'POST') {
      if (gstate.eventos.has(body.id)) { res.statusCode = 409; return res.end('{}'); }
      gstate.eventos.set(body.id, body); return res.end(JSON.stringify({ id: body.id }));
    }
    if (m && req.method === 'PATCH') { Object.assign(gstate.eventos.get(m[1]) || {}, body); return res.end('{}'); }
    if (m && req.method === 'DELETE') { gstate.eventos.delete(m[1]); res.statusCode = 204; return res.end(); }
    res.statusCode = 404; res.end('{}');
  });

  // ---------------- base de dados temporaria
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'fch_test_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL); u.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: u.toString() });
  const db = (q, p) => pool.query(q, p);
  await db(`
    CREATE TABLE leads (id SERIAL PRIMARY KEY, phone TEXT UNIQUE NOT NULL, name TEXT, business TEXT, message TEXT, image_url TEXT,
      status TEXT NOT NULL DEFAULT 'pending', interest TEXT, agent_paused BOOLEAN NOT NULL DEFAULT FALSE, error TEXT, sent_at TIMESTAMPTZ,
      last_inbound_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), brief TEXT, memory TEXT, stage TEXT);
    CREATE TABLE messages (id SERIAL PRIMARY KEY, lead_id INT REFERENCES leads(id) ON DELETE CASCADE, direction TEXT NOT NULL, source TEXT, body TEXT,
      wid TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), counts_in_limit BOOLEAN NOT NULL DEFAULT FALSE);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value JSONB);
    CREATE TABLE alerts (id SERIAL PRIMARY KEY, lead_id INT REFERENCES leads(id) ON DELETE CASCADE, kind TEXT, reason TEXT, seen BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE audit_log (id SERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), actor TEXT NOT NULL, action TEXT NOT NULL, args JSONB, result JSONB);
  `);

  const fch = require('../modules/fch');
  await fch.migrate(db);
  await fch.migrate(db); // idempotente

  let janelaAberta = true;
  const wahaCall = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${wahaSrv.address().port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.json();
  };
  const deps = {
    db, pool, C: { tz: 'Africa/Luanda' },
    getSettings: async () => { const { rows } = await db('SELECT key, value FROM settings'); const s = { auto_reply: true, queue_paused: false }; for (const r of rows) s[r.key] = r.value; return s; },
    setSetting: (k, v) => db('INSERT INTO settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]),
    audit: (actor, action, args, result) => db('INSERT INTO audit_log(actor,action,args,result) VALUES($1,$2,$3::jsonb,$4::jsonb)', [actor, action, JSON.stringify(args || null), JSON.stringify(result || null)]),
    raiseAlert: (lead, kind, reason) => db('INSERT INTO alerts(lead_id,kind,reason) VALUES($1,$2,$3)', [lead.id, kind, reason]),
    groq: async (messages) => { const r = await fetch(`http://127.0.0.1:${groqSrv.address().port}/v1`, { method: 'POST', body: JSON.stringify({ messages }) }); return (await r.json()).choices[0].message; },
    agentSystem: () => 'sistema do agente',
    blockedReason: (l) => (l.status === 'opted_out' ? 'este lead pediu para nao ser contactado (opted_out); nao envio' : l.status === 'cancelled' ? 'este lead esta cancelado; nao envio' : null),
    scheduleFrom: () => ({ winStart: '00:00', winEnd: '23:59', dailyLimit: 20, intervalMin: 15 }),
    inWindow: () => janelaAberta,
    waha: wahaCall,
    confirmGate: (action, a) => (a.confirm === true ? { proceed: true } : { stop: { needs_confirmation: true, summary: action } }),
    sendManual: async (tt, body, count) => {
      const rows = (await db('SELECT * FROM leads WHERE id=$1', [tt.lead.id])).rows;
      const br = deps.blockedReason(rows[0]);
      if (br) return { lead_id: tt.lead.id, ok: false, error: br };
      await wahaCall('/api/sendText', { chatId: tt.phone + '@c.us', text: body });
      await db('INSERT INTO messages(lead_id,direction,source,body,counts_in_limit) VALUES($1,$2,$3,$4,$5)', [tt.lead.id, 'out', 'manual', body, count]);
      return { lead_id: tt.lead.id, ok: true };
    },
  };
  const m = fch.init(deps);

  const app = express();
  app.use(express.json());
  app.use('/api', (req, res, next) => (req.get('x-app-token') === 'tok' ? next() : res.sendStatus(401)));
  app.use('/api/fch', m.router);
  const api = await listen(app);
  const base = `http://127.0.0.1:${api.address().port}`;
  const chamar = async (method, path, body) => {
    const r = await fetch(base + '/api/fch' + path, { method, headers: { 'Content-Type': 'application/json', 'x-app-token': 'tok' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
  };
  t.after(async () => {
    api.close(); wahaSrv.close(); groqSrv.close(); googleSrv.close();
    await pool.end(); await admin.query(`DROP DATABASE ${dbName}`); await admin.end();
  });

  let n = 0;
  const novoLead = async (extra = {}) => {
    n++;
    const l = { phone: '2449230000' + String(n).padStart(2, '0'), name: 'Lead ' + n, business: 'Clínica', status: 'replied', interest: 'morno', memory: 'Clínica com muitas marcações por WhatsApp', stage: 'compromisso', ...extra };
    const { rows } = await db('INSERT INTO leads(phone,name,business,status,interest,memory,stage) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [l.phone, l.name, l.business, l.status, l.interest, l.memory, l.stage]);
    return rows[0];
  };
  const entrada = (lead, body) => db("INSERT INTO messages(lead_id,direction,source,body) VALUES($1,'in','whatsapp',$2)", [lead.id, body]);
  const set = (k, v) => deps.setSetting(k, v);
  const conta = (q, p) => db(q, p).then((r) => Number(r.rows[0].n));

  // ================= desligado por defeito
  await t.test('tudo desligado por defeito: nada e retido nem criado', async () => {
    const lead = await novoLead();
    await entrada(lead, 'Quanto custa?');
    const r = await m.aoResponder(lead, { reply: 'Olá', out: { reason: 'x' }, interest: 'quente', ultimaIn: 'Quanto custa?' });
    assert.deepEqual(r, { texto: 'Olá', retido: false });
    assert.equal(await m.contextoExtra(lead, 'caro'), '');
    assert.equal(await conta('SELECT count(*) AS n FROM fch_rascunhos'), 0);
    assert.equal((await chamar('GET', '/pendentes')).status, 409);
    const cfg = (await chamar('GET', '/config')).body;
    assert.equal(cfg.fch_ativo, false); assert.equal(cfg.fch_supervisionado, 'off'); assert.equal(cfg.modo_agenda, 'manual');
    const tool = await m.toolImpl('fch_listar_pendentes', {}, { turn: 1, userMessage: '' });
    assert.match(tool.error, /desligada/);
  });

  await set('fch_ativo', true);

  // ================= 1. supervisao
  await t.test('supervisao "todos": nada sai sem aprovacao; aprovar envia uma vez so', async () => {
    await set('fch_supervisionado', 'todos');
    const lead = await novoLead();
    await entrada(lead, 'Tem preço?');
    const antes = textos().length;
    const r = await m.aoResponder(lead, { reply: 'Claro, vou ver consigo.', out: { reason: 'pede preço' }, interest: 'morno', ultimaIn: 'Tem preço?' });
    assert.equal(r.retido, true);
    assert.equal(textos().length, antes, 'nada enviado');
    assert.equal(await conta("SELECT count(*) AS n FROM alerts WHERE kind='rascunho' AND lead_id=$1", [lead.id]), 1);
    const { rows } = await db("SELECT id FROM fch_rascunhos WHERE lead_id=$1 AND estado='pendente'", [lead.id]);
    const id = rows[0].id;
    const dois = await Promise.all([chamar('POST', `/rascunhos/${id}/aprovar`, {}), chamar('POST', `/rascunhos/${id}/aprovar`, {})]);
    assert.deepEqual(dois.map((x) => x.status).sort(), [200, 409]);
    assert.equal(textos().length, antes + 1, 'enviado exatamente uma vez');
    assert.equal(textos().at(-1).body.text, 'Claro, vou ver consigo.');
    assert.equal(await conta("SELECT count(*) AS n FROM audit_log WHERE action='fch_aprovar_rascunho'"), 1);
    assert.equal((await chamar('POST', `/rascunhos/${id}/aprovar`, {})).status, 409);
  });

  await t.test('editar, rejeitar, pedir outra versao, obsoleto e bloqueado', async () => {
    const lead = await novoLead();
    await entrada(lead, 'Olá');
    const reter = (txt) => m.aoResponder(lead, { reply: txt, out: {}, interest: 'frio', ultimaIn: 'Olá' });
    const pend = async () => (await db("SELECT * FROM fch_rascunhos WHERE lead_id=$1 AND estado='pendente'", [lead.id])).rows[0];
    // editar
    await reter('Texto original');
    let r = await pend();
    let x = await chamar('POST', `/rascunhos/${r.id}/aprovar`, { texto: 'Texto editado pelo dono' });
    assert.equal(x.status, 200); assert.equal(x.body.estado, 'editado');
    assert.equal(textos().at(-1).body.text, 'Texto editado pelo dono');
    // rejeitar: nada sai
    await reter('Texto a rejeitar'); r = await pend();
    const antes = textos().length;
    assert.equal((await chamar('POST', `/rascunhos/${r.id}/rejeitar`)).status, 200);
    assert.equal(textos().length, antes);
    // nova versao: o antigo fica rejeitado e ha um novo pendente
    await reter('Versao um'); r = await pend();
    x = await chamar('POST', `/rascunhos/${r.id}/nova-versao`, { instrucao: 'mais curto' });
    assert.equal(x.status, 200); assert.equal(x.body.texto, 'Nova versão do texto');
    assert.equal((await db('SELECT estado FROM fch_rascunhos WHERE id=$1', [r.id])).rows[0].estado, 'rejeitado');
    // obsoleto: o lead escreveu de novo
    r = await pend(); await entrada(lead, 'Esqueça, outra coisa');
    x = await chamar('POST', `/rascunhos/${r.id}/aprovar`, {});
    assert.equal(x.status, 409); assert.equal(x.body.obsoleto, true);
    assert.equal(textos().length, antes);
    // bloqueado: opted_out
    await reter('Resposta a quem saiu'); r = await pend();
    await db("UPDATE leads SET status='opted_out' WHERE id=$1", [lead.id]);
    x = await chamar('POST', `/rascunhos/${r.id}/aprovar`, {});
    assert.equal(x.status, 409); assert.equal(textos().length, antes);
  });

  await t.test('supervisao "quentes" so retem leads quentes; "off" nao retem', async () => {
    await set('fch_supervisionado', 'quentes');
    const lead = await novoLead();
    await entrada(lead, 'ola');
    const morno = await m.aoResponder(lead, { reply: 'a', out: {}, interest: 'morno', ultimaIn: 'ola' });
    const quente = await m.aoResponder(lead, { reply: 'b', out: {}, interest: 'quente', ultimaIn: 'ola' });
    assert.equal(morno.retido, false); assert.equal(quente.retido, true);
    await set('fch_supervisionado', 'off');
    const off = await m.aoResponder(await novoLead(), { reply: 'c', out: {}, interest: 'quente', ultimaIn: '' });
    assert.equal(off.retido, false);
  });

  // ================= 2. briefing
  await t.test('briefing: 3 linhas, 2 sugestoes sem precos, em cache', async () => {
    const lead = await novoLead();
    await entrada(lead, 'Acho caro');
    let x = await chamar('GET', `/briefing/${lead.id}`);
    assert.equal(x.status, 200); assert.equal(x.body.linhas.length, 3);
    assert.ok(x.body.sugestoes.length >= 1 && x.body.sugestoes.every((s) => !/Kz|\d{3,}/.test(s)), 'sugestoes sem preco');
    x = await chamar('GET', `/briefing/${lead.id}`);
    assert.equal(x.body.em_cache, true);
    const tool = await m.toolImpl('fch_briefing_lead', { lead_id: lead.id }, { turn: 1, userMessage: '' });
    assert.equal(tool.linhas.length, 3);
  });

  // ================= 3. agenda (modo manual, sem Google)
  const consultaFutura = async (lead) => {
    const p = (await chamar('POST', '/agenda/propor', { lead_id: lead.id })).body;
    return p;
  };
  await set('fch_agenda_ativo', true);
  await t.test('modo manual: propoe 2 horarios livres, nunca um ocupado; dono confirma; lembrete uma vez', async () => {
    const l1 = await novoLead(); const l2 = await novoLead();
    const p = await consultaFutura(l1);
    assert.equal(p.modo, 'manual'); assert.equal(p.opcoes.length, 2);
    // o lead 1 aceita a primeira opcao
    const ctx = await m.contextoExtra({ ...l1, stage: 'compromisso' }, 'ok');
    assert.match(ctx, /AGENDAMENTO DA CONSULTA/);
    const r = await m.aoResponder(l1, { reply: 'Combinado', out: { slot_escolhido: p.opcoes[0].inicio }, interest: 'morno', ultimaIn: 'pode ser' });
    assert.match(r.texto, /confirmar/i); assert.equal(r.retido, false);
    const k = (await db("SELECT * FROM fch_consultas WHERE lead_id=$1 AND estado='aguarda_dono'", [l1.id])).rows[0];
    assert.ok(k);
    assert.equal(await conta("SELECT count(*) AS n FROM alerts WHERE kind='consulta' AND lead_id=$1", [l1.id]), 1);
    // o horario ocupado nunca e proposto ao lead 2
    for (let i = 0; i < 3; i++) {
      const p2 = await consultaFutura(l2);
      assert.ok(!p2.opcoes.some((o) => new Date(o.inicio).getTime() === new Date(k.inicio).getTime()), 'horario ocupado proposto');
    }
    // o lead 2 tenta aceitar o horario ja ocupado (uma opcao antiga inventada): nao reserva
    const antigo = p.opcoes[0].inicio;
    const r2 = await m.aoResponder(l2, { reply: 'Ok', out: { slot_escolhido: antigo }, interest: 'morno', ultimaIn: 'ok' });
    assert.equal(await conta("SELECT count(*) AS n FROM fch_consultas WHERE inicio=$1 AND estado IN ('aguarda_dono','confirmada')", [k.inicio]), 1);
    assert.equal(r2.texto, 'Ok'); // nao era uma das opcoes propostas ao lead 2: ignorado
    // dono confirma
    const c = await chamar('POST', '/agenda/confirmar', { consulta_id: k.id });
    assert.equal(c.status, 200);
    const saidas = (await db("SELECT * FROM fch_saida WHERE ref_id=$1 ORDER BY id", [k.id])).rows;
    assert.deepEqual(saidas.map((s) => s.tipo).sort(), ['confirmacao', 'lembrete']);
    const lemb = saidas.find((s) => s.tipo === 'lembrete');
    assert.equal(new Date(lemb.liberar_em).getTime(), new Date(k.inicio).getTime() - 60 * 60000, 'lembrete 1 hora antes');
    // a confirmacao ja saiu (confirmarPendente drena); o lembrete ainda nao
    assert.equal(textos().filter((w) => /confirmada a nossa consulta/.test(w.body.text)).length, 1);
    if (new Date(lemb.liberar_em) > new Date()) assert.equal(textos().filter((w) => /lembrete/i.test(w.body.text) && !/confirmada a nossa consulta/.test(w.body.text)).length, 0); // (se a hora do lembrete ja passou, sai logo: depende da hora a que o teste corre)
    // chega a hora: duas drenagens seguidas enviam uma so vez
    await db("UPDATE fch_saida SET liberar_em = now() - interval '1 minute' WHERE id=$1", [lemb.id]);
    await Promise.all([m.tick(), m.tick()]); await m.tick();
    assert.equal(textos().filter((w) => /lembrete/i.test(w.body.text) && !/confirmada a nossa consulta/.test(w.body.text)).length, 1, 'lembrete sem duplicar');
    assert.equal((await db('SELECT estado FROM fch_saida WHERE id=$1', [lemb.id])).rows[0].estado, 'enviado');
  });

  await t.test('lembrete respeita as guardas e e descartado se a consulta ja passou', async () => {
    const lead = await novoLead();
    const ini = new Date(Date.now() + 5 * 3600000);
    const k = (await db("INSERT INTO fch_consultas(lead_id,estado,inicio,fim,modo) VALUES($1,'confirmada',$2,$3,'manual') RETURNING *", [lead.id, ini, new Date(ini.getTime() + 1800000)])).rows[0];
    const mk = (chave, naoDepois) => db("INSERT INTO fch_saida(lead_id,tipo,chave,ref_id,texto,liberar_em,nao_depois) VALUES($1,'lembrete',$2,$3,'Lembrete teste',now() - interval '1 minute',$4) RETURNING id", [lead.id, chave, k.id, naoDepois]).then((r) => r.rows[0].id);
    const id = await mk(`lembrete:${k.id}:1`, ini);
    const antes = textos().length;
    janelaAberta = false; await m.tick();
    assert.equal(textos().length, antes, 'fora da janela: adia');
    assert.equal((await db('SELECT estado FROM fch_saida WHERE id=$1', [id])).rows[0].estado, 'pendente');
    janelaAberta = true; await set('queue_paused', true); await m.tick();
    assert.equal(textos().length, antes, 'fila em pausa: adia');
    await set('queue_paused', false); await m.tick();
    assert.equal(textos().length, antes + 1, 'guardas abertas: envia');
    // consulta ja passou
    const l2 = await novoLead();
    const k2 = (await db("INSERT INTO fch_consultas(lead_id,estado,inicio,fim,modo) VALUES($1,'confirmada',now() - interval '1 hour',now() - interval '30 minutes','manual') RETURNING *", [l2.id])).rows[0];
    const id2 = (await db("INSERT INTO fch_saida(lead_id,tipo,chave,ref_id,texto,liberar_em,nao_depois) VALUES($1,'lembrete',$2,$3,'x',now() - interval '2 hours',now() - interval '1 hour') RETURNING id", [l2.id, `lembrete:${k2.id}:1`, k2.id])).rows[0].id;
    const a2 = textos().length; await m.tick();
    assert.equal(textos().length, a2); assert.equal((await db('SELECT estado FROM fch_saida WHERE id=$1', [id2])).rows[0].estado, 'descartado');
    // lead que pediu para sair: descartado
    const l3 = await novoLead({ status: 'opted_out' });
    const k3 = (await db("INSERT INTO fch_consultas(lead_id,estado,inicio,fim,modo) VALUES($1,'confirmada',now() + interval '3 hours',now() + interval '4 hours','manual') RETURNING *", [l3.id])).rows[0];
    const id3 = (await db("INSERT INTO fch_saida(lead_id,tipo,chave,ref_id,texto,liberar_em,nao_depois) VALUES($1,'lembrete',$2,$3,'x',now() - interval '1 minute',now() + interval '3 hours') RETURNING id", [l3.id, `lembrete:${k3.id}:1`, k3.id])).rows[0].id;
    const a3 = textos().length; await m.tick();
    assert.equal(textos().length, a3); assert.equal((await db('SELECT estado FROM fch_saida WHERE id=$1', [id3])).rows[0].estado, 'descartado');
  });

  await t.test('remarcar e cancelar: o lembrete antigo e descartado', async () => {
    const lead = await novoLead();
    const p = await consultaFutura(lead);
    const x = await chamar('POST', '/agenda/confirmar', { lead_id: lead.id, inicio: p.opcoes[0].inicio });
    assert.equal(x.status, 200);
    const k = (await db("SELECT * FROM fch_consultas WHERE lead_id=$1 AND estado='confirmada'", [lead.id])).rows[0];
    const p2 = await consultaFutura(await novoLead());
    const novo = p2.opcoes.find((o) => new Date(o.inicio).getTime() !== new Date(k.inicio).getTime()).inicio;
    const rm = await chamar('POST', '/agenda/remarcar', { consulta_id: k.id, novo_inicio: novo });
    assert.equal(rm.status, 200);
    const lembs = (await db("SELECT estado, chave FROM fch_saida WHERE ref_id=$1 AND tipo='lembrete' ORDER BY id", [k.id])).rows;
    assert.deepEqual(lembs.map((l) => l.estado), ['descartado', 'pendente']);
    assert.equal((await chamar('POST', '/agenda/cancelar', { consulta_id: k.id })).status, 200);
    assert.equal(await conta("SELECT count(*) AS n FROM fch_saida WHERE ref_id=$1 AND estado='pendente'", [k.id]), 0);
    assert.equal((await db('SELECT estado FROM fch_consultas WHERE id=$1', [k.id])).rows[0].estado, 'cancelada');
  });

  // ================= 3b. agenda com Google
  await t.test('Google Calendar: freeBusy, evento criado uma vez, sem marcacao dupla, falha nunca assume livre', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'conta@teste.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
    process.env.GOOGLE_CALENDAR_ID = 'agenda@teste';
    process.env.FCH_GOOGLE_API_BASE = `http://127.0.0.1:${googleSrv.address().port}`;
    process.env.FCH_GOOGLE_TOKEN_URL = `http://127.0.0.1:${googleSrv.address().port}/token`;
    t.after(() => { for (const k of ['GOOGLE_SERVICE_ACCOUNT_JSON', 'GOOGLE_CALENDAR_ID', 'FCH_GOOGLE_API_BASE', 'FCH_GOOGLE_TOKEN_URL']) delete process.env[k]; });
    assert.equal((await chamar('GET', '/config')).body.modo_agenda, 'google');

    const l1 = await novoLead(); const l2 = await novoLead(); const l3 = await novoLead();
    const p = await consultaFutura(l1);
    // o Google diz que o primeiro horario esta ocupado: nunca volta a ser proposto
    const ocupado = p.opcoes[0].inicio;
    gstate.busy = [{ start: ocupado, end: new Date(new Date(ocupado).getTime() + 1800000).toISOString() }];
    for (let i = 0; i < 2; i++) {
      const q = await consultaFutura(l3);
      assert.ok(!q.opcoes.some((o) => o.inicio === ocupado), 'horario ocupado no Google proposto');
    }
    gstate.busy = [];
    // dois leads tentam o mesmo horario ao mesmo tempo: so um fica com ele
    const alvo = p.opcoes[1].inicio;
    const res = await Promise.all([
      chamar('POST', '/agenda/confirmar', { lead_id: l1.id, inicio: alvo }),
      chamar('POST', '/agenda/confirmar', { lead_id: l2.id, inicio: alvo }),
    ]);
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 409]);
    assert.equal(gstate.eventos.size, 1);
    assert.ok([...gstate.eventos.keys()][0].startsWith('fch'));
    assert.equal(await conta("SELECT count(*) AS n FROM fch_consultas WHERE inicio=$1 AND estado='confirmada'", [alvo]), 1);
    // Google em baixo: nao propoe nada (nunca assume livre)
    gstate.falha = true;
    assert.equal((await consultaFutura(await novoLead())).error !== undefined, true);
    gstate.falha = false;
    // aceitacao automatica pelo lead (sem supervisao): confirma e troca o texto pela confirmacao real
    const l4 = await novoLead();
    const p4 = await consultaFutura(l4);
    const r4 = await m.aoResponder(l4, { reply: 'texto da IA', out: { slot_escolhido: p4.opcoes[0].inicio }, interest: 'morno', ultimaIn: 'sim' });
    assert.match(r4.texto, /fica marcada/i); assert.equal(gstate.eventos.size, 2);
    // com supervisao "todos": nao reserva ate o dono aprovar
    await set('fch_supervisionado', 'todos');
    const l5 = await novoLead(); await entrada(l5, 'sim');
    const p5 = await consultaFutura(l5);
    const r5 = await m.aoResponder(l5, { reply: 'texto', out: { slot_escolhido: p5.opcoes[0].inicio }, interest: 'morno', ultimaIn: 'sim' });
    assert.equal(r5.retido, true); assert.equal(gstate.eventos.size, 2, 'sem evento antes da aprovacao');
    const rd = (await db("SELECT id FROM fch_rascunhos WHERE lead_id=$1 AND estado='pendente'", [l5.id])).rows[0];
    const antes = textos().length;
    assert.equal((await chamar('POST', `/rascunhos/${rd.id}/aprovar`, {})).status, 200);
    assert.equal(gstate.eventos.size, 3); assert.equal(textos().length, antes + 1);
    await set('fch_supervisionado', 'off');
  });

  // ================= 4. propostas
  await t.test('proposta: so precos do catalogo, pendente ate aprovar, guardas respeitadas', async () => {
    const cat = [{ nome: 'Agente de IA para WhatsApp', descricao: 'Atendimento 24/7', preco_aoa: 450000 }, { nome: 'Formação da equipa', preco_aoa: 75000 }];
    assert.equal((await chamar('PUT', '/config', { fch_catalogo: [{ nome: 'X', preco_aoa: 'caro' }] })).status, 400);
    assert.equal((await chamar('PUT', '/config', { fch_catalogo: cat })).status, 200);
    const lead = await novoLead();
    // item inventado e recusado
    assert.equal((await chamar('POST', '/propostas', { lead_id: lead.id, itens: [{ id: 'desconto-especial', qtd: 1 }] })).status, 400);
    const ids = (await chamar('GET', '/config')).body.fch_catalogo.map((i) => i.id);
    const x = await chamar('POST', '/propostas', { lead_id: lead.id, itens: [{ id: ids[0], qtd: 1, preco_aoa: 1 }, { id: ids[1], qtd: 2 }] });
    assert.equal(x.status, 200); assert.equal(x.body.total_aoa, 600000);
    const pdf = (await chamar('GET', `/propostas/${x.body.proposta_id}/pdf`)).body;
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    const valores = [...pdf.toString('latin1').matchAll(/(\d[\d ]*\d|\d) Kz/g)].map((v) => v[0]);
    for (const v of valores) assert.ok(['450 000 Kz', '75 000 Kz', '150 000 Kz', '600 000 Kz'].includes(v), 'valor fora do catalogo: ' + v);
    assert.equal(ficheiros().length, 0, 'nada enviado antes de aprovar');
    // aprovada mas fila em pausa: fica a aguardar, nao envia
    await set('queue_paused', true);
    const ap = await chamar('POST', `/propostas/${x.body.proposta_id}/aprovar`);
    assert.equal(ap.status, 200); assert.equal(ap.body.enviada, false);
    assert.equal(ficheiros().length, 0);
    await set('queue_paused', false);
    await Promise.all([m.tick(), m.tick()]);
    assert.equal(ficheiros().length, 1, 'enviada uma vez');
    assert.equal(ficheiros()[0].body.file.mimetype, 'application/pdf');
    assert.equal((await db('SELECT estado FROM fch_propostas WHERE id=$1', [x.body.proposta_id])).rows[0].estado, 'enviada');
    assert.equal((await chamar('POST', `/propostas/${x.body.proposta_id}/aprovar`)).status, 409);
    // lead que pediu para sair: a proposta aprovada nao sai
    const l2 = await novoLead({ status: 'opted_out' });
    const y = await chamar('POST', '/propostas', { lead_id: l2.id, itens: [{ id: ids[1] }] });
    await chamar('POST', `/propostas/${y.body.proposta_id}/aprovar`);
    assert.equal(ficheiros().length, 1);
    assert.equal((await db('SELECT estado FROM fch_propostas WHERE id=$1', [y.body.proposta_id])).rows[0].estado, 'falhou');
    // catalogo vazio: o agente recusa
    await set('fch_catalogo', []);
    const tool = await m.toolImpl('fch_rascunhar_proposta', { lead_id: lead.id, itens: [{ id: ids[0] }] }, { turn: 1, userMessage: '' });
    assert.match(tool.error, /catalogo/);
  });

  // ================= 5. objecoes
  await t.test('objecoes: biblioteca no contexto, resposta aprovada, sugeridas ficam inativas', async () => {
    await set('fch_objecoes_ativo', true);
    const novo = await chamar('POST', '/objecoes', { tipo: 'preco', gatilhos: 'caro, muito caro', resposta_aprovada: 'Percebo. Comparado com o quê, ao orçamento ou a outra solução?' });
    assert.equal(novo.status, 200);
    assert.equal((await chamar('POST', '/objecoes', { tipo: 'inventado', resposta_aprovada: 'x' })).status, 400);
    const lead = await novoLead();
    const ctx = await m.contextoExtra(lead, 'Isto parece muito caro');
    assert.match(ctx, /OBJEÇÃO PROVÁVEL NESTA MENSAGEM: preco/); assert.match(ctx, /Comparado com o quê/); assert.match(ctx, /"objection"/);
    // adaptou a resposta da biblioteca: nada a sugerir
    await m.aoResponder(lead, { reply: 'Entendo, comparado com o quê?', out: { objection: 'preco', objection_source: 'biblioteca' }, interest: 'morno', ultimaIn: 'caro' });
    assert.equal(await conta("SELECT count(*) AS n FROM fch_objecoes WHERE origem='sugerida'"), 0);
    // improvisou sem biblioteca para "tempo": fica sugerida e inativa
    await m.aoResponder(lead, { reply: 'Sem pressa; quando for melhor?', out: { objection: 'tempo', objection_source: 'improvisada' }, interest: 'morno', ultimaIn: 'agora nao tenho tempo' });
    const s = (await db("SELECT * FROM fch_objecoes WHERE origem='sugerida'")).rows;
    assert.equal(s.length, 1); assert.equal(s[0].ativo, false); assert.equal(s[0].tipo, 'tempo');
    assert.equal((await chamar('GET', '/pendentes')).body.objecoes_sugeridas, 1);
    // o dono aprova (edita e ativa): passa a ser do dono
    assert.equal((await chamar('PUT', `/objecoes/${s[0].id}`, { tipo: 'tempo', gatilhos: ['sem tempo'], resposta_aprovada: 'Sem pressa. Quando lhe seria melhor?', ativo: true })).status, 200);
    assert.equal((await db('SELECT origem, ativo FROM fch_objecoes WHERE id=$1', [s[0].id])).rows[0].origem, 'dono');
  });

  // ================= ferramentas do agente
  await t.test('ferramentas do agente: pedem confirmacao e ficam em audit', async () => {
    const lead = await novoLead(); await entrada(lead, 'ola');
    await set('fch_supervisionado', 'todos');
    await m.aoResponder(lead, { reply: 'Resposta para aprovar', out: {}, interest: 'frio', ultimaIn: 'ola' });
    const rd = (await db("SELECT id FROM fch_rascunhos WHERE lead_id=$1 AND estado='pendente'", [lead.id])).rows[0];
    const antes = textos().length;
    const a = await m.toolImpl('fch_aprovar_rascunho', { rascunho_id: rd.id }, { turn: 1, userMessage: '' });
    assert.equal(a.needs_confirmation, true); assert.equal(textos().length, antes);
    const b = await m.toolImpl('fch_aprovar_rascunho', { rascunho_id: rd.id, confirm: true }, { turn: 2, userMessage: 'sim' });
    assert.equal(b.ok, true); assert.equal(textos().length, antes + 1);
    assert.ok((await conta("SELECT count(*) AS n FROM audit_log WHERE actor='agent' AND action='fch_aprovar_rascunho'")) >= 1);
    assert.ok(m.TOOLS.every((x) => x.function.name.startsWith('fch_')));
  });
});
