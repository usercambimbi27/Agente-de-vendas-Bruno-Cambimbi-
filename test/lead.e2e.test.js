process.env.SEM_LIGAR_ETAPAS = '1'; // parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Etapa Gestao de leads (lead_) com Postgres REAL. Usa so initDb() do server.js para criar as tabelas base.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/lead.e2e.test.js
//
// Cria uma base temporaria (lead_xxxx) e apaga-a no fim.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL;

test('Etapa Gestao de leads: pesquisar, estado, editar, importar e juntar', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async () => {
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'lead_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;
  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';
  const srv = require('../server.js');
  try {
    await srv.initDb();
    const db = (text, params) => srv.pool.query(text, params);
    const lead = require('../modules/lead');

    const getSettings = async () => {
      const { rows } = await db('SELECT key, value FROM settings');
      const s = {};
      for (const r of rows) s[r.key] = r.value;
      return s;
    };
    const setSetting = (k, v) => db('INSERT INTO settings(key, value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]);
    const audit = (actor, action, args, result) => db('INSERT INTO audit_log(actor, action, args, result) VALUES($1,$2,$3::jsonb,$4::jsonb)', [actor, action, JSON.stringify(args ?? null), JSON.stringify(result ?? null)]);
    const normalizePhone = (raw) => { let d = String(raw || '').replace(/\D/g, ''); if (d.startsWith('00')) d = d.slice(2); if (d.length === 9 && d.startsWith('9')) d = '244' + d; return d.length >= 11 ? d : ''; };
    // mesmo contrato do confirmGate do server.js: 1.a chamada pede confirmacao; com confirm:true passa
    const gates = [];
    const confirmGate = (acao, a, _ctx, resumo) => { gates.push(acao); return a.confirm === true ? { proceed: true } : { stop: { needs_confirmation: true, summary: resumo } }; };
    const TESTE = '244900000000';
    const DONO = '244911111111';
    lead.init({
      db, pool: srv.pool, C: { tz: 'Africa/Luanda', testNumber: TESTE, notifyNumber: DONO },
      getSettings, setSetting, audit, confirmGate, normalizePhone,
      blockedReason: (l) => (l.status === 'opted_out' || l.status === 'cancelled' ? 'bloqueado' : null),
      raiseAlert: async () => {}, groq: async () => ({ content: '' }),
    });
    await lead.migrate(db);
    await lead.migrate(db); // idempotente (com SEM_LIGAR_ETAPAS nao liga nada)
    const T = (n, a) => lead.toolImpl(n, a, { turn: 1, userMessage: 'sim' });
    const novo = async (phone, name, business, status = 'pending', extra = {}) => {
      const { rows } = await db(
        'INSERT INTO leads(phone, name, business, status, interest, agent_paused, last_inbound_at, sent_at, created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9, now())) RETURNING id',
        [phone, name, business, status, extra.interest || null, extra.pausado || false, extra.resp || null, extra.enviado || null, extra.criado || null]);
      return rows[0].id;
    };
    const estadoDe = async (id) => (await db('SELECT status, interest, agent_paused, phone FROM leads WHERE id=$1', [id])).rows[0];
    const contar = async () => (await db('SELECT count(*)::int AS n FROM leads')).rows[0].n;

    // ---- etapa desligada recusa; nome alheio devolve undefined
    assert.equal(await T('seg_estado', {}), undefined);
    for (const n of lead.TOOLS.map((t) => t.function.name)) {
      assert.equal((await T(n, { estado: 'quente', ids: [1], lead_id: 1, texto: 'x' })).error, 'a etapa Gestão de leads está desligada (lead_ativo)');
    }
    await setSetting('lead_ativo', true);

    // ---- pesquisar com varios filtros
    const a = await novo('244923000001', 'Ana Silva', 'Padaria Sol', 'replied', { interest: 'quente', resp: '2026-12-10T10:00:00Z', enviado: '2026-12-01T10:00:00Z' });
    const b = await novo('244923000002', 'Bruno Costa', 'Oficina Costa', 'sent', { interest: 'morno', enviado: '2026-12-02T10:00:00Z' });
    const c = await novo('244923000003', 'Carla Dias', 'Salao Carla', 'sent', { interest: 'frio', resp: '2026-11-01T10:00:00Z', enviado: '2026-10-20T10:00:00Z' });
    const teste = await novo(TESTE, 'Numero de teste', 'Teste');
    await db("INSERT INTO ger_etiquetas(lead_id, etiqueta) VALUES($1,'vip'),($1,'luanda'),($2,'vip')", [a, b]);
    await db("INSERT INTO fch_propostas(lead_id, estado, itens, total_aoa) VALUES($1,'pendente','[]',1000)", [a]);
    const ids = (r) => r.leads.map((x) => x.id).sort((x, y) => x - y);

    let r = await T('lead_pesquisar', {});
    assert.equal(r.total, 3, 'o numero de teste nunca aparece');
    assert.ok(!ids(r).includes(teste));
    assert.deepEqual(ids(await T('lead_pesquisar', { texto: 'costa' })), [b]);
    assert.deepEqual(ids(await T('lead_pesquisar', { texto: '923000003' })), [c]);
    assert.equal((await T('lead_pesquisar', { texto: '%' })).total, 0, 'curingas nao apanham tudo');
    assert.deepEqual(ids(await T('lead_pesquisar', { estado: 'quente' })), [a]);
    assert.deepEqual(ids(await T('lead_pesquisar', { estado: 'sent' })), [b, c]);
    assert.deepEqual(ids(await T('lead_pesquisar', { interesse: 'frio' })), [c]);
    assert.deepEqual(ids(await T('lead_pesquisar', { etiqueta: 'VIP' })), [a, b]);
    assert.deepEqual(ids(await T('lead_pesquisar', { com_proposta: true })), [a]);
    assert.deepEqual(ids(await T('lead_pesquisar', { com_proposta: false })), [b, c]);
    assert.deepEqual(ids(await T('lead_pesquisar', { respondeu_desde: '2026-12-01' })), [a]);
    assert.deepEqual(ids(await T('lead_pesquisar', { sem_resposta_desde: '2026-12-01' })), [b, c]); // contactados e calados desde essa data
    assert.deepEqual(ids(await T('lead_pesquisar', { etiqueta: 'vip', com_proposta: false })), [b]);
    r = await T('lead_pesquisar', { limite: 1, ordenar: 'resposta' });
    assert.equal(r.total, 3);
    assert.equal(r.mostrando, 1);
    assert.equal(r.leads[0].id, a);
    assert.deepEqual(r.leads[0].etiquetas, ['luanda', 'vip']);
    assert.equal((await T('lead_pesquisar', { estado: 'banana' })).error.includes('estado invalido'), true);

    // ---- alterar estado (poucos leads: sem confirmacao)
    r = await T('lead_alterar_estado', { estado: 'quente', ids: [b, c] });
    assert.equal(r.alterados, 2);
    assert.equal((await estadoDe(b)).interest, 'quente');
    assert.equal((await estadoDe(b)).agent_paused, false);
    r = await T('lead_alterar_estado', { estado: 'ganho', ids: [a] });
    assert.deepEqual([(await estadoDe(a)).interest, (await estadoDe(a)).agent_paused], ['ganho', true]);
    r = await T('lead_alterar_estado', { estado: 'pausado', ids: [c] });
    assert.equal((await estadoDe(c)).agent_paused, true);
    assert.equal((await estadoDe(c)).interest, 'quente');
    assert.equal((await T('lead_alterar_estado', { estado: 'quente', ids: [b] })).ja_estavam, 1);
    // opted_out e cancelado nunca sao mexidos
    const oo = await novo('244923000010', 'Saiu', 'X', 'opted_out');
    const ca = await novo('244923000011', 'Cancelado', 'Y', 'cancelled');
    r = await T('lead_alterar_estado', { estado: 'quente', ids: [oo, ca] });
    assert.equal(r.alterados, 0);
    assert.equal(r.ignorados_bloqueados, 2);
    assert.deepEqual([(await estadoDe(oo)).status, (await estadoDe(oo)).interest], ['opted_out', null]);
    // o numero de teste nao e alterado por id
    assert.equal((await T('lead_alterar_estado', { estado: 'quente', ids: [teste] })).alterados, 0);
    // mais de 10 leads: confirmacao
    const lote = [];
    for (let i = 0; i < 12; i++) lote.push(await novo('2449240000' + String(i).padStart(2, '0'), 'Lote ' + i, 'Lote'));
    gates.length = 0;
    r = await T('lead_alterar_estado', { estado: 'frio', ids: lote });
    assert.equal(r.needs_confirmation, true);
    assert.deepEqual(gates, ['lead_alterar_estado']);
    assert.equal((await db("SELECT count(*)::int AS n FROM leads WHERE id = ANY($1) AND interest='frio'", [lote])).rows[0].n, 0, 'nada muda antes de confirmar');
    r = await T('lead_alterar_estado', { estado: 'frio', ids: lote, confirm: true });
    assert.equal(r.alterados, 12);
    // por filtro tambem
    r = await T('lead_alterar_estado', { estado: 'morno', filtro: { texto: 'Lote' }, confirm: true });
    assert.equal(r.alterados, 12);
    assert.match((await T('lead_alterar_estado', { estado: 'morno', ids: [a], filtro: { texto: 'x' } })).error, /OU/);

    // ---- editar
    r = await T('lead_editar', { lead_id: b, nome: 'Bruno C.', negocio: 'Oficina Nova', notas: 'Pediu orcamento' });
    assert.deepEqual(r.alterou.sort(), ['negocio', 'nome', 'notas']);
    assert.equal((await db('SELECT name FROM leads WHERE id=$1', [b])).rows[0].name, 'Bruno C.');
    assert.equal((await db("SELECT count(*)::int AS n FROM ger_notas WHERE lead_id=$1 AND autor='agent'", [b])).rows[0].n, 1);
    r = await T('lead_editar', { lead_id: b, telefone: '923 000 001' }); // ja existe no lead a
    assert.match(r.error, /lead_juntar/);
    assert.match((await T('lead_editar', { lead_id: b, telefone: '123' })).error, /invalido/);
    assert.match((await T('lead_editar', { lead_id: b, telefone: DONO })).error, /interno/);
    await db("INSERT INTO seg_bloqueio(tipo, valor) VALUES('telefone','244955000001'),('prefixo','244956')");
    assert.match((await T('lead_editar', { lead_id: b, telefone: '955000001' })).error, /bloqueio/);
    assert.match((await T('lead_editar', { lead_id: b, telefone: '956123456' })).error, /bloqueio/);
    r = await T('lead_editar', { lead_id: b, telefone: '+244 923 999 888' });
    assert.equal(r.alterou[0], 'telefone');
    assert.equal((await estadoDe(b)).phone, '244923999888');
    assert.match((await T('lead_editar', { lead_id: oo, telefone: '923777666' })).error, /opted_out/);
    assert.match((await T('lead_editar', { lead_id: 999999, nome: 'x' })).error, /nao encontrado/);

    // ---- importar
    await db("INSERT INTO seg_bloqueio(tipo, valor) VALUES('telefone','244957000001')");
    const antes = await contar();
    const msgsAntes = (await db('SELECT count(*)::int AS n FROM messages')).rows[0].n;
    r = await T('lead_importar', {
      texto: [
        'nome; negocio; telefone',
        'Novo Um; Loja Um; 925000001',
        'Novo Dois, Loja Dois, 925000002',
        '925000003',
        '925000001', // repetido no texto
        '923000001', // ja existe (lead a)
        '123', // invalido
        'Sem numero; Loja',
        '957000001', // lista de bloqueio
        '923000010', // existente e opted_out
        '956111111', // prefixo bloqueado
        DONO, // numero do dono
        TESTE, // numero de teste
      ].join('\n'),
    });
    assert.equal(r.ok, true);
    assert.equal(r.novos, 3);
    assert.equal(r.repetidos, 2);
    assert.equal(r.invalidos, 2);
    assert.equal(r.bloqueados, 5);
    assert.ok(r.exemplos_rejeitados.length > 0 && r.exemplos_rejeitados.length <= 8);
    assert.equal(await contar(), antes + 3);
    const imp = (await db("SELECT status, sent_at, name FROM leads WHERE phone IN ('244925000001','244925000002','244925000003') ORDER BY phone")).rows;
    assert.ok(imp.every((x) => x.status === 'pending' && x.sent_at === null), 'importados ficam pendentes');
    assert.equal(imp[0].name, 'Novo Um');
    assert.equal((await db('SELECT count(*)::int AS n FROM messages')).rows[0].n, msgsAntes, 'importar nao envia nada');
    // mais de 50: confirmacao
    const muitos = Array.from({ length: 60 }, (_, i) => '9260' + String(10000 + i)).join('\n');
    gates.length = 0;
    const antes2 = await contar();
    r = await T('lead_importar', { texto: muitos });
    assert.equal(r.needs_confirmation, true);
    assert.deepEqual(gates, ['lead_importar']);
    assert.equal(await contar(), antes2, 'nada importado antes de confirmar');
    r = await T('lead_importar', { texto: muitos, confirm: true });
    assert.equal(r.novos, 60);
    assert.equal(await contar(), antes2 + 60);
    // mais de 500: recusa
    const demais = Array.from({ length: 501 }, (_, i) => '9270' + String(10000 + i)).join('\n');
    assert.match((await T('lead_importar', { texto: demais, confirm: true })).error, /500/);

    // ---- juntar duplicados
    const velho = await novo('923555001', 'Dina Lopes', 'Cafe Dina', 'pending', { criado: '2026-01-01T00:00:00Z' }); // formato antigo (9 digitos)
    const rep = await novo('244923555001', 'Dina', 'Cafe Dina', 'replied', { criado: '2026-02-01T00:00:00Z', resp: '2026-12-05T10:00:00Z' });
    await db("INSERT INTO messages(lead_id, direction, body) VALUES($1,'out','ola'),($2,'in','oi'),($2,'out','bom dia')", [velho, rep]);
    await db("INSERT INTO ger_etiquetas(lead_id, etiqueta) VALUES($1,'vip'),($2,'vip'),($2,'quente')", [velho, rep]); // 'vip' colide
    await db("INSERT INTO ger_notas(lead_id, texto) VALUES($1,'nota do repetido')", [rep]);
    await db("INSERT INTO ger_tarefas(lead_id, texto, vence_em) VALUES($1,'ligar', now())", [rep]);
    await db("INSERT INTO fch_propostas(lead_id, estado, itens, total_aoa) VALUES($1,'pendente','[]',500)", [rep]);
    // outro grupo: um opted_out e outro nao (mesmo nome+negocio, numeros diferentes)
    const sai = await novo('244923555010', 'Edu Neto', 'Barbearia Edu', 'opted_out', { criado: '2026-01-01T00:00:00Z' });
    const nao = await novo('244923555011', 'Edu Neto', 'Barbearia Edu', 'pending', { criado: '2026-01-02T00:00:00Z' });
    // terceiro grupo: cancelado + normal
    const can = await novo('244923555020', 'Fatima Gil', 'Loja Fatima', 'sent', { criado: '2026-01-01T00:00:00Z' });
    const can2 = await novo('244923555021', 'Fatima Gil', 'Loja Fatima', 'cancelled', { criado: '2026-01-02T00:00:00Z' });

    r = await T('lead_juntar', { modo: 'detectar' });
    assert.equal(r.total_grupos, 3);
    const g1 = r.grupos.find((g) => g.manter === velho);
    assert.deepEqual(g1.juntar, [rep]);
    assert.match(g1.motivo, /telefone/);
    assert.ok(r.grupos.find((g) => g.manter === sai).bloqueado);
    assert.equal(await contar() > 0, true);
    assert.ok((await db('SELECT 1 FROM leads WHERE id=$1', [rep])).rowCount === 1, 'detectar nao altera nada');

    gates.length = 0;
    r = await T('lead_juntar', { modo: 'juntar' });
    assert.equal(r.needs_confirmation, true);
    assert.deepEqual(gates, ['lead_juntar']);
    assert.equal((await db('SELECT 1 FROM leads WHERE id=$1', [rep])).rowCount, 1, 'nada muda antes de confirmar');

    r = await T('lead_juntar', { modo: 'juntar', confirm: true });
    assert.equal(r.ok, true);
    assert.equal(r.grupos_juntados, 2);
    assert.equal(r.leads_removidos, 2);
    assert.ok(r.ignorados.some((x) => x.manter === sai), 'opted_out misto nao e junto');
    // grupo 1: o mais antigo fica com tudo, estado mais avancado e numero no formato canonico
    assert.equal((await db('SELECT 1 FROM leads WHERE id=$1', [rep])).rowCount, 0);
    const k = await estadoDe(velho);
    assert.equal(k.status, 'replied');
    assert.equal(k.phone, '244923555001');
    assert.equal((await db('SELECT count(*)::int AS n FROM messages WHERE lead_id=$1', [velho])).rows[0].n, 3, 'mensagens todas no lead que fica');
    assert.deepEqual((await db('SELECT etiqueta FROM ger_etiquetas WHERE lead_id=$1 ORDER BY etiqueta', [velho])).rows.map((x) => x.etiqueta), ['quente', 'vip']);
    assert.equal((await db("SELECT count(*)::int AS n FROM ger_notas WHERE lead_id=$1 AND texto='nota do repetido'", [velho])).rows[0].n, 1);
    assert.equal((await db('SELECT count(*)::int AS n FROM ger_tarefas WHERE lead_id=$1', [velho])).rows[0].n, 1);
    assert.equal((await db('SELECT count(*)::int AS n FROM fch_propostas WHERE lead_id=$1', [velho])).rows[0].n, 1);
    assert.ok((await db('SELECT last_inbound_at FROM leads WHERE id=$1', [velho])).rows[0].last_inbound_at);
    // grupo opted_out misto intacto
    assert.equal((await db('SELECT count(*)::int AS n FROM leads WHERE id = ANY($1)', [[sai, nao]])).rows[0].n, 2);
    // grupo com cancelado: fica o cancelado (mais restritivo)
    assert.equal((await db('SELECT 1 FROM leads WHERE id=$1', [can2])).rowCount, 0);
    assert.equal((await estadoDe(can)).status, 'cancelled');
    // sem duplicados: detectar so mostra o grupo bloqueado
    assert.equal((await T('lead_juntar', { modo: 'detectar' })).total_grupos, 1);

    // ---- auditoria das alteracoes
    const acoes = (await db("SELECT DISTINCT action FROM audit_log WHERE actor='agent'")).rows.map((x) => x.action);
    for (const n of ['lead_alterar_estado', 'lead_editar', 'lead_importar', 'lead_juntar']) assert.ok(acoes.includes(n), 'auditado: ' + n);
    assert.ok(!acoes.includes('lead_pesquisar'), 'pesquisar e so leitura');

    // ---- desligar de novo recusa
    await setSetting('lead_ativo', false);
    assert.match((await T('lead_pesquisar', {})).error, /desligada/);

    // ---- migrate liga a etapa na primeira vez e respeita o que o dono escolheu
    delete process.env.SEM_LIGAR_ETAPAS;
    await db("DELETE FROM settings WHERE key='lead_ativo'");
    assert.equal((await lead.migrate(db)).ligado, true);
    assert.equal((await getSettings()).lead_ativo, true);
    await setSetting('lead_ativo', false);
    await lead.migrate(db);
    assert.equal((await getSettings()).lead_ativo, false, 'o dono desligou: fica desligado');
  } finally {
    await srv.pool.end().catch(() => {});
    await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
});
