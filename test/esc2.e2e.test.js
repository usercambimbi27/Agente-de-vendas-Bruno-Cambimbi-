process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Etapa E (Parte 2) com Postgres REAL; Groq e envio simulados. Nao depende do server.js fundido
// (usa so initDb() para criar as tabelas base).
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/esc2.e2e.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const TZ = 'Africa/Luanda';
const CRITERIOS = ['pesquisa', 'investigacao', 'escuta', 'valor', 'objecoes', 'compromisso', 'integridade'];

test('Etapa E parte 2: avaliacao, treino, melhor hora e pos-venda', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async (t) => {
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'esc2_test_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;
  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';

  const srv = require('../server.js');
  await srv.initDb();
  const db = (text, params) => srv.pool.query(text, params);
  const esc = require('../modules/esc');

  const getSettings = async () => {
    const { rows } = await db('SELECT key, value FROM settings');
    const s = { queue_paused: false };
    for (const r of rows) s[r.key] = r.value;
    return s;
  };
  const setSetting = (k, v) => db('INSERT INTO settings(key, value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]);
  const audit = (actor, action, args, result) => db('INSERT INTO audit_log(actor, action, args, result) VALUES($1,$2,$3::jsonb,$4::jsonb)', [actor, action, JSON.stringify(args ?? null), JSON.stringify(result ?? null)]);
  const blockedReason = (lead) => (lead.status === 'opted_out' ? 'opted_out; nao envio' : lead.status === 'cancelled' ? 'cancelado; nao envio' : null);

  const cfg = { janela: true, winStart: '00:00', winEnd: '23:59', dailyLimit: 500 };
  const envios = [];
  const proibidos = { sendLead: 0, generateOutreach: 0 };
  const deps = {
    db, getSettings, setSetting, audit, blockedReason,
    groq: async (msgs) => {
      const sys = msgs[0].content;
      if (sys.includes('formador de vendas rigoroso')) {
        return { content: JSON.stringify({ criterios: Object.fromEntries(CRITERIOS.map((id) => [id, { pontos: id === 'objecoes' ? 0 : 2, justificacao: 'Justificação de ' + id }])), resumo: 'Resumo.' }) };
      }
      if (sys.includes('Propões melhorias')) {
        return { content: JSON.stringify({ resumo: 'Melhorar objeções.', alteracoes: [{ problema: 'Cede no preço', mudanca: 'Perguntar o orçamento antes de falar de preço' }], bloco_para_acrescentar: 'Quando o cliente disser que está caro, pergunta primeiro o que está a comparar e só depois fala de valor.' }) };
      }
      if (sys.includes('Fazes de CLIENTE')) return { content: 'Está caro para mim.' };
      if (sys.includes('TAREFA AGORA')) return { content: 'Olá, obrigado por confiar em nós. Qualquer dúvida estamos aqui.' };
      return { content: '?' };
    },
    agentSystem: () => 'SYS',
    confirmGate: (_acao, a) => (a.confirm === true ? { proceed: true } : { stop: { needs_confirmation: true, summary: 'resumo' } }),
    scheduleFrom: () => ({ winStart: cfg.winStart, winEnd: cfg.winEnd, dailyLimit: cfg.dailyLimit, intervalMin: 1 }),
    inWindow: () => cfg.janela,
    C: { tz: TZ },
    sendManual: async (t2, body, count) => {
      const br = blockedReason(t2.lead);
      if (br) return { ok: false, error: br };
      envios.push({ phone: t2.phone, body, count });
      await db("INSERT INTO messages(lead_id, direction, source, body, counts_in_limit) VALUES($1,'out','manual',$2,$3)", [t2.lead.id, body, count]);
      return { ok: true, lead_id: t2.lead.id };
    },
    sendLead: async () => { proibidos.sendLead++; return { ok: false }; },
    generateOutreach: async () => { proibidos.generateOutreach++; return ''; },
  };
  await esc.migrate(db);
  await esc.migrate(db);
  esc.init(deps);

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(500).json({ error: e.message }));
  app.use('/api', (req, res, next) => (req.get('x-app-token') === 'tok' ? next() : res.sendStatus(401)));
  esc.mount(app, wrap);
  const api = http.createServer(app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'x-app-token': 'tok' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const tool = (name, a, ctx = { turn: 1, userMessage: '' }) => esc.toolImpl(name, a, ctx);

  t.after(async () => {
    api.close();
    await srv.pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await admin.end();
  });

  let tel = 0;
  const novoLead = async (c = {}) => {
    const phone = '2449' + String(20000000 + tel++);
    const { rows } = await db('INSERT INTO leads(phone, name, business, status, sent_at) VALUES($1,$2,$3,$4,$5) RETURNING id', [phone, c.name || 'Lead ' + tel, c.business || null, c.status || 'pending', c.sent_at || null]);
    return rows[0].id;
  };
  const conversa = async (n, c = {}) => {
    const id = await novoLead({ status: 'replied', sent_at: new Date().toISOString(), ...c });
    for (let i = 0; i < n; i++) {
      await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [id, i % 2 === 0 ? 'out' : 'in', i % 2 === 0 ? 'campaign' : 'whatsapp', `mensagem ${i}`]);
    }
    return id;
  };

  await t.test('tudo desligado por defeito e as tabelas da parte 2 existem', async () => {
    const e = await call('GET', '/api/esc/estado');
    assert.equal(e.json.config.esc_hora_ativo, false);
    assert.equal(e.json.config.esc_posvenda_ativo, false);
    for (const tb of ['esc_avaliacoes', 'esc_propostas', 'esc_treino_sessoes', 'esc_posvenda', 'esc_posvenda_passos', 'esc_indicacoes']) {
      assert.equal((await db('SELECT to_regclass($1) AS r', [tb])).rows[0].r, tb);
    }
  });

  await t.test('avaliacao: so conversas com 6+ mensagens, e nao altera nada', async () => {
    const PROMPT = 'PROMPT ORIGINAL DE VENDAS';
    await setSetting('sales_prompt', PROMPT);
    for (let i = 0; i < 7; i++) await conversa(8);
    await conversa(4); // curta: nao elegivel
    const antes = {
      leads: (await db('SELECT id, status, message, interest, stage, memory FROM leads ORDER BY id')).rows,
      msgs: (await db('SELECT count(*)::int AS n FROM messages')).rows[0].n,
    };
    const r1 = await tool('esc_avaliar_conversas', { limite: 5 });
    assert.equal(r1.avaliadas, 5);
    assert.equal(r1.resultados[0].total, 12);
    assert.equal(r1.resultados[0].max, 14);
    assert.ok(r1.resultados[0].criterios.objecoes.justificacao.length > 3);
    const r2 = await tool('esc_avaliar_conversas', { limite: 5 });
    assert.equal(r2.avaliadas, 2);
    assert.equal((await tool('esc_avaliar_conversas', { limite: 5 })).avaliadas, 0); // nada novo para avaliar
    assert.equal((await db('SELECT count(*)::int AS n FROM esc_avaliacoes')).rows[0].n, 7);
    // nao altera nada
    const depois = {
      leads: (await db('SELECT id, status, message, interest, stage, memory FROM leads ORDER BY id')).rows,
      msgs: (await db('SELECT count(*)::int AS n FROM messages')).rows[0].n,
    };
    assert.deepEqual(depois, antes);
    assert.equal((await getSettings()).sales_prompt, PROMPT);
    const rel = (await tool('esc_ver_avaliacoes', {})).relatorio;
    assert.equal(rel.avaliacoes, 7);
    assert.equal(rel.amostra_pequena, false);
    assert.deepEqual(rel.recorrentes.map((x) => x.id), ['objecoes']);
    assert.equal((await call('GET', '/api/esc/avaliacao')).status, 200);
  });

  await t.test('proposta de melhoria: nunca muda o prompt sozinha; so com aprovacao do dono', async () => {
    const base = (await getSettings()).sales_prompt;
    const p = await tool('esc_propor_melhoria_prompt', {});
    assert.equal(p.estado, 'pendente');
    assert.equal((await getSettings()).sales_prompt, base); // proposta nao altera nada
    assert.match((await tool('esc_propor_melhoria_prompt', {})).error, /por decidir/); // so uma pendente

    // aprovar sem confirmacao: pede confirmacao e nao altera
    const g = await tool('esc_decidir_proposta', { id: p.proposta_id, decisao: 'aprovar' });
    assert.equal(g.needs_confirmation, true);
    assert.equal((await getSettings()).sales_prompt, base);

    // rejeitar nao altera e liberta uma nova proposta
    assert.equal((await call('POST', `/api/esc/avaliacao/propostas/${p.proposta_id}/rejeitar`)).status, 200);
    assert.equal((await getSettings()).sales_prompt, base);
    const p2 = await tool('esc_propor_melhoria_prompt', {});
    assert.ok(p2.proposta_id > p.proposta_id);

    // aprovar com confirmacao: ACRESCENTA ao fim, nunca substitui
    const ok = await tool('esc_decidir_proposta', { id: p2.proposta_id, decisao: 'aprovar', confirm: true });
    assert.equal(ok.estado, 'aprovada');
    const novo = (await getSettings()).sales_prompt;
    assert.ok(novo.startsWith(base));
    assert.match(novo, /AJUSTES APROVADOS PELO DONO/);
    assert.ok(novo.includes(p2.bloco_para_acrescentar));
    assert.match((await tool('esc_decidir_proposta', { id: p2.proposta_id, decisao: 'aprovar', confirm: true })).error, /aprovada/);

    // reverter volta ao prompt anterior; se o prompt mudou entretanto, recusa
    await setSetting('sales_prompt', novo + ' (editado pelo dono)');
    assert.match((await tool('esc_decidir_proposta', { id: p2.proposta_id, decisao: 'reverter', confirm: true })).error, /mudou/);
    await setSetting('sales_prompt', novo);
    assert.equal((await tool('esc_decidir_proposta', { id: p2.proposta_id, decisao: 'reverter', confirm: true })).estado, 'revertida');
    assert.equal((await getSettings()).sales_prompt, base);
    assert.ok((await db("SELECT 1 FROM audit_log WHERE action='esc_decidir_proposta'")).rows.length >= 3);
  });

  await t.test('treino: a IA faz de cliente e NADA e enviado por WhatsApp', async () => {
    const msgsAntes = (await db('SELECT count(*)::int AS n FROM messages')).rows[0].n;
    const leadsAntes = (await db('SELECT count(*)::int AS n FROM leads')).rows[0].n;
    const ini = await tool('esc_treinar', { acao: 'iniciar', perfil: 'caro', ramo: 'restauração' });
    assert.ok(ini.sessao_id);
    const r1 = await tool('esc_treinar', { acao: 'responder', sessao_id: ini.sessao_id, texto: 'Olá, sou o Bruno da KwanzaTECH. Como gere hoje os pedidos?' });
    assert.equal(r1.cliente, 'Está caro para mim.');
    await tool('esc_treinar', { acao: 'responder', sessao_id: ini.sessao_id, texto: 'Percebo. O que está a comparar?' });
    const fim = await tool('esc_treinar', { acao: 'terminar', sessao_id: ini.sessao_id });
    assert.equal(fim.max, 14);
    assert.equal(fim.total, 12);
    assert.match((await tool('esc_treinar', { acao: 'responder', sessao_id: ini.sessao_id, texto: 'ola' })).error, /terminou/);
    assert.match((await tool('esc_treinar', { acao: 'iniciar', perfil: 'agressivo' })).error, /perfil/);
    // nada saiu e nada mudou
    assert.equal(envios.length, 0);
    assert.deepEqual(proibidos, { sendLead: 0, generateOutreach: 0 });
    assert.equal((await db('SELECT count(*)::int AS n FROM messages')).rows[0].n, msgsAntes);
    assert.equal((await db('SELECT count(*)::int AS n FROM leads')).rows[0].n, leadsAntes);
    // a avaliacao do treino nao entra nas estatisticas das conversas reais
    assert.equal((await db('SELECT count(*)::int AS n FROM esc_avaliacoes')).rows[0].n, 7);
    // limite de 3 sessoes ativas
    await tool('esc_treinar', { acao: 'iniciar', perfil: 'direto' });
    await tool('esc_treinar', { acao: 'iniciar', perfil: 'formal' });
    await tool('esc_treinar', { acao: 'iniciar', perfil: 'indeciso' });
    assert.match((await tool('esc_treinar', { acao: 'iniciar', perfil: 'caro' })).error, /3 sessoes/);
  });

  await t.test('melhor hora: recomenda com amostra e prefere o ramo na sua hora, sem adiar ninguem', async () => {
    const horaAgora = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: TZ }).format(new Date()));
    const primeiraAbertura = async (ramo, hora, responde) => {
      const id = await novoLead({ business: ramo, status: 'replied', sent_at: new Date().toISOString() });
      const ts = `((date_trunc('day', now() AT TIME ZONE '${TZ}') - interval '5 days' + interval '${hora} hours' + interval '10 minutes') AT TIME ZONE '${TZ}')`;
      await db(`INSERT INTO messages(lead_id, direction, source, body, created_at) VALUES($1,'out','campaign','abertura', ${ts})`, [id]);
      if (responde) await db(`INSERT INTO messages(lead_id, direction, source, body, created_at) VALUES($1,'in','whatsapp','ola', ${ts} + interval '2 hours')`, [id]);
    };
    for (let i = 0; i < 20; i++) await primeiraAbertura('Restauração', horaAgora, i < 12);
    for (let i = 0; i < 20; i++) await primeiraAbertura('Restauração', (horaAgora + 5) % 24, i < 3);
    for (let i = 0; i < 6; i++) await primeiraAbertura('Oficina', horaAgora, true); // amostra pequena

    const r = await call('GET', '/api/esc/hora');
    const rest = r.json.ramos.find((x) => x.chave === 'restauracao');
    assert.equal(rest.recomendacao.hora, horaAgora);
    assert.equal(rest.recomendacao.taxa, 60);
    assert.equal(r.json.ramos.find((x) => x.chave === 'oficina').recomendacao, null);
    assert.equal(r.json.ativo, false);

    const a = await novoLead({ business: 'Oficina' }); // menor id
    const b = await novoLead({ business: 'Restauração' });
    await tool('esc_configurar', { ativo: true, confirm: true });
    assert.equal(await esc.escolherProximo(), null); // hora desligada e score desligado: ordem original
    await tool('esc_configurar', { hora_ativo: true, confirm: true });
    esc._partes().hora.limparCache();
    assert.equal(await esc.escolherProximo(), b); // o restaurante esta na sua hora

    // recomendacao fora da janela e ignorada: volta a ordem original (nao espera)
    cfg.winStart = horaAgora < 12 ? '14:00' : '02:00';
    cfg.winEnd = horaAgora < 12 ? '15:00' : '03:00';
    esc._partes().hora.limparCache();
    assert.equal(await esc.escolherProximo(), a);
    cfg.winStart = '00:00';
    cfg.winEnd = '23:59';
    esc._partes().hora.limparCache();

    // so escolhe entre pendentes
    await db("UPDATE leads SET status='sent' WHERE id=$1", [b]);
    assert.equal(await esc.escolherProximo(), a);
    await db("UPDATE leads SET status='opted_out' WHERE id=$1", [a]);
    assert.equal(await esc.escolherProximo(), null); // nada pendente
    await tool('esc_configurar', { hora_ativo: false });
  });

  await t.test('pos-venda: so o dono marca ganho; cada passo exige aprovacao e passa pelas guardas', async () => {
    const l1 = await novoLead({ name: 'Cliente Um', business: 'Restauração', status: 'replied' });
    const bloqueado = await novoLead({ status: 'opted_out' });
    assert.match((await tool('esc_marcar_ganho', { lead_id: bloqueado })).error, /opted_out/);
    const g = await tool('esc_marcar_ganho', { lead_id: l1, valor_aoa: 50000 });
    assert.equal(g.ok, true);
    assert.match((await tool('esc_marcar_ganho', { lead_id: l1 })).error, /ja esta/);
    const passos = async () => (await db('SELECT id, tipo, estado, texto FROM esc_posvenda_passos p WHERE posvenda_id=$1 ORDER BY id', [g.posvenda_id])).rows;
    assert.deepEqual((await passos()).map((p) => [p.tipo, p.estado]), [['boasvindas', 'agendado'], ['feedback', 'agendado']]);

    // desligado: nao prepara nada nem envia
    await esc.tick();
    assert.equal((await passos())[0].estado, 'agendado');
    await tool('esc_configurar', { posvenda_ativo: true, confirm: true });
    await esc.tick();
    let ps = await passos();
    assert.equal(ps[0].estado, 'rascunho'); // boas-vindas ja devida
    assert.equal(ps[1].estado, 'agendado'); // feedback so aos 14 dias
    assert.equal(envios.length, 0);

    // aprovar: pede confirmacao e so depois envia
    const gate = await tool('esc_posvenda_aprovar', { passo_id: ps[0].id });
    assert.equal(gate.needs_confirmation, true);
    assert.equal(envios.length, 0);

    // guardas: pausa, janela e limite diario
    await setSetting('queue_paused', true);
    assert.match((await tool('esc_posvenda_aprovar', { passo_id: ps[0].id, confirm: true })).error, /pausa/);
    await setSetting('queue_paused', false);
    cfg.janela = false;
    assert.match((await tool('esc_posvenda_aprovar', { passo_id: ps[0].id, confirm: true })).error, /janela/);
    cfg.janela = true;
    cfg.dailyLimit = 0;
    assert.match((await tool('esc_posvenda_aprovar', { passo_id: ps[0].id, confirm: true })).error, /limite/);
    cfg.dailyLimit = 500;
    assert.equal(envios.length, 0);

    // lead bloqueado depois do rascunho: nao envia
    await db("UPDATE leads SET status='opted_out' WHERE id=$1", [l1]);
    assert.match((await tool('esc_posvenda_aprovar', { passo_id: ps[0].id, confirm: true })).error, /opted_out/);
    assert.equal(envios.length, 0);
    await esc.tick(); // a guarda de saida cancela o pos-venda inteiro (so cancela)
    assert.equal((await db('SELECT estado FROM esc_posvenda WHERE id=$1', [g.posvenda_id])).rows[0].estado, 'cancelado');
    assert.ok((await passos()).every((p) => p.estado === 'cancelado' || p.estado === 'enviado'));
    await db("UPDATE leads SET status='replied' WHERE id=$1", [l1]);

    // novo cliente, fluxo completo
    const l2 = await novoLead({ name: 'Cliente Dois', business: 'Clínica', status: 'replied' });
    const g2 = await tool('esc_marcar_ganho', { lead_id: l2 });
    await esc.tick();
    const p2 = (await db('SELECT id, tipo, estado FROM esc_posvenda_passos WHERE posvenda_id=$1 ORDER BY id', [g2.posvenda_id])).rows;
    const ok = await tool('esc_posvenda_aprovar', { passo_id: p2[0].id, confirm: true });
    assert.equal(ok.ok, true);
    assert.equal(envios.length, 1);
    assert.equal(envios[0].count, true); // conta para o limite diario
    assert.equal(envios[0].phone, (await db('SELECT phone FROM leads WHERE id=$1', [l2])).rows[0].phone);
    assert.match((await tool('esc_posvenda_aprovar', { passo_id: p2[0].id, confirm: true })).error, /enviado/); // nao repete

    // feedback aos 14 dias: vence e vira rascunho (so entao)
    await db("UPDATE esc_posvenda_passos SET devido_em = now() - interval '1 hour' WHERE id=$1", [p2[1].id]);
    await esc.tick();
    assert.equal((await db('SELECT estado FROM esc_posvenda_passos WHERE id=$1', [p2[1].id])).rows[0].estado, 'rascunho');
    assert.equal((await call('POST', `/api/esc/posvenda/passos/${p2[1].id}/aprovar`, {})).status, 200);
    assert.equal(envios.length, 2);

    // indicacao: nao ha pedido sem satisfacao confirmada
    assert.equal((await db("SELECT 1 FROM esc_posvenda_passos WHERE posvenda_id=$1 AND tipo='indicacao'", [g2.posvenda_id])).rows.length, 0);
    assert.match((await tool('esc_posvenda_registar_indicacao', { lead_id: l2, nome: 'Maria', telefone: '923456789', consentimento_da_pessoa: true })).error, /satisfeitos/);
    assert.match((await tool('esc_posvenda_satisfacao', { lead_id: l2, satisfacao: 'talvez' })).error, /invalida/);
    await tool('esc_posvenda_satisfacao', { lead_id: l2, satisfacao: 'satisfeito' });
    await esc.tick();
    const ind = (await db("SELECT id, estado FROM esc_posvenda_passos WHERE posvenda_id=$1 AND tipo='indicacao'", [g2.posvenda_id])).rows[0];
    assert.equal(ind.estado, 'rascunho');
    assert.equal((await tool('esc_posvenda_aprovar', { passo_id: ind.id, confirm: true })).ok, true);
    assert.equal(envios.length, 3);
  });

  await t.test('indicacoes: nunca sem consentimento; guardar nao cria lead nem contacta', async () => {
    const l3 = await novoLead({ name: 'Cliente Tres', status: 'replied' });
    const g3 = await tool('esc_marcar_ganho', { lead_id: l3 });
    await tool('esc_posvenda_satisfacao', { lead_id: l3, satisfacao: 'satisfeito' });
    const leadsAntes = (await db('SELECT count(*)::int AS n FROM leads')).rows[0].n;
    const enviosAntes = envios.length;
    for (const c of [false, undefined, null, 'sim']) {
      assert.match((await tool('esc_posvenda_registar_indicacao', { lead_id: l3, nome: 'Maria', telefone: '923456789', consentimento_da_pessoa: c })).error, /consentimento/);
    }
    assert.equal((await db('SELECT count(*)::int AS n FROM esc_indicacoes')).rows[0].n, 0);
    const ok = await tool('esc_posvenda_registar_indicacao', { lead_id: l3, nome: 'Maria', telefone: '923 456 789', consentimento_da_pessoa: true });
    assert.equal(ok.ok, true);
    assert.equal((await db('SELECT telefone FROM esc_indicacoes')).rows[0].telefone, '244923456789');
    assert.equal((await db('SELECT count(*)::int AS n FROM leads')).rows[0].n, leadsAntes); // nao cria lead
    assert.equal(envios.length, enviosAntes); // nao contacta
    // a propria base recusa consentimento falso
    await assert.rejects(() => db("INSERT INTO esc_indicacoes(posvenda_id, nome, telefone, consentimento) VALUES($1,'x','244900000000',FALSE)", [g3.posvenda_id]));

    // insatisfeito: o pedido de indicacao fica saltado
    const l4 = await novoLead({ name: 'Cliente Quatro', status: 'replied' });
    const g4 = await tool('esc_marcar_ganho', { lead_id: l4 });
    await tool('esc_posvenda_satisfacao', { lead_id: l4, satisfacao: 'satisfeito' });
    await tool('esc_posvenda_satisfacao', { lead_id: l4, satisfacao: 'insatisfeito' });
    assert.equal((await db("SELECT estado FROM esc_posvenda_passos WHERE posvenda_id=$1 AND tipo='indicacao'", [g4.posvenda_id])).rows[0].estado, 'saltado');
  });

  await t.test('audit e rotas protegidas', async () => {
    for (const a of ['esc_marcar_ganho', 'esc_posvenda_aprovar', 'esc_posvenda_satisfacao', 'esc_posvenda_registar_indicacao', 'esc_avaliar_conversas', 'esc_propor_melhoria_prompt']) {
      assert.ok((await db('SELECT 1 FROM audit_log WHERE action=$1', [a])).rows.length >= 1, a);
    }
    const sem = await fetch(base + '/api/esc/posvenda');
    assert.equal(sem.status, 401);
    assert.equal((await call('GET', '/api/esc/posvenda')).status, 200);
    assert.equal((await call('GET', '/api/esc/avaliacao/propostas')).status, 200);
  });
});
