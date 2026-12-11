// Testes da logica pura da Etapa C (sem base de dados nem rede): node --test test/fch_logica.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../modules/fch_logica');
const { gerarPdf } = require('../modules/fch_pdf');

const H = { dias: [1, 2, 3, 4, 5], inicio: '08:00', fim: '17:00' };
const base = { horario: H, duracaoMin: 30, margemMin: 0, antecedenciaMin: 120, diasAFrente: 10 };
// quarta-feira, 9 dez 2026, 11:00 em Luanda (10:00 UTC)
const AGORA = new Date('2026-12-09T10:00:00Z');

test('horas de Luanda: UTC+1 e conversao ida e volta', () => {
  const p = L.paraLuanda(new Date('2026-12-09T23:30:00Z'));
  assert.deepEqual([p.d, p.h, p.mi], [10, 0, 30]);
  assert.equal(L.deLuanda(2026, 12, 10, 0, 30).toISOString(), '2026-12-09T23:30:00.000Z');
});

test('slots: respeitam antecedencia, horario e fins de semana', () => {
  const s = L.gerarSlots({ ...base, agora: AGORA, ocupados: [], max: 500 });
  assert.equal(L.formatarHora(s[0]), '13:00'); // 11:00 + 2h
  for (const x of s) {
    const p = L.paraLuanda(x);
    assert.ok([1, 2, 3, 4, 5].includes(p.dow), 'so dias uteis');
    const m = p.h * 60 + p.mi;
    assert.ok(m >= 480 && m + 30 <= 1020, 'dentro do horario');
  }
  assert.ok(!s.some((x) => L.paraLuanda(x).dow === 6 || L.paraLuanda(x).dow === 0));
});

test('horario ocupado nunca e proposto (com e sem margem)', () => {
  const ocupado = { start: '2026-12-10T08:00:00Z', end: '2026-12-10T09:00:00Z' }; // 09:00-10:00 em Luanda
  for (const margemMin of [0, 15]) {
    const s = L.gerarSlots({ ...base, margemMin, agora: AGORA, ocupados: [ocupado], max: 500 });
    const b0 = new Date(ocupado.start).getTime() - margemMin * 60000;
    const b1 = new Date(ocupado.end).getTime() + margemMin * 60000;
    for (const x of s) {
      const a0 = x.getTime();
      assert.ok(!(a0 < b1 && a0 + 30 * 60000 > b0), `slot ${L.formatarSlot(x)} sobrepoe-se (margem ${margemMin})`);
    }
  }
});

test('pausa de almoco nao gera slots', () => {
  const s = L.gerarSlots({ ...base, horario: { ...H, pausa_inicio: '12:30', pausa_fim: '13:30' }, agora: AGORA, ocupados: [], max: 500 });
  assert.ok(!s.some((x) => ['12:30', '13:00'].includes(L.formatarHora(x))));
});

test('escolherPropostas: dois horarios, o segundo noutro dia', () => {
  const s = L.gerarSlots({ ...base, agora: AGORA, ocupados: [], max: 500 });
  const d = L.escolherPropostas(s, 2);
  assert.equal(d.length, 2);
  assert.notEqual(L.paraLuanda(d[0]).d, L.paraLuanda(d[1]).d);
  assert.deepEqual(L.escolherPropostas([s[0]], 2), [s[0]]);
  assert.deepEqual(L.escolherPropostas([], 2), []);
});

test('slotValido so aceita horarios calculados', () => {
  const s = L.gerarSlots({ ...base, agora: AGORA, ocupados: [], max: 50 });
  assert.ok(L.slotValido(s[3], s));
  assert.ok(!L.slotValido('2026-12-09T14:07:00Z', s));
  assert.ok(!L.slotValido('lixo', s));
});

test('formatarSlot em portugues', () => {
  assert.equal(L.formatarSlot(new Date('2026-12-10T08:00:00Z')), 'quinta-feira, 10 de dezembro, às 09:00');
});

test('horario: validacao', () => {
  assert.ok(L.normalizarHorario(H).ok);
  assert.ok(!L.normalizarHorario({ dias: [], inicio: '08:00', fim: '17:00' }).ok);
  assert.ok(!L.normalizarHorario({ dias: [1], inicio: '17:00', fim: '08:00' }).ok);
  assert.ok(!L.normalizarHorario({ dias: [9], inicio: '8h', fim: '17:00' }).ok);
});

test('lembrete: esperar, enviar, descartar', () => {
  const ini = new Date('2026-12-10T10:00:00Z');
  assert.equal(L.estadoLembrete(new Date('2026-12-10T08:30:00Z'), ini, 60), 'esperar');
  assert.equal(L.estadoLembrete(new Date('2026-12-10T09:00:00Z'), ini, 60), 'enviar');
  assert.equal(L.estadoLembrete(new Date('2026-12-10T09:59:00Z'), ini, 60), 'enviar');
  assert.equal(L.estadoLembrete(new Date('2026-12-10T10:00:00Z'), ini, 60), 'descartar');
  assert.equal(L.estadoLembrete(new Date('2026-12-10T11:00:00Z'), ini, 60), 'descartar');
});

test('supervisao: off, quentes, todos', () => {
  assert.equal(L.deveReter('off', 'quente'), false);
  assert.equal(L.deveReter('quentes', 'quente'), true);
  assert.equal(L.deveReter('quentes', 'morno'), false);
  assert.equal(L.deveReter('todos', 'frio'), true);
  assert.equal(L.deveReter(undefined, 'quente'), false);
});

const CAT = [
  { nome: 'Agente de IA para WhatsApp', descricao: 'Atendimento 24/7', preco_aoa: 450000 },
  { nome: 'Formação da equipa', descricao: '', preco_aoa: 75000 },
];

test('catalogo: ids unicos, precos inteiros, erros claros', () => {
  const r = L.normalizarCatalogo(CAT);
  assert.ok(r.ok);
  assert.deepEqual(r.itens.map((i) => i.id), ['agente-de-ia-para-whatsapp', 'formacao-da-equipa']);
  assert.ok(!L.normalizarCatalogo([{ nome: 'X', preco_aoa: 10.5 }]).ok);
  assert.ok(!L.normalizarCatalogo([{ nome: '', preco_aoa: 10 }]).ok);
  assert.ok(!L.normalizarCatalogo('x').ok);
  const dup = L.normalizarCatalogo([{ nome: 'A', preco_aoa: 1 }, { nome: 'A', preco_aoa: 2 }]);
  assert.deepEqual(dup.itens.map((i) => i.id), ['a', 'a-2']);
});

test('proposta: preco vem sempre do catalogo; item desconhecido e recusado', () => {
  const cat = L.normalizarCatalogo(CAT).itens;
  const m = L.montarItensProposta([{ id: 'agente-de-ia-para-whatsapp', qtd: 1, preco_aoa: 1 }, { id: 'formacao-da-equipa', qtd: 2 }], cat);
  assert.ok(m.ok);
  assert.equal(m.itens[0].preco_aoa, 450000); // o "preco_aoa: 1" do pedido e ignorado
  assert.equal(m.total_aoa, 450000 + 150000);
  assert.ok(!L.montarItensProposta([{ id: 'inventado' }], cat).ok);
  assert.ok(!L.montarItensProposta([{ id: 'formacao-da-equipa', qtd: 0 }], cat).ok);
  assert.ok(!L.montarItensProposta([], cat).ok);
});

test('contemPreco apanha precos, moeda e percentagens', () => {
  for (const t of ['custa 450000 Kz', 'por 500 mil kwanzas', 'desconto de 10%', 'AOA 200', '1500 por mês']) assert.ok(L.contemPreco(t), t);
  for (const t of ['A clínica quer responder mais depressa.', 'Atendem 24 horas', 'Têm 2 filiais']) assert.ok(!L.contemPreco(t), t);
});

test('o PDF so contem valores do catalogo', () => {
  const cat = L.normalizarCatalogo(CAT).itens;
  const m = L.montarItensProposta([{ id: 'agente-de-ia-para-whatsapp', qtd: 1 }, { id: 'formacao-da-equipa', qtd: 2 }], cat);
  const pdf = gerarPdf({
    titulo: 'KwanzaTECH', subtitulo: 'Proposta comercial', linhasTopo: ['Para: João (Clínica)'], contexto: 'Quer responder mais depressa.',
    itens: m.itens.map((i) => ({ nome: i.nome, descricao: i.descricao, qtd: i.qtd, preco: i.preco_aoa, subtotal: i.subtotal_aoa })),
    total: m.total_aoa, notas: ['Valores em kwanzas angolanos.'], formatar: L.formatarAOA,
  });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.toString('latin1').includes('%%EOF'));
  const txt = pdf.toString('latin1');
  const valores = [...txt.matchAll(/(\d[\d ]*\d|\d) Kz/g)].map((x) => x[0]);
  const permitidos = new Set([...m.itens.flatMap((i) => [L.formatarAOA(i.preco_aoa), L.formatarAOA(i.subtotal_aoa)]), L.formatarAOA(m.total_aoa)]);
  assert.ok(valores.length >= 5);
  for (const v of valores) assert.ok(permitidos.has(v), `valor fora do catalogo no PDF: ${v}`);
});

test('PDF com muitos itens ocupa mais de uma pagina e continua valido', () => {
  const itens = Array.from({ length: 15 }, (_, i) => ({ nome: 'Servico ' + i, descricao: 'Descricao longa '.repeat(30), qtd: 1, preco: 1000, subtotal: 1000 }));
  const pdf = gerarPdf({ titulo: 'K', itens, total: 15000, formatar: L.formatarAOA });
  const n = (pdf.toString('latin1').match(/\/Type \/Page /g) || []).length;
  assert.ok(n >= 2, 'paginas: ' + n);
});

test('objecoes: gatilhos e correspondencia sem acentos', () => {
  assert.deepEqual(L.normalizarGatilhos('Está caro; muito CARO ,  preço'), ['esta caro', 'muito caro', 'preco'].map(L.semAcentos));
  const objs = [
    { tipo: 'preco', ativo: true, gatilhos: ['caro', 'preco'] },
    { tipo: 'tempo', ativo: true, gatilhos: ['sem tempo', 'agora nao'] },
    { tipo: 'decisor', ativo: false, gatilhos: ['direcao'] },
  ];
  assert.equal(L.casarObjecao('Isto é muito caro e o preço não ajuda', objs).tipo, 'preco');
  assert.equal(L.casarObjecao('Agora não, estou sem tempo', objs).tipo, 'tempo');
  assert.equal(L.casarObjecao('Preciso falar com a direção', objs), null); // inativa
  assert.equal(L.casarObjecao('olá', objs), null);
});

test('formatarAOA', () => {
  assert.equal(L.formatarAOA(1234567), '1 234 567 Kz');
  assert.equal(L.formatarAOA(500), '500 Kz');
});
