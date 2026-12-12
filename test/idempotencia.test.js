// Repetir o mesmo request_id (rede falhou) nao executa o agente duas vezes e devolve a mesma resposta.
const { test } = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');
const URL_ = process.env.TEST_DATABASE_URL;

test('request_id repetido recebe a mesma resposta sem voltar a chamar a IA', { skip: !URL_ && 'defina TEST_DATABASE_URL', timeout: 60000 }, async () => {
  const adm = new Client({ connectionString: URL_ }); await adm.connect();
  const dbn = 'idem_' + Date.now(); await adm.query(`CREATE DATABASE ${dbn}`);
  const u = new URL(URL_); u.pathname = '/' + dbn;
  process.env.DATABASE_URL = u.toString(); process.env.APP_TOKEN = 't'; process.env.GROQ_API_KEY = 'k';
  let chamadas = 0;
  const real = global.fetch;
  global.fetch = async (url, o) => {
    if (String(url).includes('groq')) {
      chamadas++;
      await new Promise((r) => setTimeout(r, 300));
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Feito ' + chamadas } }], usage: { total_tokens: 50 } }), { status: 200 });
    }
    return real(url, o);
  };
  const srv = require('../server.js');
  await srv.initDb();
  const http = require('node:http'); const s = http.createServer(srv.app); await new Promise((r) => s.listen(0, r));
  const base = `http://127.0.0.1:${s.address().port}`;
  const h = { 'content-type': 'application/json', 'x-app-token': 't' };
  const post = (id) => real(base + '/api/agent', { method: 'POST', headers: h, body: JSON.stringify({ message: 'ola', history: [], request_id: id }) }).then((r) => r.json());
  // o 2.º pedido chega enquanto o 1.º ainda corre, e um 3.º depois de acabar
  const [a, b] = await Promise.all([post('abc'), (async () => { await new Promise((r) => setTimeout(r, 100)); return post('abc'); })()]);
  const c = await post('abc');
  assert.equal(chamadas, 1, 'a IA so devia ter sido chamada uma vez');
  assert.deepEqual(a, b); assert.deepEqual(a, c);
  await post('outro'); assert.equal(chamadas, 2, 'outro id e outro pedido');
  s.close(); global.fetch = real; await srv.pool.end().catch(() => {}); await adm.query(`DROP DATABASE ${dbn} WITH (FORCE)`); await adm.end();
});
