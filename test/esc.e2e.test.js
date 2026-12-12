process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Etapa E (Parte 1) com Postgres REAL; Groq, SMTP e rede simulados. Nao depende do server.js fundido:
// usa so initDb() para criar as tabelas base (leads, messages, settings, audit_log).
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/esc.e2e.test.js
//
// Cria uma base temporaria (esc_test_xxxx) e apaga-a no fim.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('Etapa E parte 1: score, A/B e e-mail', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async (t) => {
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'esc_test_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;
  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';
  process.env.ESC_PUBLIC_URL = 'https://backend.exemplo.app';
  process.env.ESC_EMAIL_SECRET = 'segredo-de-teste';
  process.env.SMTP_USER = 'bruno@exemplo.ao';
  process.env.SMTP_PASS = 'x';

  const srv = require('../server.js');
  await srv.initDb();
  const db = (text, params) => srv.pool.query(text, params);
  const esc = require('../modules/esc');
  const emailMod = require('../modules/esc_email');

  // ---- dependencias simuladas (as mesmas que o server.js passa em producao)
  const getSettings = async () => {
    const { rows } = await db('SELECT key, value FROM settings');
    const s = { queue_paused: false };
    for (const r of rows) s[r.key] = r.value;
    return s;
  };
  const setSetting = (k, v) => db('INSERT INTO settings(key, value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]);
  const audit = (actor, action, args, result) => db('INSERT INTO audit_log(actor, action, args, result) VALUES($1,$2,$3::jsonb,$4::jsonb)', [actor, action, JSON.stringify(args ?? null), JSON.stringify(result ?? null)]);
  let janela = true;
  let groqFalha = false;
  const groqChamadas = [];
  const deps = {
    db, getSettings, setSetting, audit,
    groq: async (msgs) => {
      groqChamadas.push(msgs);
      if (groqFalha) return { content: 'isto nao e json' };
      return { content: JSON.stringify({ assunto: 'Uma ideia rápida', corpo: 'Olá, sou o Bruno da KwanzaTECH. Como gere hoje os pedidos dos clientes?' }) };
    },
    agentSystem: () => 'SYS',
    confirmGate: (_acao, a) => (a.confirm === true ? { proceed: true } : { stop: { needs_confirmation: true, summary: 'resumo' } }),
    scheduleFrom: () => ({}),
    inWindow: () => janela,
    C: { tz: 'Africa/Luanda' },
  };
  await esc.migrate(db);
  await esc.migrate(db); // idempotente
  esc.init(deps);

  const enviados = [];
  let smtpFalha = false;
  esc._partes().email._setTransporte({
    sendMail: async (m) => { if (smtpFalha) throw new Error('SMTP 535 recusado'); enviados.push(m); },
    verify: async () => true,
  });

  // ---- mini servidor HTTP com o mesmo esquema de rotas do server.js
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(500).json({ error: e.message }));
  esc.mountPublic(app, wrap);
  app.use('/api', (req, res, next) => (req.get('x-app-token') === 'tok' ? next() : res.sendStatus(401)));
  esc.mount(app, wrap);
  const api = http.createServer(app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const call = async (method, path, body, token = 'tok') => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'x-app-token': token }, body: body === undefined ? undefined : JSON.stringify(body) });
    const txt = await res.text();
    let json = null;
    try { json = JSON.parse(txt); } catch { /* html */ }
    return { status: res.status, json, txt };
  };

  t.after(async () => {
    api.close();
    await srv.pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await admin.end();
  });

  let tel = 0;
  const novoLead = async (campos = {}) => {
    const phone = '2449' + String(10000000 + tel++);
    const { rows } = await db(
      `INSERT INTO leads(phone, name, business, status, sent_at) VALUES($1,$2,$3,$4,$5) RETURNING id`,
      [phone, campos.name || 'Lead ' + tel, campos.business || null, campos.status || 'pending', campos.sent_at || null]
    );
    return rows[0].id;
  };

  await t.test('rotas exigem x-app-token', async () => {
    assert.equal((await call('GET', '/api/esc/estado', undefined, 'errado')).status, 401);
    assert.equal((await call('GET', '/api/esc/estado')).status, 200);
  });

  await t.test('tudo desligado por defeito', async () => {
    const r = await call('GET', '/api/esc/estado');
    assert.equal(r.json.config.esc_ativo, false);
    assert.equal(r.json.config.esc_ordenar_por_score, false);
    assert.equal(r.json.config.esc_email_ativo, false);
  });

  await t.test('score: explica os fatores e so ordena a fila se estiver ligado', async () => {
    const oficina = await novoLead({ business: 'Oficina' });
    const resto = await novoLead({ business: 'Restauração', name: 'Sabor do Huambo' });
    await novoLead({ business: 'Clínica dentária' });
    assert.equal((await call('PUT', '/api/esc/perfil', { ramos: ['Restauração'], cidades: ['Huambo'], sinais: [] })).status, 200);
    assert.equal((await call('PUT', '/api/esc/perfil', {})).status, 400);

    const m = await call('GET', '/api/esc/score/melhores?limite=5');
    assert.equal(m.json.leads[0].lead_id, resto);
    assert.equal(m.json.leads[0].score, 55);
    assert.equal(m.json.leads[0].fatores.length, 4);

    assert.equal(await esc.escolherProximo(), null); // desligado
    await call('PUT', '/api/esc/config', { esc_ativo: true });
    assert.equal(await esc.escolherProximo(), null); // ordenar_por_score ainda desligado
    await call('PUT', '/api/esc/config', { esc_ordenar_por_score: true });
    assert.equal(await esc.escolherProximo(), resto);

    await db("UPDATE leads SET status='sent' WHERE id=$1", [resto]); // so conta quem esta pendente
    assert.notEqual(await esc.escolherProximo(), resto);
    await db("UPDATE leads SET status='pending' WHERE id=$1", [resto]);
    assert.ok(oficina);
    await call('PUT', '/api/esc/config', { esc_ordenar_por_score: false, esc_ativo: false });
  });

  await t.test('score: usa a taxa de resposta historica do ramo (so com amostra)', async () => {
    for (let i = 0; i < 12; i++) {
      const id = await novoLead({ business: 'Padaria', status: 'replied', sent_at: new Date().toISOString() });
      if (i < 6) await db("INSERT INTO messages(lead_id, direction, source, body) VALUES($1,'in','whatsapp','ola')", [id]);
    }
    const alvo = await novoLead({ business: 'Padaria' });
    const r = await call('GET', `/api/esc/score/lead/${alvo}`);
    const h = r.json.fatores.find((f) => f.fator === 'Resposta histórica do ramo');
    assert.ok(h.pontos > 0, JSON.stringify(h));
    assert.match(h.detalhe, /6 respostas em 12 envios/);
  });

  await t.test('score: avalia a lista do repositorio da app sem gravar nada', async () => {
    const antes = (await db('SELECT count(*)::int AS n FROM leads')).rows[0].n;
    const r = await call('POST', '/api/esc/score/avaliar', {
      leads: [
        { id: 'c1', nome: 'Oficina Sol', negocio: 'Oficina', descricao: '' },
        { id: 'c2', nome: 'Sabor do Huambo', negocio: 'Restauração', descricao: 'delivery' },
      ],
      limite: 5,
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.leads[0].id, 'c2');
    assert.equal(r.json.leads[0].fatores.length, 4);
    assert.equal((await db('SELECT count(*)::int AS n FROM leads')).rows[0].n, antes);
    assert.equal((await call('POST', '/api/esc/score/avaliar', { leads: [] })).status, 400);
  });

  await t.test('A/B: variante determinista, so com esc_ativo, e resultados por variante', async () => {
    const c = await call('POST', '/api/esc/ab', { nome: 'Abertura direta vs elogio', variantes: [{ id: 'a', instrucao: 'abre com pergunta direta' }, { id: 'b', instrucao: 'abre com elogio ao ramo' }] });
    assert.equal(c.status, 200);
    const outra = await call('POST', '/api/esc/ab', { nome: 'outra', variantes: [{ id: 'a', instrucao: 'abre com pergunta direta' }, { id: 'b', instrucao: 'abre com elogio ao ramo' }] });
    assert.equal(outra.status, 409); // so uma ativa

    const l = await novoLead({ business: 'Restauração' });
    assert.equal(await esc.instrucaoVariante({ id: l }), null); // esc_ativo desligado
    await call('PUT', '/api/esc/config', { esc_ativo: true });
    const i1 = await esc.instrucaoVariante({ id: l });
    const i2 = await esc.instrucaoVariante({ id: l });
    assert.match(i1, /^VARIANTE DE TESTE "(a|b)" \(experiência "Abertura direta vs elogio"\)/);
    assert.equal(i1, i2);
    assert.equal((await db('SELECT count(*)::int AS n FROM esc_atribuicoes WHERE lead_id=$1', [l])).rows[0].n, 1);

    // 120 leads enviados: a responde 70%, b responde 10%; envios ha 5 dias
    for (let i = 0; i < 120; i++) {
      const id = await novoLead({ business: 'Restauração', status: 'sent', sent_at: new Date().toISOString() });
      const ins = await esc.instrucaoVariante({ id });
      const v = ins.match(/VARIANTE DE TESTE "(\w+)"/)[1];
      const texto = `Abertura para ${id}`;
      await esc.registarTexto({ id }, texto);
      await db("INSERT INTO messages(lead_id, direction, source, body, created_at) VALUES($1,'out','campaign',$2, now() - interval '5 days')", [id, texto]);
      const responde = v === 'a' ? i % 10 < 7 : i % 10 < 1;
      if (responde) await db("INSERT INTO messages(lead_id, direction, source, body, created_at) VALUES($1,'in','whatsapp','ola', now() - interval '5 days' + interval '1 hour')", [id]);
    }
    const r = await call('GET', '/api/esc/ab/ativa');
    assert.equal(r.status, 200);
    const a = r.json.variantes.find((x) => x.id === 'a');
    const b = r.json.variantes.find((x) => x.id === 'b');
    assert.ok(a.maduros >= 30 && b.maduros >= 30, `${a.maduros}/${b.maduros}`);
    assert.ok(a.taxa_resposta_48h > b.taxa_resposta_48h);
    assert.equal(r.json.veredicto.estado, 'indicacao');
    assert.equal(r.json.veredicto.variante, 'a');
  });

  await t.test('A/B: amostra pequena nao declara vencedor; encerrar pede confirmacao e nao mexe no prompt', async () => {
    const exp = (await call('GET', '/api/esc/ab/ativa')).json.experiencia;
    const antesPrompt = (await getSettings()).sales_prompt;
    const g1 = await esc.toolImpl('esc_encerrar_experiencia', { id: exp.id }, { turn: 1, userMessage: '' });
    assert.equal(g1.needs_confirmation, true);
    assert.equal((await call('GET', '/api/esc/ab/ativa')).json.experiencia.ativa, true); // nada mudou
    const g2 = await esc.toolImpl('esc_encerrar_experiencia', { id: exp.id, confirm: true, conclusao: 'teste' }, { turn: 2, userMessage: 'sim' });
    assert.equal(g2.ok, true);
    assert.equal((await db('SELECT ativa FROM esc_experiencias WHERE id=$1', [exp.id])).rows[0].ativa, false);
    assert.equal(await esc.instrucaoVariante({ id: 1 }), null); // sem experiencia ativa
    assert.equal((await getSettings()).sales_prompt, antesPrompt);

    await call('POST', '/api/esc/ab', { nome: 'Nova', variantes: [{ id: 'x', instrucao: 'variante x aqui' }, { id: 'y', instrucao: 'variante y aqui' }] });
    const pequena = (await call('GET', '/api/esc/ab/ativa')).json;
    assert.equal(pequena.veredicto.estado, 'amostra_pequena');
    assert.equal(pequena.veredicto.variante, null);
    assert.ok((await db("SELECT 1 FROM audit_log WHERE action='esc_encerrar_experiencia'")).rows.length >= 1);
  });

  await t.test('e-mail: fila, supressao, limite, intervalo, janela e linha de saida', async () => {
    await call('PUT', '/api/esc/config', { esc_ativo: true, esc_email_ativo: true });
    const q = await call('POST', '/api/esc/email/enfileirar', {
      itens: [
        { id: '1', nome: 'Maria', email: 'maria@empresa.ao', negocio: 'Restauração' },
        { id: '2', nome: 'Sem email', email: 'isto-nao-e-email' },
        { id: '3', nome: 'Maria outra vez', email: 'MARIA@empresa.ao' },
        { id: '4', nome: 'Joao', email: 'joao@empresa.ao', assunto: 'Assunto do app', corpo: 'Olá João, texto já escrito na app. Como gere os pedidos?' },
        { id: '5', nome: 'Rui', email: 'rui@empresa.ao' },
      ],
    });
    assert.deepEqual(q.json, { colocados: 3, suprimidos: 0, repetidos: 1, invalidos: 1 });

    await call('POST', '/api/esc/email/suprimir', { email: 'rui@empresa.ao', motivo: 'pediu para sair' });
    assert.equal((await db("SELECT estado FROM esc_email_fila WHERE email='rui@empresa.ao'")).rows[0].estado, 'suprimido');
    assert.equal((await call('POST', '/api/esc/email/enfileirar', { itens: [{ email: 'rui@empresa.ao' }] })).json.suprimidos, 1);

    janela = false;
    await esc.tick();
    assert.equal(enviados.length, 0); // fora da janela
    janela = true;
    await call('PUT', '/api/esc/config', { esc_email_ativo: false });
    await esc.tick();
    assert.equal(enviados.length, 0); // desligado
    await call('PUT', '/api/esc/config', { esc_email_ativo: true });
    await setSetting('queue_paused', true);
    await esc.tick();
    assert.equal(enviados.length, 0); // "parar tudo" tambem trava o e-mail
    await setSetting('queue_paused', false);

    await esc.tick();
    assert.equal(enviados.length, 1);
    assert.equal(enviados[0].to, 'maria@empresa.ao');
    assert.ok(enviados[0].text.includes(emailMod.LINHA_SAIDA), 'linha de saida em falta');
    assert.match(enviados[0].text, /https:\/\/backend\.exemplo\.app\/esc\/sair\?e=/);
    assert.ok(enviados[0].headers['List-Unsubscribe']);
    assert.equal(groqChamadas.length >= 1, true); // o texto da Maria foi escrito pela IA

    await esc.tick();
    assert.equal(enviados.length, 1); // intervalo ainda nao passou

    await db("UPDATE esc_email_fila SET enviado_em = now() - interval '20 minutes' WHERE estado='enviado'");
    await esc.tick();
    assert.equal(enviados.length, 2);
    assert.equal(enviados[1].to, 'joao@empresa.ao');
    assert.match(enviados[1].subject, /Assunto do app/); // texto vindo da app respeitado
    assert.ok(enviados[1].text.includes(emailMod.LINHA_SAIDA));

    // limite diario: com limite 2 e 2 enviados hoje, nao envia mais
    await call('POST', '/api/esc/email/enfileirar', { itens: [{ email: 'ana@empresa.ao', nome: 'Ana' }] });
    await call('PUT', '/api/esc/config', { esc_email_limite_dia: 2 });
    await db("UPDATE esc_email_fila SET enviado_em = now() - interval '20 minutes' WHERE estado='enviado'");
    await esc.tick();
    assert.equal(enviados.length, 2);
    await call('PUT', '/api/esc/config', { esc_email_limite_dia: 30 });

    // supressao a meio: quem sai da lista nao recebe, mesmo ja estando na fila
    await call('POST', '/api/esc/email/suprimir', { email: 'ana@empresa.ao' });
    await esc.tick();
    assert.equal(enviados.length, 2);
    assert.equal((await db("SELECT estado FROM esc_email_fila WHERE email='ana@empresa.ao'")).rows[0].estado, 'suprimido');

    const e = await call('GET', '/api/esc/email/estado');
    assert.equal(e.json.enviados_hoje, 2);
    assert.equal(e.json.smtp_configurado, true);
    assert.equal(e.json.ligacao_sair, true);
  });

  await t.test('e-mail: falhas do SMTP e da IA ficam registadas e podem repetir-se', async () => {
    await call('POST', '/api/esc/email/enfileirar', { itens: [{ email: 'falha@empresa.ao', nome: 'F', assunto: 'Assunto ok', corpo: 'Corpo suficientemente comprido para passar.' }] });
    await db("UPDATE esc_email_fila SET enviado_em = now() - interval '20 minutes' WHERE estado='enviado'");
    smtpFalha = true;
    await esc.tick();
    smtpFalha = false;
    const row = (await db("SELECT id, estado, erro FROM esc_email_fila WHERE email='falha@empresa.ao'")).rows[0];
    assert.equal(row.estado, 'falhou');
    assert.match(row.erro, /SMTP 535/);
    assert.equal((await call('POST', `/api/esc/email/${row.id}/repetir`)).status, 200);
    assert.equal((await db('SELECT estado FROM esc_email_fila WHERE id=$1', [row.id])).rows[0].estado, 'pendente');

    await call('POST', '/api/esc/email/enfileirar', { itens: [{ email: 'ia@empresa.ao', nome: 'IA' }] });
    await call('POST', `/api/esc/email/${row.id}/cancelar`);
    groqFalha = true;
    await db("UPDATE esc_email_fila SET enviado_em = now() - interval '20 minutes' WHERE estado='enviado'");
    await esc.tick();
    groqFalha = false;
    assert.equal((await db("SELECT estado FROM esc_email_fila WHERE email='ia@empresa.ao'")).rows[0].estado, 'falhou');
  });

  await t.test('ligacao de saida: assinada, confirma e suprime', async () => {
    const link = emailMod.linkSair('https://backend.exemplo.app', 'cliente@empresa.ao', 'segredo-de-teste');
    const path = link.replace('https://backend.exemplo.app', '');
    const g = await call('GET', path, undefined, 'sem-token-necessario');
    assert.equal(g.status, 200);
    assert.match(g.txt, /Confirmar saída/);
    assert.equal((await db("SELECT 1 FROM esc_email_supressao WHERE email='cliente@empresa.ao'")).rows.length, 0); // GET nao suprime
    assert.equal((await call('POST', path.replace(/t=[0-9a-f]{32}/, 't=' + '0'.repeat(32)))).status, 400);
    assert.equal((await call('POST', path)).status, 200);
    assert.equal((await db("SELECT 1 FROM esc_email_supressao WHERE email='cliente@empresa.ao'")).rows.length, 1);
  });

  await t.test('ferramentas do agente: configurar pede confirmacao e fica em audit', async () => {
    await call('PUT', '/api/esc/config', { esc_ordenar_por_score: false });
    const g1 = await esc.toolImpl('esc_configurar', { ordenar_por_score: true }, { turn: 10, userMessage: '' });
    assert.equal(g1.needs_confirmation, true);
    assert.equal((await getSettings()).esc_ordenar_por_score, false);
    const g2 = await esc.toolImpl('esc_configurar', { ordenar_por_score: true, confirm: true }, { turn: 11, userMessage: 'sim' });
    assert.equal(g2.ok, true);
    assert.equal((await getSettings()).esc_ordenar_por_score, true);
    assert.ok((await db("SELECT 1 FROM audit_log WHERE action='esc_configurar'")).rows.length >= 1);
    assert.equal(await esc.toolImpl('nao_existe', {}, {}), undefined);
    const est = await esc.toolImpl('esc_email_estado', {}, {});
    assert.equal(typeof est.enviados_hoje, 'number');
  });
});
