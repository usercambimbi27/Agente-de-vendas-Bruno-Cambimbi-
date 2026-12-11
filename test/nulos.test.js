const { test } = require('node:test');
const assert = require('node:assert');
// funcoes puras copiadas por extracao do server.js (nao exportadas)
const src = require('node:fs').readFileSync(__dirname + '/../server.js', 'utf8');
const pick = (n) => src.slice(src.indexOf(`function ${n}(`), src.indexOf('\n}\n', src.indexOf(`function ${n}(`)) + 3);
const tolerantTools = new Function(`${pick('tolerantTools')}; return tolerantTools;`)();
const semNulos = new Function(`${pick('semNulos')}; return semNulos;`)();
test('opcionais aceitam null, obrigatorios nao; nulos saem dos argumentos', () => {
  const t = [{ type: 'function', function: { name: 'x', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } }, required: ['query'] } } }];
  const r = tolerantTools(t)[0].function.parameters.properties;
  assert.equal(r.query.type, 'string');
  assert.deepEqual(r.limit.type, ['integer', 'null']);
  assert.deepEqual(semNulos({ query: 'a', limit: null }), { query: 'a' });
});
