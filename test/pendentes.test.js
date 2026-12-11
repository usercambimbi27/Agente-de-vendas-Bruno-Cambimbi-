// Pedido do dono sem tokens: fica PENDENTE e corre sozinho quando houver capacidade.
const { test } = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');
const URL = process.env.TEST_DATABASE_URL;

test('pedido do dono fica pendente com limite de tokens e conclui depois', { skip: !URL && 'defina TEST_DATABASE_URL', timeout: 90000 }, async () => {
  const adm = new Client({ connectionString: URL }); await adm.connect();
  const dbn = 'pend_' + Date.now(); await adm.query(`CREATE DATABASE ${dbn}`);
  const u = new URL_(URL); u.pathname = '/' + dbn;
  process.env.DATABASE_URL = u.toString(); process.env.APP_TOKEN = 't'; process.env.GROQ_API_KEY = 'k'; process.env.GROQ_MAX_WAIT_S = '1';
  let limite = true;
  const real = global.fetch;
  global.fetch = async (url, o) => {
    if (String(url).includes('groq')) {
      if (limite) return new Response('{"error":{"message":"rate"}}', { status: 429, headers: { 'retry-after': '2' } });
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Feito.' } }], usage: { total_tokens: 50 } }), { status: 200 });
    }
    return real(url, o);
  };
  const srv = require('../server.js');
  await srv.initDb();
  const http = require('node:http'); const s = http.createServer(srv.app); await new Promise((r) => s.listen(0, r));
  const base = `http://127.0.0.1:${s.address().port}`;
  const h = { 'content-type': 'application/json', 'x-app-token': 't' };
  const r1 = await (await real(base + '/api/agent', { method: 'POST', headers: h, body: JSON.stringify({ message: 'lista os leads', history: [] }) })).json();
  assert.equal(r1.pending, true, JSON.stringify(r1));
  let t = await (await real(base + '/api/agent/tasks', { headers: h })).json();
  assert.equal(t[0].status, 'pending');
  limite = false;
  await srv.pool.query("UPDATE agent_tasks SET next_try=now()");
  await new Promise((r) => setTimeout(r, 400));
  // corre um passo do worker
  await srv.agentTaskStep();
  t = await (await real(base + '/api/agent/tasks', { headers: h })).json();
  assert.equal(t[0].status, 'done', JSON.stringify(t));
  assert.match(t[0].reply, /Feito/);
  s.close(); global.fetch = real; await srv.pool.end().catch(() => {}); await adm.query(`DROP DATABASE ${dbn} WITH (FORCE)`); await adm.end();
});
const URL_ = require('node:url').URL;
