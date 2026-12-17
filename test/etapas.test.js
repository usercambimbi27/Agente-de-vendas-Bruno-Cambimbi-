// Ligacao das etapas: liga tudo uma unica vez, respeita o que o dono mudar depois, e o agente pode pedir ferramentas de qualquer etapa.
const { test } = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');
const etapas = require('../modules/etapas');
const URL_ = process.env.TEST_DATABASE_URL;

test('ligarTodas e idempotente e nao desliga/religa o que o dono escolheu depois', async () => {
  const store = {};
  const deps = { db: async () => ({ rows: [{ d: '2026-11-02' }] }), getSettings: async () => ({ ...store }), setSetting: async (k, v) => { store[k] = v; }, tz: 'Africa/Luanda' };
  const r1 = await etapas.ligarTodas(deps);
  assert.equal(r1.feito, true);
  for (const k of [
    'seg_ativo', 'seg_aquecimento_ativo', 'seg_monitor_ativo', 'seg_variacao_ativo',
    'seg_sem_links_primeira', 'seg_limites_ativo', 'fch_ativo', 'fch_agenda_ativo',
    'fch_objecoes_ativo', 'ger_ativo', 'ger_relatorio_whatsapp', 'ger_backup_ativo',
    'esc_ativo', 'esc_ordenar_por_score', 'esc_email_ativo', 'esc_hora_ativo',
    'esc_posvenda_ativo', 'resp_ativo', 'resp_followup_ativo', 'resp_audio_ativo',
    'resp_materiais_ativo', 'resp_materiais_auto', 'resp_qualificacao_ativo', 'lead_ativo',
  ]) assert.equal(store[k], true, k);
  assert.equal(store.fch_supervisionado, 'todos');
  assert.equal(store.seg_aquecimento_inicio, '2026-11-02'); // numero ja em uso: o aquecimento nao recomeca do zero
  store.fch_ativo = false; // o dono desliga uma etapa
  const r2 = await etapas.ligarTodas(deps);
  assert.equal(r2.feito, false);
  assert.equal(store.fch_ativo, false);
});

test('agente: pedir_ferramentas junta as ferramentas da etapa no pedido seguinte', { skip: !URL_ && 'defina TEST_DATABASE_URL', timeout: 60000 }, async () => {
  const adm = new Client({ connectionString: URL_ }); await adm.connect();
  const dbn = 'etp_' + Date.now(); await adm.query(`CREATE DATABASE ${dbn}`);
  const u = new URL(URL_); u.pathname = '/' + dbn;
  process.env.DATABASE_URL = u.toString(); process.env.APP_TOKEN = 't'; process.env.GROQ_API_KEY = 'k'; process.env.GROQ_TPM = '10000000';
  const pedidos = [];
  const real = global.fetch;
  global.fetch = async (url, o) => {
    if (String(url).includes('groq')) {
      const body = JSON.parse(o.body); pedidos.push((body.tools || []).map((t) => t.function.name));
      if (pedidos.length === 1) return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'pedir_ferramentas', arguments: '{"grupo":"ger_"}' } }] } }], usage: { total_tokens: 50 } }), { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Pronto.' } }], usage: { total_tokens: 50 } }), { status: 200 });
    }
    return real(url, o);
  };
  const srv = require('../server.js');
  await srv.initDb();
  const s = await srv.pool.query("SELECT key, value FROM settings WHERE key IN ('etapas_ligadas_v2','seg_ativo','resp_followup_ativo')");
  assert.equal(s.rows.length, 3, 'initDb liga as etapas');
  // Fechar + Mais respostas: quem tem proposta/consulta/rascunho pendente nao recebe follow-up automatico
  const L = async (phone) => (await srv.pool.query("INSERT INTO leads(phone, name, status) VALUES($1,$1,'sent') RETURNING id", [phone])).rows[0].id;
  const [livre, comProposta, comConsulta, comRascunho] = [await L('244900000001'), await L('244900000002'), await L('244900000003'), await L('244900000004')];
  await srv.pool.query("INSERT INTO fch_propostas(lead_id, estado, itens, total_aoa) VALUES($1,'pendente','[]',1000)", [comProposta]);
  await srv.pool.query("INSERT INTO fch_consultas(lead_id, estado) VALUES($1,'confirmada')", [comConsulta]);
  await srv.pool.query("INSERT INTO fch_rascunhos(lead_id, texto, estado) VALUES($1,'x','pendente')", [comRascunho]);
  const ids = (await require('../modules/resp')._candidatos()).map((c) => c.id);
  assert.ok(ids.includes(livre), 'lead livre e candidato a follow-up');
  assert.ok(![comProposta, comConsulta, comRascunho].some((id) => ids.includes(id)), 'leads com algo pendente do dono ficam de fora');
  const http = require('node:http'); const sv = http.createServer(srv.app); await new Promise((r) => sv.listen(0, r));
  const r = await (await real(`http://127.0.0.1:${sv.address().port}/api/agent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-app-token': 't' }, body: JSON.stringify({ message: 'olá, como estás?', history: [] }) })).json();
  assert.equal(r.reply, 'Pronto.');
  assert.ok(pedidos[0].includes('pedir_ferramentas'), 'a ferramenta de pedir esta sempre disponivel');
  assert.ok(!pedidos[0].some((n) => n.startsWith('ger_')), 'sem o assunto, as ferramentas de gerir nao vao');
  assert.ok(pedidos[1].some((n) => n.startsWith('ger_')), 'depois de pedir, vao');
  sv.close(); global.fetch = real; await srv.pool.end().catch(() => {}); await adm.query(`DROP DATABASE ${dbn} WITH (FORCE)`); await adm.end();
});
