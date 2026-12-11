// ETAPA C - FECHAR (prefixo fch_). Tudo desligado por defeito: setting fch_ativo = false.
// Ficheiro novo: nao altera nenhum comportamento existente enquanto fch_ativo for false.
// Ligacao ao server.js: ver INTEGRACAO.md.
'use strict';
const express = require('express');
const L = require('./fch_logica');
const G = require('./fch_google');
const { gerarPdf } = require('./fch_pdf');

const LOCK_AGENDA = 7340211;
const MIN = 60000;
let deps = null;
const dbq = (t, p) => deps.db(t, p);

// ------------------------------------------------------------------ migracao (idempotente)
async function migrate(db) {
  await db(`
    CREATE TABLE IF NOT EXISTS fch_rascunhos (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      texto TEXT NOT NULL,
      texto_final TEXT,
      motivo TEXT,
      estado TEXT NOT NULL DEFAULT 'pendente' CHECK (estado IN ('pendente','aprovado','editado','rejeitado')),
      nota TEXT,
      interesse TEXT,
      msg_in_id INT,
      acao JSONB,
      erro TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      decidido_em TIMESTAMPTZ,
      enviado_em TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS fch_rascunhos_pend_uq ON fch_rascunhos(lead_id) WHERE estado = 'pendente';
    CREATE TABLE IF NOT EXISTS fch_consultas (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      estado TEXT NOT NULL CHECK (estado IN ('proposta','aguarda_dono','confirmada','cancelada','realizada','expirada')),
      opcoes JSONB,
      inicio TIMESTAMPTZ,
      fim TIMESTAMPTZ,
      modo TEXT,
      google_event_id TEXT,
      v INT NOT NULL DEFAULT 1,
      notas TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS fch_consultas_lead_idx ON fch_consultas(lead_id, estado);
    CREATE UNIQUE INDEX IF NOT EXISTS fch_consultas_inicio_uq ON fch_consultas(inicio) WHERE estado IN ('aguarda_dono','confirmada');
    CREATE TABLE IF NOT EXISTS fch_saida (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL CHECK (tipo IN ('lembrete','confirmacao','proposta')),
      chave TEXT NOT NULL UNIQUE,
      ref_id INT,
      texto TEXT,
      liberar_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      nao_depois TIMESTAMPTZ,
      estado TEXT NOT NULL DEFAULT 'pendente' CHECK (estado IN ('pendente','a_enviar','enviado','descartado','falhou')),
      tentativas INT NOT NULL DEFAULT 0,
      erro TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      enviado_em TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS fch_saida_estado_idx ON fch_saida(estado, liberar_em);
    CREATE TABLE IF NOT EXISTS fch_propostas (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      estado TEXT NOT NULL DEFAULT 'pendente' CHECK (estado IN ('pendente','aprovada','enviada','rejeitada','falhou')),
      itens JSONB NOT NULL,
      total_aoa BIGINT NOT NULL,
      contexto TEXT,
      validade_ate DATE,
      nome_ficheiro TEXT,
      pdf BYTEA,
      erro TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      decidido_em TIMESTAMPTZ,
      enviado_em TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS fch_propostas_lead_idx ON fch_propostas(lead_id, estado);
    CREATE TABLE IF NOT EXISTS fch_objecoes (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL CHECK (tipo IN ('preco','ja_tenho','prioridade','decisor','tempo','confianca')),
      gatilhos TEXT[] NOT NULL DEFAULT '{}',
      resposta_aprovada TEXT NOT NULL,
      ativo BOOLEAN NOT NULL DEFAULT TRUE,
      origem TEXT NOT NULL DEFAULT 'dono' CHECK (origem IN ('dono','sugerida')),
      lead_id INT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS fch_briefings (
      lead_id INT PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
      ultima_msg_id INT,
      conteudo JSONB NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

// ------------------------------------------------------------------ configuracao
async function cfg() {
  const s = await deps.getSettings();
  const v = (k) => (s[k] !== undefined && s[k] !== null ? s[k] : L.DEFAULTS[k]);
  const h = L.normalizarHorario(v('fch_horario'));
  const cat = L.normalizarCatalogo(v('fch_catalogo'));
  const num = (k, min, max) => { const r = L.inteiroEntre(v(k), min, max, k); return r.erro ? L.DEFAULTS[k] : r.valor; };
  return {
    ativo: s.fch_ativo === true,
    agenda: s.fch_agenda_ativo === true,
    objecoes: s.fch_objecoes_ativo === true,
    modo: ['off', 'quentes', 'todos'].includes(s.fch_supervisionado) ? s.fch_supervisionado : 'off',
    horario: h.ok ? h.horario : L.DEFAULTS.fch_horario,
    duracao: num('fch_duracao_min', 10, 240),
    margem: num('fch_margem_min', 0, 120),
    antecedencia: num('fch_antecedencia_min', 0, 2880),
    dias: num('fch_dias_a_frente', 1, 30),
    lembrete: num('fch_lembrete_min', 15, 240),
    validade: num('fch_proposta_validade_dias', 1, 90),
    catalogo: cat.ok ? cat.itens : [],
    settings: s,
  };
}

function primeiroNome(n) { return String(n || '').trim().split(/\s+/)[0] || ''; }
const nomeLead = (l) => l.name || l.phone;
async function leadPorId(id) {
  const { rows } = await dbq('SELECT * FROM leads WHERE id=$1', [id]);
  return rows[0] || null;
}

// ------------------------------------------------------------------ guardas de envio (reutilizam as do sistema)
// "resposta": responde a uma mensagem do lead (igual ao respond() de hoje): so opted_out e cancelled.
// "iniciado": lembrete, confirmacao e proposta: tambem fila em pausa, janela e limite diario.
async function guardasIniciado(lead) {
  const br = deps.blockedReason(lead);
  if (br) return { permanente: true, motivo: br };
  const s = await deps.getSettings();
  if (s.queue_paused) return { motivo: 'fila em pausa' };
  const sch = deps.scheduleFrom(s);
  if (!deps.inWindow(sch)) return { motivo: `fora da janela de envio (${sch.winStart} as ${sch.winEnd})` };
  const { rows } = await dbq(
    `SELECT count(*) FILTER (WHERE source='campaign' OR counts_in_limit)::int AS n
     FROM messages WHERE direction='out' AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`, [deps.C.tz]);
  if (rows[0].n >= sch.dailyLimit) return { motivo: 'limite diario atingido' };
  return null;
}
async function enviarTexto(lead, texto) {
  return deps.sendManual({ lead, phone: lead.phone }, texto, false);
}
// Envio de PDF: mesmas guardas (feitas por quem chama) e mesmo registo em messages que o sendManual.
async function enviarPdf(lead, p, legenda) {
  await deps.waha('/api/sendFile', {
    chatId: lead.phone + '@c.us',
    file: { mimetype: 'application/pdf', filename: p.nome_ficheiro, data: Buffer.from(p.pdf).toString('base64') },
    caption: legenda,
  });
  await dbq('INSERT INTO messages(lead_id, direction, source, body, counts_in_limit) VALUES($1,$2,$3,$4,$5)',
    [lead.id, 'out', 'manual', `${legenda}\n[PDF: ${p.nome_ficheiro}]`, false]);
  await dbq('UPDATE leads SET sent_at=now() WHERE id=$1', [lead.id]);
}

// ------------------------------------------------------------------ saida adiada (lembretes, confirmacoes, propostas)
async function enfileirar(lead, tipo, chave, refId, texto, liberarEm, naoDepois) {
  const r = await dbq(
    `INSERT INTO fch_saida(lead_id, tipo, chave, ref_id, texto, liberar_em, nao_depois)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (chave) DO NOTHING RETURNING id`,
    [lead.id, tipo, chave, refId, texto, liberarEm, naoDepois || null]);
  return r.rows.length > 0;
}

let drenando = false;
async function drenar() {
  if (drenando) return;
  drenando = true;
  try {
    const { rows } = await dbq("SELECT id FROM fch_saida WHERE estado='pendente' AND liberar_em <= now() ORDER BY id LIMIT 10");
    for (const x of rows) await processarSaida(x.id);
  } finally { drenando = false; }
}

async function processarSaida(id) {
  // so um processo fica com o item: o UPDATE condicional e a barreira contra duplicados
  const cl = await dbq("UPDATE fch_saida SET estado='a_enviar', tentativas=tentativas+1 WHERE id=$1 AND estado='pendente' RETURNING *", [id]);
  const s = cl.rows[0];
  if (!s) return;
  const libertar = (estado, erro) => dbq('UPDATE fch_saida SET estado=$2, erro=$3, enviado_em=CASE WHEN $2::text=\'enviado\' THEN now() ELSE enviado_em END WHERE id=$1', [id, estado, erro || null]);
  const adiar = () => dbq("UPDATE fch_saida SET estado='pendente', tentativas=tentativas-1 WHERE id=$1", [id]);
  try {
    if (s.nao_depois && new Date(s.nao_depois).getTime() <= Date.now()) {
      await libertar('descartado', 'a consulta ja passou ou o prazo terminou');
      const lead = await leadPorId(s.lead_id);
      if (lead && s.tipo === 'lembrete') await deps.raiseAlert(lead, 'consulta', 'O lembrete da consulta nao chegou a ser enviado (guardas de envio). Fala com o lead.');
      return;
    }
    const lead = await leadPorId(s.lead_id);
    if (!lead) return void (await libertar('descartado', 'lead removido'));
    // o estado de origem pode ter mudado (cancelada, remarcada, proposta rejeitada)
    if (s.tipo === 'lembrete' || s.tipo === 'confirmacao') {
      const { rows } = await dbq('SELECT estado, v FROM fch_consultas WHERE id=$1', [s.ref_id]);
      const m = /:(\d+)$/.exec(s.chave);
      if (!rows.length || rows[0].estado !== 'confirmada' || (m && Number(m[1]) !== rows[0].v)) return void (await libertar('descartado', 'consulta cancelada ou remarcada'));
    }
    let prop = null;
    if (s.tipo === 'proposta') {
      const { rows } = await dbq('SELECT * FROM fch_propostas WHERE id=$1', [s.ref_id]);
      prop = rows[0];
      if (!prop || prop.estado !== 'aprovada') return void (await libertar('descartado', 'proposta ja nao esta aprovada'));
    }
    const g = await guardasIniciado(lead);
    if (g && g.permanente) {
      await libertar('descartado', g.motivo);
      if (prop) await dbq("UPDATE fch_propostas SET estado='falhou', erro=$2 WHERE id=$1", [prop.id, g.motivo]);
      return;
    }
    if (g) return void (await adiar()); // janela, pausa ou limite: tenta no minuto seguinte, sem contornar
    if (prop) {
      await enviarPdf(lead, prop, s.texto);
      await dbq("UPDATE fch_propostas SET estado='enviada', enviado_em=now() WHERE id=$1", [prop.id]);
      await libertar('enviado');
    } else {
      const r = await enviarTexto(lead, s.texto);
      if (!r.ok) throw new Error(r.error || 'falha no envio');
      await libertar('enviado');
    }
    await deps.audit('system', 'fch_saida_' + s.tipo, { lead_id: lead.id, saida: id }, { ok: true });
  } catch (e) {
    const msg = String(e.message).slice(0, 200);
    if (s.tentativas >= 5) {
      await libertar('falhou', msg);
      if (s.tipo === 'proposta') await dbq("UPDATE fch_propostas SET estado='falhou', erro=$2 WHERE id=$1", [s.ref_id, msg]);
      const lead = await leadPorId(s.lead_id);
      if (lead) await deps.raiseAlert(lead, 'consulta', `Falha ao enviar ${s.tipo}: ${msg}`);
    } else {
      await adiar();
    }
  }
}

// ------------------------------------------------------------------ agenda
async function ocupadosAgora(c, de, ate, propria) {
  const arr = [];
  if (G.configurado()) arr.push(...(await G.ocupados(de, ate))); // se o Google falhar, lanca: nunca assume "livre"
  const { rows } = await dbq(
    "SELECT inicio, fim FROM fch_consultas WHERE estado IN ('aguarda_dono','confirmada') AND fim > $1 AND inicio < $2", [de, ate]);
  for (const r of rows) arr.push({ start: r.inicio, end: r.fim });
  if (propria) { // ignora o proprio evento (remarcar)
    const i = new Date(propria.inicio).getTime();
    const f = new Date(propria.fim).getTime();
    const out = [];
    let removidos = 0;
    for (const b of arr) {
      if (new Date(b.start).getTime() === i && new Date(b.end).getTime() === f && removidos < 2) { removidos++; continue; }
      out.push(b);
    }
    return out;
  }
  return arr;
}
async function slotsLivres(c, max, propria) {
  const agora = new Date();
  const ate = new Date(agora.getTime() + (c.dias + 1) * 86400000);
  const oc = await ocupadosAgora(c, agora, ate, propria);
  return L.gerarSlots({ agora, horario: c.horario, duracaoMin: c.duracao, margemMin: c.margem, antecedenciaMin: c.antecedencia, diasAFrente: c.dias, ocupados: oc, max: max || 40 });
}
const textoOpcoes = (ds) => (ds.length === 2 ? `${L.formatarSlot(ds[0])} ou ${L.formatarSlot(ds[1])}` : ds.map(L.formatarSlot).join(''));

async function proporHorarios(lead, c) {
  const livres = await slotsLivres(c, 300);
  const dois = L.escolherPropostas(livres, 2);
  if (!dois.length) return { error: `sem horarios livres nos proximos ${c.dias} dias` };
  await dbq("UPDATE fch_consultas SET estado='expirada', atualizado_em=now() WHERE lead_id=$1 AND estado='proposta'", [lead.id]);
  const r = await dbq("INSERT INTO fch_consultas(lead_id, estado, opcoes, modo) VALUES($1,'proposta',$2::jsonb,$3) RETURNING id",
    [lead.id, JSON.stringify(dois.map((d) => d.toISOString())), G.configurado() ? 'google' : 'manual']);
  return {
    ok: true, consulta_id: r.rows[0].id, modo: G.configurado() ? 'google' : 'manual',
    opcoes: dois.map((d) => ({ inicio: d.toISOString(), texto: L.formatarSlot(d) })),
    mensagem_sugerida: `Tenho disponível ${textoOpcoes(dois)} (hora de Luanda). Qual lhe fica melhor?`,
  };
}

// Opcoes validas agora para este lead: reutiliza as guardadas se ainda estiverem livres, senao propoe novas.
async function opcoesAtuais(lead, c) {
  const { rows } = await dbq("SELECT * FROM fch_consultas WHERE lead_id=$1 AND estado='proposta' ORDER BY id DESC LIMIT 1", [lead.id]);
  const livres = await slotsLivres(c, 300);
  if (rows[0] && Array.isArray(rows[0].opcoes) && rows[0].opcoes.length && rows[0].opcoes.every((o) => L.slotValido(o, livres))) {
    return { consulta_id: rows[0].id, opcoes: rows[0].opcoes.map((o) => new Date(o)) };
  }
  const p = await proporHorarios(lead, c);
  return p.ok ? { consulta_id: p.consulta_id, opcoes: p.opcoes.map((o) => new Date(o.inicio)) } : null;
}

// Reserva um horario. Sem marcacoes duplas: validacao contra o calendario + bloqueio de transacao + indice unico.
async function reservar(lead, inicio, c, o = {}) {
  const dur = c.duracao * MIN;
  const ini = new Date(inicio);
  const fim = new Date(ini.getTime() + dur);
  const livres = await slotsLivres(c, 600);
  if (!L.slotValido(ini, livres)) return { ok: false, error: 'esse horario ja nao esta livre', conflito: true };
  const google = G.configurado();
  const client = await deps.pool.connect();
  let consulta;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_AGENDA]);
    const ativa = await client.query("SELECT * FROM fch_consultas WHERE lead_id=$1 AND estado IN ('aguarda_dono','confirmada') ORDER BY id DESC LIMIT 1", [lead.id]);
    if (ativa.rows[0]) {
      await client.query('ROLLBACK');
      if (new Date(ativa.rows[0].inicio).getTime() === ini.getTime()) return { ok: true, consulta: ativa.rows[0], ja_existia: true };
      return { ok: false, error: `este lead ja tem uma consulta em ${L.formatarSlot(new Date(ativa.rows[0].inicio))}; usa remarcar` };
    }
    const ov = await client.query("SELECT id FROM fch_consultas WHERE estado IN ('aguarda_dono','confirmada') AND inicio < $2 AND fim > $1 LIMIT 1", [ini, fim]);
    if (ov.rows.length) { await client.query('ROLLBACK'); return { ok: false, error: 'esse horario acabou de ser ocupado', conflito: true }; }
    await client.query("UPDATE fch_consultas SET estado='expirada', atualizado_em=now() WHERE lead_id=$1 AND estado='proposta'", [lead.id]);
    const estado = google || o.direto ? 'confirmada' : 'aguarda_dono';
    const ins = await client.query(
      "INSERT INTO fch_consultas(lead_id, estado, inicio, fim, modo) VALUES($1,$2,$3,$4,$5) RETURNING *",
      [lead.id, estado, ini, fim, google ? 'google' : 'manual']);
    consulta = ins.rows[0];
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  if (google) {
    try {
      const id = G.idEvento(consulta.id, consulta.v);
      await G.criarEvento({ id, titulo: `Consulta KwanzaTECH: ${nomeLead(lead)}`, descricao: `Contacto: ${lead.phone}${lead.business ? ' | ' + lead.business : ''}\nMarcada pelo ProspectaZap (consulta ${consulta.id}).`, inicio: ini, fim });
      await dbq('UPDATE fch_consultas SET google_event_id=$2 WHERE id=$1', [consulta.id, id]);
      consulta.google_event_id = id;
    } catch (e) {
      await dbq("UPDATE fch_consultas SET estado='cancelada', notas=$2, atualizado_em=now() WHERE id=$1", [consulta.id, 'falha ao criar o evento no Google']);
      return { ok: false, error: String(e.message).slice(0, 200) };
    }
  }
  if (consulta.estado === 'confirmada') await agendarSaidas(consulta, lead, c, o.confirmacao === true);
  return { ok: true, consulta };
}

function textoLembrete(lead, inicio) {
  const n = primeiroNome(lead.name);
  return `${n ? 'Olá ' + n + ', lembrete' : 'Olá, lembrete'}: a nossa consulta é hoje às ${L.formatarHora(inicio)} (hora de Luanda). Se precisar de remarcar, diga-me por aqui.`;
}
async function agendarSaidas(consulta, lead, c, confirmacao) {
  const ini = new Date(consulta.inicio);
  if (confirmacao) {
    const antes = c.lembrete === 60 ? 'uma hora antes' : `${c.lembrete} minutos antes`;
    await enfileirar(lead, 'confirmacao', `confirmacao:${consulta.id}:${consulta.v}`, consulta.id,
      `Fica confirmada a nossa consulta para ${L.formatarSlot(ini)} (hora de Luanda). Vou enviar-lhe um lembrete ${antes}.`, new Date(), ini);
  }
  const lib = new Date(ini.getTime() - c.lembrete * MIN);
  // a menos de "lembrete_min" da consulta nao ha lembrete: a propria confirmacao serve
  if (lib.getTime() > Date.now()) await enfileirar(lead, 'lembrete', `lembrete:${consulta.id}:${consulta.v}`, consulta.id, textoLembrete(lead, ini), lib, ini);
}

async function confirmarPendente(consultaId, c) {
  const { rows } = await dbq("SELECT * FROM fch_consultas WHERE id=$1", [consultaId]);
  const k = rows[0];
  if (!k) return { ok: false, error: 'consulta nao encontrada' };
  if (k.estado !== 'aguarda_dono') return { ok: false, error: `esta consulta esta ${k.estado}; so confirmo as que aguardam o dono` };
  const lead = await leadPorId(k.lead_id);
  if (!lead) return { ok: false, error: 'lead nao encontrado' };
  const up = await dbq("UPDATE fch_consultas SET estado='confirmada', atualizado_em=now() WHERE id=$1 AND estado='aguarda_dono' RETURNING *", [consultaId]);
  if (!up.rows[0]) return { ok: false, error: 'ja foi tratada' };
  const consulta = up.rows[0];
  if (G.configurado()) {
    try {
      const id = G.idEvento(consulta.id, consulta.v);
      await G.criarEvento({ id, titulo: `Consulta KwanzaTECH: ${nomeLead(lead)}`, descricao: `Contacto: ${lead.phone}\nMarcada pelo ProspectaZap (consulta ${consulta.id}).`, inicio: new Date(consulta.inicio), fim: new Date(consulta.fim) });
      await dbq('UPDATE fch_consultas SET google_event_id=$2 WHERE id=$1', [consulta.id, id]);
    } catch (e) {
      await dbq("UPDATE fch_consultas SET estado='aguarda_dono' WHERE id=$1", [consultaId]);
      return { ok: false, error: String(e.message).slice(0, 200) };
    }
  }
  await agendarSaidas(consulta, lead, c, true);
  await drenar();
  return { ok: true, consulta };
}

async function remarcar(consultaId, novoInicio, c) {
  const { rows } = await dbq('SELECT * FROM fch_consultas WHERE id=$1', [consultaId]);
  const k = rows[0];
  if (!k || !['confirmada', 'aguarda_dono'].includes(k.estado)) return { ok: false, error: 'consulta ativa nao encontrada' };
  const lead = await leadPorId(k.lead_id);
  const ini = new Date(novoInicio);
  const fim = new Date(ini.getTime() + c.duracao * MIN);
  const livres = await slotsLivres(c, 600, k);
  if (!L.slotValido(ini, livres)) return { ok: false, error: 'esse horario ja nao esta livre', conflito: true };
  const client = await deps.pool.connect();
  let nova;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_AGENDA]);
    const ov = await client.query("SELECT id FROM fch_consultas WHERE estado IN ('aguarda_dono','confirmada') AND id<>$3 AND inicio < $2 AND fim > $1 LIMIT 1", [ini, fim, k.id]);
    if (ov.rows.length) { await client.query('ROLLBACK'); return { ok: false, error: 'esse horario acabou de ser ocupado', conflito: true }; }
    const up = await client.query('UPDATE fch_consultas SET inicio=$2, fim=$3, v=v+1, atualizado_em=now() WHERE id=$1 RETURNING *', [k.id, ini, fim]);
    nova = up.rows[0];
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  if (k.google_event_id) {
    try { await G.mudarEvento(k.google_event_id, ini, fim); } catch (e) {
      await dbq('UPDATE fch_consultas SET inicio=$2, fim=$3, v=$4 WHERE id=$1', [k.id, k.inicio, k.fim, k.v]); // desfaz
      return { ok: false, error: String(e.message).slice(0, 200) };
    }
  }
  await dbq("UPDATE fch_saida SET estado='descartado', erro='remarcada' WHERE tipo IN ('lembrete','confirmacao') AND ref_id=$1 AND estado='pendente'", [k.id]);
  if (nova.estado === 'confirmada' && lead) {
    const antes = c.lembrete === 60 ? 'uma hora antes' : `${c.lembrete} minutos antes`;
    await enfileirar(lead, 'confirmacao', `confirmacao:${nova.id}:${nova.v}`, nova.id, `A nossa consulta foi remarcada para ${L.formatarSlot(ini)} (hora de Luanda). Vou enviar-lhe um lembrete ${antes}.`, new Date(), ini);
    const lib = new Date(ini.getTime() - c.lembrete * MIN);
    if (lib.getTime() > Date.now()) await enfileirar(lead, 'lembrete', `lembrete:${nova.id}:${nova.v}`, nova.id, textoLembrete(lead, ini), lib, ini);
    await drenar();
  }
  return { ok: true, consulta: nova };
}

async function cancelar(consultaId) {
  const { rows } = await dbq('SELECT * FROM fch_consultas WHERE id=$1', [consultaId]);
  const k = rows[0];
  if (!k || !['confirmada', 'aguarda_dono'].includes(k.estado)) return { ok: false, error: 'consulta ativa nao encontrada' };
  if (k.google_event_id) { try { await G.apagarEvento(k.google_event_id); } catch (e) { return { ok: false, error: String(e.message).slice(0, 200) }; } }
  await dbq("UPDATE fch_consultas SET estado='cancelada', atualizado_em=now() WHERE id=$1", [k.id]);
  await dbq("UPDATE fch_saida SET estado='descartado', erro='cancelada' WHERE tipo IN ('lembrete','confirmacao') AND ref_id=$1 AND estado='pendente'", [k.id]);
  return { ok: true }; // nao envio nada ao lead: o dono decide o que lhe dizer
}

// ------------------------------------------------------------------ supervisao
async function ultimoInboundId(leadId) {
  const { rows } = await dbq("SELECT max(id) AS id FROM messages WHERE lead_id=$1 AND direction='in'", [leadId]);
  return rows[0].id || 0;
}
async function criarRascunho(lead, texto, motivo, interesse, acao) {
  await dbq("UPDATE fch_rascunhos SET estado='rejeitado', nota='substituido', decidido_em=now() WHERE lead_id=$1 AND estado='pendente'", [lead.id]);
  const r = await dbq(
    'INSERT INTO fch_rascunhos(lead_id, texto, motivo, interesse, msg_in_id, acao) VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING id',
    [lead.id, texto.slice(0, 1000), (motivo || '').slice(0, 300) || null, interesse || null, await ultimoInboundId(lead.id), acao ? JSON.stringify(acao) : null]);
  return r.rows[0].id;
}

async function aprovarRascunho(id, o = {}) {
  const { rows } = await dbq('SELECT * FROM fch_rascunhos WHERE id=$1', [id]);
  const r = rows[0];
  if (!r) return { ok: false, status: 404, error: 'rascunho nao encontrado' };
  if (r.estado !== 'pendente') return { ok: false, status: 409, error: 'este rascunho ja foi decidido' };
  const lead = await leadPorId(r.lead_id);
  if (!lead) return { ok: false, status: 404, error: 'lead nao encontrado' };
  if ((await ultimoInboundId(lead.id)) > (r.msg_in_id || 0)) {
    await dbq("UPDATE fch_rascunhos SET estado='rejeitado', nota='obsoleto', decidido_em=now() WHERE id=$1 AND estado='pendente'", [id]);
    return { ok: false, status: 409, obsoleto: true, error: 'o lead escreveu de novo depois deste rascunho; ele ficou obsoleto. Peco uma nova resposta.' };
  }
  let final = r.texto;
  if (o.texto !== undefined && o.texto !== null) {
    if (typeof o.texto !== 'string' || !o.texto.trim()) return { ok: false, status: 400, error: 'texto vazio' };
    if (o.texto.length > 1000) return { ok: false, status: 400, error: 'texto demasiado longo (maximo 1000 caracteres)' };
    final = o.texto.trim();
  }
  const br = deps.blockedReason(lead);
  if (br) {
    await dbq("UPDATE fch_rascunhos SET estado='rejeitado', nota='bloqueado', decidido_em=now() WHERE id=$1 AND estado='pendente'", [id]);
    return { ok: false, status: 409, error: br };
  }
  const estado = final !== r.texto ? 'editado' : 'aprovado';
  // aprovar envia uma vez so: o UPDATE condicional so deixa passar um pedido
  const cl = await dbq("UPDATE fch_rascunhos SET estado=$2, texto_final=$3, decidido_em=now() WHERE id=$1 AND estado='pendente' RETURNING id", [id, estado, final]);
  if (!cl.rows.length) return { ok: false, status: 409, error: 'este rascunho ja foi decidido' };
  const reverter = async (erro) => {
    try { await dbq("UPDATE fch_rascunhos SET estado='pendente', texto_final=NULL, decidido_em=NULL, erro=$2 WHERE id=$1", [id, erro]); }
    catch { await dbq("UPDATE fch_rascunhos SET estado='rejeitado', nota='falha_envio', erro=$2 WHERE id=$1", [id, erro]); }
  };
  if (r.acao && r.acao.tipo === 'consulta') {
    const c = await cfg();
    try {
      const res = await reservar(lead, new Date(r.acao.inicio), c, { confirmacao: false });
      if (!res.ok) {
        await dbq("UPDATE fch_rascunhos SET estado='rejeitado', nota='horario_ocupado', erro=$2 WHERE id=$1", [id, res.error]);
        return { ok: false, status: 409, error: `${res.error}. A resposta nao foi enviada; peco novos horarios.` };
      }
    } catch (e) { await reverter(String(e.message).slice(0, 200)); return { ok: false, status: 502, error: String(e.message).slice(0, 200) }; }
  }
  const env = await enviarTexto(lead, final);
  if (!env.ok) { await reverter(env.error); return { ok: false, status: 502, error: env.error || 'falha no envio' }; }
  await dbq('UPDATE fch_rascunhos SET enviado_em=now(), erro=NULL WHERE id=$1', [id]);
  await deps.audit(o.actor || 'app', 'fch_aprovar_rascunho', { rascunho_id: id, lead_id: lead.id, editado: estado === 'editado' }, { ok: true });
  return { ok: true, estado, lead_id: lead.id };
}

async function rejeitarRascunho(id, actor) {
  const up = await dbq("UPDATE fch_rascunhos SET estado='rejeitado', nota='dono', decidido_em=now() WHERE id=$1 AND estado='pendente' RETURNING lead_id", [id]);
  if (!up.rows.length) return { ok: false, status: 409, error: 'rascunho nao encontrado ou ja decidido' };
  await deps.audit(actor || 'app', 'fch_rejeitar_rascunho', { rascunho_id: id }, { ok: true });
  return { ok: true };
}

async function novaVersao(id, instrucao, actor) {
  const { rows } = await dbq("SELECT * FROM fch_rascunhos WHERE id=$1 AND estado='pendente'", [id]);
  const r = rows[0];
  if (!r) return { ok: false, status: 409, error: 'rascunho nao encontrado ou ja decidido' };
  const lead = await leadPorId(r.lead_id);
  const s = await deps.getSettings();
  const { rows: hist } = await dbq("SELECT direction, body FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 30", [lead.id]);
  hist.reverse();
  const firstOut = (hist.find((h) => h.direction === 'out') || {}).body || null;
  const sys = deps.agentSystem(lead, s, firstOut, false) +
    `\n\nTAREFA AGORA: escreve UMA nova resposta de WhatsApp ao contacto, diferente da versão anterior, coerente com a conversa. Máximo 3 frases curtas, sem emojis, sem markdown, sem preços, sem prometer marcações. Devolve apenas o texto.`;
  const conversa = hist.map((m) => `${m.direction === 'in' ? 'Contacto' : 'Bruno'}: ${m.body}`).join('\n');
  const m = await deps.groq([{ role: 'system', content: sys }, { role: 'user', content: `Conversa até agora:\n${conversa}\n\nVersão anterior (não repitas): ${r.texto}\nInstrução do Bruno: ${instrucao ? String(instrucao).slice(0, 300) : 'dá-me outra versão'}` }], { temperature: 0.8 });
  const texto = String(m.content || '').trim().replace(/^"|"$/g, '').slice(0, 1000);
  if (!texto) return { ok: false, status: 502, error: 'a IA nao devolveu texto' };
  const novoId = await criarRascunho(lead, texto, r.motivo, r.interesse, r.acao);
  await dbq('UPDATE fch_rascunhos SET msg_in_id=$2 WHERE id=$1', [novoId, r.msg_in_id]);
  await deps.audit(actor || 'app', 'fch_nova_versao', { rascunho_anterior: id, lead_id: lead.id }, { rascunho_id: novoId });
  return { ok: true, rascunho_id: novoId, texto };
}

// ------------------------------------------------------------------ objecoes
async function listarObjecoes(ativas) {
  const { rows } = await dbq(`SELECT * FROM fch_objecoes ${ativas ? 'WHERE ativo=TRUE' : ''} ORDER BY tipo, id`);
  return rows;
}
function blocoObjecoes(objs, detetada) {
  let t = '\n\nBIBLIOTECA DE OBJEÇÕES (respostas aprovadas pelo Bruno)\nSe a última mensagem do contacto levantar uma objeção, usa a resposta aprovada do mesmo tipo como base: adapta-a ao que a pessoa disse e ao tom da conversa, em 1 a 3 frases, sem a copiar palavra por palavra e sem inventar factos, preços ou prazos. Se não houver resposta aprovada para esse tipo, responde com honestidade e marca-o em objection_source.\n';
  if (detetada) t += `OBJEÇÃO PROVÁVEL NESTA MENSAGEM: ${detetada.tipo}. Resposta aprovada: ${detetada.resposta_aprovada.slice(0, 500)}\n`;
  for (const o of objs.slice(0, 12)) t += `- ${o.tipo}: ${o.resposta_aprovada.slice(0, 300)}\n`;
  return t;
}
async function registarObjecao(lead, out, reply, ultimaIn) {
  const tipo = out && typeof out.objection === 'string' ? out.objection : null;
  if (!tipo || !L.TIPOS_OBJECAO.includes(tipo)) return;
  const ativas = await listarObjecoes(true);
  const tem = ativas.some((o) => o.tipo === tipo);
  if (tem && out.objection_source !== 'improvisada') return;
  // improvisou sem resposta aprovada: fica "sugerida" para o dono aprovar ou editar (nunca fica ativa sozinha)
  const { rows: n } = await dbq("SELECT count(*)::int AS n FROM fch_objecoes WHERE origem='sugerida' AND ativo=FALSE");
  if (n[0].n >= 50) return;
  const dup = await dbq("SELECT 1 FROM fch_objecoes WHERE tipo=$1 AND resposta_aprovada=$2", [tipo, reply.slice(0, 1000)]);
  if (dup.rows.length) return;
  const gat = L.normalizarGatilhos(String(ultimaIn || '').split(/\s+/).slice(0, 6).join(' '));
  await dbq("INSERT INTO fch_objecoes(tipo, gatilhos, resposta_aprovada, ativo, origem, lead_id) VALUES($1,$2,$3,FALSE,'sugerida',$4)", [tipo, gat, reply.slice(0, 1000), lead.id]);
}

// ------------------------------------------------------------------ pontos de ligacao em respond()
// 1) contexto extra acrescentado ao prompt do sistema (e campos extra do JSON)
async function contextoExtra(lead, ultimaMensagemIn) {
  const c = await cfg();
  if (!c.ativo) return '';
  let t = '';
  const campos = [];
  try {
    if (c.objecoes) {
      const ativas = await listarObjecoes(true);
      const det = L.casarObjecao(ultimaMensagemIn, ativas);
      t += blocoObjecoes(ativas, det);
      campos.push('"objection": "preco|ja_tenho|prioridade|decisor|tempo|confianca" se a última mensagem do contacto levanta uma objeção desse tipo, senão null',
        '"objection_source": "biblioteca" se adaptaste uma resposta aprovada, "improvisada" se não havia resposta aprovada para esse tipo, ou null');
    }
    if (c.agenda && (['apresentacao', 'diagnostico', 'compromisso'].includes(lead.stage) || lead.interest === 'quente')) {
      const op = await opcoesAtuais(lead, c);
      if (op) {
        t += `\n\nAGENDAMENTO DA CONSULTA (hora de Luanda)\nHorários realmente livres na agenda do Bruno: ${op.opcoes.map((d, i) => `${i + 1}) ${L.formatarSlot(d)} [${d.toISOString()}]`).join(' ; ')}.\nSó propões a consulta quando o contacto quiser avançar, e só estes dois horários, escritos por extenso (nunca outros e nunca o código entre parênteses retos). Se o contacto aceitar claramente um deles, devolve slot_escolhido com o código exato e responde apenas que vais confirmar. Nunca digas que a consulta já está marcada. Esta regra substitui a anterior sobre marcar wants_human por causa da marcação: não uses wants_human só para marcar a consulta.\n`;
        campos.push('"slot_escolhido": o código ISO exato de um dos dois horários, só se o contacto o aceitou claramente, senão null');
      }
    }
  } catch (e) { console.error('fch contextoExtra', e.message); }
  if (campos.length) t += `\nCAMPOS ADICIONAIS NO MESMO JSON DE RESPOSTA:\n${campos.join('\n')}\n`;
  return t;
}

// 2) decide o destino do texto: reter para aprovacao, ou enviar (eventualmente trocado pela confirmacao de consulta)
async function aoResponder(lead, p) {
  const c = await cfg();
  if (!c.ativo) return { texto: p.reply, retido: false };
  let texto = p.reply;
  let acao = null;
  const reter = L.deveReter(c.modo, p.interest);
  try {
    if (c.objecoes) await registarObjecao(lead, p.out, p.reply, p.ultimaIn).catch((e) => console.error('fch objecao', e.message));
    if (c.agenda && p.out && typeof p.out.slot_escolhido === 'string') {
      const r = await tratarSlot(lead, p.out.slot_escolhido, c, reter);
      if (r) { texto = r.texto; acao = r.acao || null; }
    }
    if (p.out && (p.out.wants_human === true || (p.interest === 'quente' && lead.interest !== 'quente'))) {
      briefing(lead.id, { silencioso: true }).catch((e) => console.error('fch briefing', e.message)); // prepara o resumo para quando o dono assumir
    }
  } catch (e) {
    console.error('fch aoResponder', e.message);
    if (reter) throw e; // com supervisao, falhar fecha: nada sai
  }
  if (reter) {
    await criarRascunho(lead, texto, p.out && p.out.reason, p.interest, acao);
    await deps.raiseAlert(lead, 'rascunho', `Resposta à espera de aprovação: ${texto.slice(0, 120)}`);
    return { texto, retido: true };
  }
  return { texto, retido: false };
}

async function tratarSlot(lead, iso, c, reter) {
  const { rows } = await dbq("SELECT * FROM fch_consultas WHERE lead_id=$1 AND estado='proposta' ORDER BY id DESC LIMIT 1", [lead.id]);
  const prop = rows[0];
  const alvo = new Date(iso);
  if (!prop || isNaN(alvo.getTime()) || !(prop.opcoes || []).some((o) => new Date(o).getTime() === alvo.getTime())) return null; // so aceita o que foi proposto
  const google = G.configurado();
  const conf = `Combinado, fica marcada a nossa consulta para ${L.formatarSlot(alvo)} (hora de Luanda). Vou enviar-lhe um lembrete antes.`;
  if (google && reter) return { texto: conf, acao: { tipo: 'consulta', inicio: alvo.toISOString() } }; // so reserva quando o dono aprovar
  try {
    const r = await reservar(lead, alvo, c, { confirmacao: false });
    if (!r.ok) {
      const novo = await proporHorarios(lead, c);
      return { texto: novo.ok ? `Esse horário acabou de ficar ocupado. ${novo.mensagem_sugerida}` : 'Esse horário acabou de ficar ocupado. Vou ver outro consigo e já volto.' };
    }
    if (!google) {
      await deps.raiseAlert(lead, 'consulta', `Consulta à espera de confirmação: ${L.formatarSlot(alvo)}`);
      return { texto: 'Perfeito. Vou confirmar na agenda e já volto com a confirmação.' };
    }
    return { texto: conf };
  } catch (e) {
    console.error('fch tratarSlot', e.message);
    await deps.raiseAlert(lead, 'consulta', `Não consegui marcar automaticamente (${String(e.message).slice(0, 80)}). Confirma a agenda.`);
    return { texto: 'Vou confirmar a agenda e já volto com a confirmação.' };
  }
}

// ------------------------------------------------------------------ briefing
async function briefing(leadId, o = {}) {
  const lead = await leadPorId(leadId);
  if (!lead) return { ok: false, status: 404, error: 'lead nao encontrado' };
  const ult = await dbq("SELECT max(id) AS id FROM messages WHERE lead_id=$1", [leadId]);
  const ultimoId = ult.rows[0].id || 0;
  if (!o.refresh) {
    const c = await dbq('SELECT * FROM fch_briefings WHERE lead_id=$1', [leadId]);
    if (c.rows[0] && c.rows[0].ultima_msg_id === ultimoId) return { ok: true, ...c.rows[0].conteudo, em_cache: true };
  }
  const { rows: hist } = await dbq("SELECT direction, body FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 30", [leadId]);
  hist.reverse();
  const objs = await listarObjecoes(true);
  const sys = `És o assistente do Bruno (KwanzaTECH). Preparas o briefing para ele assumir esta conversa de WhatsApp, em português de Angola, sem emojis e sem markdown. Usa só o que está na conversa e no dossier; nunca inventes. Nunca indiques preços nem prometas marcações.
Devolve APENAS JSON: {"linhas": ["quem é (1 frase)", "o que quer e objeções (1 a 2 frases)", "próximo passo recomendado (1 frase)"], "sugestoes": ["resposta 1 (máximo 3 frases, pronta a enviar)", "resposta 2 (abordagem diferente)"], "objecao": "preco|ja_tenho|prioridade|decisor|tempo|confianca|null"}`;
  const user = `Contacto: ${lead.name || 'sem nome'} | Ramo: ${lead.business || 'não indicado'} | Fase: ${lead.stage || '-'} | Interesse: ${lead.interest || '-'}\nDossier: ${lead.memory || 'vazio'}\n${objs.length ? 'Respostas aprovadas a objeções (usa como base se fizer sentido): ' + objs.slice(0, 8).map((x) => `${x.tipo}: ${x.resposta_aprovada.slice(0, 200)}`).join(' | ') + '\n' : ''}Conversa:\n${hist.map((m) => `${m.direction === 'in' ? 'Contacto' : 'Bruno'}: ${m.body}`).join('\n')}`;
  const m = await deps.groq([{ role: 'system', content: sys }, { role: 'user', content: user }], { json: true, temperature: 0.3 });
  let j;
  try { j = JSON.parse(m.content); } catch { return { ok: false, status: 502, error: 'a IA devolveu um briefing invalido; tenta de novo' }; }
  const limpar = (x, n) => L.limparTexto(x, n);
  const linhas = (Array.isArray(j.linhas) ? j.linhas : []).map((x) => limpar(x, 300)).filter(Boolean).slice(0, 3);
  const sugestoes = (Array.isArray(j.sugestoes) ? j.sugestoes : []).map((x) => limpar(x, 400)).filter((x) => x && !L.contemPreco(x)).slice(0, 2);
  if (!linhas.length) return { ok: false, status: 502, error: 'briefing vazio; tenta de novo' };
  const objecao = L.TIPOS_OBJECAO.includes(j.objecao) ? j.objecao : null;
  const conteudo = { linhas, sugestoes, objecao, lead_id: leadId, gerado_em: new Date().toISOString() };
  await dbq('INSERT INTO fch_briefings(lead_id, ultima_msg_id, conteudo) VALUES($1,$2,$3::jsonb) ON CONFLICT (lead_id) DO UPDATE SET ultima_msg_id=EXCLUDED.ultima_msg_id, conteudo=EXCLUDED.conteudo, criado_em=now()', [leadId, ultimoId, JSON.stringify(conteudo)]);
  return { ok: true, ...conteudo };
}

// ------------------------------------------------------------------ propostas
async function rascunharProposta(leadId, pedidos, c, actor) {
  if (!c.catalogo.length) return { ok: false, error: 'o catalogo esta vazio; o dono tem de o definir no Perfil antes de eu fazer propostas' };
  const lead = await leadPorId(leadId);
  if (!lead) return { ok: false, error: 'lead nao encontrado' };
  const { rows: pend } = await dbq("SELECT count(*)::int AS n FROM fch_propostas WHERE lead_id=$1 AND estado IN ('pendente','aprovada')", [leadId]);
  if (pend[0].n >= 5) return { ok: false, error: 'ja ha 5 propostas pendentes para este lead; rejeita alguma primeiro' };
  const m = L.montarItensProposta(pedidos, c.catalogo);
  if (!m.ok) return { ok: false, error: m.erro };
  const fallback = `Proposta preparada para ${lead.business || lead.name || 'o seu negócio'}, com base na nossa conversa.`;
  let contexto = fallback;
  if (lead.memory && String(lead.memory).trim()) {
    try {
      const r = await deps.groq([
        { role: 'system', content: 'Escreve, em português de Angola, 2 a 3 frases que resumem a necessidade do cliente, a partir do dossier. Regras: só o que o dossier diz; sem números, sem preços, sem percentagens, sem prometer resultados, sem emojis, sem markdown. Devolve só o texto.' },
        { role: 'user', content: `Negócio: ${lead.business || 'não indicado'}\nDossier: ${lead.memory}` }], { temperature: 0.3 });
      const t = L.limparTexto(r.content, 600);
      if (t && !L.contemPreco(t)) contexto = t; // texto da IA com preco ou numeros e descartado
    } catch (e) { console.error('fch contexto proposta', e.message); }
  }
  const agora = new Date();
  const ate = new Date(agora.getTime() + c.validade * 86400000);
  const nomeF = `proposta-kwanzatech-${lead.id}-${L.formatarData(agora).replace(/\//g, '')}.pdf`;
  const pdf = gerarPdf({
    titulo: 'KwanzaTECH', subtitulo: 'Proposta comercial',
    linhasTopo: [`Para: ${lead.name || lead.phone}${lead.business ? ' (' + lead.business + ')' : ''}`, `Data: ${L.formatarData(agora)}`, `Válida até: ${L.formatarData(ate)}`],
    contexto,
    itens: m.itens.map((i) => ({ nome: i.nome, descricao: i.descricao, qtd: i.qtd, preco: i.preco_aoa, subtotal: i.subtotal_aoa })),
    total: m.total_aoa,
    notas: ['Valores em kwanzas angolanos (AOA), conforme o catálogo da KwanzaTECH.'],
    formatar: L.formatarAOA,
  });
  const ins = await dbq(
    `INSERT INTO fch_propostas(lead_id, itens, total_aoa, contexto, validade_ate, nome_ficheiro, pdf)
     VALUES($1,$2::jsonb,$3,$4,$5,$6,$7) RETURNING id`,
    [leadId, JSON.stringify(m.itens), m.total_aoa, contexto, ate.toISOString().slice(0, 10), nomeF, pdf]);
  await deps.raiseAlert(lead, 'proposta', `Proposta à espera de aprovação (${L.formatarAOA(m.total_aoa)})`);
  await deps.audit(actor || 'app', 'fch_rascunhar_proposta', { lead_id: leadId, itens: m.itens.map((i) => ({ id: i.id, qtd: i.qtd })) }, { proposta_id: ins.rows[0].id, total_aoa: m.total_aoa });
  return { ok: true, proposta_id: ins.rows[0].id, total_aoa: m.total_aoa, total: L.formatarAOA(m.total_aoa), nome_ficheiro: nomeF, validade_ate: ate.toISOString().slice(0, 10) };
}

async function aprovarProposta(id, actor) {
  const up = await dbq("UPDATE fch_propostas SET estado='aprovada', decidido_em=now() WHERE id=$1 AND estado='pendente' RETURNING lead_id, validade_ate", [id]);
  if (!up.rows.length) return { ok: false, status: 409, error: 'proposta nao encontrada ou ja decidida' };
  const lead = await leadPorId(up.rows[0].lead_id);
  const ate = new Date(up.rows[0].validade_ate);
  const legenda = `Segue a nossa proposta, conforme conversámos. É válida até ${L.formatarData(ate)}. Qualquer dúvida, diga-me por aqui.`;
  await enfileirar(lead, 'proposta', `proposta:${id}`, id, legenda, new Date(), null);
  await deps.audit(actor || 'app', 'fch_aprovar_proposta', { proposta_id: id, lead_id: lead.id }, { ok: true });
  await drenar(); // tenta ja; se a janela ou o limite impedirem, o cron envia assim que as guardas deixarem
  const { rows } = await dbq('SELECT estado, erro FROM fch_propostas WHERE id=$1', [id]);
  return { ok: true, estado: rows[0].estado, erro: rows[0].erro, enviada: rows[0].estado === 'enviada', aviso: rows[0].estado === 'enviada' ? null : 'Aprovada. O envio aguarda as guardas (janela, pausa ou limite diario) e sai sozinho assim que o sistema o permitir.' };
}
async function rejeitarProposta(id, actor) {
  const up = await dbq("UPDATE fch_propostas SET estado='rejeitada', decidido_em=now() WHERE id=$1 AND estado='pendente' RETURNING id", [id]);
  if (!up.rows.length) return { ok: false, status: 409, error: 'proposta nao encontrada ou ja decidida' };
  await deps.audit(actor || 'app', 'fch_rejeitar_proposta', { proposta_id: id }, { ok: true });
  return { ok: true };
}

// ------------------------------------------------------------------ cron (cada minuto)
async function tick() {
  try {
    const c = await cfg();
    if (!c.ativo) return;
    await drenar();
    await dbq("UPDATE fch_consultas SET estado='realizada', atualizado_em=now() WHERE estado='confirmada' AND fim < now() - interval '2 hours'");
    await dbq("UPDATE fch_consultas SET estado='expirada', atualizado_em=now() WHERE estado='proposta' AND criado_em < now() - interval '3 days'");
    await dbq("UPDATE fch_consultas SET estado='expirada', atualizado_em=now() WHERE estado='aguarda_dono' AND inicio < now()");
  } catch (e) { console.error('fch tick', e.message); }
}

// ------------------------------------------------------------------ ferramentas do agente
const f = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, ...(required ? { required } : {}) } } });
const TOOLS = [
  f('fch_listar_pendentes', 'Lista o que espera decisao do dono: respostas retidas (rascunhos), consultas por confirmar, propostas por aprovar e objecoes sugeridas.', {}),
  f('fch_briefing_lead', 'Resumo em 3 linhas do lead (quem e, o que quer, objecoes, proximo passo) e 2 sugestoes de resposta, para o dono assumir a conversa.', { lead_id: { type: 'integer' } }, ['lead_id']),
  f('fch_aprovar_rascunho', 'Aprova e envia ao lead uma resposta retida (opcionalmente com texto editado). Pede confirmacao ao dono.', { rascunho_id: { type: 'integer' }, texto: { type: 'string' }, confirm: { type: 'boolean' } }, ['rascunho_id']),
  f('fch_rejeitar_rascunho', 'Rejeita uma resposta retida (nada e enviado).', { rascunho_id: { type: 'integer' } }, ['rascunho_id']),
  f('fch_propor_horarios', 'Calcula 2 horarios livres para a consulta (agenda real, hora de Luanda) e devolve uma mensagem sugerida. Nao envia nada ao lead.', { lead_id: { type: 'integer' } }, ['lead_id']),
  f('fch_confirmar_consulta', 'Confirma uma consulta: consulta_id de uma que aguarda o dono, ou lead_id + inicio (ISO, um dos horarios propostos). Cria o evento, agenda lembrete e confirmacao. Pede confirmacao ao dono.', { consulta_id: { type: 'integer' }, lead_id: { type: 'integer' }, inicio: { type: 'string' }, confirm: { type: 'boolean' } }),
  f('fch_remarcar_consulta', 'Remarca uma consulta. Sem novo_inicio devolve dois horarios livres; com novo_inicio (ISO) remarca, depois de confirmacao do dono.', { consulta_id: { type: 'integer' }, novo_inicio: { type: 'string' }, confirm: { type: 'boolean' } }, ['consulta_id']),
  f('fch_cancelar_consulta', 'Cancela uma consulta (liberta o calendario e cancela o lembrete). Pede confirmacao ao dono. Nao envia nada ao lead.', { consulta_id: { type: 'integer' }, confirm: { type: 'boolean' } }, ['consulta_id']),
  f('fch_ver_catalogo', 'Mostra o catalogo de servicos e precos (AOA) definido pelo dono. E a unica fonte de precos.', {}),
  f('fch_rascunhar_proposta', 'Gera o PDF de proposta para um lead com itens do catalogo (id e qtd). Os precos vem sempre do catalogo. Fica pendente ate o dono aprovar.', { lead_id: { type: 'integer' }, itens: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, qtd: { type: 'integer' } }, required: ['id'] } } }, ['lead_id', 'itens']),
  f('fch_aprovar_proposta', 'Aprova e envia ao lead o PDF de uma proposta pendente. Pede confirmacao ao dono.', { proposta_id: { type: 'integer' }, confirm: { type: 'boolean' } }, ['proposta_id']),
];
const MUTA = new Set(['fch_aprovar_rascunho', 'fch_rejeitar_rascunho', 'fch_propor_horarios', 'fch_confirmar_consulta', 'fch_remarcar_consulta', 'fch_cancelar_consulta', 'fch_rascunhar_proposta', 'fch_aprovar_proposta']);

async function pendentes() {
  const [r, k, p, o] = await Promise.all([
    dbq("SELECT r.id, r.lead_id, l.name, l.phone, r.texto, r.motivo, r.interesse, r.criado_em, r.acao FROM fch_rascunhos r JOIN leads l ON l.id=r.lead_id WHERE r.estado='pendente' ORDER BY r.id DESC LIMIT 30"),
    dbq("SELECT k.id, k.lead_id, l.name, l.phone, k.estado, k.inicio, k.fim, k.modo FROM fch_consultas k JOIN leads l ON l.id=k.lead_id WHERE k.estado IN ('aguarda_dono','confirmada') AND k.fim > now() ORDER BY k.inicio LIMIT 30"),
    dbq("SELECT p.id, p.lead_id, l.name, l.phone, p.estado, p.total_aoa, p.nome_ficheiro, p.criado_em, p.erro FROM fch_propostas p JOIN leads l ON l.id=p.lead_id WHERE p.estado IN ('pendente','aprovada','falhou') ORDER BY p.id DESC LIMIT 30"),
    dbq("SELECT count(*)::int AS n FROM fch_objecoes WHERE origem='sugerida' AND ativo=FALSE"),
  ]);
  return { rascunhos: r.rows, consultas: k.rows, propostas: p.rows, objecoes_sugeridas: o.rows[0].n };
}

async function toolImpl(name, a, ctx) {
  const c = await cfg();
  if (!c.ativo) return { error: 'a etapa Fechar esta desligada (fch_ativo); o dono liga-a no Perfil' };
  const res = await toolSwitch(name, a || {}, ctx || { turn: 0, userMessage: '' }, c);
  if (MUTA.has(name) && !(res && res.needs_confirmation)) await deps.audit('agent', name, a, res);
  return res;
}
const pedir = (name, a, ctx, resumo) => deps.confirmGate(name, a, ctx, resumo);
const inteiro = (x) => (Number.isInteger(x) && x > 0 ? x : null);

async function toolSwitch(name, a, ctx, c) {
  switch (name) {
    case 'fch_listar_pendentes': return pendentes();
    case 'fch_ver_catalogo': return { catalogo: c.catalogo.map((i) => ({ id: i.id, nome: i.nome, descricao: i.descricao, preco: L.formatarAOA(i.preco_aoa) })) };
    case 'fch_briefing_lead': {
      if (!inteiro(a.lead_id)) return { error: 'lead_id invalido' };
      const b = await briefing(a.lead_id, {});
      return b.ok ? { linhas: b.linhas, sugestoes: b.sugestoes, objecao: b.objecao } : { error: b.error };
    }
    case 'fch_rejeitar_rascunho': {
      if (!inteiro(a.rascunho_id)) return { error: 'rascunho_id invalido' };
      const r = await rejeitarRascunho(a.rascunho_id, 'agent');
      return r.ok ? { ok: true } : { error: r.error };
    }
    case 'fch_aprovar_rascunho': {
      if (!inteiro(a.rascunho_id)) return { error: 'rascunho_id invalido' };
      const { rows } = await dbq("SELECT r.*, l.name FROM fch_rascunhos r JOIN leads l ON l.id=r.lead_id WHERE r.id=$1", [a.rascunho_id]);
      if (!rows[0] || rows[0].estado !== 'pendente') return { error: 'rascunho nao encontrado ou ja decidido' };
      const txt = typeof a.texto === 'string' && a.texto.trim() ? a.texto.trim() : rows[0].texto;
      const g = pedir(name, a, ctx, `Enviar a ${rows[0].name || 'o lead'}: "${txt}"`);
      if (g.stop) return g.stop;
      const r = await aprovarRascunho(a.rascunho_id, { texto: a.texto, actor: 'agent' });
      return r.ok ? { ok: true, estado: r.estado } : { error: r.error };
    }
    case 'fch_propor_horarios': {
      if (!inteiro(a.lead_id)) return { error: 'lead_id invalido' };
      const lead = await leadPorId(a.lead_id);
      if (!lead) return { error: 'lead nao encontrado' };
      try { return await proporHorarios(lead, c); } catch (e) { return { error: 'nao consegui ler a agenda: ' + String(e.message).slice(0, 150) }; }
    }
    case 'fch_confirmar_consulta': {
      try {
        if (inteiro(a.consulta_id)) {
          const g = pedir(name, a, ctx, `Confirmar a consulta ${a.consulta_id} e avisar o lead`);
          if (g.stop) return g.stop;
          const r = await confirmarPendente(a.consulta_id, c);
          return r.ok ? { ok: true, inicio: r.consulta.inicio } : { error: r.error };
        }
        if (inteiro(a.lead_id) && typeof a.inicio === 'string') {
          const lead = await leadPorId(a.lead_id);
          if (!lead) return { error: 'lead nao encontrado' };
          const g = pedir(name, a, ctx, `Marcar consulta de ${lead.name || lead.phone} para ${L.formatarSlot(new Date(a.inicio))} e avisar o lead`);
          if (g.stop) return g.stop;
          const r = await reservar(lead, new Date(a.inicio), c, { direto: true, confirmacao: true });
          if (r.ok) await drenar();
          return r.ok ? { ok: true, inicio: r.consulta.inicio } : { error: r.error };
        }
        return { error: 'indica consulta_id, ou lead_id e inicio' };
      } catch (e) { return { error: String(e.message).slice(0, 200) }; }
    }
    case 'fch_remarcar_consulta': {
      if (!inteiro(a.consulta_id)) return { error: 'consulta_id invalido' };
      try {
        if (typeof a.novo_inicio !== 'string') {
          const { rows } = await dbq('SELECT lead_id FROM fch_consultas WHERE id=$1', [a.consulta_id]);
          if (!rows[0]) return { error: 'consulta nao encontrada' };
          const lead = await leadPorId(rows[0].lead_id);
          return await proporHorarios(lead, c);
        }
        const g = pedir(name, a, ctx, `Remarcar a consulta ${a.consulta_id} para ${L.formatarSlot(new Date(a.novo_inicio))} e avisar o lead`);
        if (g.stop) return g.stop;
        const r = await remarcar(a.consulta_id, new Date(a.novo_inicio), c);
        return r.ok ? { ok: true, inicio: r.consulta.inicio } : { error: r.error };
      } catch (e) { return { error: String(e.message).slice(0, 200) }; }
    }
    case 'fch_cancelar_consulta': {
      if (!inteiro(a.consulta_id)) return { error: 'consulta_id invalido' };
      const g = pedir(name, a, ctx, `Cancelar a consulta ${a.consulta_id} (liberta a agenda; nada e enviado ao lead)`);
      if (g.stop) return g.stop;
      const r = await cancelar(a.consulta_id);
      return r.ok ? { ok: true } : { error: r.error };
    }
    case 'fch_rascunhar_proposta': {
      if (!inteiro(a.lead_id)) return { error: 'lead_id invalido' };
      return rascunharProposta(a.lead_id, a.itens, c, 'agent').then((r) => (r.ok ? r : { error: r.error }));
    }
    case 'fch_aprovar_proposta': {
      if (!inteiro(a.proposta_id)) return { error: 'proposta_id invalido' };
      const { rows } = await dbq('SELECT p.estado, p.total_aoa, l.name FROM fch_propostas p JOIN leads l ON l.id=p.lead_id WHERE p.id=$1', [a.proposta_id]);
      if (!rows[0] || rows[0].estado !== 'pendente') return { error: 'proposta nao encontrada ou ja decidida' };
      const g = pedir(name, a, ctx, `Enviar a proposta de ${L.formatarAOA(rows[0].total_aoa)} em PDF a ${rows[0].name || 'o lead'}`);
      if (g.stop) return g.stop;
      const r = await aprovarProposta(a.proposta_id, 'agent');
      return r.ok ? { ok: true, estado: r.estado, aviso: r.aviso } : { error: r.error };
    }
    default: return { error: 'ferramenta desconhecida: ' + name };
  }
}

// ------------------------------------------------------------------ rotas (/api/fch/*), montadas depois do x-app-token
function router() {
  const r = express.Router();
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error('fch', req.method, req.path, e.message); res.status(500).json({ error: String(e.message).slice(0, 300) }); });
  const idp = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  const resp = (res, x) => (x.ok === false ? res.status(x.status || 400).json({ error: x.error, obsoleto: x.obsoleto === true }) : res.json(x));
  const exigir = async (req, res, next) => {
    try { if (!(await cfg()).ativo) return res.status(409).json({ error: 'A etapa Fechar esta desligada. Liga-a no Perfil.' }); next(); }
    catch (e) { res.status(500).json({ error: e.message }); }
  };

  // ---- configuracao (sempre disponivel, para o dono poder ligar)
  const CHAVES = ['fch_ativo', 'fch_agenda_ativo', 'fch_objecoes_ativo', 'fch_supervisionado', 'fch_horario', 'fch_duracao_min', 'fch_margem_min', 'fch_antecedencia_min', 'fch_dias_a_frente', 'fch_lembrete_min', 'fch_proposta_validade_dias', 'fch_catalogo'];
  r.get('/config', wrap(async (_req, res) => {
    const c = await cfg();
    res.json({
      fch_ativo: c.ativo, fch_agenda_ativo: c.agenda, fch_objecoes_ativo: c.objecoes, fch_supervisionado: c.modo,
      fch_horario: c.horario, fch_duracao_min: c.duracao, fch_margem_min: c.margem, fch_antecedencia_min: c.antecedencia,
      fch_dias_a_frente: c.dias, fch_lembrete_min: c.lembrete, fch_proposta_validade_dias: c.validade, fch_catalogo: c.catalogo,
      google_configurado: G.configurado(), modo_agenda: G.configurado() ? 'google' : 'manual',
    });
  }));
  r.put('/config', wrap(async (req, res) => {
    const b = req.body || {};
    const erros = [];
    const novos = {};
    for (const k of CHAVES) {
      if (!(k in b)) continue;
      const v = b[k];
      if (['fch_ativo', 'fch_agenda_ativo', 'fch_objecoes_ativo'].includes(k)) { if (typeof v !== 'boolean') erros.push(`${k} tem de ser verdadeiro ou falso`); else novos[k] = v; }
      else if (k === 'fch_supervisionado') { if (!['off', 'quentes', 'todos'].includes(v)) erros.push('fch_supervisionado: off, quentes ou todos'); else novos[k] = v; }
      else if (k === 'fch_horario') { const h = L.normalizarHorario(v); if (!h.ok) erros.push(...h.erros); else novos[k] = h.horario; }
      else if (k === 'fch_catalogo') { const cat = L.normalizarCatalogo(v); if (!cat.ok) erros.push(...cat.erros); else novos[k] = cat.itens; }
      else {
        const lim = { fch_duracao_min: [10, 240], fch_margem_min: [0, 120], fch_antecedencia_min: [0, 2880], fch_dias_a_frente: [1, 30], fch_lembrete_min: [15, 240], fch_proposta_validade_dias: [1, 90] }[k];
        const n = L.inteiroEntre(v, lim[0], lim[1], k);
        if (n.erro) erros.push(n.erro); else novos[k] = n.valor;
      }
    }
    if (erros.length) return res.status(400).json({ error: erros.join('; ') });
    for (const [k, v] of Object.entries(novos)) await deps.setSetting(k, v);
    await deps.audit('app', 'fch_config', { chaves: Object.keys(novos) }, { ok: true });
    res.json({ ok: true });
  }));

  // ---- objecoes (sempre disponiveis: o dono prepara a biblioteca antes de ligar)
  r.get('/objecoes', wrap(async (_req, res) => res.json(await listarObjecoes(false))));
  const lerObj = (b) => {
    const tipo = L.TIPOS_OBJECAO.includes(b.tipo) ? b.tipo : null;
    const resposta = typeof b.resposta_aprovada === 'string' ? b.resposta_aprovada.trim() : '';
    if (!tipo) return { erro: 'tipo invalido (preco, ja_tenho, prioridade, decisor, tempo ou confianca)' };
    if (!resposta || resposta.length > 1000) return { erro: 'a resposta aprovada tem de ter entre 1 e 1000 caracteres' };
    return { tipo, resposta, gatilhos: L.normalizarGatilhos(b.gatilhos), ativo: b.ativo !== false };
  };
  r.post('/objecoes', wrap(async (req, res) => {
    const o = lerObj(req.body || {});
    if (o.erro) return res.status(400).json({ error: o.erro });
    const x = await dbq("INSERT INTO fch_objecoes(tipo, gatilhos, resposta_aprovada, ativo, origem) VALUES($1,$2,$3,$4,'dono') RETURNING id", [o.tipo, o.gatilhos, o.resposta, o.ativo]);
    await deps.audit('app', 'fch_objecao_criar', { tipo: o.tipo }, { id: x.rows[0].id });
    res.json({ ok: true, id: x.rows[0].id });
  }));
  r.put('/objecoes/:id', wrap(async (req, res) => {
    const id = idp(req.params.id);
    const o = lerObj(req.body || {});
    if (!id) return res.status(400).json({ error: 'id invalido' });
    if (o.erro) return res.status(400).json({ error: o.erro });
    // aprovar ou editar uma sugerida torna-a do dono
    const x = await dbq("UPDATE fch_objecoes SET tipo=$2, gatilhos=$3, resposta_aprovada=$4, ativo=$5, origem='dono', atualizado_em=now() WHERE id=$1 RETURNING id", [id, o.tipo, o.gatilhos, o.resposta, o.ativo]);
    if (!x.rows.length) return res.status(404).json({ error: 'objecao nao encontrada' });
    await deps.audit('app', 'fch_objecao_editar', { id, ativo: o.ativo }, { ok: true });
    res.json({ ok: true });
  }));
  const apagarObjecao = wrap(async (req, res) => {
    const id = idp(req.params.id);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    await dbq('DELETE FROM fch_objecoes WHERE id=$1', [id]);
    await deps.audit('app', 'fch_objecao_apagar', { id }, { ok: true });
    res.json({ ok: true });
  });
  r.delete('/objecoes/:id', apagarObjecao);
  r.post('/objecoes/:id/apagar', apagarObjecao); // a app so usa GET, POST, PUT e PATCH

  // ---- daqui para baixo so com a etapa ligada
  r.use(exigir);
  r.get('/pendentes', wrap(async (_req, res) => res.json(await pendentes())));
  r.get('/rascunhos', wrap(async (req, res) => {
    const lid = idp(req.query.lead_id);
    if (!lid) return res.status(400).json({ error: 'lead_id invalido' });
    const x = await dbq('SELECT id, lead_id, texto, texto_final, motivo, estado, nota, interesse, acao, erro, criado_em, decidido_em, enviado_em FROM fch_rascunhos WHERE lead_id=$1 ORDER BY id DESC LIMIT 20', [lid]);
    res.json(x.rows);
  }));
  r.post('/rascunhos/:id/aprovar', wrap(async (req, res) => {
    const id = idp(req.params.id);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    resp(res, await aprovarRascunho(id, { texto: (req.body || {}).texto, actor: 'app' }));
  }));
  r.post('/rascunhos/:id/rejeitar', wrap(async (req, res) => {
    const id = idp(req.params.id);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    resp(res, await rejeitarRascunho(id, 'app'));
  }));
  r.post('/rascunhos/:id/nova-versao', wrap(async (req, res) => {
    const id = idp(req.params.id);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    resp(res, await novaVersao(id, (req.body || {}).instrucao, 'app'));
  }));

  r.get('/briefing/:leadId', wrap(async (req, res) => {
    const id = idp(req.params.leadId);
    if (!id) return res.status(400).json({ error: 'lead invalido' });
    resp(res, await briefing(id, { refresh: req.query.refresh === '1' }));
  }));

  r.get('/agenda', wrap(async (req, res) => {
    const lid = idp(req.query.lead_id);
    const x = lid
      ? await dbq("SELECT id, lead_id, estado, opcoes, inicio, fim, modo, criado_em FROM fch_consultas WHERE lead_id=$1 AND estado IN ('proposta','aguarda_dono','confirmada') ORDER BY id DESC LIMIT 10", [lid])
      : await dbq("SELECT id, lead_id, estado, opcoes, inicio, fim, modo, criado_em FROM fch_consultas WHERE estado IN ('aguarda_dono','confirmada') AND fim > now() ORDER BY inicio LIMIT 50");
    res.json(x.rows);
  }));
  r.post('/agenda/propor', wrap(async (req, res) => {
    const lead = await leadPorId(idp((req.body || {}).lead_id));
    if (!lead) return res.status(404).json({ error: 'lead nao encontrado' });
    try { const p = await proporHorarios(lead, await cfg()); res.status(p.ok ? 200 : 409).json(p); }
    catch (e) { res.status(502).json({ error: 'nao consegui ler a agenda: ' + String(e.message).slice(0, 150) }); }
  }));
  r.post('/agenda/confirmar', wrap(async (req, res) => {
    const b = req.body || {};
    const c = await cfg();
    try {
      if (idp(b.consulta_id)) return resp(res, await confirmarPendente(idp(b.consulta_id), c));
      const lead = await leadPorId(idp(b.lead_id));
      if (!lead || typeof b.inicio !== 'string') return res.status(400).json({ error: 'indica consulta_id, ou lead_id e inicio' });
      const x = await reservar(lead, new Date(b.inicio), c, { direto: true, confirmacao: true });
      if (x.ok) await drenar();
      if (x.ok) await deps.audit('app', 'fch_confirmar_consulta', { lead_id: lead.id, inicio: b.inicio }, { ok: true });
      resp(res, x.ok ? x : { ...x, status: 409 });
    } catch (e) { res.status(502).json({ error: String(e.message).slice(0, 200) }); }
  }));
  r.post('/agenda/remarcar', wrap(async (req, res) => {
    const b = req.body || {};
    if (!idp(b.consulta_id) || typeof b.novo_inicio !== 'string') return res.status(400).json({ error: 'indica consulta_id e novo_inicio' });
    try {
      const x = await remarcar(idp(b.consulta_id), new Date(b.novo_inicio), await cfg());
      if (x.ok) await deps.audit('app', 'fch_remarcar_consulta', { consulta_id: b.consulta_id, novo_inicio: b.novo_inicio }, { ok: true });
      resp(res, x.ok ? x : { ...x, status: 409 });
    } catch (e) { res.status(502).json({ error: String(e.message).slice(0, 200) }); }
  }));
  r.post('/agenda/cancelar', wrap(async (req, res) => {
    const id = idp((req.body || {}).consulta_id);
    if (!id) return res.status(400).json({ error: 'consulta_id invalido' });
    const x = await cancelar(id);
    if (x.ok) await deps.audit('app', 'fch_cancelar_consulta', { consulta_id: id }, { ok: true });
    resp(res, x.ok ? x : { ...x, status: 409 });
  }));

  r.get('/propostas', wrap(async (req, res) => {
    const lid = idp(req.query.lead_id);
    const x = lid
      ? await dbq('SELECT id, lead_id, estado, total_aoa, nome_ficheiro, validade_ate, contexto, erro, criado_em, enviado_em FROM fch_propostas WHERE lead_id=$1 ORDER BY id DESC LIMIT 20', [lid])
      : await dbq('SELECT id, lead_id, estado, total_aoa, nome_ficheiro, validade_ate, erro, criado_em, enviado_em FROM fch_propostas ORDER BY id DESC LIMIT 30');
    res.json(x.rows);
  }));
  r.post('/propostas', wrap(async (req, res) => {
    const b = req.body || {};
    if (!idp(b.lead_id)) return res.status(400).json({ error: 'lead_id invalido' });
    const x = await rascunharProposta(idp(b.lead_id), b.itens, await cfg(), 'app');
    resp(res, x.ok ? x : { ...x, status: 400 });
  }));
  r.get('/propostas/:id/pdf', wrap(async (req, res) => {
    const id = idp(req.params.id);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    const x = await dbq('SELECT pdf, nome_ficheiro FROM fch_propostas WHERE id=$1', [id]);
    if (!x.rows[0]) return res.status(404).json({ error: 'proposta nao encontrada' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${x.rows[0].nome_ficheiro}"`);
    res.send(x.rows[0].pdf);
  }));
  r.post('/propostas/:id/aprovar', wrap(async (req, res) => {
    const id = idp(req.params.id);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    resp(res, await aprovarProposta(id, 'app'));
  }));
  r.post('/propostas/:id/rejeitar', wrap(async (req, res) => {
    const id = idp(req.params.id);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    resp(res, await rejeitarProposta(id, 'app'));
  }));
  return r;
}

// deps: { db, pool, getSettings, setSetting, audit, raiseAlert, groq, agentSystem, sendManual, waha,
//         blockedReason, scheduleFrom, inWindow, confirmGate, C }
function init(d) {
  deps = d;
  return { router: router(), TOOLS, toolImpl, contextoExtra, aoResponder, tick, isFchTool: (n) => typeof n === 'string' && n.startsWith('fch_') };
}

module.exports = { migrate, init };
