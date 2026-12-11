'use strict';
// Aplica as alteracoes de INTEGRACAO.md a uma copia do server.js. Cada ancora tem de existir exatamente UMA vez.
// Usado pelos testes: assim o teste exercita o MESMO codigo que vais colar, e falha se o server.js mudar.
const fs = require('node:fs');
const path = require('node:path');

function aplicar(src, patches = JSON.parse(fs.readFileSync(path.join(__dirname, 'seg-patches.json'), 'utf8'))) {
  let out = src;
  for (const p of patches) {
    const n = out.split(p.antes).length - 1;
    if (n !== 1) throw new Error(`Patch ${p.id}: a ancora aparece ${n} vezes (esperava 1). O server.js mudou?`);
    out = out.replace(p.antes, () => p.depois);
  }
  return out;
}
module.exports = { aplicar };
