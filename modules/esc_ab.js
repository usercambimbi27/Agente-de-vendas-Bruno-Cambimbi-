'use strict';
// Etapa E, funcao 1: testes A/B de abertura.
// A variante de cada lead e determinista (hash de experiencia+lead). O resultado calcula-se das tabelas
// leads e messages: nao ha nenhum hook de envio. Nunca se declara vencedor sem amostra e sem diferenca clara.
const { norm, pct, wilson, twoPropZ, hashIndex, ativo } = require('./esc_util');

const AMOSTRA_MIN = 30; // maduros (>= 48 h depois do envio) por variante
const H48 = 48 * 3600 * 1000;

function validarVariantes(v) {
  if (!Array.isArray(v) || v.length < 2 || v.length > 4) return { erro: 'indica entre 2 e 4 variantes' };
  const ids = new Set();
  const out = [];
  for (const x of v) {
    const id = String((x && x.id) || '').trim().toLowerCase();
    const instrucao = String((x && (x.instrucao || x['instrução'])) || '').replace(/\s+/g, ' ').trim();
    if (!/^[a-z0-9_-]{1,20}$/.test(id)) return { erro: 'id de variante invalido (letras, numeros, - e _; ate 20 caracteres)' };
    if (ids.has(id)) return { erro: `id de variante repetido: ${id}` };
    if (instrucao.length < 5 || instrucao.length > 400) return { erro: `a instrucao da variante ${id} tem de ter entre 5 e 400 caracteres` };
    ids.add(id);
    out.push({ id, instrucao });
  }
  return { variantes: out };
}

// variante deterministica: a mesma (experiencia, lead) da sempre a mesma variante
function varianteDe(exp, leadId) {
  const vs = exp.variantes;
  return vs[hashIndex(`esc:${exp.id}:${leadId}`, vs.length)];
}

// texto exato que entra na instrucao do generateOutreach
function instrucaoDaVariante(exp, v) {
  return `VARIANTE DE TESTE "${v.id}" (experiência "${exp.nome}"): ${v.instrucao}\nAplica esta variante apenas ao estilo da abertura e não contraria nenhuma das regras acima (máximo 3 frases curtas, sem emojis, uma só pergunta, saída fácil, sem inventar factos).`;
}

const iguais = (a, b) => norm(a).replace(/["']/g, '') === norm(b).replace(/["']/g, '');

// linhas: [{ variante, texto, enviada, enviada_em, primeira_resposta, interest, status }]
function agregar(variantes, linhas, agora, minimo = AMOSTRA_MIN) {
  const m = new Map(
    variantes.map((v) => [
      v.id,
      { id: v.id, instrucao: v.instrucao, atribuidos: 0, enviados: 0, descartados: 0, maduros: 0, a_aguardar: 0, respostas_48h: 0, quentes: 0, saidas: 0 },
    ])
  );
  for (const l of linhas) {
    const v = m.get(l.variante);
    if (!v) continue;
    v.atribuidos++;
    if (!l.enviada_em) continue; // ainda nao foi enviada
    // so conta se a abertura enviada foi mesmo a gerada com esta variante (o dono pode ter escrito outra)
    if (!l.texto || !iguais(l.texto, l.enviada)) {
      v.descartados++;
      continue;
    }
    v.enviados++;
    if (l.interest === 'quente') v.quentes++;
    if (l.status === 'opted_out') v.saidas++;
    const t0 = new Date(l.enviada_em).getTime();
    if (agora - t0 >= H48) {
      v.maduros++;
      if (l.primeira_resposta && new Date(l.primeira_resposta).getTime() - t0 <= H48) v.respostas_48h++;
    } else v.a_aguardar++;
  }
  const out = [...m.values()].map((v) => {
    const ic = wilson(v.respostas_48h, v.maduros);
    return {
      ...v,
      taxa_resposta_48h: v.maduros ? pct(v.respostas_48h / v.maduros) : null,
      ic95_resposta: v.maduros ? [pct(ic[0]), pct(ic[1])] : null,
      taxa_quente: v.enviados ? pct(v.quentes / v.enviados) : null,
      taxa_saida: v.enviados ? pct(v.saidas / v.enviados) : null,
      amostra_pequena: v.maduros < minimo,
      aviso: v.maduros < minimo ? `amostra pequena (${v.maduros} de ${minimo} envios com 48 h completas)` : null,
    };
  });
  return { variantes: out, veredicto: veredicto(out, minimo) };
}

function veredicto(vs, minimo = AMOSTRA_MIN) {
  const peq = vs.filter((v) => v.maduros < minimo);
  if (peq.length) {
    return {
      estado: 'amostra_pequena',
      variante: null,
      texto: `Amostra pequena: ${peq.map((v) => `${v.id} tem ${v.maduros}`).join(', ')} (mínimo ${minimo} por variante, contando só envios com 48 h completas). Ainda não há dados para dizer qual variante é melhor.`,
    };
  }
  const ord = vs.slice().sort((a, b) => b.respostas_48h / b.maduros - a.respostas_48h / a.maduros);
  const z = twoPropZ(ord[0].respostas_48h, ord[0].maduros, ord[1].respostas_48h, ord[1].maduros);
  if (z >= 1.96) {
    return {
      estado: 'indicacao',
      variante: ord[0].id,
      texto: `Indicação (não é garantia): a variante ${ord[0].id} respondeu mais (${ord[0].taxa_resposta_48h}% contra ${ord[1].taxa_resposta_48h}%) e a diferença é estatisticamente indicativa. Confirma com mais envios antes de decidir.`,
    };
  }
  return { estado: 'sem_diferenca', variante: null, texto: 'Sem diferença clara entre as variantes com os dados atuais. Nenhuma variante pode ser declarada melhor.' };
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'esc_criar_experiencia',
      description: 'Cria um teste A/B da primeira mensagem de prospeccao: 2 a 4 variantes, cada uma com um id curto e uma instrucao ao gerador (por exemplo, abrir com uma pergunta sobre o ramo). So pode haver uma experiencia ativa. Cada lead recebe sempre a mesma variante. Nao envia nada.',
      parameters: {
        type: 'object',
        properties: {
          nome: { type: 'string' },
          variantes: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'string' }, instrucao: { type: 'string' } }, required: ['id', 'instrucao'] },
          },
        },
        required: ['nome', 'variantes'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_ver_experiencia',
      description: 'Mostra os resultados de um teste A/B (por defeito o ativo, ou o ultimo): taxa de resposta em 48 horas, quentes e pedidos para sair por variante, com aviso de amostra pequena. Nunca declares vencedor se o veredicto nao o indicar.',
      parameters: { type: 'object', properties: { id: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_encerrar_experiencia',
      description: 'Encerra um teste A/B (as aberturas voltam ao normal). Pede confirmacao ao dono. Nao altera o prompt.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer' }, conclusao: { type: 'string' }, confirm: { type: 'boolean' } },
        required: ['id'],
      },
    },
  },
];

function create(deps) {
  const { db, getSettings } = deps;

  async function expAtiva() {
    const { rows } = await db('SELECT * FROM esc_experiencias WHERE ativa LIMIT 1');
    return rows[0] || null;
  }

  // Hook 1 do generateOutreach: devolve o texto a juntar a instrucao (ou null se nao ha experiencia ativa)
  async function instrucaoVariante(lead) {
    if (!lead || !Number.isInteger(lead.id)) return null;
    if (!ativo(await getSettings())) return null;
    const exp = await expAtiva();
    if (!exp) return null;
    const v = varianteDe(exp, lead.id);
    await db(
      'INSERT INTO esc_atribuicoes(experiencia_id, lead_id, variante) VALUES($1,$2,$3) ON CONFLICT (experiencia_id, lead_id) DO NOTHING',
      [exp.id, lead.id, v.id]
    );
    return instrucaoDaVariante(exp, v);
  }

  // Hook 2 do generateOutreach: guarda o texto gerado, para so contar aberturas realmente enviadas com a variante
  async function registarTexto(lead, texto) {
    try {
      if (!lead || !Number.isInteger(lead.id) || !texto) return;
      await db(
        'UPDATE esc_atribuicoes SET texto=$2 WHERE lead_id=$1 AND experiencia_id IN (SELECT id FROM esc_experiencias WHERE ativa)',
        [lead.id, String(texto).slice(0, 2000)]
      );
    } catch (e) {
      console.error('esc registarTexto', e.message);
    }
  }

  async function analisar(id) {
    const { rows: er } = await db('SELECT * FROM esc_experiencias WHERE id=$1', [id]);
    if (!er.length) return { error: 'experiencia nao encontrada' };
    const exp = er[0];
    const { rows } = await db(
      `SELECT a.variante, a.texto, fo.body AS enviada, fo.created_at AS enviada_em, l.interest, l.status,
              (SELECT min(m.created_at) FROM messages m
                WHERE m.lead_id = a.lead_id AND m.direction = 'in' AND m.created_at > fo.created_at) AS primeira_resposta
       FROM esc_atribuicoes a
       JOIN leads l ON l.id = a.lead_id
       LEFT JOIN LATERAL (SELECT body, created_at FROM messages WHERE lead_id = a.lead_id AND direction = 'out' ORDER BY id LIMIT 1) fo ON true
       WHERE a.experiencia_id = $1`,
      [id]
    );
    const r = agregar(exp.variantes, rows, Date.now());
    return {
      experiencia: { id: exp.id, nome: exp.nome, ativa: exp.ativa, criada_em: exp.criada_em, encerrada_em: exp.encerrada_em, conclusao: exp.conclusao },
      amostra_minima: AMOSTRA_MIN,
      ...r,
    };
  }

  async function criar(a, actor) {
    const nome = String((a && a.nome) || '').replace(/\s+/g, ' ').trim();
    if (nome.length < 3 || nome.length > 60) return { error: 'o nome tem de ter entre 3 e 60 caracteres' };
    const v = validarVariantes(a && a.variantes);
    if (v.erro) return { error: v.erro };
    const ja = await expAtiva();
    if (ja) return { error: `ja existe uma experiencia ativa (id ${ja.id}, "${ja.nome}"); encerra-a primeiro`, status: 409 };
    let id;
    try {
      const { rows } = await db('INSERT INTO esc_experiencias(nome, variantes) VALUES($1,$2::jsonb) RETURNING id', [nome, JSON.stringify(v.variantes)]);
      id = rows[0].id;
    } catch (e) {
      if (e.code === '23505') return { error: 'ja existe uma experiencia ativa; encerra-a primeiro', status: 409 };
      throw e;
    }
    const s = await getSettings();
    const r = {
      ok: true,
      id,
      nome,
      variantes: v.variantes,
      aviso: ativo(s) ? null : 'A etapa Escalar esta desligada (esc_ativo): a experiencia so comeca a aplicar-se quando a ligares.',
    };
    await deps.audit(actor, 'esc_criar_experiencia', { nome, variantes: v.variantes }, r);
    return r;
  }

  async function encerrar(a, ctx, actor) {
    const id = Number(a && a.id);
    if (!Number.isInteger(id) || id < 1) return { error: 'id invalido' };
    const { rows } = await db('SELECT id, nome, ativa FROM esc_experiencias WHERE id=$1', [id]);
    if (!rows.length) return { error: 'experiencia nao encontrada' };
    if (!rows[0].ativa) return { error: 'esta experiencia ja esta encerrada' };
    if (ctx) {
      const g = deps.confirmGate('esc_encerrar_experiencia', a, ctx, `Encerrar a experiencia "${rows[0].nome}" (id ${id}). As aberturas voltam ao normal e a experiencia nao pode ser reaberta.`, null);
      if (g.stop) return g.stop;
    }
    const conclusao = a.conclusao ? String(a.conclusao).slice(0, 500) : null;
    await db('UPDATE esc_experiencias SET ativa=FALSE, encerrada_em=now(), conclusao=$2 WHERE id=$1', [id, conclusao]);
    const resumo = await analisar(id);
    const r = { ok: true, id, resultado_final: resumo };
    await deps.audit(actor, 'esc_encerrar_experiencia', { id, conclusao }, { ok: true, veredicto: resumo.veredicto });
    return r;
  }

  async function ver(id) {
    let alvo = Number(id);
    if (!Number.isInteger(alvo) || alvo < 1) {
      const { rows } = await db('SELECT id FROM esc_experiencias ORDER BY ativa DESC, id DESC LIMIT 1');
      if (!rows.length) return { error: 'ainda nao ha experiencias' };
      alvo = rows[0].id;
    }
    const r = await analisar(alvo);
    if (r.error) return r;
    const { rows: outras } = await db('SELECT id, nome, ativa FROM esc_experiencias ORDER BY id DESC LIMIT 10');
    return { ...r, todas: outras };
  }

  const impl = {
    esc_criar_experiencia: (a) => criar(a || {}, 'agent'),
    esc_ver_experiencia: (a) => ver(a && a.id),
    esc_encerrar_experiencia: (a, ctx) => encerrar(a || {}, ctx, 'agent'),
  };

  function routes(app, wrap) {
    app.get('/api/esc/ab', wrap(async (_req, res) => {
      const { rows } = await db('SELECT id, nome, ativa, criada_em, encerrada_em, jsonb_array_length(variantes)::int AS n_variantes FROM esc_experiencias ORDER BY id DESC LIMIT 20');
      res.json(rows);
    }));
    app.get('/api/esc/ab/:id', wrap(async (req, res) => {
      const r = req.params.id === 'ativa' ? await ver(null) : await ver(req.params.id);
      res.status(r.error ? 404 : 200).json(r);
    }));
    app.post('/api/esc/ab', wrap(async (req, res) => {
      const r = await criar(req.body || {}, 'app');
      res.status(r.error ? r.status || 400 : 200).json(r);
    }));
    // o botao da app pede confirmacao ao dono antes de chamar esta rota
    app.post('/api/esc/ab/:id/encerrar', wrap(async (req, res) => {
      const r = await encerrar({ id: req.params.id, conclusao: (req.body || {}).conclusao }, null, 'app');
      res.status(r.error ? 400 : 200).json(r);
    }));
  }

  return { impl, routes, instrucaoVariante, registarTexto, analisar, expAtiva };
}

module.exports = { TOOLS, create, AMOSTRA_MIN, validarVariantes, varianteDe, instrucaoDaVariante, agregar, veredicto };
