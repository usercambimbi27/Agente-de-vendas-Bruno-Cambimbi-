// Testes unitarios da Etapa E (Parte 1): logica pura, sem base de dados nem rede.
//   node --test test/esc.unit.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../modules/esc_util');
const sc = require('../modules/esc_score');
const ab = require('../modules/esc_ab');
const em = require('../modules/esc_email');
const esc = require('../modules/esc');

// ---------------------------------------------------------------- util
test('norm tira acentos e maiusculas', () => {
  assert.equal(u.norm('  Clínica   DENTÁRIA '), 'clinica dentaria');
  assert.equal(u.norm(null), '');
});

test('wilson e teste z', () => {
  const [lo, hi] = u.wilson(10, 100);
  assert.ok(lo < 0.1 && hi > 0.1 && lo > 0.05 && hi < 0.18);
  assert.deepEqual(u.wilson(0, 0), [0, 1]);
  assert.ok(u.twoPropZ(30, 50, 10, 50) > 3);
  assert.equal(u.twoPropZ(5, 0, 5, 10), 0);
});

test('limparTexto remove markdown e emojis', () => {
  assert.equal(u.limparTexto('**Olá** _mundo_ \u{1F600}', 100), 'Olá mundo');
  assert.equal(u.limparTexto('abcdef', 3), 'abc');
});

// ---------------------------------------------------------------- score
const perfil = sc.normalizarPerfil({ ramos: ['Restauração', 'Clínicas'], cidades: ['Huambo', 'Luanda'], sinais: ['whatsapp', 'delivery', 'marcações'] });
const histVazio = sc.construirHistorico([], 10);

test('score mostra os fatores e soma certo', () => {
  const lead = { id: 1, name: 'Sabor do Huambo', business: 'Restauração', brief: 'faz delivery por WhatsApp' };
  const r = sc.scoreLead(lead, perfil, histVazio);
  const por = Object.fromEntries(r.fatores.map((f) => [f.id, f.pontos]));
  assert.equal(por.ramo, 35);
  assert.equal(por.cidade, 20);
  assert.equal(por.sinais, 20);
  assert.equal(por.historico, 0);
  assert.equal(r.score, 75);
  assert.equal(r.fatores.length, 4);
  assert.ok(r.fatores.every((f) => typeof f.detalhe === 'string' && f.detalhe.length > 0));
  assert.match(r.explicacao, /Ramo prioritário 35\/35/);
});

test('o segundo ramo da lista vale menos e ramo fora vale zero', () => {
  const a = sc.scoreLead({ id: 1, business: 'Clínica dentária' }, perfil, histVazio);
  assert.equal(a.fatores[0].pontos, 30);
  const b = sc.scoreLead({ id: 2, business: 'Oficina' }, perfil, histVazio);
  assert.equal(b.fatores[0].pontos, 0);
});

test('historico so conta com amostra minima e usa taxa suavizada', () => {
  const rows = [
    { ramo: 'restauracao', n: 40, resp: 20 },
    { ramo: 'oficina', n: 40, resp: 2 },
    { ramo: 'clinicas', n: 3, resp: 3 },
  ];
  const h = sc.construirHistorico(rows, 10);
  const boa = sc.scoreLead({ id: 1, business: 'Restauração' }, perfil, h);
  const ma = sc.scoreLead({ id: 2, business: 'Oficina' }, perfil, h);
  const pouca = sc.scoreLead({ id: 3, business: 'Clínicas' }, perfil, h);
  const f = (r) => r.fatores.find((x) => x.id === 'historico');
  assert.ok(f(boa).pontos > f(ma).pontos);
  assert.equal(f(boa).dados, true);
  assert.equal(f(pouca).pontos, 0); // 3 envios: abaixo do minimo
  assert.equal(f(pouca).dados, false);
  assert.match(f(pouca).detalhe, /sem dados suficientes/);
});

test('ordenar: score desc e id asc no empate', () => {
  const r = sc.ordenar([
    { lead: { id: 3 }, score: 10 },
    { lead: { id: 2 }, score: 50 },
    { lead: { id: 1 }, score: 50 },
  ]);
  assert.deepEqual(r.map((x) => x.lead.id), [1, 2, 3]);
});

// ---------------------------------------------------------------- A/B
const exp = { id: 7, nome: 'abertura', variantes: [{ id: 'a', instrucao: 'pergunta direta' }, { id: 'b', instrucao: 'elogio ao ramo' }] };

test('a mesma variante e sempre atribuida ao mesmo lead', () => {
  for (let id = 1; id <= 200; id++) {
    assert.equal(ab.varianteDe(exp, id).id, ab.varianteDe(exp, id).id);
  }
});

test('a atribuicao reparte os leads pelas variantes', () => {
  const c = { a: 0, b: 0 };
  for (let id = 1; id <= 1000; id++) c[ab.varianteDe(exp, id).id]++;
  assert.ok(c.a > 400 && c.b > 400, JSON.stringify(c));
});

test('a instrucao da variante leva o codigo exato', () => {
  const t = ab.instrucaoDaVariante(exp, exp.variantes[0]);
  assert.match(t, /^VARIANTE DE TESTE "a" \(experiência "abertura"\): pergunta direta/);
});

test('validarVariantes', () => {
  assert.ok(ab.validarVariantes([{ id: 'a', instrucao: 'texto valido' }]).erro);
  assert.ok(ab.validarVariantes([{ id: 'a', instrucao: 'texto valido' }, { id: 'a', instrucao: 'texto valido' }]).erro);
  assert.ok(ab.validarVariantes([{ id: 'A b', instrucao: 'texto valido' }, { id: 'b', instrucao: 'texto valido' }]).erro);
  assert.ok(ab.validarVariantes([{ id: 'a', instrucao: 'x' }, { id: 'b', instrucao: 'texto valido' }]).erro);
  assert.equal(ab.validarVariantes([{ id: 'A', instrucao: 'texto valido' }, { id: 'b', instrucao: 'texto valido' }]).variantes[0].id, 'a');
});

const T0 = Date.parse('2026-12-01T10:00:00Z');
const DIA = 86400000;
function linhas(variante, n, respondem, { idade = 5 * DIA, texto = true } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = new Date(T0 - idade).toISOString();
    out.push({
      variante,
      texto: texto ? `abertura ${variante} ${i}` : null,
      enviada: `abertura ${variante} ${i}`,
      enviada_em: t,
      primeira_resposta: i < respondem ? new Date(T0 - idade + 3600000).toISOString() : null,
      interest: i < respondem / 2 ? 'quente' : 'frio',
      status: i === n - 1 ? 'opted_out' : 'sent',
    });
  }
  return out;
}

test('amostra pequena: nunca declara vencedor', () => {
  const r = ab.agregar(exp.variantes, [...linhas('a', 10, 8), ...linhas('b', 10, 1)], T0);
  assert.equal(r.veredicto.estado, 'amostra_pequena');
  assert.equal(r.veredicto.variante, null);
  assert.match(r.variantes[0].aviso, /amostra pequena/);
  assert.equal(r.variantes[0].taxa_resposta_48h, 80);
});

test('com amostra e diferenca grande da uma indicacao, nunca um vencedor garantido', () => {
  const r = ab.agregar(exp.variantes, [...linhas('a', 40, 28), ...linhas('b', 40, 8)], T0);
  assert.equal(r.veredicto.estado, 'indicacao');
  assert.equal(r.veredicto.variante, 'a');
  assert.match(r.veredicto.texto, /não é garantia/);
  assert.equal(r.variantes[0].amostra_pequena, false);
});

test('com amostra mas sem diferenca clara nao ha vencedor', () => {
  const r = ab.agregar(exp.variantes, [...linhas('a', 40, 12), ...linhas('b', 40, 10)], T0);
  assert.equal(r.veredicto.estado, 'sem_diferenca');
  assert.equal(r.veredicto.variante, null);
});

test('envios com menos de 48 h nao entram na taxa; texto diferente e descartado', () => {
  const novos = linhas('a', 5, 5, { idade: 1 * DIA });
  const r = ab.agregar(exp.variantes, [...novos, ...linhas('a', 3, 0, { texto: false })], T0);
  const a = r.variantes.find((v) => v.id === 'a');
  assert.equal(a.a_aguardar, 5);
  assert.equal(a.maduros, 0);
  assert.equal(a.descartados, 3);
  assert.equal(a.taxa_resposta_48h, null);
});

test('resposta depois de 48 h nao conta como resposta em 48 h', () => {
  const l = linhas('a', 1, 0);
  l[0].primeira_resposta = new Date(Date.parse(l[0].enviada_em) + 49 * 3600000).toISOString();
  const a = ab.agregar(exp.variantes, l, T0).variantes[0];
  assert.equal(a.maduros, 1);
  assert.equal(a.respostas_48h, 0);
});

// ---------------------------------------------------------------- e-mail
test('normEmail valida e impede injecao de cabecalhos', () => {
  assert.equal(em.normEmail(' Geral@Empresa.AO '), 'geral@empresa.ao');
  assert.equal(em.normEmail('a@b'), '');
  assert.equal(em.normEmail('a@b.com\nBcc: x@y.com'), '');
  assert.equal(em.normEmail('a b@c.com'), '');
});

test('todo o e-mail leva a linha de saida', () => {
  const m = em.montarMensagem({ corpo: 'Olá, tudo bem?', assunto: 'Ideia', para: 'a@b.ao', de: 'x <x@y.ao>', urlSair: '' });
  assert.ok(m.text.includes(em.LINHA_SAIDA));
  assert.equal(m.headers, undefined);
  const m2 = em.montarMensagem({ corpo: 'Olá', assunto: 'Ideia\nBcc: z@z.com', para: 'a@b.ao', de: 'x', urlSair: 'https://h.app/esc/sair?e=1&t=2' });
  assert.ok(m2.text.includes('https://h.app/esc/sair'));
  assert.ok(m2.headers['List-Unsubscribe'].includes('https://h.app'));
  assert.ok(!m2.subject.includes('\n'));
});

test('token de saida: assinatura valida so para o mesmo e-mail e segredo', () => {
  const t = em.tokenSair('a@b.ao', 'segredo');
  assert.equal(em.tokenValido('A@B.ao', t, 'segredo'), true);
  assert.equal(em.tokenValido('c@b.ao', t, 'segredo'), false);
  assert.equal(em.tokenValido('a@b.ao', t, 'outro'), false);
  assert.equal(em.tokenValido('a@b.ao', 'x', 'segredo'), false);
  assert.equal(em.tokenValido('a@b.ao', t, ''), false);
  assert.equal(em.linkSair('', 'a@b.ao', 'segredo'), '');
  assert.match(em.linkSair('https://h.app/', 'a@b.ao', 'segredo'), /^https:\/\/h\.app\/esc\/sair\?e=[\w-]+&t=[0-9a-f]{32}$/);
});

test('parseEmailIA aceita JSON valido e rejeita lixo', () => {
  const ok = em.parseEmailIA('```json\n{"assunto":"Uma ideia","corpo":"Olá Maria, sou o Bruno da KwanzaTECH. Como gere hoje os pedidos?"}\n```');
  assert.equal(ok.assunto, 'Uma ideia');
  assert.equal(em.parseEmailIA('nao e json'), null);
  assert.equal(em.parseEmailIA('{"assunto":"x","corpo":"curto"}'), null);
});

// ---------------------------------------------------------------- config
test('validarConfig', () => {
  assert.deepEqual(esc.validarConfig({ esc_ativo: true, esc_email_limite_dia: 30 }).valores, { esc_ativo: true, esc_email_limite_dia: 30 });
  assert.ok(esc.validarConfig({ esc_ativo: 'sim' }).erros.length);
  assert.ok(esc.validarConfig({ esc_email_limite_dia: 500 }).erros.length);
  assert.ok(esc.validarConfig({ esc_email_intervalo_min: 1 }).erros.length);
  assert.ok(esc.validarConfig({}).erros.length);
  assert.ok(esc.validarConfig({ outra_coisa: true }).erros.length); // chaves desconhecidas nao passam
});

test('tudo desligado por defeito', () => {
  const c = esc.lerConfig({});
  assert.equal(c.esc_ativo, false);
  assert.equal(c.esc_ordenar_por_score, false);
  assert.equal(c.esc_email_ativo, false);
  assert.equal(c.esc_email_limite_dia, 30);
});

test('antes de init os hooks sao inofensivos', async () => {
  assert.equal(await esc.escolherProximo(), null);
  assert.equal(await esc.instrucaoVariante({ id: 1 }), null);
  assert.equal(await esc.toolImpl('esc_melhores', {}, {}), undefined);
  await esc.registarTexto({ id: 1 }, 'x');
});

test('todas as ferramentas e chaves levam o prefixo esc_', () => {
  for (const t of esc.TOOLS) assert.match(t.function.name, /^esc_/);
});
