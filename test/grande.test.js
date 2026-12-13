// Pedido grande demais para o limite de tokens: nunca devolve erro ao dono; encolhe o contexto ou fica pendente e conclui sozinho.
const { test } = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');
const URL_ = process.env.TEST_DATABASE_URL;

async function cenario(tpm, fn) {
  const adm = new Client({ connectionString: URL_ }); await adm.connect();
  const dbn = 'gr_' + Date.now() + '_' + tpm; await adm.query(`CREATE DATABASE ${dbn}`);
  const u = new URL(URL_); u.pathname = '/' + dbn;
  process.env.DATABASE_URL = u.toString(); process.env.APP_TOKEN = 't'; process.env.GROQ_API_KEY = 'k'; process.env.GROQ_TPM = String(tpm); process.env.SEM_LIGAR_ETAPAS = '';
  Object.keys(require.cache).filter((k) => /backend[\\/]server\.js$/.test(k)).forEach((k) => delete require.cache[k]);
  const enviados = [];
  const real = global.fetch;
  global.fetch = async (url, o) => {
    if (String(url).includes('groq')) { enviados.push(JSON.parse(o.body)); return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Feito.' } }], usage: { total_tokens: 50 } }), { status: 200 }); }
    return real(url, o);
  };
  const srv = require('../server.js'); await srv.initDb();
  const http = require('node:http'); const sv = http.createServer(srv.app); await new Promise((r) => sv.listen(0, r));
  const base = `http://127.0.0.1:${sv.address().port}`;
  try { await fn({ srv, base, real, enviados }); } finally { sv.close(); global.fetch = real; await srv.pool.end().catch(() => {}); await adm.query(`DROP DATABASE ${dbn} WITH (FORCE)`); await adm.end(); }
}
const grande = () => ({ message: 'faz isto: ' + 'x'.repeat(3500), history: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'y'.repeat(2900) })) });

test('pedido grande com o limite normal: o contexto encolhe e a acao e feita', { skip: !URL_ && 'defina TEST_DATABASE_URL', timeout: 60000 }, async () => {
  await cenario(7500, async ({ base, real, enviados }) => {
    const r = await real(base + '/api/agent', { method: 'POST', headers: { 'content-type': 'application/json', 'x-app-token': 't' }, body: JSON.stringify(grande()) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.reply, 'Feito.');
    assert.ok(enviados.length >= 1);
  });
});

test('limite muito apertado: nao ha erro, o pedido fica pendente e conclui sozinho', { skip: !URL_ && 'defina TEST_DATABASE_URL', timeout: 60000 }, async () => {
  await cenario(2500, async ({ srv, base, real }) => {
    const r = await real(base + '/api/agent', { method: 'POST', headers: { 'content-type': 'application/json', 'x-app-token': 't' }, body: JSON.stringify(grande()) });
    assert.equal(r.status, 200, 'nunca um erro para o dono');
    const j = await r.json();
    assert.ok(j.reply === 'Feito.' || j.pending === true, JSON.stringify(j).slice(0, 200));
    if (j.pending) {
      await srv.pool.query('UPDATE agent_tasks SET next_try=now()');
      await srv.agentTaskStep();
      const t = (await srv.pool.query('SELECT status FROM agent_tasks ORDER BY id DESC LIMIT 1')).rows[0];
      assert.ok(['done', 'failed'].includes(t.status));
    }
  });
});
