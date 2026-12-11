// Testes unitarios das guardas da Etapa B (sem base de dados, sem rede): node --test test/seg.unit.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const seg = require('../modules/seg.js');

const TZ = 'Africa/Luanda';
const L = seg.LIMIARES_DEFAULT;

test('configDe: tudo desligado por defeito e chaves invalidas voltam ao default', () => {
  const c = seg.configDe({});
  assert.equal(c.ativo, false);
  for (const k of ['aquecimento', 'monitor', 'variacao', 'semLinks', 'limites']) assert.equal(c[k], false, k);
  // as funcoes so ligam com o interruptor geral
  assert.equal(seg.configDe({ seg_aquecimento_ativo: true }).aquecimento, false);
  assert.equal(seg.configDe({ seg_ativo: true, seg_aquecimento_ativo: true }).aquecimento, true);
  assert.deepEqual(seg.configDe({ seg_rampa: [10, 'x'] }).rampa, [10, 20, 30, 40]);
  assert.deepEqual(seg.configDe({ seg_rampa: [5, 6] }).rampa, [5, 6]);
  assert.equal(seg.configDe({ seg_variacao_limiar: 5 }).limiar, 0.99);
});

test('rampa: 10, 20, 30, 40 e mantem o ultimo valor', () => {
  const base = { rampa: [10, 20, 30, 40], inicio: '2026-12-01', ultimoEnvio: '2026-12-09', paradoDias: 7 };
  const dia = (hoje) => seg.calcularRampa({ ...base, hoje });
  assert.deepEqual([dia('2026-12-01').dia, dia('2026-12-01').limite], [1, 10]);
  assert.deepEqual([dia('2026-12-02').dia, dia('2026-12-02').limite], [2, 20]);
  assert.deepEqual([dia('2026-12-03').dia, dia('2026-12-03').limite], [3, 30]);
  assert.deepEqual([dia('2026-12-04').dia, dia('2026-12-04').limite], [4, 40]);
  assert.equal(dia('2026-12-09').limite, 40, 'depois do fim mantem 40');
});

test('rampa: sem data de inicio comeca hoje; inicio no futuro conta como dia 1', () => {
  const r = seg.calcularRampa({ rampa: [10, 20], inicio: null, hoje: '2026-12-09', ultimoEnvio: null, paradoDias: 7 });
  assert.equal(r.dia, 1);
  assert.equal(r.inicio, '2026-12-09');
  assert.equal(r.mudou, true);
  const f = seg.calcularRampa({ rampa: [10, 20], inicio: '2026-12-20', hoje: '2026-12-09', ultimoEnvio: null, paradoDias: 7 });
  assert.equal(f.dia, 1);
});

test('rampa: recomeca se o numero ficou parado MAIS de 7 dias (7 dias exatos nao recomeca)', () => {
  const base = { rampa: [10, 20, 30, 40], inicio: '2026-11-01', paradoDias: 7 };
  const sete = seg.calcularRampa({ ...base, hoje: '2026-12-09', ultimoEnvio: '2026-12-02' });
  assert.equal(sete.recomecou, false);
  assert.equal(sete.limite, 40);
  const oito = seg.calcularRampa({ ...base, hoje: '2026-12-09', ultimoEnvio: '2026-12-01' });
  assert.equal(oito.recomecou, true);
  assert.equal(oito.dia, 1);
  assert.equal(oito.limite, 10);
  assert.equal(oito.inicio, '2026-12-09');
});

test('limiteEfetivo: minimo entre o limite do dono e a rampa; nunca sobe o limite do dono', () => {
  assert.equal(seg.limiteEfetivo({ diario: 100, rampa: 30 }), 30);
  assert.equal(seg.limiteEfetivo({ diario: 20, rampa: 40 }), 20, 'dono definiu 20: a rampa nao sobe');
  assert.equal(seg.limiteEfetivo({ diario: 20 }), 20);
  assert.equal(seg.limiteEfetivo({ diario: 20, rampa: 40, fator: 0.5 }), 10);
  assert.equal(seg.limiteEfetivo({ diario: 1, rampa: 1, fator: 0.5 }), 1, 'nunca arredonda para zero um limite positivo');
  assert.equal(seg.limiteEfetivo({ diario: 0, rampa: 10 }), 0);
  for (let d = 1; d <= 200; d += 7) for (const r of [null, 5, 10, 500]) for (const f of [1, 0.5]) {
    assert.ok(seg.limiteEfetivo({ diario: d, rampa: r, fator: f }) <= d, `d=${d} r=${r} f=${f}`);
  }
});

test('datas: fuso de Luanda e dias da semana', () => {
  // 2026-12-09 e quarta-feira (3)
  assert.equal(seg.diaSemana(new Date('2026-12-09T12:00:00Z'), TZ), 3);
  assert.equal(seg.diaSemana(new Date('2026-12-13T12:00:00Z'), TZ), 0);
  // 23:30 UTC de terca ja e quarta em Luanda (UTC+1)
  assert.equal(seg.dataISO(new Date('2026-12-08T23:30:00Z'), TZ), '2026-12-09');
  assert.equal(seg.diaAtivo(new Date('2026-12-13T12:00:00Z'), TZ, [1, 2, 3, 4, 5]), false);
  assert.equal(seg.diaAtivo(new Date('2026-12-09T12:00:00Z'), TZ, [1, 2, 3, 4, 5]), true);
  assert.equal(seg.diasEntre('2026-12-01', '2026-12-09'), 8);
});

test('jitter: determinista, dentro de +-20% e nunca abaixo de 1 minuto', () => {
  const a = seg.jitterFactor(1765300000000, 20);
  assert.equal(a, seg.jitterFactor(1765300000000, 20));
  const vistos = new Set();
  for (let i = 0; i < 500; i++) {
    const f = seg.jitterFactor(1765300000000 + i * 977, 20);
    assert.ok(f >= 0.8 && f <= 1.2, String(f));
    vistos.add(Math.round(f * 100));
  }
  assert.ok(vistos.size > 10, 'varia de verdade');
  assert.equal(seg.jitterFactor(5, 0), 1);
  assert.ok(seg.intervaloComJitter(15, 1765300000000, 20) >= 12 * 60000);
  assert.ok(seg.intervaloComJitter(15, 1765300000000, 20) <= 18 * 60000);
  assert.equal(seg.intervaloComJitter(1, 42, 50) >= 60000, true);
});

test('similaridade: mensagens quase iguais passam o limiar de 0,8; diferentes nao', () => {
  const a = 'Ola Ana, sou o Bruno da KwanzaTECH. Ajudamos lojas a atender clientes no WhatsApp a qualquer hora. Como gere hoje o atendimento? Se nao for prioridade, diga-me.';
  const quase = 'Ola Carla, sou o Bruno da KwanzaTECH. Ajudamos lojas a atender clientes no WhatsApp a qualquer hora. Como gere hoje o atendimento? Se nao for prioridade, diga-me.';
  const outra = 'Boa tarde! A KwanzaTECH cria agentes de IA para escolas. Como e que acompanham hoje os exercicios dos alunos fora das aulas? Posso mostrar um exemplo.';
  assert.ok(seg.similaridade(a, quase) >= 0.8, String(seg.similaridade(a, quase)));
  assert.ok(seg.similaridade(a, outra) < 0.2);
  assert.equal(seg.similaridade(a, a), 1);
  assert.equal(seg.similaridade('', a), 0);
  assert.equal(seg.similaridade('', ''), 0);
  const m = seg.maxSimilaridade(quase, [outra, a]);
  assert.equal(m.indice, 1);
  assert.ok(m.valor >= 0.8);
  assert.deepEqual(seg.maxSimilaridade('x', []), { valor: 0, indice: -1 });
});

test('similaridade: acentos e maiusculas nao enganam', () => {
  assert.equal(seg.similaridade('Olá, Não quero NADA hoje obrigado', 'ola nao quero nada hoje obrigado'), 1);
});

test('links: detetar, remover e manter', () => {
  const t = 'Veja o nosso trabalho em https://kwanzatech.ao/casos e fale connosco via wa.me/244923000001, sem compromisso.';
  assert.equal(seg.temLinks(t), true);
  assert.equal(seg.temLinks('Sem ligacoes aqui.'), false);
  const sem = seg.removerLinks(t);
  assert.equal(seg.temLinks(sem), false);
  assert.ok(!sem.includes('kwanzatech.ao'));
  assert.ok(!/ {2}/.test(sem));
  assert.equal(seg.mantemLinks(t, t + ' Obrigado.'), true);
  assert.equal(seg.mantemLinks(t, 'Fale connosco.'), false);
  assert.equal(seg.mantemLinks('Sem links', 'Qualquer coisa'), true);
});

test('palavras de saida e denuncia: sem acentos, palavra inteira', () => {
  assert.equal(seg.contemPalavra('Por favor PAREM de me chatear', ['parem']), true);
  assert.equal(seg.contemPalavra('Isto e spam!', ['spam']), true);
  assert.equal(seg.contemPalavra('Estou a preparar o stand', ['parar']), false, 'nao apanha dentro de outra palavra');
  assert.equal(seg.contemPalavra('Deixem-me em paz', ['deixem-me em paz']), true);
  assert.equal(seg.contemPalavra('Não quero', ['nao quero']), true);
  assert.equal(seg.contemPalavra('qualquer coisa', []), false);
  assert.equal(seg.contemPalavra('(a+b)', ['(a+b)']), true, 'caracteres especiais nao rebentam a regex');
});

test('classificarEntrada usa o STOP_RE atual e as palavras novas', () => {
  const stopRe = /\b(parar|pare|stop|n[aã]o quero|remover|cancelar|n[aã]o me contactem)\b/i;
  const cfg = { stopRe, palavrasSaida: ['deixem-me em paz'], palavrasDenuncia: ['spam', 'denunciar', 'bloquear', 'parem'] };
  assert.deepEqual(seg.classificarEntrada('Não quero, obrigado', cfg), { saida: true, denuncia: false });
  assert.deepEqual(seg.classificarEntrada('Deixem-me em paz', cfg), { saida: true, denuncia: false });
  assert.deepEqual(seg.classificarEntrada('Vou denunciar isto como spam', cfg), { saida: false, denuncia: true });
  assert.deepEqual(seg.classificarEntrada('Parem de me enviar spam, vou bloquear', cfg), { saida: false, denuncia: true });
  assert.deepEqual(seg.classificarEntrada('Boa tarde, tenho interesse', cfg), { saida: false, denuncia: false });
});

test('bloqueio: normalizacao e correspondencia (telefone, prefixo, ramo)', () => {
  const np = (x) => { const d = String(x).replace(/\D/g, ''); return d.length === 9 && d.startsWith('9') ? '244' + d : d.length >= 11 ? d : ''; };
  assert.deepEqual(seg.normalizarBloqueio({ tipo: 'telefone', valor: '923 000 001' }, np), { tipo: 'telefone', valor: '244923000001' });
  assert.ok(seg.normalizarBloqueio({ tipo: 'telefone', valor: '12' }, np).erro);
  assert.deepEqual(seg.normalizarBloqueio({ tipo: 'prefixo', valor: '+244 92' + '3' }, np), { tipo: 'prefixo', valor: '244923' });
  assert.ok(seg.normalizarBloqueio({ tipo: 'prefixo', valor: '24' }, np).erro);
  assert.deepEqual(seg.normalizarBloqueio({ tipo: 'ramo', valor: 'Política ' }, np), { tipo: 'ramo', valor: 'politica' });
  assert.ok(seg.normalizarBloqueio({ tipo: 'outro', valor: 'x' }, np).erro);
  assert.ok(seg.normalizarBloqueio({ tipo: 'ramo', valor: 'a'.repeat(100) }, np).erro);

  const lista = [
    { tipo: 'telefone', valor: '244923000001' },
    { tipo: 'prefixo', valor: '244999' },
    { tipo: 'ramo', valor: 'politica' },
  ];
  assert.equal(seg.corresponde(lista, { phone: '244923000001' }).tipo, 'telefone');
  assert.equal(seg.corresponde(lista, { phone: '244923000002' }), null);
  assert.equal(seg.corresponde(lista, { phone: '244999123456' }).tipo, 'prefixo');
  assert.equal(seg.corresponde(lista, { phone: '244923000009', business: 'Partido de Política Local' }).tipo, 'ramo');
  assert.equal(seg.corresponde(lista, { phone: '244923000009', business: 'Loja de roupa' }), null);
  assert.equal(seg.corresponde(lista, { phone: '244923000009' }), null, 'sem ramo nao apanha por ramo');
  assert.equal(seg.corresponde([], { phone: '244923000001' }), null, 'lista vazia nao bloqueia ninguem');
  assert.match(seg.textoBloqueio(lista[0]), /nao envio/);
});

test('ehFalhaWaha: so erros da WAHA/rede contam, nao os da IA', () => {
  assert.equal(seg.ehFalhaWaha('WAHA 500: boom'), true);
  assert.equal(seg.ehFalhaWaha('fetch failed'), true);
  assert.equal(seg.ehFalhaWaha('connect ECONNREFUSED 127.0.0.1:3000'), true);
  assert.equal(seg.ehFalhaWaha('The operation was aborted due to timeout'), true);
  assert.equal(seg.ehFalhaWaha('Groq 429: rate limit'), false);
  assert.equal(seg.ehFalhaWaha('lead cancelado'), false);
  assert.equal(seg.ehFalhaWaha(''), false);
});

test('falhasSeguidas: so conta o fim da sequencia', () => {
  const f = (t) => ({ t, ok: false });
  const o = (t) => ({ t, ok: true });
  assert.equal(seg.falhasSeguidas([]), 0);
  assert.equal(seg.falhasSeguidas([f(1), f(2), f(3)]), 3);
  assert.equal(seg.falhasSeguidas([f(1), f(2), o(3)]), 0);
  assert.equal(seg.falhasSeguidas([o(1), f(2), f(3)]), 2);
  assert.equal(seg.falhasSeguidas([f(5), o(1), f(3)]), 2, 'ordena por tempo: ok(1), falha(3), falha(5)');
  const dez = Array.from({ length: 10 }, (_, i) => f(i + 1));
  assert.equal(seg.falhasSeguidas([o(0), ...dez]), 10);
});

test('avaliarRisco: baixo, medio e alto com os limiares por defeito', () => {
  const zero = { falhas24h: 0, seguidas: 0, enviados24h: 0, enviados7d: 0, saidas24h: 0, saidas7d: 0, denuncias24h: 0, denuncias7d: 0, semEntrega: null };
  assert.equal(seg.avaliarRisco(zero, L).nivel, 'baixo');
  assert.deepEqual(seg.avaliarRisco(zero, L).motivos, []);

  // falhas
  assert.equal(seg.avaliarRisco({ ...zero, falhas24h: 2 }, L).nivel, 'baixo');
  assert.equal(seg.avaliarRisco({ ...zero, falhas24h: 3 }, L).nivel, 'medio');
  assert.equal(seg.avaliarRisco({ ...zero, falhas24h: 10, seguidas: 10 }, L).nivel, 'alto');
  assert.equal(seg.avaliarRisco({ ...zero, seguidas: 10 }, L).nivel, 'alto');
  const a = seg.avaliarRisco({ ...zero, falhas24h: 10, seguidas: 10 }, L);
  assert.ok(a.motivos.some((m) => /10 falhas/.test(m.texto)));

  // taxa de "nao quero": precisa de 20 enviados
  assert.equal(seg.avaliarRisco({ ...zero, enviados7d: 19, saidas7d: 19 }, L).nivel, 'baixo', 'poucos dados');
  assert.equal(seg.avaliarRisco({ ...zero, enviados7d: 40, saidas7d: 1 }, L).nivel, 'baixo');
  assert.equal(seg.avaliarRisco({ ...zero, enviados7d: 40, saidas7d: 2 }, L).nivel, 'medio', '5%');
  assert.equal(seg.avaliarRisco({ ...zero, enviados7d: 40, saidas7d: 4 }, L).nivel, 'alto', '10%');

  // denuncias
  assert.equal(seg.avaliarRisco({ ...zero, denuncias24h: 1 }, L).nivel, 'medio');
  assert.equal(seg.avaliarRisco({ ...zero, denuncias24h: 3 }, L).nivel, 'alto');

  // sem entrega confirmada (so com dados suficientes)
  assert.equal(seg.avaliarRisco({ ...zero, semEntrega: { enviados: 5, sem: 5 } }, L).nivel, 'baixo');
  assert.equal(seg.avaliarRisco({ ...zero, semEntrega: { enviados: 10, sem: 3 } }, L).nivel, 'medio');
  assert.equal(seg.avaliarRisco({ ...zero, semEntrega: { enviados: 10, sem: 6 } }, L).nivel, 'alto');

  // o pior nivel ganha; limiares configuraveis
  assert.equal(seg.avaliarRisco({ ...zero, falhas24h: 3, denuncias24h: 3 }, L).nivel, 'alto');
  assert.equal(seg.avaliarRisco({ ...zero, falhas24h: 3 }, { ...L, falhas_medio: 5 }).nivel, 'baixo');
  assert.equal(seg.avaliarRisco({ ...zero, falhas24h: 3 }, { ...L, falhas_alto: 3 }).nivel, 'alto');
});

test('decidirAcoes: pausa so no alto, alerta so quando sobe, nunca ha retoma', () => {
  const d = (nivelAnterior, nivelNovo, filaPausada = false) => seg.decidirAcoes({ nivelAnterior, nivelNovo, filaPausada });
  assert.deepEqual(d('baixo', 'baixo'), { pausar: false, alertar: false, desceu: false, fator: 1 });
  assert.deepEqual(d('baixo', 'medio'), { pausar: false, alertar: true, desceu: false, fator: 0.5 });
  assert.deepEqual(d('medio', 'medio'), { pausar: false, alertar: false, desceu: false, fator: 0.5 });
  assert.deepEqual(d('medio', 'alto'), { pausar: true, alertar: true, desceu: false, fator: 0.5 });
  assert.deepEqual(d('alto', 'alto', true), { pausar: false, alertar: false, desceu: false, fator: 0.5 });
  assert.equal(d('baixo', 'alto', true).pausar, false, 'fila ja em pausa: nao volta a pausar');
  assert.equal(d('alto', 'baixo', true).desceu, true);
  assert.equal(d(undefined, 'baixo').alertar, false);
  for (const ant of seg.NIVEIS) for (const nov of seg.NIVEIS) for (const p of [true, false]) {
    assert.ok(!('retomar' in d(ant, nov, p)), 'nunca existe acao de retomar');
  }
});

test('janelas: o marco do dono limita as contagens', () => {
  const agora = Date.parse('2026-12-09T12:00:00Z');
  const sem = seg.janelas(agora, null);
  assert.equal(sem.desde24.toISOString(), '2026-12-08T12:00:00.000Z');
  assert.equal(sem.desde7.toISOString(), '2026-12-02T12:00:00.000Z');
  const com = seg.janelas(agora, '2026-12-09T10:00:00Z');
  assert.equal(com.desde24.toISOString(), '2026-12-09T10:00:00.000Z');
  assert.equal(com.desde7.toISOString(), '2026-12-09T10:00:00.000Z');
  const antigo = seg.janelas(agora, '2026-11-01T00:00:00Z');
  assert.equal(antigo.desde24.toISOString(), '2026-12-08T12:00:00.000Z');
});

test('idDeEnvio: formatos de resposta da WAHA', () => {
  assert.equal(seg.idDeEnvio({ id: 'true_244923@c.us_ABC' }), 'true_244923@c.us_ABC');
  assert.equal(seg.idDeEnvio({ id: { _serialized: 'true_244923@c.us_XYZ' } }), 'true_244923@c.us_XYZ');
  assert.equal(seg.idDeEnvio({}), null);
  assert.equal(seg.idDeEnvio(null), null);
});

test('o modulo nunca retoma a fila nem escreve fora das tabelas seg_', () => {
  const src = require('node:fs').readFileSync(require.resolve('../modules/seg.js'), 'utf8');
  assert.ok(!/setSetting\(\s*'queue_paused'\s*,\s*false/.test(src), 'nao pode retomar a fila');
  const tabelas = [...src.matchAll(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+(?!SET\b)(\w+)/g)].map((m) => m[1]);
  const permitidas = new Set(['seg_eventos', 'seg_bloqueio', 'alerts', 'leads']);
  for (const t of tabelas) assert.ok(permitidas.has(t), 'tabela inesperada: ' + t);
});
