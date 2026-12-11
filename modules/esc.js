'use strict';
// ETAPA E: ESCALAR (prefixo esc_). Ponto de entrada.
// Parte 1: pontuacao de leads, e-mail pelo backend, testes A/B.
// Parte 2: avaliacao e treino, melhor hora por ramo, pos-venda e indicacoes.
// Tudo DESLIGADO por defeito (setting esc_ativo = false). Nao cria nenhum caminho de envio por WhatsApp.
// Ligacao ao server.js: ver INTEGRACAO.md.
const score = require('./esc_score');
const ab = require('./esc_ab');
const email = require('./esc_email');
const avaliacao = require('./esc_avaliacao');
const hora = require('./esc_hora');
const posvenda = require('./esc_posvenda');
const { num, ativo } = require('./esc_util');

// ---------------------------------------------------------------- migracoes (idempotentes)
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS esc_experiencias (
     id SERIAL PRIMARY KEY,
     nome TEXT NOT NULL,
     variantes JSONB NOT NULL,
     ativa BOOLEAN NOT NULL DEFAULT TRUE,
     criada_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     encerrada_em TIMESTAMPTZ,
     conclusao TEXT
   );
   CREATE UNIQUE INDEX IF NOT EXISTS esc_experiencias_uma_ativa ON esc_experiencias (ativa) WHERE ativa;
   CREATE TABLE IF NOT EXISTS esc_atribuicoes (
     id SERIAL PRIMARY KEY,
     experiencia_id INT NOT NULL REFERENCES esc_experiencias(id) ON DELETE CASCADE,
     lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
     variante TEXT NOT NULL,
     texto TEXT,
     atribuido_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     UNIQUE (experiencia_id, lead_id)
   );`,
  `CREATE TABLE IF NOT EXISTS esc_email_fila (
     id SERIAL PRIMARY KEY,
     email TEXT NOT NULL,
     nome TEXT,
     negocio TEXT,
     assunto TEXT,
     corpo TEXT,
     origem TEXT,
     estado TEXT NOT NULL DEFAULT 'pendente',
     erro TEXT,
     tentativas INT NOT NULL DEFAULT 0,
     criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     a_enviar_em TIMESTAMPTZ,
     enviado_em TIMESTAMPTZ
   );
   CREATE INDEX IF NOT EXISTS esc_email_fila_estado_idx ON esc_email_fila(estado, id);
   CREATE INDEX IF NOT EXISTS esc_email_fila_email_idx ON esc_email_fila(email);
   CREATE TABLE IF NOT EXISTS esc_email_supressao (
     email TEXT PRIMARY KEY,
     motivo TEXT,
     criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
   );`,
  // ---- Parte 2: avaliacao, propostas e treino
  `CREATE TABLE IF NOT EXISTS esc_avaliacoes (
     id SERIAL PRIMARY KEY,
     lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
     ultima_msg_id INT NOT NULL,
     n_mensagens INT NOT NULL,
     total INT NOT NULL,
     criterios JSONB NOT NULL,
     resumo TEXT,
     criada_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     UNIQUE (lead_id, ultima_msg_id)
   );
   CREATE TABLE IF NOT EXISTS esc_propostas (
     id SERIAL PRIMARY KEY,
     estado TEXT NOT NULL DEFAULT 'pendente',
     resumo TEXT,
     alteracoes JSONB NOT NULL,
     bloco TEXT NOT NULL,
     prompt_base TEXT NOT NULL,
     prompt_aplicado TEXT,
     base_avaliacoes INT,
     criada_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     decidida_em TIMESTAMPTZ
   );
   CREATE UNIQUE INDEX IF NOT EXISTS esc_propostas_uma_pendente ON esc_propostas (estado) WHERE estado = 'pendente';
   CREATE TABLE IF NOT EXISTS esc_treino_sessoes (
     id SERIAL PRIMARY KEY,
     perfil TEXT NOT NULL,
     ramo TEXT,
     estado TEXT NOT NULL DEFAULT 'ativa',
     mensagens JSONB NOT NULL DEFAULT '[]'::jsonb,
     avaliacao JSONB,
     criada_em TIMESTAMPTZ NOT NULL DEFAULT now()
   );`,
  // ---- Parte 2: pos-venda e indicacoes
  `CREATE TABLE IF NOT EXISTS esc_posvenda (
     id SERIAL PRIMARY KEY,
     lead_id INT NOT NULL UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
     estado TEXT NOT NULL DEFAULT 'ativo',
     ganho_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     valor_aoa BIGINT,
     satisfacao TEXT,
     notas TEXT
   );
   CREATE TABLE IF NOT EXISTS esc_posvenda_passos (
     id SERIAL PRIMARY KEY,
     posvenda_id INT NOT NULL REFERENCES esc_posvenda(id) ON DELETE CASCADE,
     tipo TEXT NOT NULL,
     estado TEXT NOT NULL DEFAULT 'agendado',
     texto TEXT,
     devido_em TIMESTAMPTZ NOT NULL,
     aprovado_em TIMESTAMPTZ,
     enviado_em TIMESTAMPTZ,
     erro TEXT,
     UNIQUE (posvenda_id, tipo)
   );
   CREATE TABLE IF NOT EXISTS esc_indicacoes (
     id SERIAL PRIMARY KEY,
     posvenda_id INT NOT NULL REFERENCES esc_posvenda(id) ON DELETE CASCADE,
     nome TEXT NOT NULL,
     telefone TEXT NOT NULL,
     consentimento BOOLEAN NOT NULL CHECK (consentimento),
     nota TEXT,
     criada_em TIMESTAMPTZ NOT NULL DEFAULT now()
   );`,
];

async function migrate(db) {
  const q = typeof db === 'function' ? db : (t, p) => db.query(t, p);
  for (const sql of MIGRATIONS) await q(sql);
}

// ---------------------------------------------------------------- configuracao
const BOOLS = ['esc_ativo', 'esc_ordenar_por_score', 'esc_email_ativo', 'esc_hora_ativo', 'esc_posvenda_ativo'];
const NUMS = { esc_email_limite_dia: [1, 100], esc_email_intervalo_min: [2, 240], esc_amostra_min_ramo: [3, 200], esc_amostra_min_hora: [3, 200] };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function validarConfig(b) {
  const body = b && typeof b === 'object' ? b : {};
  const valores = {};
  const erros = [];
  for (const k of BOOLS) {
    if (!has(body, k)) continue;
    if (typeof body[k] === 'boolean') valores[k] = body[k];
    else erros.push(`${k} tem de ser true ou false`);
  }
  for (const [k, [min, max]] of Object.entries(NUMS)) {
    if (!has(body, k)) continue;
    const n = Number(body[k]);
    if (Number.isInteger(n) && n >= min && n <= max) valores[k] = n;
    else erros.push(`${k} tem de ser um inteiro entre ${min} e ${max}`);
  }
  if (!Object.keys(valores).length && !erros.length) erros.push('nada para alterar');
  return { valores, erros };
}

function lerConfig(s) {
  return {
    esc_ativo: s.esc_ativo === true,
    esc_ordenar_por_score: s.esc_ordenar_por_score === true,
    esc_email_ativo: s.esc_email_ativo === true,
    esc_hora_ativo: s.esc_hora_ativo === true,
    esc_posvenda_ativo: s.esc_posvenda_ativo === true,
    esc_amostra_min_hora: num(s.esc_amostra_min_hora, 15, 3, 200),
    esc_email_limite_dia: num(s.esc_email_limite_dia, 30, 1, 100),
    esc_email_intervalo_min: num(s.esc_email_intervalo_min, 8, 2, 240),
    esc_amostra_min_ramo: num(s.esc_amostra_min_ramo, 10, 3, 200),
  };
}

const TOOLS = [
  ...score.TOOLS,
  ...ab.TOOLS,
  ...email.TOOLS,
  ...avaliacao.TOOLS,
  ...hora.TOOLS,
  ...posvenda.TOOLS,
  {
    type: 'function',
    function: {
      name: 'esc_configurar',
      description: 'Liga ou desliga funcoes da etapa Escalar e ajusta os seus limites. Tudo vem desligado por defeito. Ligar qualquer funcao pede confirmacao ao dono. ativo = interruptor geral; ordenar_por_score = a fila de WhatsApp passa a sair por pontuacao (continua dentro da janela e do limite); hora_ativo = a fila prefere os leads cujo ramo tem a melhor hora agora (nunca espera nem sai da janela); posvenda_ativo = prepara rascunhos de pos-venda (cada envio exige aprovacao); email_ativo = envio de e-mails pelo backend; email_limite_dia (1 a 100); email_intervalo_min (2 a 240); amostra_min_ramo (3 a 200); amostra_min_hora (3 a 200).',
      parameters: {
        type: 'object',
        properties: {
          ativo: { type: 'boolean' },
          ordenar_por_score: { type: 'boolean' },
          email_ativo: { type: 'boolean' },
          hora_ativo: { type: 'boolean' },
          posvenda_ativo: { type: 'boolean' },
          amostra_min_hora: { type: 'integer' },
          email_limite_dia: { type: 'integer' },
          email_intervalo_min: { type: 'integer' },
          amostra_min_ramo: { type: 'integer' },
          confirm: { type: 'boolean' },
        },
      },
    },
  },
];

// ---------------------------------------------------------------- arranque
let P = null;

function init(deps) {
  for (const k of ['db', 'getSettings', 'setSetting', 'audit', 'groq', 'agentSystem', 'confirmGate', 'scheduleFrom', 'inWindow', 'C']) {
    if (!deps || deps[k] === undefined) throw new Error(`esc.init: falta ${k}`);
  }
  const parts = {
    score: score.create(deps),
    ab: ab.create(deps),
    email: email.create(deps),
    avaliacao: avaliacao.create(deps),
    hora: hora.create(deps),
    posvenda: posvenda.create(deps),
  };

  async function configurar(a, ctx) {
    const mapa = {
      esc_ativo: a.ativo,
      esc_ordenar_por_score: a.ordenar_por_score,
      esc_email_ativo: a.email_ativo,
      esc_hora_ativo: a.hora_ativo,
      esc_posvenda_ativo: a.posvenda_ativo,
      esc_amostra_min_hora: a.amostra_min_hora,
      esc_email_limite_dia: a.email_limite_dia,
      esc_email_intervalo_min: a.email_intervalo_min,
      esc_amostra_min_ramo: a.amostra_min_ramo,
    };
    const body = {};
    for (const [k, v] of Object.entries(mapa)) if (v !== undefined && v !== null) body[k] = v;
    const { valores, erros } = validarConfig(body);
    if (erros.length) return { error: erros.join('; ') };
    const liga = BOOLS.some((k) => valores[k] === true);
    if (liga || valores.esc_email_limite_dia > 50) {
      const g = deps.confirmGate('esc_configurar', a, ctx, `Alterar a etapa Escalar: ${JSON.stringify(valores)}. Isto muda o que o sistema envia ou a ordem da fila.`, null);
      if (g.stop) return g.stop;
    }
    return aplicar(valores, 'agent');
  }

  async function aplicar(valores, actor) {
    for (const [k, v] of Object.entries(valores)) await deps.setSetting(k, v);
    const r = { ok: true, config: lerConfig(await deps.getSettings()) };
    await deps.audit(actor, 'esc_configurar', valores, r);
    return r;
  }

  const impl = {
    ...parts.score.impl,
    ...parts.ab.impl,
    ...parts.email.impl,
    ...parts.avaliacao.impl,
    ...parts.hora.impl,
    ...parts.posvenda.impl,
    esc_configurar: (a, ctx) => configurar(a, ctx),
  };

  P = { ...parts, impl, aplicar, deps };
  return module.exports;
}

function mount(app, wrap) {
  if (!P) throw new Error('esc.mount: chama esc.init(deps) primeiro');
  app.get('/api/esc/estado', wrap(async (_req, res) => {
    const s = await P.deps.getSettings();
    const exp = await P.ab.expAtiva();
    res.json({
      config: lerConfig(s),
      experiencia_ativa: exp ? { id: exp.id, nome: exp.nome } : null,
      perfil_definido: score.perfilDefinido(score.normalizarPerfil(s.esc_perfil_cliente)),
    });
  }));
  app.put('/api/esc/config', wrap(async (req, res) => {
    const { valores, erros } = validarConfig(req.body);
    if (erros.length) return res.status(400).json({ error: erros.join('; ') });
    res.json(await P.aplicar(valores, 'app'));
  }));
  P.score.routes(app, wrap);
  P.ab.routes(app, wrap);
  P.email.routes(app, wrap);
  P.avaliacao.routes(app, wrap);
  P.hora.routes(app, wrap);
  P.posvenda.routes(app, wrap);
}

// rotas publicas (sem x-app-token): so a ligacao de saida dos e-mails
function mountPublic(app, wrap) {
  if (!P) throw new Error('esc.mountPublic: chama esc.init(deps) primeiro');
  P.email.publicRoutes(app, wrap);
}

// ---------------------------------------------------------------- hooks (nunca partem o sistema existente)
async function tick() {
  try {
    if (P) {
      await P.email.tick();
      await P.posvenda.tick().catch((e) => console.error('esc posvenda tick', e.message));
    }
  } catch (e) {
    console.error('esc tick', e.message);
  }
}
// Hook do tick(): devolve o id do lead pendente a enviar, ou null para manter a ordem original (por id).
// Combina: pontuacao (esc_ordenar_por_score) e preferencia pela melhor hora do ramo (esc_hora_ativo).
// So escolhe entre leads pendentes e nunca adia ninguem: janela, limite e intervalo continuam no tick().
async function escolherProximo() {
  try {
    if (!P) return null;
    const s = await P.deps.getSettings();
    if (!ativo(s)) return null;
    const porScore = s.esc_ordenar_por_score === true && score.perfilDefinido(score.normalizarPerfil(s.esc_perfil_cliente));
    const porHora = s.esc_hora_ativo === true;
    if (!porScore && !porHora) return null;
    let cand;
    if (porScore) {
      cand = (await P.score.rankPendentes()).map((x) => x.lead);
    } else {
      const { rows } = await P.deps.db("SELECT id, business FROM leads WHERE status='pending' ORDER BY id LIMIT 2000");
      cand = rows;
    }
    if (!cand.length) return null;
    if (porHora) {
      const rec = await P.hora.recomendacoes();
      cand = hora.preferirNaHora(cand, rec, P.hora.horaAgora());
    }
    return cand[0].id;
  } catch (e) {
    console.error('esc escolherProximo', e.message);
    return null;
  }
}
async function instrucaoVariante(lead) {
  try {
    return P ? await P.ab.instrucaoVariante(lead) : null;
  } catch (e) {
    console.error('esc instrucaoVariante', e.message);
    return null;
  }
}
async function registarTexto(lead, texto) {
  if (P) await P.ab.registarTexto(lead, texto); // ja trata os proprios erros
}
// devolve undefined se a ferramenta nao e da etapa E
async function toolImpl(name, a, ctx) {
  const fn = P && P.impl[name];
  if (!fn) return undefined;
  return fn(a && typeof a === 'object' && !Array.isArray(a) ? a : {}, ctx);
}

module.exports = {
  init, migrate, mount, mountPublic, TOOLS, toolImpl, tick, escolherProximo, instrucaoVariante, registarTexto,
  validarConfig, lerConfig, ativo,
  _partes: () => P,
};
