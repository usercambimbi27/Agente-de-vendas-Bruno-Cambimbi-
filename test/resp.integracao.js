'use strict';
// Aplica, em memoria, as ligacoes do INTEGRACAO.md ao server.js. E a MESMA lista do documento:
// o teste e2e usa-a para provar que as ancoras existem (uma vez cada) e que o resultado funciona.
const PONTOS = [
  {
    nome: '1. require',
    ancora: "const { Pool } = require('pg');",
    novo: "const { Pool } = require('pg');\nconst resp = require('./modules/resp'); // etapa A (resp_)",
  },
  {
    nome: '2. migracao dentro do initDb',
    ancora: "    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);\n  `);\n}",
    novo: "    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);\n  `);\n  await resp.migrate(db); // etapa A (resp_)\n}",
  },
  {
    nome: '3. init com as pecas do server.js',
    ancora: "// ---------------------------------------------------------------- arranque\nasync function start() {",
    novo:
      "// etapa A (resp_): entrega as pecas existentes ao modulo\n" +
      "resp.init({\n" +
      "  db, getSettings, setSetting, audit, raiseAlert, sendWhatsApp, waha, groq, agentSystem,\n" +
      "  blockedReason, inWindow, scheduleFrom, sendManual, confirmGate, C,\n" +
      "  // guardaExtra: async (lead, tipo) => 'motivo' | null   (a etapa B liga aqui as guardas dela)\n" +
      "});\n\n" +
      "// ---------------------------------------------------------------- arranque\nasync function start() {",
  },
  {
    nome: '4. rotas /api/resp (depois do token)',
    ancora: "app.get('/api/status', wrap(",
    novo: "resp.registarRotas(app); // etapa A (resp_), atras do x-app-token\n\napp.get('/api/status', wrap(",
  },
  {
    nome: '5. cron',
    ancora: "  cron.schedule('* * * * *', tick);",
    novo: "  cron.schedule('* * * * *', tick);\n  cron.schedule('* * * * *', resp.tick); // etapa A: follow-ups",
  },
  {
    nome: '6. webhook: notas de voz',
    ancora: "    const text = (p.body || '').trim();\n    if (!text) return;\n    if (p.id) {",
    novo:
      "    let text = (p.body || '').trim();\n" +
      "    if (!text) { text = await resp.audioParaTexto(p, phone); if (!text) return; } // etapa A: notas de voz\n" +
      "    if (p.id) {",
  },
  {
    nome: '7. REPLY_TASK com campos extra',
    ancora: "agentSystem(lead, s, fo[0] && fo[0].body, false) + REPLY_TASK }];",
    novo: "agentSystem(lead, s, fo[0] && fo[0].body, false) + REPLY_TASK + (await resp.replyTaskExtra(lead, s)) }];",
  },
  {
    nome: '8. depois da resposta (qualificacao e materiais)',
    ancora: "\n  if (isTest) {\n    await sleep(1500);",
    novo: "\n  await resp.depoisDaResposta(lead, out); // etapa A: qualificacao e materiais\n\n  if (isTest) {\n    await sleep(1500);",
  },
  {
    nome: '9. etiqueta dos alertas novos',
    ancora: "    const label = kind === 'quente' ? 'Lead quente' : 'Pede atendimento humano';",
    novo: "    const label = resp.etiquetaAlerta(kind) || (kind === 'quente' ? 'Lead quente' : 'Pede atendimento humano');",
  },
  {
    nome: '10. get_lead mostra a qualificacao',
    ancora: "dossier: l.memory, ultima_resposta: l.last_inbound_at,\n  });",
    novo: "dossier: l.memory, ultima_resposta: l.last_inbound_at,\n    qualificacao: l.qualificacao || null,\n  });",
  },
  {
    nome: '11. toolImpl delega as ferramentas resp_',
    ancora: "async function toolImpl(name, a, ctx) {\n  switch (name) {",
    novo: "async function toolImpl(name, a, ctx) {\n  if (name.startsWith('resp_')) return resp.toolImpl(name, a, ctx); // etapa A\n  switch (name) {",
  },
  {
    nome: '12. ferramentas novas na lista TOOLS',
    ancora: "function pushUi(ctx, action) {",
    novo: "TOOLS.push(...resp.TOOLS); // etapa A (resp_)\n\nfunction pushUi(ctx, action) {",
  },
];

function aplicar(src) {
  let out = src;
  for (const p of PONTOS) {
    const n = out.split(p.ancora).length - 1;
    if (n !== 1) throw new Error(`ponto "${p.nome}": a ancora aparece ${n} vezes (devia ser 1)`);
    out = out.replace(p.ancora, () => p.novo);
  }
  return out;
}

module.exports = { PONTOS, aplicar };
