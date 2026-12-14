process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
// Teste de ponta a ponta da ETAPA A (resp_): Postgres real, Groq e WAHA simuladas.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/resp.test.js
//
// Cria uma base temporaria (pzresp_xxxx) e apaga-a no fim. O server.js NAO e alterado: o teste aplica em memoria as
// mesmas 12 ligacoes do INTEGRACAO.md (test/resp.integracao.js), grava o resultado num ficheiro temporario e usa-o.
// Se alguma ancora deixar de existir (por exemplo depois de outra etapa mexer no server.js), o teste falha aqui.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { aplicar } = require('./resp.integracao');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const TESTE = '244923000099'; // numero de teste do dono (resposta rapida, sem esperar 12-20 s)

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function esperar(fn, ms = 20000, passo = 250) {
  const fim = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > fim) throw new Error('tempo esgotado a esperar');
    await sleep(passo);
  }
}

test('etapa A (resp_): follow-up, audio, materiais e qualificacao', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async (t) => {
  // ---- simulacoes
  const waha = [];
  const wahaSrv = await listen(async (req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/files/')) {
      res.writeHead(200, { 'content-type': 'audio/ogg' });
      return res.end(Buffer.alloc(4096, 7));
    }
    const body = JSON.parse((await readBody(req)) || '{}');
    waha.push({ path: req.url, chatId: body.chatId, text: body.text || body.caption, file: body.file });
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  });
  const stt = [];
  const sttSrv = await listen(async (req, res) => {
    await readBody(req);
    stt.push(req.headers.authorization);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ text: 'Sou o dono da loja e quero saber o preço', duration: 9 }));
  });
  let respostaDaIa = { reply: 'Perfeito, vamos ver isso.', interest: 'morno', wants_human: false, reason: 'curioso', stage: 'situacao', memory: 'Loja.' };
  const promptsResposta = [];
  const groqSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    const reply = (message) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }] })); };
    if (body.tools) {
      const last = body.messages[body.messages.length - 1];
      if (last.role === 'tool') return reply({ role: 'assistant', content: last.content });
      const calls = [...(last.content || '').matchAll(/TOOL (\w+) (\{.*\})/g)].map((m, i) => ({
        id: 'c' + i, type: 'function', function: { name: m[1], arguments: m[2] },
      }));
      if (calls.length) return reply({ role: 'assistant', content: null, tool_calls: calls });
      return reply({ role: 'assistant', content: 'ok' });
    }
    const sistema = (body.messages[0] && body.messages[0].content) || '';
    if (sistema.includes('escrever o follow-up número')) {
      return reply({ role: 'assistant', content: 'Só para acrescentar: o atendimento automático costuma poupar horas por dia. Faz sentido falarmos?' });
    }
    if (sistema.includes('responder à última mensagem')) {
      promptsResposta.push(sistema);
      return reply({ role: 'assistant', content: JSON.stringify(respostaDaIa) });
    }
    return reply({ role: 'assistant', content: 'Texto escrito pela IA' });
  });

  // ---- base temporaria
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'pzresp_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;
  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';
  process.env.WEBHOOK_KEY = 'k';
  process.env.GROQ_API_KEY = 'x';
  process.env.GROQ_VOICE_KEY = 'chave-voz';
  process.env.WAHA_URL = `http://127.0.0.1:${wahaSrv.address().port}`;
  process.env.GROQ_URL = `http://127.0.0.1:${groqSrv.address().port}/v1/chat/completions`;
  process.env.RESP_STT_URL = `http://127.0.0.1:${sttSrv.address().port}/v1/audio/transcriptions`;
  process.env.RESP_PAUSA_MS = '0';
  process.env.GROQ_TPM = '10000000'; // nos testes, o limitador de tokens so entra nos testes proprios
  process.env.TEST_NUMBER = TESTE;
  delete process.env.GROQ_MODEL;
  delete process.env.NOTIFY_NUMBER;

  const tmp = path.join(__dirname, '..', '.resp-server.tmp.js');
  const _base = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  fs.writeFileSync(tmp, _base.includes('resp.init(') ? _base : aplicar(_base)); // ja integrada: usa o server.js tal como esta
  const srv = require(tmp);
  const resp = require('../modules/resp');
  await srv.initDb();
  await srv.initDb(); // migracoes idempotentes
  const api = http.createServer(srv.app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const pool = srv.pool;

  t.after(async () => {
    api.close();
    wahaSrv.closeAllConnections();
    wahaSrv.close();
    sttSrv.close();
    groqSrv.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
    try { fs.unlinkSync(tmp); } catch { /* ja apagado */ }
  });

  // ---- ajudas
  const call = async (method, p, body, token = 'tok') => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-app-token': token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* texto simples */ }
    return { status: r.status, json };
  };
  const ag = async (message) => {
    const r = await call('POST', '/api/agent', { message });
    assert.equal(r.status, 200, 'POST /api/agent ' + JSON.stringify(r.json));
    return JSON.parse(r.json.reply);
  };
  const tool = (name, args) => ag(`Pedido: TOOL ${name} ${JSON.stringify(args)}`);
  const setS = (k, v) => pool.query(
    'INSERT INTO settings(key, value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]);
  const q = async (text, params) => (await pool.query(text, params)).rows;
  let seq = 0;
  const mkLead = async ({ status = 'sent', interest = null, business = 'loja', horasOut = 25, horasIn = null, agentPaused = false } = {}) => {
    const phone = '2449230' + String(10000 + ++seq);
    const [l] = await q(
      `INSERT INTO leads(phone, name, business, status, interest, agent_paused, message, sent_at)
       VALUES($1,$2,$3,$4,$5,$6,'Ola',now()) RETURNING *`, [phone, 'Lead ' + seq, business, status, interest, agentPaused]);
    await q("INSERT INTO messages(lead_id, direction, source, body, created_at) VALUES($1,'out','campaign','Ola', now() - ($2 || ' hours')::interval)", [l.id, String(horasOut)]);
    if (horasIn !== null) {
      await q("INSERT INTO messages(lead_id, direction, source, body, created_at) VALUES($1,'in','whatsapp','Tenho interesse', now() - ($2 || ' hours')::interval)", [l.id, String(horasIn)]);
      await q("UPDATE leads SET last_inbound_at=now() - ($2 || ' hours')::interval WHERE id=$1", [l.id, String(horasIn)]);
    }
    return l;
  };
  const followups = (leadId) => q('SELECT * FROM resp_followups WHERE lead_id=$1 ORDER BY id', [leadId]);
  const envios = (phone) => waha.filter((w) => w.path === '/api/sendText' && w.chatId === phone + '@c.us');
  const recuarEnvios = () => q("UPDATE resp_followups SET enviado_em = enviado_em - interval '70 minutes' WHERE estado='enviado'");
  const limparCampanha = () => q("UPDATE messages SET created_at = created_at - interval '3 hours' WHERE source='campaign'");
  const ligarTudo = async () => {
    for (const k of ['resp_ativo', 'resp_followup_ativo']) await setS(k, true);
  };
  await setS('window_start', '00:00');
  await setS('window_end', '23:59');
  await setS('daily_limit', 100);
  await setS('interval_min', 1);

  // ---------------------------------------------------------------- base
  await t.test('migracoes idempotentes e tudo desligado por defeito', async () => {
    for (const tab of ['resp_followups', 'resp_materiais', 'resp_materiais_log']) {
      const [r] = await q('SELECT to_regclass($1) AS t', [tab]);
      assert.ok(r.t, tab);
    }
    const [col] = await q("SELECT 1 AS x FROM information_schema.columns WHERE table_name='leads' AND column_name='qualificacao'");
    assert.ok(col);
    const r = await call('GET', '/api/resp/config');
    assert.equal(r.status, 200);
    for (const k of ['resp_ativo', 'resp_followup_ativo', 'resp_audio_ativo', 'resp_materiais_ativo', 'resp_materiais_auto', 'resp_qualificacao_ativo']) {
      assert.equal(r.json.config[k], false, k);
    }
    // com tudo desligado, um lead que mereceria follow-up nao e tocado
    const l = await mkLead();
    await resp.tick();
    assert.equal((await followups(l.id)).length, 0);
    assert.equal(envios(l.phone).length, 0);
    await q("DELETE FROM leads WHERE id=$1", [l.id]);
  });

  await t.test('rotas exigem x-app-token e validam o corpo', async () => {
    assert.equal((await call('GET', '/api/resp/materiais', null, null)).status, 401);
    assert.equal((await call('GET', '/api/resp/materiais', null, 'errado')).status, 401);
    assert.equal((await call('PUT', '/api/resp/config', { resp_followup_max: 99 })).status, 400);
    assert.equal((await call('PUT', '/api/resp/config', { resp_inventada: true })).status, 400);
    assert.equal((await call('POST', '/api/resp/materiais', { nome: 'x', tipo: 'pdf', url: 'http://inseguro.com/a.pdf' })).status, 400);
    assert.equal((await call('POST', '/api/resp/materiais', { nome: 'x', tipo: 'pdf', url: 'https://localhost/a.pdf' })).status, 400);
    assert.equal((await call('POST', '/api/resp/materiais', { nome: 'x', tipo: 'pdf', url: 'https://10.0.0.1/a.pdf' })).status, 400);
  });

  // ---------------------------------------------------------------- 1. follow-up
  await t.test('follow-up: sai dentro da janela, conta no limite, e uma por minuto; 2.º so 48h depois; maximo 2', async () => {
    await ligarTudo();
    const a = await mkLead({ business: 'loja de roupa' });
    const b = await mkLead({ business: 'loja de roupa' });
    await resp.tick();
    const fa = await followups(a.id);
    assert.equal(fa.length, 1);
    assert.equal(fa[0].estado, 'enviado');
    assert.equal(fa[0].n, 1);
    assert.equal(envios(a.phone).length, 1);
    assert.match(envios(a.phone)[0].text, /atendimento automático/);
    const [m] = await q("SELECT source, counts_in_limit FROM messages WHERE lead_id=$1 AND direction='out' ORDER BY id DESC LIMIT 1", [a.id]);
    assert.deepEqual({ ...m }, { source: 'agent', counts_in_limit: true });
    assert.equal((await q("SELECT 1 FROM audit_log WHERE action='resp_followup_enviado'")).length, 1);

    // o segundo lead esta agendado mas o intervalo minimo entre envios ainda nao passou
    assert.equal((await followups(b.id))[0].estado, 'agendado');
    await resp.tick();
    assert.equal(envios(b.phone).length, 0, 'um follow-up por intervalo');
    await recuarEnvios();
    await resp.tick();
    assert.equal(envios(b.phone).length, 1);

    // 2.º follow-up: so quando passarem 48h desde o 1.º
    await recuarEnvios();
    await resp.tick();
    assert.equal(envios(a.phone).length, 1, 'ainda nao passaram 48h');
    await q("UPDATE messages SET created_at = created_at - interval '49 hours' WHERE lead_id=$1", [a.id]);
    await resp.tick();
    assert.equal(envios(a.phone).length, 2);
    assert.equal((await followups(a.id)).filter((f) => f.estado === 'enviado').length, 2);

    // maximo 2: nunca um terceiro
    await recuarEnvios();
    await q("UPDATE messages SET created_at = created_at - interval '200 hours' WHERE lead_id=$1", [a.id]);
    await resp.tick();
    await resp.tick();
    assert.equal(envios(a.phone).length, 2);
    assert.equal((await followups(a.id)).filter((f) => f.estado === 'agendado').length, 0);
  });

  await t.test('follow-up: para ao primeiro retorno do lead', async () => {
    await recuarEnvios();
    await limparCampanha();
    await setS('queue_paused', true); // so para planear sem enviar
    const l = await mkLead();
    await resp.tick();
    assert.equal((await followups(l.id))[0].estado, 'agendado');
    await q("INSERT INTO messages(lead_id, direction, source, body) VALUES($1,'in','whatsapp','Ola, diga')", [l.id]);
    await q("UPDATE leads SET last_inbound_at=now(), status='replied' WHERE id=$1", [l.id]);
    await setS('queue_paused', false);
    await resp.tick();
    const f = await followups(l.id);
    assert.equal(f[0].estado, 'cancelado');
    assert.equal(envios(l.phone).length, 0);
  });

  await t.test('follow-up: respeita fila em pausa, janela, limite diario, pausa do agente, opted_out e cancelled', async () => {
    await recuarEnvios();
    await q("UPDATE resp_followups SET estado='cancelado' WHERE estado='agendado'"); // follow-ups agendados por testes anteriores nao podem sair antes e travar o intervalo
    await limparCampanha();
    const l = await mkLead();
    await q("UPDATE leads SET status='cancelled' WHERE id <> $1", [l.id]); // leads de testes anteriores nao podem passar a frente e gastar o intervalo

    await setS('queue_paused', true);
    await resp.tick();
    assert.equal(envios(l.phone).length, 0, 'fila em pausa');
    await setS('queue_paused', false);

    const h = (new Date().getHours() + 3) % 24;
    const hh = String(h).padStart(2, '0');
    await setS('window_start', `${hh}:00`);
    await setS('window_end', `${hh}:59`);
    await resp.tick();
    assert.equal(envios(l.phone).length, 0, 'fora da janela');
    await setS('window_start', '00:00');
    await setS('window_end', '23:59');

    await setS('daily_limit', 0);
    await resp.tick();
    assert.equal(envios(l.phone).length, 0, 'limite diario');
    await setS('daily_limit', 100);

    await setS('resp_followup_max_dia', 1);
    await resp.tick();
    assert.equal(envios(l.phone).length, 0, 'teto diario proprio (ja houve follow-ups hoje)');
    await q("DELETE FROM resp_followups WHERE estado='enviado' AND lead_id <> $1", [l.id]);
    await setS('resp_followup_max_dia', 5);

    await q('UPDATE leads SET agent_paused=TRUE WHERE id=$1', [l.id]);
    await resp.tick();
    assert.equal(envios(l.phone).length, 0, 'agente em pausa');
    assert.ok((await followups(l.id)).every((f) => f.estado !== 'enviado'));
    await q('UPDATE leads SET agent_paused=FALSE WHERE id=$1', [l.id]);

    for (const status of ['opted_out', 'cancelled']) {
      const x = await mkLead({ status });
      await resp.tick();
      assert.equal((await followups(x.id)).length, 0, status);
      assert.equal(envios(x.phone).length, 0, status);
    }
    // depois de tudo normal outra vez, o follow-up sai (prova que as recusas acima eram mesmo das guardas)
    await resp.tick();
    assert.equal(envios(l.phone).length, 1, 'com tudo normal, o follow-up sai');
    // limpa para os testes seguintes
    await q("UPDATE resp_followups SET estado='cancelado' WHERE estado='agendado'");
  });

  await t.test('lead QUENTE calado gera alerta e nunca envio; avisa uma so vez', async () => {
    await recuarEnvios();
    await limparCampanha();
    const l = await mkLead({ status: 'replied', interest: 'quente', horasOut: 26, horasIn: 30 });
    await resp.tick();
    await resp.tick();
    const alertas = await q("SELECT * FROM alerts WHERE lead_id=$1 AND kind='resp_silencio'", [l.id]);
    assert.equal(alertas.length, 1);
    assert.match(alertas[0].reason, /parou de responder/);
    assert.equal(envios(l.phone).length, 0);
    assert.equal((await followups(l.id)).filter((f) => f.estado === 'agendado' || f.estado === 'enviado').length, 0);
    assert.equal(srv.C.notifyNumber, '');
  });

  await t.test('lead que respondeu e ficou calado (morno) recebe follow-up; quem falou por ultimo nao', async () => {
    await recuarEnvios();
    await limparCampanha();
    const calado = await mkLead({ status: 'replied', interest: 'morno', horasOut: 26, horasIn: 30 });
    const falouPorUltimo = await mkLead({ status: 'replied', interest: 'morno', horasOut: 30, horasIn: 26 });
    await resp.tick();
    assert.equal(envios(calado.phone).length, 1);
    assert.equal(envios(falouPorUltimo.phone).length, 0);
  });

  // ---------------------------------------------------------------- 2. notas de voz
  const webhook = (id, extra = {}) => fetch(`${base}/api/webhook/waha?key=k`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'message', payload: { id, from: TESTE + '@c.us', body: '', ...extra } }),
  });
  const textoDoTeste = (texto, id) => webhook(id, { body: texto });
  const audioDoTeste = (id) => webhook(id, { hasMedia: true, media: { url: 'http://localhost:3000/api/files/voz.oga', mimetype: 'audio/ogg; codecs=opus' } });

  await t.test('notas de voz: desligado ignora; ligado transcreve, guarda "[áudio] ..." e recebe resposta', async () => {
    await textoDoTeste('oi', 'wid-inicio'); // cria o lead de teste
    await esperar(async () => (await q('SELECT 1 FROM leads WHERE phone=$1', [TESTE])).length);
    await esperar(async () => (await q("SELECT 1 FROM messages WHERE direction='out' AND source='agent' AND lead_id=(SELECT id FROM leads WHERE phone=$1)", [TESTE])).length, 25000);
    const [lt] = await q('SELECT id FROM leads WHERE phone=$1', [TESTE]);

    await audioDoTeste('wid-a1');
    await sleep(800);
    assert.equal((await q("SELECT 1 FROM messages WHERE lead_id=$1 AND body LIKE '[áudio]%'", [lt.id])).length, 0, 'desligado: ignorado');
    assert.equal(stt.length, 0);

    await setS('resp_ativo', true);
    await setS('resp_audio_ativo', true);
    const antes = (await q("SELECT count(*)::int AS n FROM messages WHERE lead_id=$1 AND direction='out' AND source='agent'", [lt.id]))[0].n;
    await audioDoTeste('wid-a2');
    const msg = await esperar(async () => (await q("SELECT body FROM messages WHERE lead_id=$1 AND body LIKE '[áudio]%'", [lt.id]))[0]);
    assert.equal(msg.body, '[áudio] Sou o dono da loja e quero saber o preço');
    assert.equal(stt.length, 1);
    assert.equal(stt[0], 'Bearer chave-voz');
    await esperar(async () => (await q("SELECT count(*)::int AS n FROM messages WHERE lead_id=$1 AND direction='out' AND source='agent'", [lt.id]))[0].n > antes, 25000);
    // repeticao do mesmo id pela WAHA nao transcreve outra vez
    await audioDoTeste('wid-a2');
    await sleep(600);
    assert.equal(stt.length, 1);
  });

  await t.test('notas de voz: falha na transcricao nao derruba o webhook e pede para escrever', async () => {
    const [lt] = await q('SELECT id FROM leads WHERE phone=$1', [TESTE]);
    const r = await webhook('wid-a3', { hasMedia: true, media: { url: null, mimetype: 'audio/ogg' } });
    assert.equal(r.status, 200);
    await esperar(async () => (await q("SELECT 1 FROM messages WHERE lead_id=$1 AND direction='out' AND body LIKE '%escrever-me a sua mensagem%'", [lt.id])).length);
    assert.equal((await q("SELECT 1 FROM messages WHERE lead_id=$1 AND body='[áudio] (não foi possível transcrever)'", [lt.id])).length, 1);
    assert.equal((await call('GET', '/api/resp/config')).status, 200, 'o backend continua de pe');
  });

  // ---------------------------------------------------------------- 4. qualificacao
  await t.test('qualificacao: so com evidencia; vai para leads.qualificacao, dossier e get_lead', async () => {
    const [lt] = await q('SELECT id FROM leads WHERE phone=$1', [TESTE]);
    // desligada: o prompt nao muda e nada e guardado
    promptsResposta.length = 0;
    respostaDaIa = { ...respostaDaIa, qualificacao: { decisor: 'sim', evidencia: { decisor: 'Sou o dono da loja' } } };
    await textoDoTeste('Sou o dono da loja e preciso disto ate ao fim do mês', 'wid-q0');
    await esperar(() => promptsResposta.length, 25000);
    assert.ok(!promptsResposta[0].includes('CAMPOS ADICIONAIS'), 'desligado = prompt igual ao de hoje');
    await sleep(3000);
    assert.equal((await q('SELECT qualificacao FROM leads WHERE id=$1', [lt.id]))[0].qualificacao, null);

    await setS('resp_qualificacao_ativo', true);
    promptsResposta.length = 0;
    respostaDaIa = {
      ...respostaDaIa,
      qualificacao: {
        decisor: 'sim', urgencia: 'alta', orcamento: 'sim',
        evidencia: { decisor: 'Sou o dono da loja', urgencia: 'ate ao fim do mês', orcamento: 'tenho verba aprovada' },
        dores: [{ dor: 'perde clientes', evidencia: 'perco clientes no WhatsApp' }],
      },
    };
    await textoDoTeste('Sou o dono da loja, preciso disto ate ao fim do mês', 'wid-q1');
    const l = await esperar(async () => (await q('SELECT qualificacao, memory FROM leads WHERE id=$1', [lt.id]))[0].qualificacao ? (await q('SELECT qualificacao, memory FROM leads WHERE id=$1', [lt.id]))[0] : null, 25000);
    assert.ok(promptsResposta[0].includes('CAMPOS ADICIONAIS'));
    assert.equal(l.qualificacao.decisor, 'sim');
    assert.equal(l.qualificacao.urgencia, 'alta');
    assert.equal(l.qualificacao.orcamento, 'desconhecido', 'o lead nunca falou de orcamento: sem evidencia nao se preenche');
    assert.deepEqual(l.qualificacao.dores, [], 'a dor citada nao existe nas mensagens do lead');
    assert.match(l.memory, /Qualificação \(auto\): decisor: sim; urgência: alta; orçamento: desconhecido/);
    const det = await ag(`Pedido: TOOL get_lead ${JSON.stringify({ lead_id: lt.id })}`);
    assert.equal(det.qualificacao.decisor, 'sim');
  });

  // ---------------------------------------------------------------- 3. materiais
  let mat1;
  let mat2;
  await t.test('materiais: CRUD e ferramentas do agente', async () => {
    const c1 = await call('POST', '/api/resp/materiais', { nome: 'Catalogo de lojas', tipo: 'pdf', url: 'https://exemplo.co.ao/catalogo.pdf', ramos: ['loja'], descricao: 'Catalogo' });
    assert.equal(c1.status, 201);
    mat1 = c1.json;
    const c2 = await call('POST', '/api/resp/materiais', { nome: 'Caso restaurante', tipo: 'link', url: 'https://exemplo.co.ao/caso', ramos: ['restaurante'], auto: true });
    mat2 = c2.json;
    const c3 = await call('POST', '/api/resp/materiais', { nome: 'Imagem geral', tipo: 'imagem', url: 'https://exemplo.co.ao/geral.png', auto: true });
    const mat3 = c3.json;
    assert.deepEqual(mat1.ramos, ['loja']);
    const up = await call('PUT', `/api/resp/materiais/${mat1.id}`, { descricao: 'Catalogo 2026' });
    assert.equal(up.json.descricao, 'Catalogo 2026');
    assert.equal((await call('PUT', '/api/resp/materiais/99999', { nome: 'x' })).status, 404);
    assert.equal((await call('GET', '/api/resp/materiais')).json.length, 3);
    await setS('resp_materiais_ativo', true);
    const lista = await tool('resp_listar_materiais', { so_ativos: true });
    assert.equal(lista.materiais.length, 3);
    mat2.__tres = mat3;
  });

  await t.test('materiais: por defeito so sugere ao dono (alerta), nao envia', async () => {
    const [lt] = await q('SELECT id, phone FROM leads WHERE phone=$1', [TESTE]);
    await q("UPDATE leads SET business='loja de roupa', status='replied', agent_paused=FALSE WHERE id=$1", [lt.id]);
    const ficheirosAntes = waha.filter((w) => w.path === '/api/sendFile').length;
    promptsResposta.length = 0;
    respostaDaIa = { ...respostaDaIa, qualificacao: undefined, material_sugerido: mat1.id, reason: 'pediu catalogo' };
    await textoDoTeste('Tem algum catalogo para lojas?', 'wid-m1');
    await esperar(() => promptsResposta.length, 25000);
    assert.ok(promptsResposta[0].includes('MATERIAIS DISPONÍVEIS'));
    assert.ok(promptsResposta[0].includes('Catalogo de lojas'));
    assert.ok(!promptsResposta[0].includes('Caso restaurante'), 'material de outro ramo nao e oferecido a IA');
    const al = await esperar(async () => (await q("SELECT * FROM alerts WHERE lead_id=$1 AND kind='resp_material'", [lt.id]))[0], 25000);
    assert.match(al.reason, /Catalogo de lojas/);
    assert.equal(waha.filter((w) => w.path === '/api/sendFile').length, ficheirosAntes);
    assert.equal((await q("SELECT estado FROM resp_materiais_log WHERE lead_id=$1 AND material_id=$2", [lt.id, mat1.id]))[0].estado, 'sugerido');
  });

  await t.test('materiais: envio automatico so com as duas chaves; PDF/imagem/link reutilizam as guardas', async () => {
    const [lt] = await q('SELECT id, phone FROM leads WHERE phone=$1', [TESTE]);
    // auto=true no material mas resp_materiais_auto desligado: continua a so sugerir
    const mat3 = mat2.__tres;
    respostaDaIa = { ...respostaDaIa, material_sugerido: mat3.id, reason: 'apresentacao geral' };
    promptsResposta.length = 0;
    await textoDoTeste('Mostre-me algo geral', 'wid-m2');
    await esperar(async () => (await q("SELECT 1 FROM resp_materiais_log WHERE lead_id=$1 AND material_id=$2 AND estado='sugerido'", [lt.id, mat3.id])).length, 25000);
    assert.equal((await q("SELECT 1 FROM resp_materiais_log WHERE estado='enviado'")).length, 0);

    await setS('resp_materiais_auto', true);
    // tool do dono, fora da janela: recusa e nao envia
    const h = (new Date().getHours() + 3) % 24;
    const hh = String(h).padStart(2, '0');
    await setS('window_start', `${hh}:00`);
    await setS('window_end', `${hh}:59`);
    const fora = await tool('resp_enviar_material', { lead_id: lt.id, material_id: mat1.id });
    assert.match(fora.error, /janela/);
    await setS('window_start', '00:00');
    await setS('window_end', '23:59');
    await q("UPDATE messages SET created_at = created_at - interval '3 hours' WHERE source='campaign' OR source='agent'");
    const pdf = await tool('resp_enviar_material', { lead_id: lt.id, material_id: mat1.id });
    assert.equal(pdf.ok, true);
    const f = waha.filter((w) => w.path === '/api/sendFile').pop();
    assert.equal(f.chatId, TESTE + '@c.us');
    assert.equal(f.file.mimetype, 'application/pdf');
    assert.equal(f.file.url, 'https://exemplo.co.ao/catalogo.pdf');
    assert.equal((await q("SELECT count(*)::int AS n FROM messages WHERE lead_id=$1 AND body LIKE '[material enviado]%'", [lt.id]))[0].n, 1);

    // o agente nao envia a um lead bloqueado
    const bloq = await mkLead({ status: 'opted_out' });
    const r = await tool('resp_enviar_material', { lead_id: bloq.id, material_id: mat1.id });
    assert.ok(r.error, 'opted_out');
    const canc = await mkLead({ status: 'cancelled' });
    assert.ok((await tool('resp_enviar_material', { lead_id: canc.id, material_id: mat1.id })).error, 'cancelled');
    assert.ok((await tool('resp_enviar_material', { lead_id: 999999, material_id: mat1.id })).error, 'lead inexistente');
    await setS('queue_paused', true);
    assert.match((await tool('resp_enviar_material', { lead_id: lt.id, material_id: mat1.id })).error, /pausa/);
    await setS('queue_paused', false);

    // automatico: o material marcado auto e enviado sozinho depois da resposta (e so uma vez por lead)
    const antes = waha.filter((w) => w.path === '/api/sendImage').length;
    await q("UPDATE messages SET created_at = created_at - interval '3 hours' WHERE source='campaign' OR source='agent' OR source='manual'");
    await q("DELETE FROM resp_materiais_log WHERE material_id=$1", [mat3.id]);
    respostaDaIa = { ...respostaDaIa, material_sugerido: mat3.id };
    await textoDoTeste('E tem imagens?', 'wid-m3');
    await esperar(() => waha.filter((w) => w.path === '/api/sendImage').length > antes, 30000);
    const img = waha.filter((w) => w.path === '/api/sendImage').pop();
    assert.equal(img.file.url, 'https://exemplo.co.ao/geral.png');
    assert.equal((await q("SELECT 1 FROM resp_materiais_log WHERE lead_id=$1 AND material_id=$2 AND estado='enviado'", [lt.id, mat3.id])).length, 1);
  });

  await t.test('materiais: apagar remove o registo', async () => {
    assert.equal((await call('POST', `/api/resp/materiais/${mat2.id}/apagar`)).status, 200);
    assert.equal((await call('DELETE', `/api/resp/materiais/${mat2.id}`)).status, 404);
  });

  // ---------------------------------------------------------------- controlo pelo agente
  await t.test('resp_definir: ligar pede confirmacao (nao se confirma sozinho), desligar e imediato e fica em auditoria', async () => {
    await setS('resp_followup_ativo', false);
    const r1 = await tool('resp_definir', { chave: 'resp_followup_ativo', ligado: true });
    assert.equal(r1.needs_confirmation, true);
    const [s1] = await q("SELECT value FROM settings WHERE key='resp_followup_ativo'");
    assert.equal(s1.value, false, 'ainda desligado');
    const mesmo = await ag(`Pedido:\nTOOL resp_definir ${JSON.stringify({ chave: 'resp_followup_ativo', ligado: true })}\nTOOL resp_definir ${JSON.stringify({ chave: 'resp_followup_ativo', ligado: true, confirm: true })}`);
    assert.ok(mesmo, 'resposta recebida');
    const [s2] = await q("SELECT value FROM settings WHERE key='resp_followup_ativo'");
    assert.equal(s2.value, false, 'confirmar na mesma volta nao liga');
    await setS('resp_followup_ativo', true);
    const off = await tool('resp_definir', { chave: 'resp_followup_ativo', ligado: false });
    assert.equal(off.ok, true);
    const [s3] = await q("SELECT value FROM settings WHERE key='resp_followup_ativo'");
    assert.equal(s3.value, false);
    assert.ok((await q("SELECT 1 FROM audit_log WHERE action='resp_definir'")).length >= 1);
    assert.ok((await tool('resp_definir', { chave: 'resp_followup_horas', horas: [1] })).error);
    assert.equal((await tool('resp_definir', { chave: 'resp_followup_horas', horas: [12, 36] })).ok, true);
    const est = await tool('resp_estado', {});
    assert.deepEqual(est.config.resp_followup_horas, [12, 36]);
  });
});
