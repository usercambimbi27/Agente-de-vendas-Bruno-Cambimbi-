// Testes unitarios da Etapa E (Parte 2): logica pura, sem base de dados nem rede.
//   node --test test/esc2.unit.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const av = require('../modules/esc_avaliacao');
const hr = require('../modules/esc_hora');
const pv = require('../modules/esc_posvenda');
const esc = require('../modules/esc');

// ---------------------------------------------------------------- avaliacao
const crit = (p) => Object.fromEntries(av.RUBRICA.map((r) => [r.id, { pontos: p, justificacao: `justificacao de ${r.id}` }]));

test('a rubrica tem 7 criterios e 14 pontos no maximo', () => {
  assert.equal(av.RUBRICA.length, 7);
  assert.deepEqual(av.RUBRICA.map((r) => r.id), ['pesquisa', 'investigacao', 'escuta', 'valor', 'objecoes', 'compromisso', 'integridade']);
});

test('parseAvaliacao soma os pontos e exige justificacao em todos os criterios', () => {
  const ok = av.parseAvaliacao(JSON.stringify({ criterios: crit(2), resumo: 'Boa conversa.' }));
  assert.equal(ok.total, 14);
  assert.equal(ok.criterios.valor.pontos, 2);
  const um = crit(1);
  um.objecoes.pontos = 0;
  assert.equal(av.parseAvaliacao(JSON.stringify({ criterios: um })).total, 6);
  assert.ok(av.parseAvaliacao('lixo').erro);
  const f = crit(1);
  f.valor.pontos = 3;
  assert.match(av.parseAvaliacao(JSON.stringify({ criterios: f })).erro, /valor/);
  const g = crit(1);
  delete g.integridade;
  assert.match(av.parseAvaliacao(JSON.stringify({ criterios: g })).erro, /integridade/);
  const h = crit(1);
  h.escuta.justificacao = '';
  assert.match(av.parseAvaliacao(JSON.stringify({ criterios: h })).erro, /escuta/);
  const d = crit(1);
  d.pesquisa.pontos = 1.5;
  assert.ok(av.parseAvaliacao(JSON.stringify({ criterios: d })).erro);
});

test('montarTranscricao ignora marcadores e rotula quem fala', () => {
  const t = av.montarTranscricao([
    { direction: 'out', body: 'Olá,   tudo bem?' },
    { direction: 'marker', body: 'nota interna' },
    { direction: 'in', body: 'sim' },
  ]);
  assert.equal(t, 'Agente: Olá, tudo bem?\nCliente: sim');
});

test('relatorio de pontos fracos: amostra pequena nao aponta recorrentes', () => {
  const pequeno = Array.from({ length: 3 }, () => ({ total: 4, criterios: crit(0) }));
  const r = av.agregarFraquezas(pequeno);
  assert.equal(r.amostra_pequena, true);
  assert.deepEqual(r.recorrentes, []);
  assert.match(r.aviso, /Amostra pequena/);
});

test('relatorio de pontos fracos: so os criterios com media baixa e amostra suficiente', () => {
  const avs = Array.from({ length: 6 }, (_, i) => {
    const c = crit(2);
    c.objecoes = { pontos: i < 5 ? 0 : 1, justificacao: 'cedeu logo no preço' };
    return { total: 11, criterios: c };
  });
  const r = av.agregarFraquezas(avs);
  assert.equal(r.amostra_pequena, false);
  assert.deepEqual(r.recorrentes.map((x) => x.id), ['objecoes']);
  assert.equal(r.criterios[0].id, 'objecoes'); // ordenado do pior para o melhor
  assert.equal(r.recorrentes[0].media, 0.17);
  assert.ok(r.recorrentes[0].exemplos.length >= 1);
  assert.equal(r.media_total, 11);
});

test('parseProposta exige alteracoes e um bloco de tamanho razoavel', () => {
  const ok = av.parseProposta(JSON.stringify({ resumo: 'x', alteracoes: [{ problema: 'cede no preço', mudanca: 'perguntar o orçamento antes' }], bloco_para_acrescentar: 'Quando o cliente disser que está caro, pergunta primeiro o que compara.' }));
  assert.equal(ok.alteracoes.length, 1);
  assert.ok(av.parseProposta(JSON.stringify({ alteracoes: [], bloco_para_acrescentar: 'x'.repeat(50) })).erro);
  assert.ok(av.parseProposta(JSON.stringify({ alteracoes: [{ problema: 'abc', mudanca: 'abc' }], bloco_para_acrescentar: 'curto' })).erro);
  assert.ok(av.parseProposta('nao e json').erro);
});

test('treino: ha 4 perfis e um perfil invalido e recusado antes de qualquer acesso a dados', async () => {
  assert.deepEqual(Object.keys(av.PERFIS_TREINO).sort(), ['caro', 'direto', 'formal', 'indeciso']);
  const m = av.create({ db: async () => { throw new Error('nao devia tocar na base'); }, getSettings: async () => ({}), C: { tz: 'Africa/Luanda' } });
  assert.match((await m.treinar({ acao: 'iniciar', perfil: 'agressivo' })).error, /perfil invalido/);
  assert.match((await m.treinar({ acao: 'iniciar', perfil: '__proto__' })).error, /perfil invalido/);
});

// ---------------------------------------------------------------- melhor hora
test('horaNaJanela', () => {
  assert.equal(hr.horaNaJanela(9, '09:00', '13:50'), true);
  assert.equal(hr.horaNaJanela(13, '09:00', '13:50'), true);
  assert.equal(hr.horaNaJanela(14, '09:00', '13:50'), false);
  assert.equal(hr.horaNaJanela(8, '09:00', '13:50'), false);
  assert.equal(hr.horaNaJanela(8, '08:30', '13:50'), true); // 08:30 toca a hora 8
});

function linhasHora(ramo, hora, n, resp) {
  return Array.from({ length: n }, (_, i) => ({ ramo, hora, dia: 2, resp: i < resp }));
}

test('agregarHora: so recomenda com amostra minima e mostra intervalo de confianca', () => {
  const rows = [
    ...linhasHora('Restauração', 10, 20, 12), // 60%
    ...linhasHora('Restauração', 11, 20, 4), // 20%
    ...linhasHora('Restauração', 12, 5, 5), // 100% mas so 5: abaixo do minimo
    ...linhasHora('Oficina', 10, 6, 6),
  ];
  const r = hr.agregarHora(rows, 15, { winStart: '09:00', winEnd: '13:50' });
  const rest = r.ramos.find((x) => x.ramo === 'Restauração');
  assert.equal(rest.recomendacao.hora, 10); // a hora 12 nao conta: 5 < 15
  assert.equal(rest.recomendacao.taxa, 60);
  assert.equal(rest.recomendacao.na_janela, true);
  assert.equal(rest.recomendacao.confianca, 'baixa'); // 20 < 2 x 15
  const of = r.ramos.find((x) => x.ramo === 'Oficina');
  assert.equal(of.recomendacao, null); // 6 envios: nenhuma hora com amostra minima
  assert.ok(rest.horas.find((h) => h.hora === 12).suficiente === false);
  assert.ok(rest.horas[0].ic95[0] < rest.horas[0].taxa && rest.horas[0].ic95[1] > rest.horas[0].taxa);
});

test('agregarHora: recomendacao fora da janela fica marcada e nao e usada', () => {
  const rows = linhasHora('Clínicas', 16, 40, 30);
  const r = hr.agregarHora(rows, 15, { winStart: '09:00', winEnd: '13:50' });
  assert.equal(r.ramos[0].recomendacao.hora, 16);
  assert.equal(r.ramos[0].recomendacao.na_janela, false);
  assert.equal(r.ramos[0].recomendacao.confianca, 'media');
});

test('preferirNaHora: so reordena, nunca remove nem adia ninguem', () => {
  const rec = new Map([
    ['restauracao', { hora: 10, na_janela: true }],
    ['clinicas', { hora: 11, na_janela: true }],
    ['padaria', { hora: 10, na_janela: false }], // fora da janela: ignorada
  ]);
  const cand = [
    { id: 1, business: 'Clínicas' },
    { id: 2, business: 'Oficina' },
    { id: 3, business: 'Restauração' },
    { id: 4, business: 'Padaria' },
    { id: 5, business: null },
  ];
  const r = hr.preferirNaHora(cand, rec, 10);
  assert.deepEqual(r.map((x) => x.id), [3, 1, 2, 4, 5]);
  assert.equal(r.length, cand.length);
  // sem ninguem na hora, a ordem original mantem-se (nao espera)
  assert.deepEqual(hr.preferirNaHora(cand, rec, 15).map((x) => x.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(hr.preferirNaHora(cand, new Map(), 10).map((x) => x.id), [1, 2, 3, 4, 5]);
});

test('horaAgora devolve uma hora valida', () => {
  const h = hr.horaAgora('Africa/Luanda');
  assert.ok(Number.isInteger(h) && h >= 0 && h <= 23);
});

// ---------------------------------------------------------------- pos-venda
test('planearPassos: boas-vindas ja e feedback aos 14 dias; indicacao nao existe de inicio', () => {
  const t0 = new Date('2026-12-01T10:00:00Z');
  const p = pv.planearPassos(t0);
  assert.deepEqual(p.map((x) => x.tipo), ['boasvindas', 'feedback']);
  assert.equal(p[0].devido_em.getTime(), t0.getTime());
  assert.equal(p[1].devido_em.toISOString(), '2026-12-15T10:00:00.000Z');
  assert.equal(pv.DIAS_FEEDBACK, 14);
});

test('o pedido de indicacao so e possivel com satisfacao confirmada e pos-venda ativo', () => {
  assert.equal(pv.podePedirIndicacao({ satisfacao: 'satisfeito', estado: 'ativo' }), true);
  assert.equal(pv.podePedirIndicacao({ satisfacao: 'neutro', estado: 'ativo' }), false);
  assert.equal(pv.podePedirIndicacao({ satisfacao: null, estado: 'ativo' }), false);
  assert.equal(pv.podePedirIndicacao({ satisfacao: 'satisfeito', estado: 'cancelado' }), false);
  assert.equal(pv.podePedirIndicacao(undefined), false);
});

test('normPhone', () => {
  assert.equal(pv.normPhone('923 456 789'), '244923456789');
  assert.equal(pv.normPhone('+244 923 456 789'), '244923456789');
  assert.equal(pv.normPhone('123'), '');
});

test('nunca se guardam contactos de terceiros sem consentimento (recusa antes de tocar na base)', async () => {
  const m = pv.create({ db: async () => { throw new Error('nao devia tocar na base'); }, getSettings: async () => ({}), audit: async () => {}, C: { tz: 'Africa/Luanda' } });
  for (const consent of [false, undefined, 'true', 1, null]) {
    const r = await m.registarIndicacao({ lead_id: 1, nome: 'Maria', telefone: '923456789', consentimento_da_pessoa: consent }, 'agent');
    assert.match(r.error, /consentimento/);
  }
});

test('aprovar um passo sem as dependencias de envio falha com mensagem clara', async () => {
  const m = pv.create({ db: async () => ({ rows: [] }), getSettings: async () => ({}), audit: async () => {}, C: { tz: 'x' } });
  await assert.rejects(() => m.aprovarPasso({ passo_id: 1 }, null, 'app'), /falta sendManual/);
});

// ---------------------------------------------------------------- entrada
test('config da Parte 2 desligada por defeito e validada', () => {
  const c = esc.lerConfig({});
  assert.equal(c.esc_hora_ativo, false);
  assert.equal(c.esc_posvenda_ativo, false);
  assert.equal(c.esc_amostra_min_hora, 15);
  assert.deepEqual(esc.validarConfig({ esc_hora_ativo: true, esc_posvenda_ativo: false }).valores, { esc_hora_ativo: true, esc_posvenda_ativo: false });
  assert.ok(esc.validarConfig({ esc_amostra_min_hora: 1 }).erros.length);
  assert.ok(esc.validarConfig({ esc_posvenda_ativo: 'sim' }).erros.length);
});

test('ferramentas da Parte 2: prefixo esc_, sem repetidos e as que enviam pedem confirmacao', () => {
  const nomes = esc.TOOLS.map((t) => t.function.name);
  assert.equal(new Set(nomes).size, nomes.length);
  for (const n of ['esc_avaliar_conversas', 'esc_ver_avaliacoes', 'esc_propor_melhoria_prompt', 'esc_decidir_proposta', 'esc_treinar', 'esc_melhor_hora', 'esc_marcar_ganho', 'esc_posvenda_aprovar', 'esc_posvenda_registar_indicacao']) {
    assert.ok(nomes.includes(n), n);
  }
  const aprovar = esc.TOOLS.find((t) => t.function.name === 'esc_posvenda_aprovar');
  assert.ok(aprovar.function.parameters.properties.confirm);
  const decidir = esc.TOOLS.find((t) => t.function.name === 'esc_decidir_proposta');
  assert.ok(decidir.function.parameters.properties.confirm);
});
