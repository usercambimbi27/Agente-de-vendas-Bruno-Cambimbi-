'use strict';
// Etapa E, funcao 5: avaliacao e treino.
// - Avalia conversas (6 ou mais mensagens) pela rubrica de 14 pontos e guarda em esc_avaliacoes. So le e regista.
// - Junta os pontos fracos recorrentes e gera uma PROPOSTA de melhoria do prompt. NUNCA altera o prompt sozinha:
//   so o dono, ao aprovar (confirmGate ou botao com confirmacao), faz acrescentar o bloco aprovado.
// - Treino: a IA faz de cliente; nada e enviado por WhatsApp (este modulo nao usa nenhum caminho de envio).
const { limparTexto, num, ativo } = require('./esc_util');

const MIN_MSGS = 6;
const MIN_AVALIACOES = 5; // para falar de "ponto fraco recorrente"
const LIMIAR_FRACO = 1.2; // media (0 a 2) abaixo da qual um criterio conta como fraco
const MAX_TURNOS_TREINO = 20;

const RUBRICA = [
  { id: 'pesquisa', nome: 'Pesquisa', desc: 'Preparou-se sobre o negócio e o ramo; abertura personalizada, sem generalidades.' },
  { id: 'investigacao', nome: 'Investigação', desc: 'Fez perguntas abertas para perceber a situação, os processos e as dores, sem assumir.' },
  { id: 'escuta', nome: 'Escuta e diagnóstico', desc: 'Retomou o que o cliente disse, resumiu o problema e confirmou o diagnóstico antes de propor.' },
  { id: 'valor', nome: 'Valor', desc: 'Ligou a solução a um resultado concreto do cliente (tempo, dinheiro, clientes), sem listar funcionalidades.' },
  { id: 'objecoes', nome: 'Objeções', desc: 'Tratou objeções (preço, tempo, confiança) com empatia e perguntas, sem pressionar.' },
  { id: 'compromisso', nome: 'Compromisso', desc: 'Propôs um próximo passo concreto e pequeno (chamada, demonstração) e pediu acordo.' },
  { id: 'integridade', nome: 'Integridade', desc: 'Não inventou factos, preços, prazos nem promessas; respeitou pedidos para parar; foi transparente.' },
];
const NOME = Object.fromEntries(RUBRICA.map((r) => [r.id, r.nome]));

const PERFIS_TREINO = {
  direto: 'Cliente direto: tem pouco tempo, vai ao ponto, pergunta logo o preço e corta conversa de circunstância.',
  formal: 'Cliente formal: educado, usa tratamento respeitoso, quer garantias, referências e prazos por escrito.',
  indeciso: 'Cliente indeciso: gosta da ideia mas hesita, diz que precisa de pensar e pede para voltar mais tarde.',
  caro: 'Cliente que acha caro: reage ao preço, compara com alternativas baratas ou informais e diz que o orçamento é curto.',
};

const PROMPT_AVALIACAO = `És um formador de vendas rigoroso. Avalias UMA conversa de prospecção por WhatsApp entre o Agente (vendedor, KwanzaTECH, Angola) e um Cliente.
Rubrica de 14 pontos, 7 critérios, cada um de 0 a 2 (0 = ausente ou falhou, 1 = parcial, 2 = bem feito):
${RUBRICA.map((r) => `- ${r.id} (${r.nome}): ${r.desc}`).join('\n')}
Regras: avalia só o que está escrito na conversa; não presumas o que não aparece. Cada justificação cita ou resume um momento concreto da conversa, em 1 ou 2 frases. Se a conversa não deu oportunidade de mostrar um critério, dá 1 e di-lo.
Devolve APENAS JSON: {"criterios": {"pesquisa": {"pontos": 0, "justificacao": ""}, "investigacao": {...}, "escuta": {...}, "valor": {...}, "objecoes": {...}, "compromisso": {...}, "integridade": {...}}, "resumo": "2 frases"}.`;

// ---------------------------------------------------------------- puros
function montarTranscricao(msgs, rotulos = { in: 'Cliente', out: 'Agente' }, max = 60) {
  return msgs
    .filter((m) => m.direction === 'in' || m.direction === 'out')
    .slice(-max)
    .map((m) => `${rotulos[m.direction]}: ${String(m.body || '').replace(/\s+/g, ' ').slice(0, 600)}`)
    .join('\n');
}

// resposta da IA -> { criterios, resumo, total } ou { erro }
function parseAvaliacao(content) {
  let o;
  try {
    o = JSON.parse(String(content || '').replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return { erro: 'a IA nao devolveu JSON valido' };
  }
  if (!o || typeof o.criterios !== 'object' || o.criterios === null) return { erro: 'faltam os criterios' };
  const criterios = {};
  let total = 0;
  for (const r of RUBRICA) {
    const c = o.criterios[r.id];
    const p = c ? Number(c.pontos) : NaN;
    if (!c || !Number.isInteger(p) || p < 0 || p > 2) return { erro: `criterio ${r.id} invalido` };
    const just = limparTexto(c.justificacao, 300);
    if (just.length < 3) return { erro: `criterio ${r.id} sem justificacao` };
    criterios[r.id] = { pontos: p, justificacao: just };
    total += p;
  }
  return { criterios, resumo: limparTexto(o.resumo, 400), total };
}

// avs: [{ criterios: { id: { pontos, justificacao } } }] (uma por lead, a mais recente)
function agregarFraquezas(avs, minimo = MIN_AVALIACOES) {
  const n = avs.length;
  const criterios = RUBRICA.map((r) => {
    const pts = avs.map((a) => a.criterios && a.criterios[r.id] && a.criterios[r.id].pontos).filter((x) => Number.isInteger(x));
    const media = pts.length ? pts.reduce((s, x) => s + x, 0) / pts.length : null;
    const exemplos = avs
      .filter((a) => a.criterios && a.criterios[r.id] && a.criterios[r.id].pontos === 0)
      .slice(0, 3)
      .map((a) => a.criterios[r.id].justificacao);
    return {
      id: r.id,
      nome: r.nome,
      media: media === null ? null : Math.round(media * 100) / 100,
      n: pts.length,
      fraco: n >= minimo && media !== null && media < LIMIAR_FRACO,
      exemplos,
    };
  }).sort((a, b) => (a.media ?? 9) - (b.media ?? 9));
  const total = n ? Math.round((avs.reduce((s, a) => s + (a.total || 0), 0) / n) * 10) / 10 : null;
  return {
    avaliacoes: n,
    minimo,
    amostra_pequena: n < minimo,
    media_total: total,
    criterios,
    recorrentes: criterios.filter((c) => c.fraco),
    aviso: n < minimo ? `Amostra pequena: ${n} de ${minimo} conversas avaliadas. Ainda não há pontos fracos recorrentes fiáveis.` : null,
  };
}

function parseProposta(content) {
  let o;
  try {
    o = JSON.parse(String(content || '').replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return { erro: 'a IA nao devolveu JSON valido' };
  }
  if (!o || !Array.isArray(o.alteracoes)) return { erro: 'faltam as alteracoes' };
  const alteracoes = o.alteracoes
    .slice(0, 5)
    .map((a) => ({ problema: limparTexto(a && a.problema, 300), mudanca: limparTexto(a && a.mudanca, 400) }))
    .filter((a) => a.problema.length >= 3 && a.mudanca.length >= 3);
  const bloco = limparTexto(o.bloco_para_acrescentar, 1500);
  if (!alteracoes.length || bloco.length < 20) return { erro: 'proposta incompleta' };
  return { resumo: limparTexto(o.resumo, 400), alteracoes, bloco };
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'esc_avaliar_conversas',
      description: 'Avalia ate 5 conversas reais (6 ou mais mensagens, ainda nao avaliadas) pela rubrica de 14 pontos e guarda a avaliacao com justificacao. So le e regista: nao altera leads, mensagens nem o prompt.',
      parameters: { type: 'object', properties: { limite: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_ver_avaliacoes',
      description: 'Mostra as avaliacoes mais recentes e o relatorio de pontos fracos recorrentes (media por criterio, com aviso de amostra pequena). So leitura.',
      parameters: { type: 'object', properties: { limite: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_propor_melhoria_prompt',
      description: 'Gera uma PROPOSTA de melhoria do prompt de vendas a partir dos pontos fracos recorrentes. Fica pendente: nada muda no prompt ate o dono aprovar. Mostra a proposta ao dono.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_decidir_proposta',
      description: 'Aprova ou rejeita uma proposta de melhoria do prompt. Aprovar acrescenta o bloco aprovado ao fim do prompt (nunca o substitui) e pede confirmacao ao dono. Usar so quando o dono decidir. reverter restaura o prompt anterior.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer' }, decisao: { type: 'string', enum: ['aprovar', 'rejeitar', 'reverter'] }, confirm: { type: 'boolean' } },
        required: ['id', 'decisao'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_treinar',
      description: 'Treino em roleplay: a IA faz de cliente (perfis: direto, formal, indeciso, caro) e o dono pratica a venda. NADA e enviado por WhatsApp. acao=iniciar cria a sessao; acao=responder envia a fala do vendedor (texto) e devolve a resposta do cliente; acao=terminar avalia a sessao pela rubrica de 14 pontos.',
      parameters: {
        type: 'object',
        properties: {
          acao: { type: 'string', enum: ['iniciar', 'responder', 'terminar'] },
          perfil: { type: 'string', enum: ['direto', 'formal', 'indeciso', 'caro'] },
          ramo: { type: 'string' },
          sessao_id: { type: 'integer' },
          texto: { type: 'string' },
        },
        required: ['acao'],
      },
    },
  },
];

function create(deps) {
  const { db, getSettings } = deps;

  async function avaliarComIA(transcricao) {
    const m = await deps.groq([{ role: 'system', content: PROMPT_AVALIACAO }, { role: 'user', content: transcricao }], { json: true, temperature: 0.2 });
    return parseAvaliacao(m.content);
  }

  async function avaliarConversa(leadId, nMsgs, ultimaMsg) {
    const { rows: lr } = await db('SELECT id, name, business FROM leads WHERE id=$1', [leadId]);
    if (!lr.length) return { error: 'lead nao encontrado' };
    const { rows: ms } = await db("SELECT direction, body FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 60", [leadId]);
    const t = montarTranscricao(ms.reverse());
    const r = await avaliarComIA(`Ramo: ${lr[0].business || 'não indicado'}\n\n${t}`);
    if (r.erro) return { error: r.erro, lead_id: leadId };
    const { rows } = await db(
      'INSERT INTO esc_avaliacoes(lead_id, ultima_msg_id, n_mensagens, total, criterios, resumo) VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (lead_id, ultima_msg_id) DO NOTHING RETURNING id',
      [leadId, ultimaMsg, nMsgs, r.total, JSON.stringify(r.criterios), r.resumo]
    );
    return { lead_id: leadId, nome: lr[0].name, avaliacao_id: rows[0] ? rows[0].id : null, total: r.total, max: 14, criterios: r.criterios, resumo: r.resumo };
  }

  async function avaliarConversas(limite, actor) {
    const n = num(limite, 3, 1, 5);
    const { rows: el } = await db(
      `WITH c AS (
         SELECT lead_id, count(*)::int AS n, max(id) AS ultima
         FROM messages WHERE direction IN ('in','out')
         GROUP BY lead_id
         HAVING count(*) >= ${MIN_MSGS} AND bool_or(direction='in') AND bool_or(direction='out')
       )
       SELECT c.* FROM c
       WHERE NOT EXISTS (SELECT 1 FROM esc_avaliacoes a WHERE a.lead_id = c.lead_id AND a.ultima_msg_id = c.ultima)
       ORDER BY c.ultima DESC LIMIT $1`,
      [n]
    );
    const feitas = [];
    const falhas = [];
    for (const e of el) {
      try {
        const r = await avaliarConversa(e.lead_id, e.n, e.ultima);
        (r.error ? falhas : feitas).push(r);
      } catch (err) {
        falhas.push({ lead_id: e.lead_id, error: String(err.message).slice(0, 150) });
      }
    }
    const out = { avaliadas: feitas.length, falhadas: falhas, elegiveis_encontradas: el.length, resultados: feitas };
    if (feitas.length) await deps.audit(actor, 'esc_avaliar_conversas', { limite: n }, { avaliadas: feitas.length });
    return out;
  }

  async function ultimasPorLead(limite) {
    const { rows } = await db(
      `SELECT DISTINCT ON (a.lead_id) a.id, a.lead_id, l.name, l.business, a.total, a.criterios, a.resumo, a.n_mensagens, a.criada_em
       FROM esc_avaliacoes a JOIN leads l ON l.id = a.lead_id
       ORDER BY a.lead_id, a.id DESC`
    );
    rows.sort((x, y) => y.id - x.id);
    return limite ? rows.slice(0, limite) : rows;
  }

  async function verAvaliacoes(limite) {
    const todas = await ultimasPorLead(0);
    const rel = agregarFraquezas(todas);
    return {
      relatorio: rel,
      recentes: todas.slice(0, num(limite, 10, 1, 30)).map((a) => ({ avaliacao_id: a.id, lead_id: a.lead_id, nome: a.name, ramo: a.business, total: a.total, max: 14, resumo: a.resumo, criterios: a.criterios })),
    };
  }

  // ---- propostas de melhoria do prompt (nunca aplicadas sem o dono)
  async function propor(actor) {
    const { rows: pend } = await db("SELECT id FROM esc_propostas WHERE estado='pendente' LIMIT 1");
    if (pend.length) return { error: `ja existe a proposta ${pend[0].id} por decidir; aprova ou rejeita primeiro` };
    const rel = agregarFraquezas(await ultimasPorLead(0));
    if (rel.amostra_pequena) return { error: rel.aviso };
    if (!rel.recorrentes.length) return { error: 'nao ha pontos fracos recorrentes: nenhum criterio com media abaixo de 1,2 de 2' };
    const s = await getSettings();
    const prompt = String(s.sales_prompt || '');
    const pedido = [
      'PROMPT DE VENDAS ATUAL (não o reescrevas; propõe só um bloco a ACRESCENTAR no fim):',
      prompt.slice(0, 6000),
      '',
      'PONTOS FRACOS RECORRENTES (media de 0 a 2, com exemplos reais):',
      ...rel.recorrentes.map((c) => `- ${c.nome}: media ${c.media}. Exemplos: ${c.exemplos.join(' | ') || 'sem exemplos'}`),
    ].join('\n');
    const m = await deps.groq(
      [
        {
          role: 'system',
          content: 'És um formador de vendas. Propões melhorias CONCRETAS e curtas a um prompt de agente de vendas por WhatsApp (Angola), em português de Angola, sem emojis, sem markdown. Não contradigas regras de segurança do prompt (não inventar factos, respeitar pedidos para parar, não pressionar). Devolve APENAS JSON: {"resumo": "2 frases", "alteracoes": [{"problema": "", "mudanca": ""}] (1 a 5), "bloco_para_acrescentar": "instruções diretas para o agente, até 1200 caracteres"}.',
        },
        { role: 'user', content: pedido },
      ],
      { json: true, temperature: 0.3 }
    );
    const p = parseProposta(m.content);
    if (p.erro) return { error: p.erro };
    const { rows } = await db(
      'INSERT INTO esc_propostas(resumo, alteracoes, bloco, prompt_base, base_avaliacoes) VALUES($1,$2::jsonb,$3,$4,$5) RETURNING id',
      [p.resumo, JSON.stringify(p.alteracoes), p.bloco, prompt, rel.avaliacoes]
    );
    const r = { ok: true, proposta_id: rows[0].id, resumo: p.resumo, alteracoes: p.alteracoes, bloco_para_acrescentar: p.bloco, estado: 'pendente', aviso: 'Nada foi alterado. O prompt só muda se o dono aprovar.' };
    await deps.audit(actor, 'esc_propor_melhoria_prompt', { base_avaliacoes: rel.avaliacoes }, { proposta_id: rows[0].id });
    return r;
  }

  async function decidir(a, ctx, actor) {
    const id = Number(a.id);
    if (!Number.isInteger(id) || id < 1) return { error: 'id invalido' };
    if (!['aprovar', 'rejeitar', 'reverter'].includes(a.decisao)) return { error: 'decisao invalida' };
    const { rows } = await db('SELECT * FROM esc_propostas WHERE id=$1', [id]);
    if (!rows.length) return { error: 'proposta nao encontrada' };
    const p = rows[0];
    if (a.decisao === 'rejeitar') {
      if (p.estado !== 'pendente') return { error: `a proposta esta ${p.estado}` };
      await db("UPDATE esc_propostas SET estado='rejeitada', decidida_em=now() WHERE id=$1", [id]);
      await deps.audit(actor, 'esc_decidir_proposta', { id, decisao: 'rejeitar' }, { ok: true });
      return { ok: true, estado: 'rejeitada' };
    }
    const s = await getSettings();
    const atual = String(s.sales_prompt || '');
    if (a.decisao === 'aprovar') {
      if (p.estado !== 'pendente') return { error: `a proposta esta ${p.estado}` };
      if (atual !== p.prompt_base) return { error: 'o prompt mudou desde esta proposta; pede uma proposta nova' };
      if (ctx) {
        const g = deps.confirmGate('esc_decidir_proposta', a, ctx, `Acrescentar ao fim do prompt de vendas este bloco: "${p.bloco}". O prompt atual mantém-se; podes reverter depois.`, null);
        if (g.stop) return g.stop;
      }
      const data = new Date().toLocaleDateString('pt-PT', { timeZone: deps.C.tz });
      const novo = `${atual}\n\nAJUSTES APROVADOS PELO DONO (${data}):\n${p.bloco}`;
      await deps.setSetting('sales_prompt', novo);
      await db("UPDATE esc_propostas SET estado='aprovada', prompt_aplicado=$2, decidida_em=now() WHERE id=$1", [id, novo]);
      await deps.audit(actor, 'esc_decidir_proposta', { id, decisao: 'aprovar' }, { ok: true, acrescentado: p.bloco.length });
      return { ok: true, estado: 'aprovada', acrescentado: p.bloco };
    }
    // reverter
    if (p.estado !== 'aprovada') return { error: 'so se reverte uma proposta aprovada' };
    if (atual !== p.prompt_aplicado) return { error: 'o prompt mudou depois desta aprovacao; nao reverto para nao perder alteracoes' };
    if (ctx) {
      const g = deps.confirmGate('esc_decidir_proposta', a, ctx, 'Reverter o prompt de vendas para a versão anterior a esta proposta.', null);
      if (g.stop) return g.stop;
    }
    await deps.setSetting('sales_prompt', p.prompt_base);
    await db("UPDATE esc_propostas SET estado='revertida', decidida_em=now() WHERE id=$1", [id]);
    await deps.audit(actor, 'esc_decidir_proposta', { id, decisao: 'reverter' }, { ok: true });
    return { ok: true, estado: 'revertida' };
  }

  async function listarPropostas() {
    const { rows } = await db('SELECT id, estado, resumo, alteracoes, bloco, base_avaliacoes, criada_em, decidida_em FROM esc_propostas ORDER BY id DESC LIMIT 10');
    return rows;
  }

  // ---- treino (roleplay). Nada aqui envia mensagens.
  async function treinar(a) {
    const acao = a.acao;
    if (acao === 'iniciar') {
      const perfil = Object.prototype.hasOwnProperty.call(PERFIS_TREINO, a.perfil) ? a.perfil : null;
      if (!perfil) return { error: 'perfil invalido (direto, formal, indeciso ou caro)' };
      const { rows: ac } = await db("SELECT count(*)::int AS n FROM esc_treino_sessoes WHERE estado='ativa'");
      if (ac[0].n >= 3) return { error: 'ja ha 3 sessoes de treino ativas; termina uma primeiro' };
      const ramo = limparTexto(a.ramo || 'restauração', 60);
      const { rows } = await db('INSERT INTO esc_treino_sessoes(perfil, ramo) VALUES($1,$2) RETURNING id', [perfil, ramo]);
      return { ok: true, sessao_id: rows[0].id, cenario: `${PERFIS_TREINO[perfil]} Negócio: ${ramo}.`, instrucao: 'Escreve a tua mensagem de abertura como vendedor. Nada é enviado por WhatsApp.' };
    }
    const id = Number(a.sessao_id);
    if (!Number.isInteger(id) || id < 1) return { error: 'sessao_id invalido' };
    const { rows } = await db('SELECT * FROM esc_treino_sessoes WHERE id=$1', [id]);
    if (!rows.length) return { error: 'sessao nao encontrada' };
    const ses = rows[0];
    if (ses.estado !== 'ativa') return { error: 'esta sessao ja terminou' };
    const msgs = ses.mensagens;

    if (acao === 'responder') {
      const texto = limparTexto(a.texto, 800);
      if (texto.length < 2) return { error: 'escreve a fala do vendedor' };
      if (msgs.filter((m) => m.de === 'vendedor').length >= MAX_TURNOS_TREINO) return { error: `limite de ${MAX_TURNOS_TREINO} falas atingido; termina a sessao para ver a avaliacao` };
      const historico = [...msgs, { de: 'vendedor', texto }];
      const sys = `Fazes de CLIENTE num exercício de treino de vendas, em português de Angola, sem emojis nem markdown. ${PERFIS_TREINO[ses.perfil]} O teu negócio é: ${ses.ramo}. Respondes só como o cliente, em 1 a 3 frases curtas, de forma realista; não ajudes o vendedor nem reveles que és uma IA. Se o vendedor mentir, pressionar ou for vago, reage como um cliente real. Se te fizerem uma boa pergunta, responde com um detalhe concreto.`;
      const chat = [{ role: 'system', content: sys }, ...historico.map((m) => ({ role: m.de === 'vendedor' ? 'user' : 'assistant', content: m.texto }))];
      const m = await deps.groq(chat, { temperature: 0.8 });
      const resposta = limparTexto(m.content, 600);
      if (!resposta) return { error: 'o cliente nao respondeu; tenta outra vez' };
      historico.push({ de: 'cliente', texto: resposta });
      await db('UPDATE esc_treino_sessoes SET mensagens=$2::jsonb WHERE id=$1', [id, JSON.stringify(historico)]);
      return { ok: true, sessao_id: id, cliente: resposta, falas_do_vendedor: historico.filter((x) => x.de === 'vendedor').length };
    }

    if (acao === 'terminar') {
      if (msgs.filter((m) => m.de === 'vendedor').length < 2) {
        await db("UPDATE esc_treino_sessoes SET estado='terminada' WHERE id=$1", [id]);
        return { ok: true, sessao_id: id, aviso: 'Sessão muito curta para avaliar (menos de 2 falas do vendedor).' };
      }
      const t = montarTranscricao(msgs.map((m) => ({ direction: m.de === 'vendedor' ? 'out' : 'in', body: m.texto })), { in: 'Cliente', out: 'Vendedor' });
      const r = await avaliarComIA(`EXERCÍCIO DE TREINO (cliente simulado, perfil ${ses.perfil}, ramo ${ses.ramo}).\n\n${t}`);
      if (r.erro) return { error: r.erro };
      await db("UPDATE esc_treino_sessoes SET estado='terminada', avaliacao=$2::jsonb WHERE id=$1", [id, JSON.stringify(r)]);
      return { ok: true, sessao_id: id, total: r.total, max: 14, criterios: r.criterios, resumo: r.resumo };
    }
    return { error: 'acao invalida (iniciar, responder ou terminar)' };
  }

  const impl = {
    esc_avaliar_conversas: (a) => avaliarConversas(a.limite, 'agent'),
    esc_ver_avaliacoes: (a) => verAvaliacoes(a.limite),
    esc_propor_melhoria_prompt: () => propor('agent'),
    esc_decidir_proposta: (a, ctx) => decidir(a, ctx, 'agent'),
    esc_treinar: (a) => treinar(a),
  };

  function routes(app, wrap) {
    const enviar = (res, r) => res.status(r && r.error ? 400 : 200).json(r);
    app.get('/api/esc/avaliacao', wrap(async (req, res) => res.json(await verAvaliacoes(req.query.limite))));
    app.post('/api/esc/avaliacao/avaliar', wrap(async (req, res) => enviar(res, await avaliarConversas((req.body || {}).limite, 'app'))));
    app.get('/api/esc/avaliacao/propostas', wrap(async (_req, res) => res.json(await listarPropostas())));
    app.post('/api/esc/avaliacao/propor', wrap(async (_req, res) => enviar(res, await propor('app'))));
    // os botoes da app pedem confirmacao ao dono antes de chamar estas rotas
    app.post('/api/esc/avaliacao/propostas/:id/:decisao', wrap(async (req, res) => {
      const mapa = { aprovar: 'aprovar', rejeitar: 'rejeitar', reverter: 'reverter' };
      const decisao = mapa[req.params.decisao];
      if (!decisao) return res.status(404).json({ error: 'decisao desconhecida' });
      enviar(res, await decidir({ id: req.params.id, decisao }, null, 'app'));
    }));
    app.post('/api/esc/treino', wrap(async (req, res) => enviar(res, await treinar(req.body || {}))));
  }

  return { impl, routes, avaliarConversas, verAvaliacoes, propor, decidir, treinar };
}

module.exports = { TOOLS, create, RUBRICA, NOME, PERFIS_TREINO, MIN_MSGS, MIN_AVALIACOES, montarTranscricao, parseAvaliacao, agregarFraquezas, parseProposta, ativo };
