// Etapa Gestao de leads (lead_) sem base de dados: node --test test/lead.puro.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const lead = require('../modules/lead.js');
const P = lead._puro;

test('as 5 ferramentas existem, tem prefixo lead_ e descricoes curtas', () => {
  assert.deepEqual(lead.TOOLS.map((t) => t.function.name), ['lead_pesquisar', 'lead_alterar_estado', 'lead_editar', 'lead_importar', 'lead_juntar']);
  for (const t of lead.TOOLS) {
    assert.equal(t.type, 'function');
    assert.ok(t.function.description.length <= 300, t.function.name + ' descricao longa');
    assert.equal(t.function.parameters.type, 'object');
  }
});

test('telefoneBase normaliza como o server.js', () => {
  assert.equal(P.telefoneBase('923 456 789'), '244923456789');
  assert.equal(P.telefoneBase('+244 923-456-789'), '244923456789');
  assert.equal(P.telefoneBase('00244923456789'), '244923456789');
  assert.equal(P.telefoneBase('12345'), '');
  assert.equal(P.telefoneBase(null), '');
  assert.deepEqual(P.formasDoNumero('244923456789').sort(), ['244923456789', '923456789']);
});

test('parseData: dia, hora local, offset e invalidas', () => {
  assert.deepEqual(P.parseData('2026-12-01'), { local: '2026-12-01' });
  assert.deepEqual(P.parseData('2026-12-01T10:30'), { local: '2026-12-01T10:30:00' });
  assert.deepEqual(P.parseData('2026-12-01T10:30:00Z'), { ts: '2026-12-01T10:30:00.000Z' });
  assert.ok(P.parseData('2026-02-31').erro);
  assert.ok(P.parseData('ontem').erro);
  assert.ok(P.parseData('2026-12-01T25:00').erro);
  assert.equal(P.parseData(null).vazio, true);
});

test('construirFiltro: parametrizado, sem texto do utilizador no SQL', () => {
  const mau = "x'; DROP TABLE leads;--";
  const f = P.construirFiltro({ texto: mau, estado: 'quente', etiqueta: 'vip', com_proposta: true, respondeu_desde: '2026-12-01', sem_resposta_desde: '2026-12-05' }, { testNumber: '244900000000', tz: 'Africa/Luanda' });
  assert.ok(!f.erro);
  assert.ok(!f.where.includes('DROP'));
  assert.ok(f.params.includes('%' + mau + '%') || f.params.some((p) => String(p).includes('DROP')));
  assert.ok(f.where.includes('l.phone <> $1'));
  assert.ok(f.where.includes('l.interest ='));
  assert.ok(f.where.includes('fch_propostas'));
  assert.ok(f.where.includes('ger_etiquetas'));
  assert.ok(f.where.includes('AT TIME ZONE'));
  const marcadores = (f.where.match(/\$\d+/g) || []).map((m) => Number(m.slice(1)));
  assert.ok(Math.max(...marcadores) <= f.params.length);
});

test('construirFiltro: vazio, estados, erros e curingas', () => {
  assert.deepEqual(P.construirFiltro({}, {}), { where: 'TRUE', params: [] });
  assert.equal(P.construirFiltro({ estado: 'pausado' }).where, 'l.agent_paused = TRUE');
  const st = P.construirFiltro({ estado: 'respondeu' });
  assert.deepEqual(st.params, ['replied']);
  assert.ok(P.construirFiltro({ estado: 'banana' }).erro);
  assert.ok(P.construirFiltro({ interesse: 'banana' }).erro);
  assert.ok(P.construirFiltro({ com_proposta: 'talvez' }).erro);
  assert.ok(P.construirFiltro({ respondeu_desde: '31/12/2026' }).erro);
  assert.ok(P.construirFiltro({ com_proposta: false }).where.startsWith('NOT EXISTS'));
  assert.equal(P.escapeLike('50%_a\\b'), '50\\%\\_a\\\\b');
  const f = P.construirFiltro({ texto: 'abc' });
  assert.equal(f.params.length, 2); // sem digitos suficientes: nao pesquisa no telefone
  assert.equal(P.construirFiltro({ texto: '923456' }).params.length, 3);
});

test('parseImportacao: formatos, invalidos, cabecalho e aspas', () => {
  const r = P.parseImportacao([
    'nome; negocio; telefone',
    'Ana Silva; Padaria Sol; 923 111 222',
    'Bruno,Oficina,+244 924 333 444',
    '"Costa, Lda"; Loja Nova; 925000111',
    '926 777 888',
    '12345',
    'Sem Numero; Loja X',
    '',
    '927111000; 928111000',
  ].join('\r\n'));
  assert.equal(r.cabecalho, true);
  assert.deepEqual(r.itens.map((i) => i.telefone), ['244923111222', '244924333444', '244925000111', '244926777888', '244927111000', '244928111000']);
  assert.equal(r.itens[0].nome, 'Ana Silva');
  assert.equal(r.itens[0].negocio, 'Padaria Sol');
  assert.equal(r.itens[2].nome, 'Costa, Lda');
  assert.equal(r.itens[3].nome, null);
  assert.equal(r.invalidos.length, 2);
  assert.deepEqual(r.invalidos.map((x) => x.motivo).sort(), ['sem telefone', 'telefone invalido']);
  assert.equal(r.total, 7 + 1); // 6 linhas uteis + a linha com 2 numeros conta dobrado
});

test('parseImportacao: nome antes ou depois do telefone, TAB, linhas vazias', () => {
  const r = P.parseImportacao('923111222\tAna\tSalao\n\n\n   \nLoja Y;924111222');
  assert.equal(r.itens.length, 2);
  assert.equal(r.itens[0].nome, 'Ana');
  assert.equal(r.itens[0].negocio, 'Salao');
  assert.equal(r.itens[1].nome, 'Loja Y');
  assert.equal(r.itens[1].telefone, '244924111222');
  assert.equal(P.parseImportacao('').total, 0);
});

test('detectarDuplicados: telefone em formatos diferentes, nome+negocio, fusao de grupos', () => {
  const d = (n) => new Date(2026, 0, n);
  const leads = [
    { id: 1, phone: '923111222', name: 'Ana', business: 'Padaria Sol', status: 'sent', created_at: d(1) },
    { id: 2, phone: '244923111222', name: 'Ana S.', business: 'Outra', status: 'pending', created_at: d(3) },
    { id: 3, phone: '244924000000', name: 'ANA', business: 'Padaria  Sol', status: 'pending', created_at: d(2) }, // nome+negocio com o 1
    { id: 4, phone: '244925000000', name: 'Rui', business: 'Oficina', status: 'pending', created_at: d(4) },
    { id: 5, phone: '244926000000', name: 'Rui', business: null, status: 'pending', created_at: d(5) }, // sem negocio: nao conta
    { id: 6, phone: '244927000000', name: 'Eva', business: 'Loja', status: 'opted_out', created_at: d(6) },
    { id: 7, phone: '244928000000', name: 'eva', business: 'LOJA', status: 'pending', created_at: d(7) },
  ];
  const g = P.detectarDuplicados(leads);
  assert.equal(g.length, 2);
  assert.equal(g[0].manter, 1); // o mais antigo
  assert.deepEqual(g[0].juntar.sort(), [2, 3]);
  assert.match(g[0].motivo, /telefone/);
  assert.match(g[0].motivo, /nome\+negocio/);
  assert.equal(g[0].bloqueio, null);
  assert.equal(g[1].manter, 6);
  assert.ok(g[1].bloqueio, 'opted_out so de um lado: nao junta');
  assert.deepEqual(P.detectarDuplicados([]), []);
});

test('mesclarLeads: estado mais restritivo, pausa, campos vazios e dossier', () => {
  const base = { id: 1, status: 'pending', agent_paused: false, name: null, business: 'Loja', memory: 'dossier A', priority: 1, last_inbound_at: null, sent_at: null, interest: null, qualificacao: null, referred_by: null };
  const dup = { id: 2, status: 'replied', agent_paused: true, name: 'Ana', business: 'Outra', memory: 'dossier B', priority: 3, last_inbound_at: new Date('2026-12-01T10:00:00Z'), sent_at: new Date('2026-11-01T10:00:00Z'), interest: 'quente', qualificacao: { x: 1 }, referred_by: 9 };
  const r = P.mesclarLeads([base, dup]);
  assert.equal(r.status, 'replied');
  assert.equal(r.set.agent_paused, true);
  assert.equal(r.set.name, 'Ana');
  assert.equal(r.set.business, undefined); // o do lead que fica prevalece
  assert.equal(r.set.interest, 'quente');
  assert.equal(r.set.priority, 3);
  assert.deepEqual(r.set.qualificacao, { x: 1 });
  assert.equal(r.set.referred_by, 9);
  assert.match(r.set.memory, /dossier A[\s\S]*dossier B/);
  assert.equal(r.set.sent_at.toISOString(), '2026-11-01T10:00:00.000Z');
  // cancelado vence um lead normal; opted_out vence tudo
  assert.equal(P.mesclarLeads([{ ...base, status: 'sent' }, { ...dup, status: 'cancelled' }]).status, 'cancelled');
  assert.equal(P.mesclarLeads([{ ...base, status: 'opted_out' }, { ...dup, status: 'opted_out' }]).status, 'opted_out');
  assert.equal(P.mesclarLeads([{ ...base, status: 'cancelled' }, { ...dup, status: 'sent' }]).status, 'cancelled');
});

test('toolImpl: nome alheio devolve undefined; sem init e etapa desligada recusam', async () => {
  assert.equal(await lead.toolImpl('seg_estado', {}, {}), undefined);
  assert.match((await lead.toolImpl('lead_pesquisar', {}, {})).error, /nao foi inicializada/);
  let consultas = 0;
  lead.init({ db: async () => { consultas++; return { rows: [] }; }, getSettings: async () => ({}) });
  for (const n of ['lead_pesquisar', 'lead_alterar_estado', 'lead_editar', 'lead_importar', 'lead_juntar']) {
    const r = await lead.toolImpl(n, { estado: 'quente', ids: [1], lead_id: 1, texto: 'x' }, {});
    assert.equal(r.error, 'a etapa Gestão de leads está desligada (lead_ativo)');
  }
  assert.equal(consultas, 0, 'desligada: nao toca na base de dados');
  lead.init({ db: async () => ({ rows: [] }), getSettings: async () => ({ lead_ativo: false }) });
  assert.match((await lead.toolImpl('lead_juntar', {}, {})).error, /desligada/);
});

test('toolImpl: validacao de argumentos antes de tocar na base (null tratado)', async () => {
  let consultas = 0;
  lead.init({ db: async () => { consultas++; return { rows: [] }; }, getSettings: async () => ({ lead_ativo: true }), C: {}, normalizePhone: P.telefoneBase });
  const t = (n, a) => lead.toolImpl(n, a, { turn: 1, userMessage: '' });
  assert.match((await t('lead_alterar_estado', { estado: 'fantastico', ids: [1] })).error, /estado invalido/);
  assert.match((await t('lead_alterar_estado', { estado: 'quente', ids: null, filtro: null })).error, /ids/);
  assert.match((await t('lead_alterar_estado', { estado: 'quente', ids: [1], filtro: { texto: 'a' } })).error, /OU/);
  assert.match((await t('lead_alterar_estado', { estado: 'quente', ids: Array.from({ length: 201 }, (_, i) => i + 1) })).error, /200/);
  assert.match((await t('lead_alterar_estado', { estado: 'quente', ids: [1, 'x'] })).error, /inteiros/);
  assert.match((await t('lead_editar', { lead_id: null })).error, /lead_id/);
  assert.match((await t('lead_editar', { lead_id: 3, nome: null, telefone: null })).error, /pelo menos um/);
  assert.match((await t('lead_importar', { texto: null })).error, /texto em falta/);
  assert.match((await t('lead_importar', { texto: Array.from({ length: 501 }, (_, i) => `92${String(1000000 + i)}`).join('\n') })).error, /maximo 500/);
  assert.match((await t('lead_juntar', { modo: 'apagar' })).error, /modo/);
  assert.match((await t('lead_pesquisar', { ordenar: 'aleatorio' })).error, /ordenar/);
  assert.match((await t('lead_pesquisar', { estado: 'banana' })).error, /estado invalido/);
  assert.equal(consultas, 0);
});
