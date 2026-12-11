'use strict';
// Etapa E, funcao 2: pontuacao EXPLICAVEL de leads (0 a 100).
// Fatores: ramo (35) + cidade (20) + sinais (20) + taxa de resposta historica do ramo (25).
// Nada aqui envia mensagens: so calcula e, se o dono ligar esc_ordenar_por_score, escolhe a ordem da fila.
const { norm, pct, num, normalizarLista, ativo } = require('./esc_util');

const PESOS = { ramo: 35, cidade: 20, sinais: 20, historico: 25 };
const K_SUAVIZACAO = 10; // peso do "prior" global ao suavizar a taxa de um ramo com poucos envios
const MAX_PENDENTES = 2000;

function normalizarPerfil(p) {
  const o = p && typeof p === 'object' ? p : {};
  return {
    ramos: normalizarLista(o.ramos),
    cidades: normalizarLista(o.cidades),
    sinais: normalizarLista(o.sinais),
  };
}
const perfilDefinido = (p) => p.ramos.length + p.cidades.length + p.sinais.length > 0;

const textoDoLead = (lead) => norm([lead.name, lead.business, lead.brief, lead.memory].filter(Boolean).join(' | '));

// rows: [{ ramo, n, resp }] (ramo pode ser null). Junta ramos que so diferem em acentos/maiusculas.
function construirHistorico(rows, minimo) {
  const global = { n: 0, resp: 0 };
  const ramos = new Map();
  for (const r of rows || []) {
    const n = Number(r.n) || 0;
    const resp = Number(r.resp) || 0;
    global.n += n;
    global.resp += resp;
    const k = norm(r.ramo);
    if (!k) continue;
    const cur = ramos.get(k) || { n: 0, resp: 0 };
    cur.n += n;
    cur.resp += resp;
    ramos.set(k, cur);
  }
  return { global, ramos, minimo: Math.max(1, Number(minimo) || 10) };
}

function scoreLead(lead, perfil, hist) {
  const texto = textoDoLead(lead);
  const ramoLead = norm(lead.business);
  const fatores = [];

  // 1. ramo
  {
    let pontos = 0;
    let detalhe;
    if (!perfil.ramos.length) detalhe = 'ramos prioritários não definidos';
    else if (!ramoLead) detalhe = 'ramo do lead não indicado';
    else {
      const idx = perfil.ramos.findIndex((r) => {
        const rn = norm(r);
        if (!rn) return false;
        // aceita o plural escrito pelo dono ("clinicas" casa com "clinica dentaria")
        const formas = rn.length > 4 && rn.endsWith('s') ? [rn, rn.slice(0, -1)] : [rn];
        return formas.some((f) => ramoLead.includes(f)) || (ramoLead.length >= 3 && rn.includes(ramoLead));
      });
      if (idx >= 0) {
        pontos = Math.max(20, PESOS.ramo - 5 * idx);
        detalhe = `ramo corresponde a "${perfil.ramos[idx]}" (posição ${idx + 1} na lista)`;
      } else detalhe = 'ramo fora da lista de prioritários';
    }
    fatores.push({ id: 'ramo', nome: 'Ramo prioritário', pontos, max: PESOS.ramo, detalhe });
  }

  // 2. cidade (o lead nao tem campo de cidade: procura-se no nome, ramo, rascunho e dossier)
  {
    let pontos = 0;
    let detalhe;
    if (!perfil.cidades.length) detalhe = 'cidades prioritárias não definidas';
    else {
      const c = perfil.cidades.find((x) => norm(x) && texto.includes(norm(x)));
      if (c) {
        pontos = PESOS.cidade;
        detalhe = `menciona "${c}"`;
      } else detalhe = 'nenhuma cidade prioritária encontrada nos dados do lead';
    }
    fatores.push({ id: 'cidade', nome: 'Cidade', pontos, max: PESOS.cidade, detalhe });
  }

  // 3. sinais (10 pontos cada, ate 20)
  {
    let pontos = 0;
    let detalhe;
    if (!perfil.sinais.length) detalhe = 'sinais não definidos';
    else {
      const achados = perfil.sinais.filter((x) => norm(x) && texto.includes(norm(x)));
      pontos = Math.min(PESOS.sinais, achados.length * 10);
      detalhe = achados.length ? `sinais encontrados: ${achados.join(', ')}` : 'nenhum sinal encontrado';
    }
    fatores.push({ id: 'sinais', nome: 'Sinais', pontos, max: PESOS.sinais, detalhe });
  }

  // 4. taxa de resposta historica do ramo (so com amostra minima)
  {
    let pontos = 0;
    let detalhe;
    let dados = false;
    const g = hist.global;
    const gRate = g.n >= hist.minimo ? g.resp / g.n : null;
    const r = ramoLead ? hist.ramos.get(ramoLead) : null;
    if (!ramoLead) detalhe = 'ramo do lead não indicado';
    else if (!r || r.n < hist.minimo || gRate === null) {
      detalhe = `sem dados suficientes (${r ? r.n : 0} envios neste ramo; mínimo ${hist.minimo})`;
    } else {
      const suav = (r.resp + K_SUAVIZACAO * gRate) / (r.n + K_SUAVIZACAO);
      pontos = Math.round(PESOS.historico * Math.min(1, suav / Math.max(2 * gRate, 0.05)));
      dados = true;
      detalhe = `${r.resp} respostas em ${r.n} envios (${pct(r.resp / r.n)}%) contra ${pct(gRate)}% no total`;
    }
    fatores.push({ id: 'historico', nome: 'Resposta histórica do ramo', pontos, max: PESOS.historico, detalhe, dados });
  }

  const score = Math.max(0, Math.min(100, fatores.reduce((a, f) => a + f.pontos, 0)));
  const explicacao = fatores.map((f) => `${f.nome} ${f.pontos}/${f.max}`).join(', ');
  return { score, fatores, explicacao };
}

function ordenar(itens) {
  return itens.slice().sort((a, b) => b.score - a.score || a.lead.id - b.lead.id);
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'esc_definir_perfil_cliente',
      description: 'Define o cliente ideal do Bruno para a pontuacao de leads: ramos prioritarios (por ordem de importancia), cidades e sinais (palavras que indicam um bom lead). Substitui o perfil anterior. Nao envia nada.',
      parameters: {
        type: 'object',
        properties: {
          ramos: { type: 'array', items: { type: 'string' } },
          cidades: { type: 'array', items: { type: 'string' } },
          sinais: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_melhores',
      description: 'Lista os leads pendentes (ainda por mexer) com melhor pontuacao, com os fatores de cada um. So leitura.',
      parameters: { type: 'object', properties: { limite: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_ver_score',
      description: 'Mostra a pontuacao de UM lead (0 a 100) e os fatores que a compoem. So leitura.',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' } }, required: ['lead_id'] },
    },
  },
];

function create(deps) {
  const { db, getSettings } = deps;

  async function carregarHistorico(minimo) {
    const { rows } = await db(
      `SELECT lower(trim(l.business)) AS ramo, count(*)::int AS n,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m WHERE m.lead_id = l.id AND m.direction = 'in'))::int AS resp
       FROM leads l WHERE l.sent_at IS NOT NULL GROUP BY 1`
    );
    return construirHistorico(rows, minimo);
  }

  async function contexto() {
    const s = await getSettings();
    const perfil = normalizarPerfil(s.esc_perfil_cliente);
    const minimo = num(s.esc_amostra_min_ramo, 10, 3, 200);
    return { s, perfil, hist: await carregarHistorico(minimo) };
  }

  // leads pendentes ordenados por score (desc) e id (asc, para desempatar de forma estavel)
  async function rankPendentes(limite) {
    const { perfil, hist } = await contexto();
    const { rows } = await db(
      `SELECT id, phone, name, business, brief, memory FROM leads WHERE status = 'pending' ORDER BY id LIMIT ${MAX_PENDENTES}`
    );
    const itens = rows.map((lead) => ({ lead, ...scoreLead(lead, perfil, hist) }));
    const out = ordenar(itens);
    return limite ? out.slice(0, limite) : out;
  }

  // Hook do tick(): devolve o id do lead pendente a enviar, ou null para manter a ordem original (por id).
  async function escolherProximo() {
    const s = await getSettings();
    if (!ativo(s) || s.esc_ordenar_por_score !== true) return null;
    if (!perfilDefinido(normalizarPerfil(s.esc_perfil_cliente))) return null;
    const r = await rankPendentes(1);
    return r.length ? r[0].lead.id : null;
  }

  const vista = (it) => ({
    lead_id: it.lead.id,
    nome: it.lead.name || it.lead.phone,
    ramo: it.lead.business || null,
    score: it.score,
    explicacao: it.explicacao,
    fatores: it.fatores.map((f) => ({ fator: f.nome, pontos: f.pontos, max: f.max, detalhe: f.detalhe })),
  });

  async function melhores(limite) {
    const n = num(limite, 10, 1, 30);
    const { perfil } = await contexto();
    const lista = (await rankPendentes(n)).map(vista);
    return {
      perfil_definido: perfilDefinido(perfil),
      aviso: perfilDefinido(perfil) ? null : 'Define primeiro o cliente ideal (ramos, cidades, sinais); sem perfil a pontuacao so usa o historico.',
      leads: lista,
    };
  }

  async function verScore(leadId) {
    const id = Number(leadId);
    if (!Number.isInteger(id) || id < 1) return { error: 'lead_id invalido' };
    const { rows } = await db('SELECT id, phone, name, business, brief, memory FROM leads WHERE id=$1', [id]);
    if (!rows.length) return { error: 'lead nao encontrado' };
    const { perfil, hist } = await contexto();
    return vista({ lead: rows[0], ...scoreLead(rows[0], perfil, hist) });
  }

  // Pontua uma lista enviada pela app (os leads "por mexer" do repositorio vivem no telemovel, nao no backend).
  // Sem estado: nao grava nada. Cada item: { id, nome, negocio, descricao }.
  async function avaliarLista(lista, limite) {
    if (!Array.isArray(lista) || !lista.length) return { error: 'envia uma lista de leads' };
    if (lista.length > 2000) return { error: 'no maximo 2000 leads de cada vez' };
    const { perfil, hist } = await contexto();
    const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
    const itens = lista.map((x, i) => {
      const o = x && typeof x === 'object' ? x : {};
      const lead = { id: i, name: clip(o.nome, 300), business: clip(o.negocio, 300), brief: clip(o.descricao, 600) };
      return { lead, ref: clip(o.id, 40) || String(i), ...scoreLead(lead, perfil, hist) };
    });
    const top = ordenar(itens).slice(0, num(limite, 15, 1, 50));
    return {
      perfil_definido: perfilDefinido(perfil),
      total: lista.length,
      leads: top.map((it) => ({
        id: it.ref,
        nome: it.lead.name,
        ramo: it.lead.business,
        score: it.score,
        explicacao: it.explicacao,
        fatores: it.fatores.map((f) => ({ fator: f.nome, pontos: f.pontos, max: f.max, detalhe: f.detalhe })),
      })),
    };
  }

  async function guardarPerfil(a, actor) {
    const perfil = normalizarPerfil(a);
    if (!perfilDefinido(perfil)) return { error: 'indica pelo menos um ramo, uma cidade ou um sinal' };
    await deps.setSetting('esc_perfil_cliente', perfil);
    const r = { ok: true, perfil };
    await deps.audit(actor, 'esc_definir_perfil_cliente', perfil, r);
    return r;
  }

  const impl = {
    esc_definir_perfil_cliente: (a) => guardarPerfil(a || {}, 'agent'),
    esc_melhores: (a) => melhores(a && a.limite),
    esc_ver_score: (a) => verScore(a && a.lead_id),
  };

  function routes(app, wrap) {
    app.get('/api/esc/perfil', wrap(async (_req, res) => {
      const s = await getSettings();
      res.json(normalizarPerfil(s.esc_perfil_cliente));
    }));
    app.put('/api/esc/perfil', wrap(async (req, res) => {
      const r = await guardarPerfil(req.body || {}, 'app');
      if (r.error) return res.status(400).json(r);
      res.json(r.perfil);
    }));
    app.get('/api/esc/score/melhores', wrap(async (req, res) => {
      res.json(await melhores(req.query.limite));
    }));
    app.post('/api/esc/score/avaliar', wrap(async (req, res) => {
      const b = req.body || {};
      const r = await avaliarLista(b.leads, b.limite);
      res.status(r.error ? 400 : 200).json(r);
    }));
    app.get('/api/esc/score/lead/:id', wrap(async (req, res) => {
      const r = await verScore(req.params.id);
      res.status(r.error ? 404 : 200).json(r);
    }));
  }

  return { impl, routes, escolherProximo, rankPendentes, carregarHistorico, contexto };
}

module.exports = { TOOLS, create, PESOS, normalizarPerfil, perfilDefinido, construirHistorico, scoreLead, ordenar };
