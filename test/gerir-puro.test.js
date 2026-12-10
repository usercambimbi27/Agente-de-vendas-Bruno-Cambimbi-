// Testes da Etapa D que não precisam de base de dados: node --test test/gerir-puro.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../modules/gerir.js');

const TZ = 'Africa/Luanda';

test('partesLocais e localParaUtc usam o fuso de Luanda (UTC+1)', () => {
  const p = g.partesLocais(TZ, new Date('2026-12-09T13:30:00Z'));
  assert.deepEqual(p, { data: '2026-12-09', hhmm: '14:30', diaSemana: 3 });
  assert.equal(g.localParaUtc('2026-12-10T10:00', TZ).toISOString(), '2026-12-10T09:00:00.000Z');
  assert.equal(g.localParaUtc('2026-12-10 00:30', TZ).toISOString(), '2026-12-09T23:30:00.000Z');
  assert.equal(g.localParaUtc('2026-02-31T10:00', TZ), null);
  assert.equal(g.localParaUtc('amanhã às 10', TZ), null);
  assert.equal(g.localParaUtc('2026-12-10T25:00', TZ), null);
});

test('semanaIso', () => {
  assert.equal(g.semanaIso('2026-12-11'), '2026-S50');
  assert.equal(g.semanaIso('2027-01-01'), '2026-S53');
  assert.equal(g.semanaIso('2026-01-01'), '2026-S01');
});

test('validarConfig aceita só chaves e tipos conhecidos', () => {
  const ok = g.validarConfig({ ger_ativo: true, ger_relatorio_hora: '14:00', ger_voz_conversa_min: 10 });
  assert.deepEqual(ok.erros, []);
  assert.deepEqual(ok.valores, { ger_ativo: true, ger_relatorio_hora: '14:00', ger_voz_conversa_min: 10 });
  const mau = g.validarConfig({ ger_ativo: 'sim', ger_relatorio_hora: '25:00', queue_paused: true, ger_voz_conversa_min: 0 });
  assert.equal(mau.erros.length, 4);
  assert.deepEqual(mau.valores, {});
  const lim = g.validarConfig({ ger_limites_dia: { 'whisper-large-v3-turbo': { pedidos: 2000, segundos: 28800 } } });
  assert.deepEqual(lim.erros, []);
  assert.equal(g.validarConfig({ ger_limites_dia: { 'x; DROP TABLE': { pedidos: 1 } } }).erros.length, 1);
  assert.equal(g.validarConfig({ ger_limites_dia: { m: { pedidos: -1 } } }).erros.length, 1);
});

test('PADROES: tudo desligado por defeito', () => {
  assert.equal(g.PADROES.ger_ativo, false);
  assert.equal(g.PADROES.ger_relatorio_whatsapp, false);
});

test('limitarFrases corta em 6 frases e tira markdown', () => {
  const t = '**Bom dia.** Um. Dois! Três? Quatro. Cinco. Seis. Sete.';
  assert.equal(g.limitarFrases(t, 6), 'Bom dia. Um. Dois! Três? Quatro. Cinco.');
  assert.equal(g.limitarFrases('sem ponto final', 6), 'sem ponto final');
});

test('urlSegura só aceita caminhos internos', () => {
  assert.equal(g.urlSegura('/?ger_relatorio=3'), '/?ger_relatorio=3');
  assert.equal(g.urlSegura('https://mau.example'), '/');
  assert.equal(g.urlSegura('//mau.example'), '/');
  assert.equal(g.urlSegura('javascript:alert(1)'), '/');
});

test('limparCabecalhos guarda só os limites da Groq', () => {
  const h = new Headers({ 'x-ratelimit-remaining-requests': '99', 'set-cookie': 'a', 'retry-after': '2' });
  assert.deepEqual(g.limparCabecalhos(h), { 'retry-after': '2', 'x-ratelimit-remaining-requests': '99' });
  assert.deepEqual(g.limparCabecalhos({ 'X-RateLimit-Limit-Requests': '100' }), { 'x-ratelimit-limit-requests': '100' });
});

test('CSV: separador ;, aspas e proteção contra fórmulas', () => {
  const csv = g.paraCsv(['a', 'b'], [{ a: 'x;y', b: '=1+1' }, { a: 'diz "olá"', b: null }]);
  assert.equal(csv, '\ufeffa;b\r\n"x;y";\'=1+1\r\n"diz ""olá""";\r\n');
});

test('avaliarQuota: alerta aos 80% e mede minutos de conversa de voz', () => {
  const cfg = { ...g.PADROES };
  const hoje = [
    { modelo: 'canopylabs/orpheus-v1-english', tipo: 'tts', chamadas: 81, caracteres: 1000 },
    { modelo: 'whisper-large-v3-turbo', tipo: 'stt', chamadas: 5, segundos_cobrados: 50 },
  ];
  const r = g.avaliarQuota({ hoje, cabecalhos: [], cfg });
  const pedidosTts = r.medidas.find((m) => m.modelo === 'canopylabs/orpheus-v1-english' && m.dim === 'pedidos');
  assert.equal(pedidosTts.usado, 81);
  assert.ok(r.alertas.some((a) => a.chave === 'q80:canopylabs/orpheus-v1-english:pedidos' && a.voz));
  // restam 19 pedidos de voz: 19/6 = 3 minutos, menos do que os 10 pedidos
  assert.equal(r.minutosVoz, 3);
  assert.ok(r.alertas.some((a) => a.chave === 'conversa'));
});

test('avaliarQuota: cabeçalhos da Groq de hoje mandam nos pedidos; sem uso de voz não há alerta de conversa', () => {
  const cfg = { ...g.PADROES };
  const r = g.avaliarQuota({
    hoje: [{ modelo: 'openai/gpt-oss-120b', tipo: 'chat', chamadas: 3, tokens_in: 100, tokens_out: 50 }],
    cabecalhos: [{ modelo: 'openai/gpt-oss-120b', hoje: true, cabecalhos: { 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-requests': '100' } }],
    cfg,
  });
  const p = r.medidas.find((m) => m.modelo === 'openai/gpt-oss-120b' && m.dim === 'pedidos');
  assert.equal(p.usado, 900);
  assert.equal(p.fonte, 'groq');
  assert.ok(r.alertas.some((a) => a.chave === 'q80:openai/gpt-oss-120b:pedidos' && !a.voz));
  assert.ok(!r.alertas.some((a) => a.chave === 'conversa'));
});

test('validarCopia recusa ficheiros estranhos', () => {
  assert.equal(g.validarCopia({ sistema: 'prospectazap', versao: 1, leads: [{ id: 1 }] }), null);
  assert.match(g.validarCopia({ versao: 1 }), /não é uma cópia/);
  assert.match(g.validarCopia({ sistema: 'prospectazap', versao: 1, leads: {} }), /não é uma lista/);
  assert.match(g.validarCopia({ sistema: 'prospectazap', versao: 1, leads: [{ 'id; drop': 1 }] }), /coluna/);
});

test('ferramentas do agente têm o prefixo ger_', () => {
  for (const f of g.FERRAMENTAS) assert.match(f.function.name, /^ger_/);
});
