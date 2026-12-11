'use strict';
// Etapa E, funcao 6: pos-venda e indicacoes.
// - O estado "ganho" e marcado pelo dono (ferramenta ou botao); guarda-se em esc_posvenda, sem mexer em leads.status.
// - Sequencia com aprovacao: boas-vindas, feedback aos 14 dias e pedido de indicacao (so depois de o dono confirmar
//   que o cliente esta satisfeito). A IA escreve RASCUNHOS; cada mensagem so sai quando o dono a aprova.
// - Envio: unicamente por deps.sendManual, depois de verificar as mesmas guardas do tick (queue_paused, janela, limite
//   diario) e blockedReason (opted_out, cancelled).
// - Nunca se guardam contactos de terceiros sem o consentimento da pessoa indicada; guardar um contacto nao o contacta.
const { limparTexto, num, ativo } = require('./esc_util');

const DIAS_FEEDBACK = 14;
const SATISFACAO = ['satisfeito', 'neutro', 'insatisfeito'];
const TIPOS = ['boasvindas', 'feedback', 'indicacao'];

const TAREFAS = {
  boasvindas: 'escreve uma mensagem curta de BOAS-VINDAS a um cliente que acabou de aceitar. Agradece, diz em 1 frase o que acontece a seguir e onde pode tirar dúvidas. Não vendas mais nada.',
  feedback: `escreve uma mensagem curta de ACOMPANHAMENTO, ${DIAS_FEEDBACK} dias depois de o cliente começar. Pergunta, com UMA pergunta aberta, como está a correr e pede uma opinião honesta, incluindo o que podia melhorar. Não peças mais nada.`,
  indicacao: 'o cliente confirmou que está satisfeito. Escreve uma mensagem curta e discreta que pergunta se conhece alguém a quem isto possa interessar. NÃO peças nomes, números nem contactos: diz que só falarás com essa pessoa se ela própria concordar (por exemplo, o cliente pode pedir-lhe que nos escreva). Aceita um "não" sem insistir.',
};

const normPhone = (raw) => {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d.startsWith('9')) d = '244' + d;
  return d.length >= 11 && d.length <= 15 ? d : '';
};

const addDias = (data, n) => new Date(new Date(data).getTime() + n * 86400000);

// passos iniciais de uma venda ganha (puro: facil de testar)
function planearPassos(ganhoEm) {
  return [
    { tipo: 'boasvindas', devido_em: new Date(ganhoEm) },
    { tipo: 'feedback', devido_em: addDias(ganhoEm, DIAS_FEEDBACK) },
  ];
}

// o pedido de indicacao so existe se o dono confirmou satisfacao
const podePedirIndicacao = (posvenda) => !!posvenda && posvenda.satisfacao === 'satisfeito' && posvenda.estado === 'ativo';

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'esc_marcar_ganho',
      description: 'Marca um lead como GANHO (cliente) e agenda o pos-venda: boas-vindas e feedback aos 14 dias, ambos como rascunhos por aprovar. Usar so quando o Bruno disser que o lead fechou. Nao envia nada.',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' }, valor_aoa: { type: 'integer' }, notas: { type: 'string' } }, required: ['lead_id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_posvenda_lista',
      description: 'Lista os clientes ganhos, os passos do pos-venda (agendado, rascunho por aprovar, enviado) e as indicacoes guardadas. So leitura.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_posvenda_aprovar',
      description: 'Aprova e ENVIA um rascunho de pos-venda ao cliente (texto opcional para o substituir). Envia uma mensagem de WhatsApp, por isso pede confirmacao ao dono. Respeita pausa, janela, limite diario e leads bloqueados.',
      parameters: { type: 'object', properties: { passo_id: { type: 'integer' }, texto: { type: 'string' }, confirm: { type: 'boolean' } }, required: ['passo_id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_posvenda_satisfacao',
      description: 'Regista a satisfacao do cliente (satisfeito, neutro ou insatisfeito) DEPOIS de o Bruno a confirmar. Nunca a deduzas sozinho. So com satisfeito e possivel preparar o pedido de indicacao.',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' }, satisfacao: { type: 'string', enum: SATISFACAO } }, required: ['lead_id', 'satisfacao'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_posvenda_registar_indicacao',
      description: 'Guarda um contacto indicado por um cliente satisfeito. So se a PESSOA INDICADA tiver dado consentimento (consentimento_da_pessoa=true). Sem consentimento nao guardes nada. Guardar nao contacta ninguem.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, nome: { type: 'string' }, telefone: { type: 'string' }, consentimento_da_pessoa: { type: 'boolean' }, nota: { type: 'string' } },
        required: ['lead_id', 'nome', 'telefone', 'consentimento_da_pessoa'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_posvenda_cancelar',
      description: 'Cancela o pos-venda de um cliente (todos os passos por enviar ficam cancelados).',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' } }, required: ['lead_id'] },
    },
  },
];

function create(deps) {
  const { db, getSettings, C } = deps;

  const precisa = (...nomes) => {
    for (const n of nomes) if (typeof deps[n] !== 'function') throw new Error(`esc_posvenda: falta ${n} em esc.init (ver INTEGRACAO.md)`);
  };

  async function marcarGanho(a, actor) {
    const id = Number(a.lead_id);
    if (!Number.isInteger(id) || id < 1) return { error: 'lead_id invalido' };
    precisa('blockedReason');
    const { rows } = await db('SELECT * FROM leads WHERE id=$1', [id]);
    if (!rows.length) return { error: 'lead nao encontrado' };
    const br = deps.blockedReason(rows[0]);
    if (br) return { error: br };
    const valor = a.valor_aoa == null ? null : Number(a.valor_aoa);
    if (valor !== null && (!Number.isInteger(valor) || valor < 0 || valor > 1e12)) return { error: 'valor_aoa invalido' };
    const notas = a.notas ? limparTexto(a.notas, 500) : null;
    const { rows: ex } = await db('SELECT id FROM esc_posvenda WHERE lead_id=$1', [id]);
    if (ex.length) return { error: 'este lead ja esta marcado como ganho' };
    const { rows: pv } = await db('INSERT INTO esc_posvenda(lead_id, valor_aoa, notas) VALUES($1,$2,$3) RETURNING id, ganho_em', [id, valor, notas]);
    for (const p of planearPassos(pv[0].ganho_em)) {
      await db('INSERT INTO esc_posvenda_passos(posvenda_id, tipo, devido_em) VALUES($1,$2,$3)', [pv[0].id, p.tipo, p.devido_em]);
    }
    const r = { ok: true, posvenda_id: pv[0].id, lead_id: id, passos: ['boasvindas (rascunho a preparar)', `feedback aos ${DIAS_FEEDBACK} dias`], aviso: 'Nada foi enviado. Cada mensagem só sai quando o dono a aprova.' };
    await deps.audit(actor, 'esc_marcar_ganho', { lead_id: id, valor_aoa: valor }, r);
    return r;
  }

  async function escreverPasso(lead, tipo) {
    precisa('agentSystem', 'groq');
    const s = await getSettings();
    const sys = `${deps.agentSystem(lead, s, null, false)}\n\nTAREFA AGORA: ${TAREFAS[tipo]}\nRegras: português de Angola, no máximo 3 frases curtas, sem emojis, sem markdown, sem preços, sem inventar factos. Devolve apenas o texto da mensagem.`;
    const m = await deps.groq([{ role: 'system', content: sys }, { role: 'user', content: `Cliente: ${lead.name || 'sem nome'} | Ramo: ${lead.business || 'não indicado'}` }], { temperature: 0.6 });
    return limparTexto((m.content || '').replace(/^"|"$/g, ''), 700);
  }

  // transforma passos "agendado" ja devidos em rascunhos (so com esc_posvenda_ativo); nunca envia
  async function prepararRascunhos(max = 3) {
    const s = await getSettings();
    if (!ativo(s) || s.esc_posvenda_ativo !== true) return { preparados: 0 };
    precisa('blockedReason');
    const { rows } = await db(
      `SELECT p.id AS passo_id, p.tipo, l.*
       FROM esc_posvenda_passos p
       JOIN esc_posvenda v ON v.id = p.posvenda_id
       JOIN leads l ON l.id = v.lead_id
       WHERE p.estado = 'agendado' AND p.devido_em <= now() AND v.estado = 'ativo'
       ORDER BY p.devido_em LIMIT $1`,
      [num(max, 3, 1, 10)]
    );
    let preparados = 0;
    for (const r of rows) {
      if (deps.blockedReason(r)) {
        await db("UPDATE esc_posvenda_passos SET estado='cancelado', erro='lead bloqueado' WHERE id=$1", [r.passo_id]);
        continue;
      }
      if (r.tipo === 'indicacao') {
        const { rows: v } = await db('SELECT * FROM esc_posvenda WHERE lead_id=$1', [r.id]);
        if (!podePedirIndicacao(v[0])) continue;
      }
      try {
        const texto = await escreverPasso(r, r.tipo);
        if (texto.length < 10) continue;
        await db("UPDATE esc_posvenda_passos SET estado='rascunho', texto=$2 WHERE id=$1 AND estado='agendado'", [r.passo_id, texto]);
        preparados++;
      } catch (e) {
        console.error('esc posvenda rascunho', e.message);
      }
    }
    return { preparados };
  }

  async function limiteAtingido(s) {
    const sch = deps.scheduleFrom(s);
    const { rows } = await db(
      `SELECT count(*) FILTER (WHERE source='campaign' OR counts_in_limit)::int AS n
       FROM messages WHERE direction='out' AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`,
      [C.tz]
    );
    return rows[0].n >= sch.dailyLimit;
  }

  async function aprovarPasso(a, ctx, actor) {
    const id = Number(a.passo_id);
    if (!Number.isInteger(id) || id < 1) return { error: 'passo_id invalido' };
    precisa('sendManual', 'blockedReason', 'scheduleFrom', 'inWindow');
    const { rows } = await db(
      `SELECT p.*, v.lead_id, v.estado AS pv_estado, v.satisfacao, l.id AS lid, l.phone, l.name, l.status
       FROM esc_posvenda_passos p JOIN esc_posvenda v ON v.id = p.posvenda_id JOIN leads l ON l.id = v.lead_id WHERE p.id=$1`,
      [id]
    );
    if (!rows.length) return { error: 'passo nao encontrado' };
    const p = rows[0];
    if (p.estado !== 'rascunho') return { error: `o passo esta "${p.estado}"; so se aprova um rascunho` };
    if (p.pv_estado !== 'ativo') return { error: 'o pos-venda deste cliente nao esta ativo' };
    if (p.tipo === 'indicacao' && !podePedirIndicacao({ satisfacao: p.satisfacao, estado: p.pv_estado })) {
      return { error: 'so se pede indicacao depois de o dono confirmar que o cliente esta satisfeito' };
    }
    const s = await getSettings();
    if (!ativo(s) || s.esc_posvenda_ativo !== true) return { error: 'o pos-venda esta desligado (esc_posvenda_ativo)' };
    const texto = a.texto !== undefined && a.texto !== null ? limparTexto(a.texto, 1000) : p.texto;
    if (!texto || texto.length < 5) return { error: 'o texto esta vazio' };

    if (ctx) {
      const g = deps.confirmGate('esc_posvenda_aprovar', a, ctx, `Enviar AGORA a ${p.name || p.phone} (${p.tipo}): "${texto}"`, null);
      if (g.stop) return g.stop;
    }
    // as mesmas guardas do envio automatico
    const { rows: cur } = await db('SELECT * FROM leads WHERE id=$1', [p.lead_id]);
    const br = cur.length ? deps.blockedReason(cur[0]) : 'lead nao encontrado';
    if (br) return { error: br };
    if (s.queue_paused) return { error: 'os envios estao em pausa; retoma primeiro' };
    if (!deps.inWindow(deps.scheduleFrom(s))) return { error: 'fora da janela de envio; aprova dentro da janela' };
    if (await limiteAtingido(s)) return { error: 'limite diario de mensagens atingido; tenta amanha' };

    const { rowCount } = await db("UPDATE esc_posvenda_passos SET estado='a_enviar', aprovado_em=now(), texto=$2 WHERE id=$1 AND estado='rascunho'", [id, texto]);
    if (!rowCount) return { error: 'este passo ja foi tratado' };
    const r = await deps.sendManual({ lead: cur[0], phone: cur[0].phone }, texto, true); // conta para o limite diario
    if (!r || !r.ok) {
      await db("UPDATE esc_posvenda_passos SET estado='rascunho', erro=$2 WHERE id=$1", [id, String((r && r.error) || 'falhou').slice(0, 200)]);
      return { error: (r && r.error) || 'o envio falhou' };
    }
    await db("UPDATE esc_posvenda_passos SET estado='enviado', enviado_em=now(), erro=NULL WHERE id=$1", [id]);
    if (p.tipo === 'indicacao') await db("UPDATE esc_posvenda SET estado='concluido' WHERE id=$1", [p.posvenda_id]);
    const out = { ok: true, passo_id: id, tipo: p.tipo, lead_id: p.lead_id };
    await deps.audit(actor, 'esc_posvenda_aprovar', { passo_id: id, tipo: p.tipo }, out);
    return out;
  }

  async function registarSatisfacao(a, actor) {
    const id = Number(a.lead_id);
    if (!Number.isInteger(id) || id < 1) return { error: 'lead_id invalido' };
    if (!SATISFACAO.includes(a.satisfacao)) return { error: 'satisfacao invalida (satisfeito, neutro ou insatisfeito)' };
    const { rows } = await db('SELECT id, estado FROM esc_posvenda WHERE lead_id=$1', [id]);
    if (!rows.length) return { error: 'este lead nao esta marcado como ganho' };
    const pv = rows[0];
    await db('UPDATE esc_posvenda SET satisfacao=$2 WHERE id=$1', [pv.id, a.satisfacao]);
    let aviso = null;
    if (a.satisfacao === 'satisfeito') {
      await db("INSERT INTO esc_posvenda_passos(posvenda_id, tipo, devido_em) VALUES($1,'indicacao',now()) ON CONFLICT (posvenda_id, tipo) DO NOTHING", [pv.id]);
      aviso = 'Pedido de indicação preparado como rascunho por aprovar.';
    } else {
      await db("UPDATE esc_posvenda_passos SET estado='saltado' WHERE posvenda_id=$1 AND tipo='indicacao' AND estado IN ('agendado','rascunho')", [pv.id]);
      aviso = 'Sem pedido de indicação.';
    }
    const r = { ok: true, lead_id: id, satisfacao: a.satisfacao, aviso };
    await deps.audit(actor, 'esc_posvenda_satisfacao', { lead_id: id, satisfacao: a.satisfacao }, r);
    return r;
  }

  async function registarIndicacao(a, actor) {
    const id = Number(a.lead_id);
    if (!Number.isInteger(id) || id < 1) return { error: 'lead_id invalido' };
    if (a.consentimento_da_pessoa !== true) {
      return { error: 'sem o consentimento da pessoa indicada nao guardo o contacto; pede-lhe primeiro que concorde em ser contactada' };
    }
    const nome = limparTexto(a.nome, 120);
    const tel = normPhone(a.telefone);
    if (nome.length < 2) return { error: 'indica o nome da pessoa' };
    if (!tel) return { error: 'numero invalido' };
    const { rows } = await db('SELECT id, estado, satisfacao FROM esc_posvenda WHERE lead_id=$1', [id]);
    if (!rows.length) return { error: 'este lead nao esta marcado como ganho' };
    if (rows[0].satisfacao !== 'satisfeito') return { error: 'so se guardam indicacoes de clientes que o dono confirmou como satisfeitos' };
    const { rows: ins } = await db(
      'INSERT INTO esc_indicacoes(posvenda_id, nome, telefone, consentimento, nota) VALUES($1,$2,$3,TRUE,$4) RETURNING id',
      [rows[0].id, nome, tel, a.nota ? limparTexto(a.nota, 300) : null]
    );
    const r = { ok: true, indicacao_id: ins[0].id, aviso: 'Guardado. Isto não contacta ninguém: se o dono quiser abordar esta pessoa, fá-lo pelo fluxo normal.' };
    await deps.audit(actor, 'esc_posvenda_registar_indicacao', { lead_id: id, nome }, { ok: true, indicacao_id: ins[0].id });
    return r;
  }

  async function cancelar(a, actor) {
    const id = Number(a.lead_id);
    if (!Number.isInteger(id) || id < 1) return { error: 'lead_id invalido' };
    const { rows } = await db("UPDATE esc_posvenda SET estado='cancelado' WHERE lead_id=$1 AND estado='ativo' RETURNING id", [id]);
    if (!rows.length) return { error: 'nao ha pos-venda ativo para este lead' };
    await db("UPDATE esc_posvenda_passos SET estado='cancelado' WHERE posvenda_id=$1 AND estado IN ('agendado','rascunho')", [rows[0].id]);
    const r = { ok: true, lead_id: id };
    await deps.audit(actor, 'esc_posvenda_cancelar', { lead_id: id }, r);
    return r;
  }

  async function saltarPasso(passoId, actor) {
    const { rowCount } = await db("UPDATE esc_posvenda_passos SET estado='saltado' WHERE id=$1 AND estado IN ('agendado','rascunho')", [passoId]);
    if (!rowCount) return { error: 'passo nao encontrado ou ja tratado' };
    await deps.audit(actor, 'esc_posvenda_saltar', { passo_id: Number(passoId) }, { ok: true });
    return { ok: true };
  }

  async function lista() {
    const { rows: vs } = await db(
      `SELECT v.id, v.lead_id, v.estado, v.satisfacao, v.ganho_em, v.valor_aoa, l.name, l.business, l.phone
       FROM esc_posvenda v JOIN leads l ON l.id = v.lead_id ORDER BY v.id DESC LIMIT 50`
    );
    const ids = vs.map((v) => v.id);
    const { rows: ps } = ids.length ? await db('SELECT id, posvenda_id, tipo, estado, texto, devido_em, enviado_em, erro FROM esc_posvenda_passos WHERE posvenda_id = ANY($1::int[]) ORDER BY id', [ids]) : { rows: [] };
    const { rows: ind } = ids.length ? await db('SELECT id, posvenda_id, nome, telefone, nota, criada_em FROM esc_indicacoes WHERE posvenda_id = ANY($1::int[]) ORDER BY id', [ids]) : { rows: [] };
    return vs.map((v) => ({ ...v, passos: ps.filter((p) => p.posvenda_id === v.id), indicacoes: ind.filter((i) => i.posvenda_id === v.id) }));
  }

  // seguranca: se o lead pedir para sair ou for cancelado, o pos-venda para sozinho (so cancela, nunca envia)
  async function guardaDeSaida() {
    const { rows } = await db(
      `UPDATE esc_posvenda v SET estado='cancelado' FROM leads l
       WHERE l.id = v.lead_id AND v.estado = 'ativo' AND l.status IN ('opted_out','cancelled') RETURNING v.id`
    );
    if (rows.length) {
      await db("UPDATE esc_posvenda_passos SET estado='cancelado', erro='lead bloqueado' WHERE posvenda_id = ANY($1::int[]) AND estado IN ('agendado','rascunho')", [rows.map((r) => r.id)]);
    }
  }

  async function tick() {
    // um envio que ficou "a enviar" mais de 15 min (queda a meio) nao se repete sozinho: evita mensagens duplicadas
    await db("UPDATE esc_posvenda_passos SET estado='interrompido', erro='interrompido a meio; confirma no WhatsApp se saiu' WHERE estado='a_enviar' AND aprovado_em < now() - interval '15 minutes'");
    await guardaDeSaida();
    await prepararRascunhos(3);
  }

  const impl = {
    esc_marcar_ganho: (a) => marcarGanho(a, 'agent'),
    esc_posvenda_lista: () => lista(),
    esc_posvenda_aprovar: (a, ctx) => aprovarPasso(a, ctx, 'agent'),
    esc_posvenda_satisfacao: (a) => registarSatisfacao(a, 'agent'),
    esc_posvenda_registar_indicacao: (a) => registarIndicacao(a, 'agent'),
    esc_posvenda_cancelar: (a) => cancelar(a, 'agent'),
  };

  function routes(app, wrap) {
    const enviar = (res, r) => res.status(r && r.error ? 400 : 200).json(r);
    app.get('/api/esc/posvenda', wrap(async (_req, res) => res.json(await lista())));
    app.post('/api/esc/posvenda/ganho', wrap(async (req, res) => enviar(res, await marcarGanho(req.body || {}, 'app'))));
    app.post('/api/esc/posvenda/preparar', wrap(async (_req, res) => res.json(await prepararRascunhos(5))));
    // os botoes da app pedem confirmacao ao dono antes de aprovar (envia WhatsApp)
    app.post('/api/esc/posvenda/passos/:id/aprovar', wrap(async (req, res) => enviar(res, await aprovarPasso({ passo_id: req.params.id, texto: (req.body || {}).texto }, null, 'app'))));
    app.post('/api/esc/posvenda/passos/:id/saltar', wrap(async (req, res) => enviar(res, await saltarPasso(req.params.id, 'app'))));
    app.post('/api/esc/posvenda/:leadId/satisfacao', wrap(async (req, res) => enviar(res, await registarSatisfacao({ lead_id: req.params.leadId, satisfacao: (req.body || {}).satisfacao }, 'app'))));
    app.post('/api/esc/posvenda/:leadId/indicacao', wrap(async (req, res) => enviar(res, await registarIndicacao({ ...(req.body || {}), lead_id: req.params.leadId }, 'app'))));
    app.post('/api/esc/posvenda/:leadId/cancelar', wrap(async (req, res) => enviar(res, await cancelar({ lead_id: req.params.leadId }, 'app'))));
  }

  return { impl, routes, tick, marcarGanho, prepararRascunhos, aprovarPasso, registarSatisfacao, registarIndicacao, cancelar, lista };
}

module.exports = { TOOLS, create, planearPassos, podePedirIndicacao, normPhone, DIAS_FEEDBACK, SATISFACAO, TIPOS };
