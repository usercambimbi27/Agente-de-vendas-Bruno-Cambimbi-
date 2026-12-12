// Testes da etapa A que NAO precisam de Postgres: logica pura, fluxo de audio (com HTTP simulado) e as ancoras do INTEGRACAO.
//   node --test test/resp.puro.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const resp = require('../modules/resp');
const P = resp._puro;

const H = 3600e3;
const agora = new Date('2026-12-10T10:00:00Z');
const c = P.cfg({});
const cOn = P.cfg({ resp_ativo: true, resp_followup_ativo: true });
const horasAtras = (h) => new Date(agora.getTime() - h * H);
const lead = (o = {}) => ({
  status: 'sent', interest: null, stage: null, agent_paused: false,
  last_out: horasAtras(25), last_in: null, enviados: 0, ja_alertou: false, ...o,
});

test('tudo desligado por defeito e valores invalidos voltam ao defeito', () => {
  for (const k of ['resp_ativo', 'resp_followup_ativo', 'resp_audio_ativo', 'resp_materiais_ativo', 'resp_materiais_auto', 'resp_qualificacao_ativo']) {
    assert.equal(c[k], false, k);
  }
  assert.deepEqual(c.resp_followup_horas, [24, 48]);
  assert.equal(c.resp_followup_max, 2);
  const mau = P.cfg({ resp_followup_horas: [1], resp_followup_max: 99, resp_ativo: 'sim' });
  assert.deepEqual(mau.resp_followup_horas, [24, 48]);
  assert.equal(mau.resp_followup_max, 2);
  assert.equal(mau.resp_ativo, false);
  assert.equal(P.validarConfig('resp_followup_horas', [24, 48]).ok, true);
  assert.equal(P.validarConfig('resp_followup_horas', [5]).ok, false);
  assert.equal(P.validarConfig('resp_followup_max', 5).ok, false);
  assert.equal(P.validarConfig('resp_nova', true).ok, false);
});

test('follow-up: 1.º as 24h e 2.º 48h depois do 1.º; nunca mais que o maximo', () => {
  assert.equal(P.decidirFollowup(lead({ last_out: horasAtras(2) }), c, agora).n, 1);
  const d1 = P.decidirFollowup(lead({ last_out: horasAtras(2) }), c, agora);
  assert.equal(d1.quando.getTime(), horasAtras(2).getTime() + 24 * H);
  const d2 = P.decidirFollowup(lead({ enviados: 1, last_out: horasAtras(1) }), c, agora);
  assert.equal(d2.n, 2);
  assert.equal(d2.quando.getTime(), horasAtras(1).getTime() + 48 * H);
  assert.equal(P.decidirFollowup(lead({ enviados: 2 }), c, agora), null);
  const max1 = P.cfg({ resp_followup_max: 1 });
  assert.equal(P.decidirFollowup(lead({ enviados: 1 }), max1, agora), null);
});

test('follow-up: para ao primeiro retorno e respeita estado, pausa e interesse', () => {
  assert.equal(P.decidirFollowup(lead({ last_in: horasAtras(3) }), c, agora), null, 'o lead falou depois de nos');
  assert.equal(P.decidirFollowup(lead({ last_in: horasAtras(30) }), c, agora).n, 1, 'respondeu ha muito, nos falamos por ultimo');
  for (const status of ['pending', 'opted_out', 'cancelled', 'failed']) {
    assert.equal(P.decidirFollowup(lead({ status }), c, agora), null, status);
  }
  assert.equal(P.decidirFollowup(lead({ agent_paused: true }), c, agora), null);
  assert.equal(P.decidirFollowup(lead({ stage: 'encerrada' }), c, agora), null);
  assert.equal(P.decidirFollowup(lead({ last_out: null }), c, agora), null);
  for (const interest of [null, 'frio', 'morno']) {
    assert.equal(P.decidirFollowup(lead({ interest }), c, agora).tipo, 'agendar', String(interest));
  }
});

test('lead quente calado gera ALERTA, nunca follow-up, e so uma vez por silencio', () => {
  const quente = lead({ interest: 'quente', status: 'replied' });
  assert.deepEqual(P.decidirFollowup(quente, c, agora), { tipo: 'alerta', horas: 25 });
  assert.equal(P.decidirFollowup({ ...quente, ja_alertou: true }, c, agora), null);
  assert.equal(P.decidirFollowup({ ...quente, last_out: horasAtras(5) }, c, agora), null, 'ainda cedo');
  assert.equal(P.decidirFollowup({ ...quente, last_in: horasAtras(1) }, c, agora), null, 'ele voltou a falar');
  // com o agente em pausa o dono quer saber na mesma
  assert.equal(P.decidirFollowup({ ...quente, agent_paused: true }, c, agora).tipo, 'alerta');
  for (const x of [quente, { ...quente, enviados: 1 }]) assert.notEqual(P.decidirFollowup(x, c, agora)?.tipo, 'agendar');
});

test('materiais: ramo, URL seguro e validacao', () => {
  assert.equal(P.ramoCompativel([], 'Restaurante'), true);
  assert.equal(P.ramoCompativel(['restaurante'], 'Restaurante Girassol'), true);
  assert.equal(P.ramoCompativel(['Clínica'], 'clinica dentaria'), true);
  assert.equal(P.ramoCompativel(['loja'], 'Restaurante'), false);
  assert.equal(P.ramoCompativel(['loja'], null), false);
  assert.equal(P.ramoCompativel(['ab'], 'abc'), false, 'ramos com menos de 3 letras nao contam');

  for (const bom of ['https://exemplo.co.ao/catalogo.pdf', 'https://cdn.exemplo.com/a/b.png?x=1']) {
    assert.equal(P.urlPublicaSegura(bom).ok, true, bom);
  }
  for (const mau of [
    'http://exemplo.com/a.pdf', 'ftp://exemplo.com/a', 'https://localhost/a', 'https://servidor/a', 'https://127.0.0.1/a',
    'https://10.0.0.5/a', 'https://192.168.1.2/a', 'https://172.20.1.1/a', 'https://169.254.169.254/latest', 'https://2130706433/a',
    'https://[::1]/a', 'https://x.internal/a', 'https://u:p@exemplo.com/a', 'javascript:alert(1)', '', 'nao e url',
  ]) {
    assert.equal(P.urlPublicaSegura(mau).ok, false, mau);
  }

  const ok = P.validarMaterial({ nome: ' Catálogo ', tipo: 'pdf', url: 'https://exemplo.com/c.pdf', ramos: ['loja', 'loja', ' '], descricao: 'x' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.valor.ramos, ['loja']);
  assert.equal(ok.valor.nome, 'Catálogo');
  assert.equal(ok.valor.auto, false);
  assert.equal(ok.valor.ativo, true);
  assert.equal(P.validarMaterial({ nome: 'x', tipo: 'video', url: 'https://a.com/x' }).ok, false);
  assert.equal(P.validarMaterial({ tipo: 'pdf', url: 'https://a.com/x' }).ok, false);
  assert.equal(P.validarMaterial({ nome: 'x', tipo: 'pdf', url: 'https://a.com/x', auto: 'sim' }).ok, false);
  assert.equal(P.validarMaterial({ nome: 'x', tipo: 'pdf', url: 'https://a.com/x', ramos: [1] }).ok, false);
  assert.equal(P.validarMaterial({}, true).ok, false, 'atualizacao vazia');
  assert.deepEqual(P.validarMaterial({ auto: true }, true).valor, { auto: true });
});

test('qualificacao: so com evidencia no texto do lead; desconhecido nunca apaga', () => {
  const texto = 'Sou o dono da loja.\nPreciso disto ate ao fim do mês porque perco clientes no WhatsApp.';
  const raw = {
    decisor: 'sim', urgencia: 'alta', orcamento: 'sim',
    evidencia: { decisor: 'Sou o dono da loja', urgencia: 'ate ao fim do mês', orcamento: 'temos verba aprovada' },
    dores: [
      { dor: 'perde clientes no WhatsApp', evidencia: 'perco clientes no WhatsApp' },
      { dor: 'sem sistema de stock', evidencia: 'nao tenho stock organizado' },
      { dor: 'sem evidencia' },
    ],
  };
  const r = P.validarQualificacao(raw, texto, null);
  assert.equal(r.decisor, 'sim');
  assert.equal(r.urgencia, 'alta');
  assert.equal(r.orcamento, 'desconhecido', 'a citacao do orcamento nao existe nas mensagens do lead');
  assert.deepEqual(r.dores, ['perde clientes no WhatsApp']);
  assert.equal(P.validarQualificacao({ decisor: 'sim', urgencia: 'alta' }, texto, null), null, 'sem campo evidencia nao muda nada');
  assert.equal(P.validarQualificacao(null, texto, null), null);
  assert.equal(P.validarQualificacao('texto', texto, null), null);

  // uma nova resposta com "desconhecido" nao apaga o que ja se sabia
  const seg = P.validarQualificacao({ decisor: 'desconhecido', urgencia: 'desconhecida', orcamento: 'nao', evidencia: { orcamento: 'perco clientes' } }, texto, r);
  assert.equal(seg.decisor, 'sim');
  assert.equal(seg.urgencia, 'alta');
  assert.equal(seg.orcamento, 'nao');
  // valores fora da lista sao ignorados; acentos e maiusculas aceites
  assert.equal(P.validarQualificacao({ urgencia: 'URGENTISSIMA', evidencia: { urgencia: 'fim do mês' } }, texto, null), null);
  assert.equal(P.validarQualificacao({ urgencia: 'Média', evidencia: { urgencia: 'fim do mês' } }, texto, null).urgencia, 'media');
  // repetir o que ja esta guardado nao e mudanca
  assert.equal(P.validarQualificacao(raw, texto, r), null);
});

test('dossier: a linha de qualificacao e substituida, nao duplicada, e respeita o limite', () => {
  const q1 = { decisor: 'sim', urgencia: 'alta', orcamento: 'desconhecido', dores: ['perde clientes'] };
  const m1 = P.mesclarDossier('Loja de roupa em Luanda.', q1);
  assert.match(m1, /^Loja de roupa em Luanda\.\nQualificação \(auto\): decisor: sim; urgência: alta; orçamento: desconhecido; dores: perde clientes\.$/);
  const m2 = P.mesclarDossier(m1, { ...q1, urgencia: 'media' });
  assert.equal((m2.match(/Qualificação \(auto\)/g) || []).length, 1);
  assert.match(m2, /urgência: media/);
  const grande = P.mesclarDossier('x'.repeat(1700), q1);
  assert.ok(grande.length <= 1500);
  assert.match(grande, /Qualificação \(auto\):/);
});

test('audio: deteta so notas de voz e le duracao e tamanho quando existem', () => {
  assert.equal(P.extrairAudio({ hasMedia: false }), null);
  assert.equal(P.extrairAudio({ hasMedia: true, media: { mimetype: 'image/jpeg', url: 'x' } }), null);
  assert.equal(P.extrairAudio(null), null);
  const a = P.extrairAudio({ hasMedia: true, media: { mimetype: 'audio/ogg; codecs=opus', url: 'http://localhost:3000/api/files/a.oga' }, _data: { seconds: 14 } });
  assert.equal(a.url, 'http://localhost:3000/api/files/a.oga');
  assert.equal(a.segundos, 14);
  assert.equal(a.tamanho, null);
  const b = P.extrairAudio({ hasMedia: true, type: 'ptt', media: { url: null, mimetype: 'audio/ogg' } });
  assert.equal(b.url, null);
  assert.equal(P.extensaoAudio('audio/ogg; codecs=opus'), 'ogg');
  assert.equal(P.extensaoAudio('audio/mpeg'), 'mp3');
});

test('texto do follow-up: sem markdown, sem emojis, com limite', () => {
  assert.equal(P.limparTexto('"**Olá**, tudo bem?" 😀'), 'Olá, tudo bem?');
  assert.ok(P.limparTexto('a'.repeat(2000)).length <= 700);
  assert.equal(P.limparTexto('```json\n{}\n```'), '');
});

test('etiquetas dos alertas novos', () => {
  assert.equal(resp.etiquetaAlerta('resp_silencio'), 'Lead quente parou de responder');
  assert.equal(resp.etiquetaAlerta('resp_material'), 'Material sugerido');
  assert.equal(resp.etiquetaAlerta('quente'), null);
});

test('ferramentas: nomes com prefixo resp_ e esquemas validos', () => {
  const nomes = resp.TOOLS.map((t) => t.function.name);
  assert.deepEqual(nomes, ['resp_estado', 'resp_listar_materiais', 'resp_enviar_material', 'resp_definir']);
  for (const t of resp.TOOLS) assert.equal(t.function.parameters.type, 'object');
});

// ---------------------------------------------------------------- audio de ponta a ponta (HTTP simulado, base de dados simulada)
function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('audio: transcreve, falhas nunca lancam e pedem para escrever', async (t) => {
  const pedidos = { files: [], stt: [] };
  let sttModo = 'ok';
  const wahaSrv = await listen((req, res) => {
    pedidos.files.push({ url: req.url, key: req.headers['x-api-key'] });
    if (req.url.startsWith('/api/files/grande')) {
      res.writeHead(200, { 'content-length': String(11 * 1024 * 1024) });
      res.write(Buffer.alloc(10));
      return; // fica aberto: o modulo tem de recusar so pelo cabecalho
    }
    res.writeHead(200, { 'content-type': 'audio/ogg' });
    res.end(Buffer.alloc(2048, 1));
  });
  const sttSrv = await listen((req, res) => {
    const partes = [];
    req.on('data', (d) => partes.push(d));
    req.on('end', () => {
      const corpo = Buffer.concat(partes).toString('latin1');
      pedidos.stt.push({ auth: req.headers.authorization, corpo });
      if (sttModo === 'erro') { res.writeHead(500); return res.end('boom'); }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ text: ' Quanto custa o sistema? ', duration: sttModo === 'longo' ? 300 : 12 }));
    });
  });
  t.after(() => { wahaSrv.closeAllConnections(); wahaSrv.close(); sttSrv.close(); });

  process.env.RESP_STT_URL = `http://127.0.0.1:${sttSrv.address().port}/v1/audio/transcriptions`;
  process.env.GROQ_VOICE_KEY = 'chave-voz';
  process.env.RESP_PAUSA_MS = '0';

  const enviados = [];
  const sql = [];
  const leadsDb = { 1: { id: 1, phone: '244923000001', status: 'sent', agent_paused: false } };
  let settings = { resp_ativo: true, resp_audio_ativo: true, auto_reply: true };
  let wids = new Set();
  const db = async (texto, params) => {
    sql.push(texto);
    if (/SELECT 1 FROM messages WHERE wid/.test(texto)) return { rows: wids.has(params[0]) ? [{}] : [] };
    if (/SELECT \* FROM leads WHERE phone/.test(texto)) return { rows: Object.values(leadsDb).filter((l) => l.phone === params[0]) };
    if (/SELECT \* FROM leads WHERE id/.test(texto)) return { rows: [leadsDb[params[0]]].filter(Boolean) };
    if (/coalesce\(max\(id\)/.test(texto)) return { rows: [{ id: 0 }] };
    return { rows: [] };
  };
  resp.init({
    db, getSettings: async () => settings, setSetting: async () => {}, audit: async () => {}, raiseAlert: async () => {},
    sendWhatsApp: async () => {}, waha: async () => {}, groq: async () => ({ content: '' }), agentSystem: () => '',
    blockedReason: (l) => (['opted_out', 'cancelled'].includes(l.status) ? l.status : null), inWindow: () => true,
    scheduleFrom: () => ({ dailyLimit: 20, intervalMin: 15, winStart: '00:00', winEnd: '23:59' }),
    sendManual: async (tt, texto, conta) => { enviados.push({ phone: tt.phone, texto, conta }); return { ok: true, lead_id: tt.lead.id }; },
    confirmGate: () => ({ proceed: true }),
    C: { wahaUrl: `http://127.0.0.1:${wahaSrv.address().port}`, wahaKey: 'chave-waha', groqKey: 'chave-chat', tz: 'Africa/Luanda', testNumber: '' },
  });

  const audio = (extra = {}, media = {}) => ({
    id: 'wid-' + Math.random(), hasMedia: true,
    media: { url: 'http://localhost:3000/api/files/ok.oga', mimetype: 'audio/ogg; codecs=opus', ...media }, ...extra,
  });
  const reset = () => { enviados.length = 0; pedidos.files.length = 0; pedidos.stt.length = 0; sql.length = 0; sttModo = 'ok'; };

  await t.test('sucesso: descarrega da NOSSA WAHA com a chave, usa a chave de voz e o modelo turbo em portugues', async () => {
    reset();
    const r = await resp.audioParaTexto(audio(), '244923000001');
    assert.equal(r, '[áudio] Quanto custa o sistema?');
    assert.equal(pedidos.files[0].url, '/api/files/ok.oga', 'ignora o anfitriao devolvido pela WAHA');
    assert.equal(pedidos.files[0].key, 'chave-waha');
    assert.equal(pedidos.stt[0].auth, 'Bearer chave-voz');
    for (const campo of ['whisper-large-v3-turbo', 'name="language"', 'pt', 'name="temperature"', 'Angola']) assert.ok(pedidos.stt[0].corpo.includes(campo), campo);
    assert.equal(enviados.length, 0, 'sucesso nao envia nada; o fluxo normal responde');
  });

  await t.test('funcionalidade desligada, nao-audio, lead desconhecido, bloqueado ou duplicado: devolve vazio sem tocar na rede', async () => {
    reset();
    settings = { resp_ativo: true, resp_audio_ativo: false };
    assert.equal(await resp.audioParaTexto(audio(), '244923000001'), '');
    settings = { resp_ativo: false, resp_audio_ativo: true };
    assert.equal(await resp.audioParaTexto(audio(), '244923000001'), '');
    settings = { resp_ativo: true, resp_audio_ativo: true, auto_reply: true };
    assert.equal(await resp.audioParaTexto({ hasMedia: true, media: { mimetype: 'image/png', url: 'x' } }, '244923000001'), '');
    assert.equal(await resp.audioParaTexto(audio(), '244999999999'), '', 'lead desconhecido');
    leadsDb[1].status = 'opted_out';
    assert.equal(await resp.audioParaTexto(audio(), '244923000001'), '', 'bloqueado');
    leadsDb[1].status = 'pending';
    assert.equal(await resp.audioParaTexto(audio(), '244923000001'), '', 'ainda nao contactado');
    leadsDb[1].status = 'sent';
    const dup = audio();
    wids.add(dup.id);
    assert.equal(await resp.audioParaTexto(dup, '244923000001'), '', 'mensagem repetida pela WAHA');
    assert.equal(pedidos.files.length + pedidos.stt.length + enviados.length, 0);
    wids = new Set();
  });

  await t.test('audio com mais de 2 minutos: nao descarrega, pede por escrito (sem contar no limite) e nao lanca', async () => {
    reset();
    const r = await resp.audioParaTexto(audio({ _data: { seconds: 200 } }), '244923000001');
    assert.equal(r, '');
    assert.equal(pedidos.files.length, 0);
    assert.equal(enviados.length, 1);
    assert.match(enviados[0].texto, /escrever/);
    assert.equal(enviados[0].conta, false);
    assert.ok(sql.some((s) => /INSERT INTO messages/.test(s) && /transcrever/.test(s)), 'fica registado no historico como recebido');
  });

  await t.test('ficheiro acima de 10 MB e recusado so pelo cabecalho', async () => {
    reset();
    const r = await resp.audioParaTexto(audio({}, { url: 'http://localhost:3000/api/files/grande.oga' }), '244923000001');
    assert.equal(r, '');
    assert.equal(pedidos.stt.length, 0);
    assert.equal(enviados.length, 1);
  });

  await t.test('WAHA sem media.url, Groq com erro e audio longo detetado pela Groq: todos pedem por escrito e nunca lancam', async () => {
    reset();
    assert.equal(await resp.audioParaTexto(audio({}, { url: null }), '244923000001'), '');
    assert.equal(enviados.length, 1);
    reset();
    sttModo = 'erro';
    assert.equal(await resp.audioParaTexto(audio(), '244923000001'), '');
    assert.equal(enviados.length, 1);
    reset();
    sttModo = 'longo';
    assert.equal(await resp.audioParaTexto(audio(), '244923000001'), '');
    assert.equal(enviados.length, 1);
    reset();
    assert.equal(await resp.audioParaTexto(audio({}, { url: 'http://localhost:3000/outro/caminho.oga' }), '244923000001'), '', 'so aceita /api/files/');
    assert.equal(pedidos.files.length, 0);
  });

  await t.test('com as respostas automaticas desligadas ou a conversa assumida pelo dono, nao envia o pedido', async () => {
    reset();
    settings = { resp_ativo: true, resp_audio_ativo: true, auto_reply: false };
    assert.equal(await resp.audioParaTexto(audio({}, { url: null }), '244923000001'), '');
    assert.equal(enviados.length, 0);
    settings = { resp_ativo: true, resp_audio_ativo: true, auto_reply: true };
    leadsDb[1].agent_paused = true;
    assert.equal(await resp.audioParaTexto(audio({}, { url: null }), '244923000001'), '');
    assert.equal(enviados.length, 0);
    leadsDb[1].agent_paused = false;
  });

  await t.test('uma base de dados em erro nao derruba o webhook', async () => {
    resp.init({ db: async () => { throw new Error('base em baixo'); }, getSettings: async () => settings, setSetting: async () => {}, audit: async () => {}, raiseAlert: async () => {},
      sendWhatsApp: async () => {}, waha: async () => {}, groq: async () => ({}), agentSystem: () => '', blockedReason: () => null, inWindow: () => true,
      scheduleFrom: () => ({}), sendManual: async () => ({ ok: true }), confirmGate: () => ({}), C: { wahaUrl: '', tz: 'Africa/Luanda' } });
    assert.equal(await resp.audioParaTexto(audio(), '244923000001'), '');
    assert.equal(await resp.replyTaskExtra({ id: 1 }, { resp_ativo: true, resp_qualificacao_ativo: true }) .then((x) => typeof x), 'string');
    await resp.depoisDaResposta({ id: 1 }, { qualificacao: {} });
  });
});

test('INTEGRACAO: todas as ancoras existem uma unica vez no server.js e o resultado e JavaScript valido', { skip: (!fs.existsSync(path.join(__dirname, '..', 'server.js')) && 'server.js nao esta ao lado') || (fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').includes('resp.init(') && 'etapa A ja integrada no server.js') }, () => {
  const { aplicar, PONTOS } = require('./resp.integracao');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const out = aplicar(src);
  assert.equal(PONTOS.length, 12);
  assert.ok(out.includes('resp.registarRotas(app)'));
  new (require('node:vm').Script)(out.replace(/^#!.*/, '')); // so compila, nao executa
});
