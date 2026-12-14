process.env.SEM_LIGAR_ETAPAS = '1'; // cada teste de etapa parte de tudo desligado (a ligacao das etapas tem o seu teste: etapas.test.js)
process.env.GROQ_TPM = '10000000'; // nos testes o limitador de tokens do Groq so entra nos testes proprios
// Teste de ponta a ponta da Etapa B: Postgres real, Groq e WAHA simuladas.
//
//   TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres npm run test:seg
//
// Cria uma base temporaria (pz_seg_xxxx) e apaga-a no fim. Aplica as alteracoes de INTEGRACAO.md a uma COPIA
// do server.js (server.seg-teste.js, apagada no fim): assim testa exatamente o codigo que vais colar.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { aplicar } = require('./helpers/integrar-seg.js');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const listen = (h) => new Promise((r) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => r(s)); });
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const T1 = 'Ola Ana, sou o Bruno da KwanzaTECH. Ajudamos lojas a atender clientes no WhatsApp a qualquer hora. Como gere hoje o atendimento? Se nao for prioridade, diga-me.';
const T1b = 'Ola Carla, sou o Bruno da KwanzaTECH. Ajudamos lojas a atender clientes no WhatsApp a qualquer hora. Como gere hoje o atendimento? Se nao for prioridade, diga-me.';

test('Etapa B: seguranca do numero', { skip: !ADMIN_URL && 'defina TEST_DATABASE_URL' }, async (t) => {
  // ---- simulacoes
  const waha = [];
  let wahaFalha = false;
  const wahaSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    waha.push({ path: req.url, chatId: body.chatId, text: body.text || body.caption });
    res.setHeader('Content-Type', 'application/json');
    if (wahaFalha) { res.statusCode = 500; return res.end('{"error":"sessao em baixo"}'); }
    res.end(JSON.stringify({ id: `true_${body.chatId}_${waha.length}` }));
  });
  const groqPedidos = [];
  const groqSrv = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    groqPedidos.push(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Boa tarde! Trabalho com automacao para negocios em Angola e gostava de perceber como organizam os pedidos dos clientes. Faz sentido falarmos cinco minutos?' } }] }));
  });

  // ---- base temporaria
  const admin = new Pool({ connectionString: ADMIN_URL });
  const dbName = 'pz_seg_' + Math.random().toString(36).slice(2, 10);
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + dbName;
  process.env.DATABASE_URL = u.toString();
  process.env.APP_TOKEN = 'tok';
  process.env.WEBHOOK_KEY = 'k';
  process.env.GROQ_API_KEY = 'x';
  process.env.WAHA_URL = `http://127.0.0.1:${wahaSrv.address().port}`;
  process.env.GROQ_URL = `http://127.0.0.1:${groqSrv.address().port}/v1/chat/completions`;
  delete process.env.GROQ_MODEL; delete process.env.NOTIFY_NUMBER; delete process.env.TEST_NUMBER;

  // ---- servidor com as alteracoes de INTEGRACAO.md
  const raiz = path.join(__dirname, '..');
  const copia = path.join(raiz, 'server.seg-teste.js');
  const _base = fs.readFileSync(path.join(raiz, 'server.js'), 'utf8');
  // se o server.js ja tem a Etapa B ligada, usa-o tal como esta; senao aplica os patches ao original
  fs.writeFileSync(copia, _base.includes("require('./modules/seg')") ? _base : aplicar(_base));
  const srv = require(copia);
  await srv.initDb();
  const api = http.createServer(srv.app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  t.after(async () => {
    api.close(); wahaSrv.close(); groqSrv.close();
    await srv.pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
    fs.rmSync(copia, { force: true });
  });

  // ---- ajudas
  const q = (sql, p) => srv.pool.query(sql, p);
  const call = async (method, p, body, token = 'tok') => {
    const r = await fetch(base + p, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { 'x-app-token': token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* texto */ }
    return { status: r.status, json };
  };
  const set = (k, v) => q('INSERT INTO settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, JSON.stringify(v)]);
  const limpar = async () => {
    await q('TRUNCATE leads, settings, audit_log, alerts, seg_eventos, seg_bloqueio RESTART IDENTITY CASCADE');
    waha.length = 0; groqPedidos.length = 0; wahaFalha = false;
    await set('window_start', '00:00'); await set('window_end', '23:59'); await set('interval_min', 1); await set('daily_limit', 100);
  };
  const addLead = async (phone, name = 'Ana', business = 'loja', message = null) => {
    await call('POST', '/api/leads', [{ phone, name, business }]);
    const { rows } = await q('SELECT * FROM leads WHERE phone=$1', ['244' + phone]);
    if (message) await q('UPDATE leads SET message=$2 WHERE id=$1', [rows[0].id, message]);
    return rows[0];
  };
  const lead = async (id) => (await q('SELECT * FROM leads WHERE id=$1', [id])).rows[0];
  const backdate = () => q("UPDATE messages SET created_at = created_at - interval '2 minutes' WHERE direction='out'");
  const sentCampaign = async () => (await q("SELECT count(*)::int AS n FROM messages WHERE direction='out' AND source='campaign'")).rows[0].n;
  const hojeISO = (d = 0) => new Date(Date.now() + d * 86400000).toLocaleDateString('en-CA', { timeZone: 'Africa/Luanda' });
  const webhook = (event, payload) => fetch(`${base}/api/webhook/waha?key=k`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event, payload }) });
  const esperar = async (fn, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(50); } return false; };

  await t.test('migracoes idempotentes; rotas exigem token; tudo desligado por defeito', async () => {
    await limpar();
    await srv.initDb(); await srv.initDb();
    const { rows } = await q("SELECT to_regclass('seg_bloqueio') AS a, to_regclass('seg_eventos') AS b");
    assert.ok(rows[0].a && rows[0].b);
    assert.equal((await call('GET', '/api/seg/estado', null, null)).status, 401);
    assert.equal((await call('PUT', '/api/seg/config', { ativo: true }, 'errado')).status, 401);
    const e = (await call('GET', '/api/seg/estado')).json;
    assert.equal(e.ativo, false);
    assert.deepEqual(Object.values(e.funcoes), [false, false, false, false, false]);
    assert.equal(e.nivel_atual, 'baixo');
    assert.equal(e.limite.efetivo, 100);
  });

  await t.test('com tudo desligado o tick envia como antes (limite do dono, sem registos novos)', async () => {
    await limpar();
    await set('daily_limit', 2);
    const A = await addLead('923100001'), B = await addLead('923100002'), C3 = await addLead('923100003');
    for (let i = 0; i < 4; i++) { await srv.tick(); await backdate(); }
    assert.equal(await sentCampaign(), 2, 'limite do dono = 2');
    assert.equal((await lead(A.id)).status, 'sent');
    assert.equal((await lead(C3.id)).status, 'pending');
    assert.equal((await q('SELECT count(*)::int AS n FROM seg_eventos')).rows[0].n, 0, 'sem seg_ativo nao regista nada');
    void B;
  });

  await t.test('aquecimento: o 3.o dia nao ultrapassa a rampa e o limite do dono nunca sobe', async () => {
    await limpar();
    await set('seg_ativo', true); await set('seg_aquecimento_ativo', true);
    await set('seg_rampa', [1, 2, 3]); await set('seg_aquecimento_inicio', hojeISO(-2));
    for (let i = 1; i <= 6; i++) await addLead('92320000' + i, 'L' + i);
    for (let i = 0; i < 6; i++) { await srv.tick(); await backdate(); }
    assert.equal(await sentCampaign(), 3, 'dia 3 da rampa [1,2,3] = 3');
    const e = (await call('GET', '/api/seg/estado')).json;
    assert.equal(e.aquecimento.dia, 3);
    assert.equal(e.limite.efetivo, 3);
    assert.equal(e.limite.do_dono, 100);

    // limite do dono mais baixo que a rampa: manda o do dono
    await set('daily_limit', 2); await q("DELETE FROM messages"); await q("UPDATE leads SET status='pending'");
    for (let i = 0; i < 6; i++) { await srv.tick(); await backdate(); }
    assert.equal(await sentCampaign(), 2);
  });

  await t.test('aquecimento recomeca se o numero ficou parado mais de 7 dias', async () => {
    await limpar();
    await set('seg_ativo', true); await set('seg_aquecimento_ativo', true); await set('seg_aquecimento_inicio', hojeISO(-30));
    const A = await addLead('923300001');
    await q("INSERT INTO messages(lead_id, direction, source, body, created_at) VALUES($1,'out','campaign','x', now() - interval '9 days')", [A.id]);
    await q("UPDATE leads SET status='sent' WHERE id=$1", [A.id]);
    await addLead('923300002');
    await srv.tick();
    const { rows } = await q("SELECT value FROM settings WHERE key='seg_aquecimento_inicio'");
    assert.equal(rows[0].value, hojeISO(), 'dia 1 = hoje');
    assert.ok((await q("SELECT 1 FROM audit_log WHERE action='seg_aquecimento_recomecou'")).rows.length);
  });

  await t.test('monitor: 10 falhas seguidas pausam a fila, criam alerta com motivo e registam em audit', async () => {
    await limpar();
    await set('seg_ativo', true); await set('seg_monitor_ativo', true);
    for (let i = 10; i < 20; i++) await addLead('9234000' + i, 'F' + i);
    wahaFalha = true;
    for (let i = 0; i < 10; i++) await srv.tick();
    assert.equal((await q("SELECT count(*)::int AS n FROM leads WHERE status='failed'")).rows[0].n, 10);
    assert.equal((await q("SELECT count(*)::int AS n FROM seg_eventos WHERE tipo='envio_falha'")).rows[0].n, 10);

    const r = await srv.seg.executarMonitor();
    assert.equal(r.nivel, 'alto');
    const st = (await call('GET', '/api/status')).json;
    assert.equal(st.queue_paused, true);
    const al = (await q("SELECT * FROM alerts WHERE kind='seg_risco'")).rows;
    assert.equal(al.length, 1);
    assert.match(al[0].reason, /falhas/);
    const au = (await q("SELECT * FROM audit_log WHERE action='seg_pausa_automatica'")).rows;
    assert.equal(au.length, 1);
    assert.equal(au[0].actor, 'seg');
    assert.ok(au[0].args.metricas.seguidas >= 10);

    // com a fila em pausa nada e enviado, e o monitor nunca retoma
    wahaFalha = false;
    await addLead('923499999', 'Nova');
    const antes = waha.length;
    await srv.tick();
    assert.equal(waha.length, antes);
    await q('DELETE FROM seg_eventos');
    await srv.seg.executarMonitor();
    assert.equal((await call('GET', '/api/status')).json.queue_paused, true, 'nunca retoma sozinho');

    // o dono retoma pelo botao: o monitor recomeca a contar e nao volta a pausar
    assert.equal((await call('POST', '/api/control/resume')).status, 200);
    const r2 = await srv.seg.executarMonitor();
    assert.equal(r2.nivel, 'baixo');
    assert.equal((await call('GET', '/api/status')).json.queue_paused, false);
    assert.ok((await q("SELECT 1 FROM audit_log WHERE action='seg_fila_retomada_pelo_dono'")).rows.length);
  });

  await t.test('monitor: pedidos para sair, denuncias e nivel medio com limite a 50%', async () => {
    await limpar();
    await set('seg_ativo', true); await set('seg_monitor_ativo', true);
    const L = [];
    for (let i = 0; i < 4; i++) L.push(await addLead('92350000' + i, 'S' + i));
    for (const l of L) await q("UPDATE leads SET status='sent' WHERE id=$1", [l.id]);
    await q("INSERT INTO messages(lead_id, direction, source, body) SELECT id, 'out', 'campaign', 'x' FROM leads, generate_series(1,6)"); // 24 enviados
    await q("INSERT INTO messages(lead_id, direction, source, body) VALUES($1,'in','whatsapp','Por favor parem de enviar, isto e spam')", [L[0].id]);
    await q("INSERT INTO messages(lead_id, direction, source, body) VALUES($1,'in','whatsapp','Nao quero, obrigado')", [L[1].id]);
    await q("INSERT INTO messages(lead_id, direction, source, body) VALUES($1,'in','whatsapp','Tenho interesse')", [L[2].id]);
    const r = await srv.seg.executarMonitor();
    assert.equal(r.metricas.denuncias24h, 1);
    assert.equal(r.metricas.saidas7d, 1, 'so o "nao quero" casa com o STOP_RE; "parem" e denuncia');
    assert.equal(r.nivel, 'medio', '1 denuncia = medio; 1/24 = 4% de saidas abaixo de 5%');
    assert.equal((await call('GET', '/api/status')).json.queue_paused, false, 'medio nao pausa');
    assert.equal((await srv.seg.limiteEfetivoHoje(20)).limite, 10);
  });

  await t.test('monitor: mensagens sem entrega confirmada (so com acks da WAHA)', async () => {
    await limpar();
    await set('seg_ativo', true); await set('seg_monitor_ativo', true);
    // sem acks: metrica indisponivel e nao conta
    for (let i = 0; i < 10; i++) await q("INSERT INTO seg_eventos(tipo, wid, em) VALUES('envio_ok', $1, now() - interval '2 hours')", ['w' + i]);
    let r = await srv.seg.executarMonitor();
    assert.equal(r.metricas.semEntrega, null);
    assert.equal(r.nivel, 'baixo');
    // chegam 2 acks de entrega (ack 2 = DEVICE): 8 de 10 sem confirmacao = 80% = alto
    await webhook('message.ack', { id: 'w0', ack: 2 });
    await webhook('message.ack', { id: 'w1', ack: 3 });
    assert.ok(await esperar(async () => (await q("SELECT count(*)::int AS n FROM seg_eventos WHERE tipo='ack'")).rows[0].n === 2));
    r = await srv.seg.executarMonitor();
    assert.deepEqual(r.metricas.semEntrega, { enviados: 10, sem: 8 });
    assert.equal(r.nivel, 'alto');
    assert.equal((await call('GET', '/api/status')).json.queue_paused, true);
  });

  await t.test('monitor desligado nao altera nada', async () => {
    await limpar();
    await set('seg_ativo', true); // monitor continua desligado
    await q("INSERT INTO seg_eventos(tipo, detalhe) SELECT 'envio_falha', 'WAHA 500' FROM generate_series(1,30)");
    const r = await srv.seg.executarMonitor();
    assert.deepEqual(r, { ativo: false });
    assert.equal((await call('GET', '/api/status')).json.queue_paused, false);
    assert.equal((await q('SELECT count(*)::int AS n FROM alerts')).rows[0].n, 0);
    assert.equal((await q("SELECT count(*)::int AS n FROM settings WHERE key IN ('seg_nivel','seg_pausa_auto')")).rows[0].n, 0);
  });

  await t.test('variacao: mensagem quase igual as recentes e reformulada antes de sair', async () => {
    await limpar();
    await set('seg_ativo', true); await set('seg_variacao_ativo', true);
    const A = await addLead('923600001', 'Ana', 'loja', T1);
    await srv.tick();
    assert.equal(waha.at(-1).text, T1, 'a primeira nao se parece com nada');
    assert.equal(groqPedidos.length, 0);
    await backdate();
    const B = await addLead('923600002', 'Carla', 'loja', T1b);
    await srv.tick();
    const enviado = waha.at(-1).text;
    assert.notEqual(enviado, T1b);
    assert.match(enviado, /automacao/);
    assert.equal((await lead(B.id)).message, enviado, 'o lead fica com o texto realmente enviado');
    assert.ok((await q("SELECT 1 FROM audit_log WHERE action='seg_variacao_aplicada'")).rows.length);
    void A;
  });

  await t.test('sem links na primeira mensagem', async () => {
    await limpar();
    await set('seg_ativo', true); await set('seg_sem_links_primeira', true);
    await addLead('923700001', 'Ana', 'loja', 'Ola Ana, veja https://kwanzatech.ao/casos para perceber o nosso trabalho com lojas.');
    await srv.tick();
    assert.ok(!/https?:/.test(waha.at(-1).text));
  });

  await t.test('bloqueio: importacao, envio, resposta e prefixo/ramo com confirmacao', async () => {
    await limpar();
    // telefone
    let r = await call('POST', '/api/seg/bloqueios', { tipo: 'telefone', valor: '923800001', motivo: 'pediu' });
    assert.equal(r.status, 200);
    r = await call('POST', '/api/leads', [{ phone: '923800001', name: 'Bloqueado' }, { phone: '923800002', name: 'Livre' }]);
    assert.deepEqual([r.json.added, r.json.bloqueados], [1, 1]);
    assert.equal((await q("SELECT count(*)::int AS n FROM leads WHERE phone='244923800001'")).rows[0].n, 0, 'nem entra na base');

    // prefixo pede confirmacao, mostra o impacto, e cancela os pendentes
    await call('POST', '/api/leads', [{ phone: '923811111', name: 'P1' }, { phone: '923811112', name: 'P2' }]);
    r = await call('POST', '/api/seg/bloqueios', { tipo: 'prefixo', valor: '24492381111' });
    assert.equal(r.status, 409);
    assert.equal(r.json.leads_pendentes_afetados, 2);
    assert.equal((await q("SELECT count(*)::int AS n FROM seg_bloqueio")).rows[0].n, 1, 'nada gravado sem confirmar');
    r = await call('POST', '/api/seg/bloqueios', { tipo: 'prefixo', valor: '24492381111', confirmar: true });
    assert.equal(r.json.leads_cancelados, 2);

    // ramo
    await call('POST', '/api/leads', [{ phone: '923822222', name: 'Partido', business: 'Partido politico regional' }]);
    await call('POST', '/api/seg/bloqueios', { tipo: 'ramo', valor: 'partido politico', confirmar: true });
    assert.equal((await q("SELECT status FROM leads WHERE phone='244923822222'")).rows[0].status, 'cancelled');
    r = await call('POST', '/api/leads', [{ phone: '923833333', name: 'Outro', business: 'Partido Político Local' }]);
    assert.equal(r.json.bloqueados, 1, 'o ramo tambem barra a importacao (sem acentos)');

    // envio forcado a um lead que depois foi bloqueado
    const livre = (await q("SELECT * FROM leads WHERE phone='244923800002'")).rows[0];
    await call('POST', '/api/seg/bloqueios', { tipo: 'telefone', valor: '923800002' });
    const antes = waha.length;
    r = await call('POST', `/api/leads/${livre.id}/send`);
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /bloqueio|cancelado/); // o bloqueio ja cancelou o lead: recusa na mesma, por qualquer das guardas
    await srv.tick(); // o agendador tambem nao envia e o lead cancelado nao trava a fila
    assert.equal(waha.length, antes);
    assert.equal((await lead(livre.id)).status, 'cancelled');

    // um lead ja contactado que escreve depois de bloqueado nao recebe resposta
    const c = await addLead('923844444', 'Contactado');
    await q("UPDATE leads SET status='sent' WHERE id=$1", [c.id]);
    await call('POST', '/api/seg/bloqueios', { tipo: 'telefone', valor: '923844444' });
    await webhook('message', { id: 'x1', from: '244923844444@c.us', body: 'Boa tarde, tenho interesse' });
    await sleep(500);
    assert.equal(waha.filter((w) => w.chatId === '244923844444@c.us').length, 0);
    assert.equal((await q("SELECT count(*)::int AS n FROM messages WHERE lead_id=$1 AND direction='in'", [c.id])).rows[0].n, 1, 'a mensagem recebida fica guardada');

    // desbloquear
    const lista = (await call('GET', '/api/seg/bloqueios')).json;
    const e = lista.find((x) => x.valor === '244923800002');
    assert.equal((await call('POST', `/api/seg/bloqueios/${e.id}/remover`)).status, 200, 'alias POST usado pela app');
    assert.equal((await call('DELETE', `/api/seg/bloqueios/${e.id}`)).status, 404, 'ja removido');
    assert.equal((await call('POST', '/api/seg/verificar', { phone: '923800002' })).json.bloqueado, false);
    assert.equal((await call('POST', '/api/seg/verificar', { phone: '923800001' })).json.bloqueado, true);
    assert.equal((await call('POST', '/api/seg/bloqueios', { tipo: 'prefixo', valor: '12' })).status, 400);
    assert.ok((await q("SELECT 1 FROM audit_log WHERE action='seg_bloquear'")).rows.length >= 3);
  });

  await t.test('palavras de saida configuraveis: o lead passa a opted_out', async () => {
    await limpar();
    await set('seg_palavras_saida', ['tirem-me da lista']);
    const c = await addLead('923900001', 'Sai');
    await q("UPDATE leads SET status='sent' WHERE id=$1", [c.id]);
    await webhook('message', { id: 'y1', from: '244923900001@c.us', body: 'Por favor tirem-me da lista' });
    assert.ok(await esperar(async () => (await lead(c.id)).status === 'opted_out'));
  });

  await t.test('limites finos: dia da semana inativo e maximo por hora', async () => {
    await limpar();
    const hoje = new Date().toLocaleDateString('en-US', { timeZone: 'Africa/Luanda', weekday: 'short' });
    const idx = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(hoje);
    await set('seg_ativo', true); await set('seg_limites_ativo', true);
    await set('seg_dias_ativos', [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== idx));
    await addLead('923950001'); await addLead('923950002'); await addLead('923950003');
    await srv.tick();
    assert.equal(await sentCampaign(), 0, 'hoje nao e dia ativo');
    await set('seg_dias_ativos', [idx]); await set('seg_max_por_hora', 2); await set('seg_jitter_pct', 0);
    for (let i = 0; i < 5; i++) { await srv.tick(); await backdate(); }
    assert.equal(await sentCampaign(), 2, 'maximo 2 por hora');
  });

  await t.test('configuracao e estado pela API: valida, grava e audita', async () => {
    await limpar();
    assert.equal((await call('PUT', '/api/seg/config', { rampa: [0] })).status, 400);
    assert.equal((await call('PUT', '/api/seg/config', { queue_paused: false })).status, 400);
    const r = await call('PUT', '/api/seg/config', { ativo: true, monitor: true, limiares: { falhas_medio: 2 } });
    assert.equal(r.status, 200);
    const e = (await call('GET', '/api/seg/estado')).json;
    assert.equal(e.funcoes.monitor, true);
    assert.equal(e.limiares.falhas_medio, 2);
    assert.equal(e.limiares.falhas_alto, 10, 'os outros limiares mantem-se');
    assert.ok((await q("SELECT 1 FROM audit_log WHERE action='seg_config'")).rows.length);
    assert.equal((await call('POST', '/api/seg/monitor/executar')).status, 200);
  });
});
