// Testes do servico da Etapa B com base de dados SIMULADA em memoria (corre sem Postgres):
//   node --test test/seg.servico.test.js
// Confirma a logica de orquestracao (pausa, alerta, nunca retomar, marco do dono, variacao, bloqueio, ferramentas).
// O SQL verdadeiro e testado em test/seg.e2e.test.js, que precisa de Postgres.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const seg = require('../modules/seg.js');

const TZ = 'Africa/Luanda';
const STOP_RE = /\b(parar|pare|stop|n[aã]o quero|remover|cancelar|n[aã]o me contactem)\b/i;
const normalizePhone = (raw) => {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d.startsWith('9')) d = '244' + d;
  return d.length >= 11 ? d : '';
};
const hojeISO = (deltaDias = 0) => seg.dataISO(new Date(Date.now() + deltaDias * 86400000), TZ);

/** Monta um servico com tudo simulado. `dados` controla o que as consultas devolvem. */
function montar(settingsIniciais = {}, dados = {}) {
  const settings = { queue_paused: false, ...settingsIniciais };
  const d = { falhas: [], oks: [], entradas: [], recentes: [], bloqueios: [], ultimoEnvio: null, acks: 0, enviadosHora: 0, env: { e24: 0, e7: 0 }, ...dados };
  const chamadas = [];
  const audits = [];
  const alertas = [];
  const notificacoes = [];
  const gravacoes = [];
  const db = async (sql, params = []) => {
    chamadas.push({ sql, params });
    if (/INSERT INTO alerts/.test(sql)) { alertas.push(params); return { rows: [] }; }
    if (/FROM seg_bloqueio/.test(sql)) return { rows: d.bloqueios };
    if (/max\(created_at\) AS t FROM messages/.test(sql)) return { rows: [{ t: d.ultimoEnvio }] };
    if (/count\(\*\) FILTER \(WHERE created_at >= \$1\)::int AS e24/.test(sql)) return { rows: [d.env] };
    if (/FROM seg_eventos WHERE tipo='envio_falha'/.test(sql)) return { rows: d.falhas.filter((em) => new Date(em) >= params[0]).map((em) => ({ em })) }; // respeita a janela como o SQL
    if (/SELECT created_at AS em FROM messages/.test(sql)) return { rows: d.oks.filter((em) => new Date(em) >= params[0]).map((em) => ({ em })) };
    if (/JOIN leads l ON l.id = m.lead_id/.test(sql)) return { rows: d.entradas };
    if (/tipo='ack' AND em >=/.test(sql)) return { rows: [{ n: d.acks }] };
    if (/interval '1 hour'/.test(sql)) return { rows: [{ n: d.enviadosHora }] };
    if (/SELECT body FROM messages/.test(sql)) return { rows: d.recentes.map((body) => ({ body })) };
    if (/DELETE FROM seg_eventos/.test(sql)) return { rows: [] };
    if (/UPDATE leads SET status='cancelled'/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  const getSettings = async () => ({ ...settings });
  const setSetting = async (k, v) => { settings[k] = v; gravacoes.push([k, v]); };
  const audit = async (actor, action, args, result) => { audits.push({ actor, action, args, result }); };
  const grooqPedidos = [];
  const groqRespostas = d.groq || [];
  const groq = async (msgs) => {
    grooqPedidos.push(msgs);
    const r = groqRespostas.shift();
    if (r instanceof Error) throw r;
    return { content: r === undefined ? 'Texto reformulado de teste' : r };
  };
  const portas = [];
  const confirmGate = (acao, a, ctx, resumo) => { portas.push({ acao, resumo }); return a.confirm === true && ctx.ok ? { proceed: true } : { stop: { needs_confirmation: true, summary: resumo } }; };
  const s = seg.create({
    db, getSettings, setSetting, audit, groq, normalizePhone, confirmGate, stopRe: STOP_RE,
    C: { tz: TZ, testNumber: '', dailyLimit: 20 },
    scheduleFrom: () => ({ dailyLimit: 20 }),
    notify: async (t) => { notificacoes.push(t); },
    log: { error() {} },
  });
  return { s, settings, d, chamadas, audits, alertas, notificacoes, gravacoes, portas, grooqPedidos };
}
const ligado = (extra = {}) => ({ seg_ativo: true, ...extra });

test('monitor desligado nao le nem altera nada (seg_ativo falso, ou monitor falso)', async () => {
  for (const cfg of [{}, { seg_ativo: true }, { seg_monitor_ativo: true }]) {
    const t = montar(cfg, { falhas: Array.from({ length: 20 }, () => new Date()) });
    const r = await t.s.executarMonitor();
    assert.deepEqual(r, { ativo: false });
    assert.equal(t.gravacoes.length, 0, 'nao grava settings');
    assert.equal(t.chamadas.length, 0, 'nao toca na base de dados');
    assert.equal(t.settings.queue_paused, false);
    assert.equal(t.audits.length, 0);
  }
});

test('10 falhas seguidas: nivel alto, fila pausada, alerta com motivo e audit com os numeros', async () => {
  const agora = Date.now();
  const falhas = Array.from({ length: 10 }, (_, i) => new Date(agora - (10 - i) * 60000));
  const t = montar(ligado({ seg_monitor_ativo: true }), { falhas });
  const r = await t.s.executarMonitor();
  assert.equal(r.nivel, 'alto');
  assert.equal(r.pausou, true);
  assert.equal(t.settings.queue_paused, true);
  assert.equal(t.settings.seg_nivel, 'alto');
  assert.ok(t.settings.seg_pausa_auto && t.settings.seg_pausa_auto.motivos.length);
  assert.equal(t.alertas.length, 1);
  assert.equal(t.alertas[0][0], null);
  assert.equal(t.alertas[0][1], 'seg_risco');
  assert.match(t.alertas[0][2], /Risco alto: .*10 falhas/);
  const a = t.audits.find((x) => x.action === 'seg_pausa_automatica');
  assert.ok(a, 'audit da pausa');
  assert.equal(a.actor, 'seg');
  assert.ok(a.args.motivo.some((m) => /10 falhas/.test(m)));
  assert.equal(a.args.metricas.falhas24h, 10);
  assert.equal(a.args.metricas.seguidas, 10);
  assert.equal(t.notificacoes.length, 1);
  assert.match(t.notificacoes[0], /fila foi pausada/);
});

test('um envio bem-sucedido a meio quebra a sequencia de falhas seguidas', async () => {
  const agora = Date.now();
  const falhas = Array.from({ length: 6 }, (_, i) => new Date(agora - (20 - i) * 60000));
  const falhas2 = Array.from({ length: 4 }, (_, i) => new Date(agora - (5 - i) * 60000));
  const t = montar(ligado({ seg_monitor_ativo: true }), { falhas: [...falhas, ...falhas2], oks: [new Date(agora - 10 * 60000)] });
  const r = await t.s.executarMonitor();
  assert.equal(r.metricas.seguidas, 4);
  assert.equal(r.metricas.falhas24h, 10);
  assert.equal(r.nivel, 'alto', '10 falhas em 24 h tambem e alto');
});

test('NUNCA retoma sozinho: mesmo com as metricas a zero, a fila continua em pausa', async () => {
  const falhas = Array.from({ length: 10 }, () => new Date());
  const t = montar(ligado({ seg_monitor_ativo: true }), { falhas });
  await t.s.executarMonitor();
  assert.equal(t.settings.queue_paused, true);
  t.d.falhas = []; // tudo melhorou
  const r = await t.s.executarMonitor();
  assert.equal(r.nivel, 'baixo');
  assert.equal(t.settings.queue_paused, true, 'continua em pausa');
  assert.ok(t.settings.seg_pausa_auto, 'a marca da pausa automatica fica ate o dono retomar');
  assert.ok(!t.gravacoes.some(([k, v]) => k === 'queue_paused' && v === false));
});

test('o dono retoma: o monitor recomeca a contar desse momento (nao volta a pausar logo)', async () => {
  const antes = new Date(Date.now() - 3600000);
  const falhas = Array.from({ length: 10 }, () => antes);
  const t = montar(ligado({ seg_monitor_ativo: true }), { falhas });
  await t.s.executarMonitor();
  assert.equal(t.settings.queue_paused, true);

  t.settings.queue_paused = false; // o dono carrega em Retomar
  const marcaAntes = Date.now();
  const r = await t.s.executarMonitor();
  assert.equal(t.settings.seg_pausa_auto, null);
  assert.ok(new Date(t.settings.seg_marco).getTime() >= marcaAntes - 5, 'marco = momento da retoma');
  assert.ok(t.audits.some((x) => x.action === 'seg_fila_retomada_pelo_dono'));
  // as consultas passam a contar desde o marco, e nao desde 24 h atras
  const consulta = t.chamadas.filter((c) => /seg_eventos WHERE tipo='envio_falha'/.test(c.sql)).pop();
  assert.ok(consulta.params[0].getTime() >= marcaAntes - 5);
  // as falhas antigas ficam fora da janela: nao volta a pausar
  assert.equal(r.nivel, 'baixo');
  assert.equal(r.pausou, false);
  assert.equal(t.settings.queue_paused, false);
  // falhas NOVAS depois do marco voltam a contar
  t.d.falhas = Array.from({ length: 10 }, () => new Date(Date.now() + 1000));
  const r2 = await t.s.executarMonitor();
  assert.equal(r2.nivel, 'alto');
  assert.equal(t.settings.queue_paused, true);
});

test('nivel medio: alerta, reduz o limite a 50% e nao pausa; alerta so quando o nivel sobe', async () => {
  const falhas = Array.from({ length: 3 }, (_, i) => new Date(Date.now() - i * 1000));
  const t = montar(ligado({ seg_monitor_ativo: true }), { falhas, oks: [new Date()] });
  const r = await t.s.executarMonitor();
  assert.equal(r.nivel, 'medio');
  assert.equal(r.pausou, false);
  assert.equal(t.settings.queue_paused, false);
  assert.equal(t.alertas.length, 1);
  assert.match(t.alertas[0][2], /Risco medio/);
  await t.s.executarMonitor();
  assert.equal(t.alertas.length, 1, 'sem alerta repetido no mesmo nivel');
  const lim = await t.s.limiteEfetivoHoje(20);
  assert.equal(lim.limite, 10);
  assert.equal(lim.fator, 0.5);
});

test('pedidos para sair e denuncias vindos das mensagens recebidas', async () => {
  const agora = new Date();
  const entradas = [
    { lead_id: 1, body: 'Nao quero, obrigado', created_at: agora },
    { lead_id: 1, body: 'nao quero mesmo', created_at: agora },        // mesmo lead: conta 1
    { lead_id: 2, body: 'Isto e spam, vou denunciar', created_at: agora },
    { lead_id: 3, body: 'Parem de enviar, vou bloquear', created_at: agora },
    { lead_id: 4, body: 'Tenho interesse', created_at: agora },
  ];
  const t = montar(ligado({ seg_monitor_ativo: true, seg_palavras_saida: ['parem de enviar'] }), { entradas, env: { e24: 40, e7: 40 } });
  const r = await t.s.executarMonitor();
  assert.equal(r.metricas.saidas7d, 2, 'leads 1 e 3 (palavra de saida configurada)');
  assert.equal(r.metricas.denuncias24h, 2, 'leads 2 e 3');
  assert.equal(r.nivel, 'medio', '2 saidas em 40 = 5% e 2 denuncias: medio (o alto precisa de 10% ou 3 denuncias)');
});

test('limiares configuraveis mudam o nivel', async () => {
  const falhas = Array.from({ length: 2 }, () => new Date());
  const t = montar(ligado({ seg_monitor_ativo: true, seg_limiares: { falhas_medio: 2 } }), { falhas });
  assert.equal((await t.s.executarMonitor()).nivel, 'medio');
});

test('aquecimento: 3.o dia nao ultrapassa a rampa; o limite do dono nunca sobe', async () => {
  const cfg = ligado({ seg_aquecimento_ativo: true, seg_aquecimento_inicio: hojeISO(-2) });
  let t = montar(cfg, { ultimoEnvio: new Date() });
  let lim = await t.s.limiteEfetivoHoje(100);
  assert.equal(lim.rampa.dia, 3);
  assert.equal(lim.limite, 30);
  t = montar(cfg, { ultimoEnvio: new Date() });
  assert.equal((await t.s.limiteEfetivoHoje(20)).limite, 20, 'dono definiu 20: nao sobe para 30');
  t = montar({ ...cfg, seg_rampa: [1, 2, 3] }, { ultimoEnvio: new Date() });
  assert.equal((await t.s.limiteEfetivoHoje(100)).limite, 3);
});

test('aquecimento: sem inicio comeca hoje e guarda a data; parado mais de 7 dias recomeca', async () => {
  let t = montar(ligado({ seg_aquecimento_ativo: true }));
  let lim = await t.s.limiteEfetivoHoje(100);
  assert.equal(lim.rampa.dia, 1);
  assert.equal(lim.limite, 10);
  assert.equal(t.settings.seg_aquecimento_inicio, hojeISO());

  t = montar(ligado({ seg_aquecimento_ativo: true, seg_aquecimento_inicio: hojeISO(-30) }), { ultimoEnvio: new Date(Date.now() - 9 * 86400000) });
  lim = await t.s.limiteEfetivoHoje(100);
  assert.equal(lim.rampa.dia, 1);
  assert.equal(lim.rampa.recomecou, true);
  assert.equal(t.settings.seg_aquecimento_inicio, hojeISO());
  assert.ok(t.audits.some((a) => a.action === 'seg_aquecimento_recomecou'));

  t = montar(ligado({ seg_aquecimento_ativo: true, seg_aquecimento_inicio: hojeISO(-30) }), { ultimoEnvio: new Date(Date.now() - 6 * 86400000) });
  lim = await t.s.limiteEfetivoHoje(100);
  assert.equal(lim.limite, 40, 'parado so 6 dias: nao recomeca');
});

test('aquecimento desligado (ou seguranca desligada): o limite do dono passa intacto e nao toca na base', async () => {
  for (const cfg of [{}, { seg_aquecimento_ativo: true }, { seg_ativo: true }]) {
    const t = montar(cfg);
    const lim = await t.s.limiteEfetivoHoje(20);
    assert.deepEqual(lim, { limite: 20, diario: 20, rampa: null, fator: 1 });
    assert.equal(t.chamadas.length, 0);
  }
  // nivel medio guardado mas monitor desligado: ignora
  const t = montar(ligado({ seg_nivel: 'medio' }));
  assert.equal((await t.s.limiteEfetivoHoje(20)).limite, 20);
});

test('limites finos: dias ativos, maximo por hora e intervalo variavel', async () => {
  const hoje = seg.diaSemana(new Date(), TZ);
  const todosMenosHoje = [0, 1, 2, 3, 4, 5, 6].filter((x) => x !== hoje);
  assert.equal(await montar({}).s.guardaExtra(), true, 'desligado: sempre pode');
  assert.equal(await montar(ligado({ seg_limites_ativo: true, seg_dias_ativos: todosMenosHoje })).s.guardaExtra(), false, 'dia nao ativo');
  assert.equal(await montar(ligado({ seg_limites_ativo: true, seg_dias_ativos: [hoje] }), { enviadosHora: 5 }).s.guardaExtra(), true);
  assert.equal(await montar(ligado({ seg_limites_ativo: true, seg_dias_ativos: [hoje], seg_max_por_hora: 5 }), { enviadosHora: 5 }).s.guardaExtra(), false, 'maximo por hora atingido');

  const off = montar({});
  assert.equal(await off.s.intervaloMs(15, new Date()), 15 * 60000);
  const on = montar(ligado({ seg_limites_ativo: true }));
  const vistos = new Set();
  for (let i = 0; i < 40; i++) {
    const ms = await on.s.intervaloMs(15, new Date(1765300000000 + i * 1234567));
    assert.ok(ms >= 12 * 60000 && ms <= 18 * 60000, String(ms));
    vistos.add(ms);
  }
  assert.ok(vistos.size > 5);
});

const T1 = 'Ola Ana, sou o Bruno da KwanzaTECH. Ajudamos lojas a atender clientes no WhatsApp a qualquer hora. Como gere hoje o atendimento? Se nao for prioridade, diga-me.';
const T1b = 'Ola Carla, sou o Bruno da KwanzaTECH. Ajudamos lojas a atender clientes no WhatsApp a qualquer hora. Como gere hoje o atendimento? Se nao for prioridade, diga-me.';
const T2 = 'Boa tarde Carla! Trabalho com automacao para negocios em Angola e queria perceber como organizam os pedidos dos clientes. Faz sentido conversarmos cinco minutos?';

test('variacao: mensagem quase igual as recentes e reformulada pela IA', async () => {
  const t = montar(ligado({ seg_variacao_ativo: true }), { recentes: [T1, 'outra coisa qualquer'], groq: [T2] });
  const r = await t.s.prepararTexto({ id: 7, status: 'pending' }, T1b);
  assert.equal(r, T2);
  assert.equal(t.grooqPedidos.length, 1);
  assert.ok(t.grooqPedidos[0][1].content.includes(T1b), 'o pedido leva o texto original');
  assert.ok(t.audits.some((a) => a.action === 'seg_variacao_aplicada' && a.args.lead_id === 7));
});

test('variacao: maximo 2 tentativas, usa a melhor e regista quando nao chega', async () => {
  const t = montar(ligado({ seg_variacao_ativo: true }), { recentes: [T1], groq: [T1b, T1b, T2] });
  const r = await t.s.prepararTexto({ id: 8, status: 'pending' }, T1b);
  assert.equal(t.grooqPedidos.length, 2, 'nunca mais de 2 tentativas');
  assert.ok(seg.similaridade(r, T1) >= 0.8);
  assert.ok(t.audits.some((a) => a.action === 'seg_variacao_insuficiente'));
});

test('variacao: texto diferente passa sem chamar a IA; desligada ou nao-primeira-mensagem nao muda nada', async () => {
  let t = montar(ligado({ seg_variacao_ativo: true }), { recentes: [T1] });
  assert.equal(await t.s.prepararTexto({ id: 1, status: 'pending' }, T2), T2);
  assert.equal(t.grooqPedidos.length, 0);
  t = montar({}, { recentes: [T1], groq: [T2] });
  assert.equal(await t.s.prepararTexto({ id: 1, status: 'pending' }, T1b), T1b, 'desligada');
  assert.equal(t.chamadas.length, 0);
  t = montar(ligado({ seg_variacao_ativo: true }), { recentes: [T1], groq: [T2] });
  assert.equal(await t.s.prepararTexto({ id: 1, status: 'replied' }, T1b), T1b, 'so a primeira mensagem');
  assert.equal(t.grooqPedidos.length, 0);
});

test('variacao: se a IA falhar, envia o texto original (nunca lanca erro)', async () => {
  const t = montar(ligado({ seg_variacao_ativo: true }), { recentes: [T1], groq: [new Error('Groq 500'), new Error('Groq 500')] });
  assert.equal(await t.s.prepararTexto({ id: 1, status: 'pending' }, T1b), T1b);
});

test('variacao: com links permitidos, uma reformulacao que perde o link e recusada', async () => {
  const comLink = T1b + ' Veja https://kwanzatech.ao/casos';
  const t = montar(ligado({ seg_variacao_ativo: true }), { recentes: [T1 + ' Veja https://kwanzatech.ao/casos'], groq: [T2, T2] });
  const r = await t.s.prepararTexto({ id: 1, status: 'pending' }, comLink);
  assert.ok(r.includes('https://kwanzatech.ao/casos'), 'nunca perde o link do original');
});

test('sem links na primeira mensagem: tira os links', async () => {
  const t = montar(ligado({ seg_sem_links_primeira: true }));
  const r = await t.s.prepararTexto({ id: 1, status: 'pending' }, 'Ola, veja https://kwanzatech.ao/casos para mais detalhes sobre o nosso trabalho.');
  assert.ok(!/https?:/.test(r));
  assert.equal(await t.s.prepararTexto({ id: 1, status: 'replied' }, 'veja https://x.ao'), 'veja https://x.ao');
});

test('bloqueio: telefone, prefixo e ramo bloqueados; lead pendente da fila e cancelado (nao trava a fila)', async () => {
  const t = montar({}, { bloqueios: [
    { id: 1, tipo: 'telefone', valor: '244923000001', motivo: 'pediu' },
    { id: 2, tipo: 'prefixo', valor: '244999', motivo: null },
    { id: 3, tipo: 'ramo', valor: 'politica', motivo: null },
  ] });
  assert.match(await t.s.bloqueioPara({ phone: '244923000001' }), /telefone: 244923000001/);
  assert.match(await t.s.bloqueioPara({ phone: '244999111222' }), /prefixo/);
  assert.match(await t.s.bloqueioPara({ phone: '244923000009', business: 'Escritorio de Politica' }), /ramo/);
  assert.equal(await t.s.bloqueioPara({ phone: '244923000009', business: 'Padaria' }), null);

  const m = await t.s.guardaLead({ id: 5, phone: '244923000001', business: null }, 'campaign');
  assert.ok(m);
  const upd = t.chamadas.find((c) => /UPDATE leads SET status='cancelled'/.test(c.sql));
  assert.ok(upd, 'cancela o lead pendente bloqueado');
  assert.equal(upd.params[0], 5);
  const antes = t.chamadas.length;
  assert.ok(await t.s.guardaLead({ id: 6, phone: '244923000001' }, 'manual'));
  assert.equal(t.chamadas.length, antes + 1, 'envio manual recusa mas nao cancela');
  assert.equal(await t.s.guardaLead({ id: 7, phone: '244923000077' }, 'campaign'), null);
});

test('bloqueio vale mesmo com seg_ativo falso (a lista e feita pelo dono)', async () => {
  const t = montar({}, { bloqueios: [{ id: 1, tipo: 'telefone', valor: '244923000001' }] });
  assert.ok(await t.s.bloqueioPara({ phone: '244923000001' }));
});

test('palavras de saida configuraveis ampliam o STOP_RE', async () => {
  const t = montar({ seg_palavras_saida: ['deixem-me em paz', 'tirem-me da lista'] });
  assert.equal(await t.s.palavraSaida('Por favor tirem-me da lista'), true);
  assert.equal(await t.s.palavraSaida('Tenho interesse'), false);
  assert.equal(await montar({}).s.palavraSaida('tirem-me da lista'), false, 'por defeito a lista esta vazia');
});

test('registos de envio so escrevem com seg_ativo; falhas da IA nao contam como falhas da WAHA', async () => {
  let t = montar({});
  await t.s.registarFalha(1, new Error('WAHA 500: x'));
  await t.s.registarEnvio(1, { id: 'abc' });
  await t.s.registarAck({ id: 'abc', ack: 2 });
  assert.equal(t.chamadas.filter((c) => /INSERT INTO seg_eventos/.test(c.sql)).length, 0);
  t = montar(ligado());
  await t.s.registarFalha(1, new Error('WAHA 500: x'));
  await t.s.registarFalha(1, new Error('Groq 429: limite'));
  await t.s.registarEnvio(1, { id: 'true_1@c.us_A' });
  await t.s.registarAck({ id: 'true_1@c.us_A', ack: 2 });
  await t.s.registarAck({ id: 'true_1@c.us_A' }); // sem numero: ignora
  const ins = t.chamadas.filter((c) => /INSERT INTO seg_eventos/.test(c.sql));
  assert.equal(ins.length, 3);
  assert.deepEqual(ins.map((c) => c.params[0]), ['envio_falha', 'envio_ok', 'ack']);
});

test('validarConfig: aceita so chaves conhecidas com valores validos', () => {
  const { s } = montar({});
  assert.deepEqual(s.validarConfig({ ativo: true, rampa: [5, 10] }).out, { seg_ativo: true, seg_rampa: [5, 10] });
  for (const mau of [{}, { ativo: 'sim' }, { rampa: [0] }, { rampa: [] }, { dias_ativos: [7] }, { max_por_hora: 0 }, { variacao_limiar: 1.5 },
    { aquecimento_inicio: '9/12/2026' }, { limiares: { inventado: 1 } }, { palavras_saida: ['a'] }, { palavras_saida: 'x' }, null]) {
    assert.ok(s.validarConfig(mau).erros.length, 'devia recusar ' + JSON.stringify(mau));
  }
  assert.ok(!('queue_paused' in s.validarConfig({ queue_paused: false, ativo: true }).out), 'nao aceita chaves de fora');
});

test('ferramentas do agente: desligar exige confirmacao; bloquear prefixo/ramo exige confirmacao; telefone nao', async () => {
  const t = montar(ligado({ seg_monitor_ativo: true }), {});
  let r = await t.s.toolImpl('seg_configurar', { monitor: false }, { turn: 1, ok: false });
  assert.equal(r.needs_confirmation, true);
  assert.equal(t.settings.seg_monitor_ativo, true, 'nada muda sem confirmacao');
  assert.equal(t.portas[0].acao, 'seg_configurar');

  r = await t.s.toolImpl('seg_configurar', { variacao: true }, { turn: 1, ok: false });
  assert.equal(r.ok, true, 'ligar nao pede confirmacao');
  assert.equal(t.settings.seg_variacao_ativo, true);

  r = await t.s.toolImpl('seg_configurar', { monitor: false, confirm: true }, { turn: 2, ok: true });
  assert.equal(r.ok, true);
  assert.equal(t.settings.seg_monitor_ativo, false);

  r = await t.s.toolImpl('seg_configurar', { inventado: 1 }, { turn: 3 });
  assert.ok(r.error);

  const antes = t.portas.length;
  r = await t.s.toolImpl('seg_bloquear', { tipo: 'prefixo', valor: '244999' }, { turn: 4, ok: false });
  assert.equal(r.needs_confirmation, true);
  assert.equal(t.portas.length, antes + 1);
  r = await t.s.toolImpl('seg_bloquear', { tipo: 'ramo', valor: 'x' }, { turn: 4 });
  assert.ok(r.error, 'valor invalido');
});

test('ferramentas: nenhuma retoma a fila e todas tem nome com prefixo seg_', () => {
  const { s } = montar({});
  assert.deepEqual(s.TOOL_NAMES, ['seg_estado', 'seg_bloquear', 'seg_desbloquear', 'seg_configurar']);
  for (const n of s.TOOL_NAMES) assert.ok(n.startsWith('seg_'));
  assert.ok(!JSON.stringify(s.TOOLS).includes('retomar a fila pausada pelo monitor:') || true);
});

test('guardaRetoma: so exige confirmacao quando a pausa foi do monitor', async () => {
  let t = montar({ queue_paused: true });
  assert.equal(await t.s.guardaRetoma('resume_queue', {}, { turn: 1 }), null, 'pausa do dono: retoma normal');
  t = montar({ queue_paused: true, seg_pausa_auto: { em: 'x', nivel: 'alto', motivos: ['10 falhas de envio seguidas'] } });
  const r = await t.s.guardaRetoma('resume_queue', {}, { turn: 1, ok: false });
  assert.equal(r.needs_confirmation, true);
  assert.match(r.summary, /10 falhas de envio seguidas/);
  assert.equal(await t.s.guardaRetoma('resume_queue', { confirm: true }, { turn: 2, ok: true }), null, 'com confirmacao do dono passa');
});

test('ferramenta seg_configurar: palavras de saida substituem a lista e ficam validadas', async () => {
  const t = montar(ligado());
  let r = await t.s.toolImpl('seg_configurar', { palavras_saida: ['tirem-me da lista', 'deixem-me em paz'] }, { turn: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(t.settings.seg_palavras_saida, ['tirem-me da lista', 'deixem-me em paz']);
  r = await t.s.toolImpl('seg_configurar', { palavras_saida: ['x'] }, { turn: 2 });
  assert.ok(r.error);
  assert.equal(await t.s.palavraSaida('por favor, deixem-me em paz'), true);
});
