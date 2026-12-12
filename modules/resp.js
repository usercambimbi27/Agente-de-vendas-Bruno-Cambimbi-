'use strict';
/**
 * ETAPA A - MAIS RESPOSTAS (prefixo resp_)
 *
 *  1. Follow-up automatico (24h e 48h, maximo 2 por lead; lead quente calado gera alerta, nunca envio)
 *  2. Notas de voz recebidas (WAHA -> Groq Whisper -> "[áudio] texto")
 *  3. Biblioteca de materiais (pdf | imagem | link) com sugestao da IA
 *  4. Qualificacao automatica (decisor, urgencia, orcamento, dores) so com evidencia
 *
 * Tudo fica DESLIGADO por defeito (settings resp_*). Nao altera comportamentos existentes.
 * Este ficheiro nao importa nada do server.js: recebe as pecas por init(deps) (ver INTEGRACAO.md).
 * Todos os envios a leads passam pelas MESMAS guardas (guardasEnvio) e por sendManual.
 */

// ---------------------------------------------------------------- constantes
const MAX_AUDIO_SEG = 120;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_TENTATIVAS = 3;
const DOSSIER_MAX = 1500;
const LINHA_QUALIF = 'Qualificação (auto):';
const TEXTO_PEDIR_ESCRITA = 'Desculpe, não consegui ouvir o seu áudio. Pode escrever-me a sua mensagem, por favor?';
const ETIQUETAS = { resp_silencio: 'Lead quente parou de responder', resp_material: 'Material sugerido' };
const TIPOS_MATERIAL = ['pdf', 'imagem', 'link'];
const PROMPT_STT =
  'Conversa de vendas por WhatsApp, em português de Angola, entre um cliente e a KwanzaTECH, empresa de ' +
  'inteligência artificial e automação. Palavras comuns: kwanzas, proposta, orçamento, preço, reunião, ' +
  'WhatsApp, atendimento, vendas, Luanda, Huambo.';

const DEFAULTS = Object.freeze({
  resp_ativo: false,
  resp_followup_ativo: false,
  resp_followup_horas: [24, 48],
  resp_followup_max: 2,
  resp_followup_max_dia: 5,
  resp_audio_ativo: false,
  resp_materiais_ativo: false,
  resp_materiais_auto: false,
  resp_qualificacao_ativo: false,
});
const CONFIG_BOOL = [
  'resp_ativo', 'resp_followup_ativo', 'resp_audio_ativo',
  'resp_materiais_ativo', 'resp_materiais_auto', 'resp_qualificacao_ativo',
];

let D = null; // dependencias injetadas por init()
const emVoo = new Set(); // wids de audio a serem tratados
let aCorrer = false;

const log = (...a) => console.error('[resp]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pausaMs = () => {
  const v = Number(process.env.RESP_PAUSA_MS);
  return Number.isFinite(v) && v >= 0 ? v : 3000;
};
const clip = (s, n) => String(s ?? '').trim().slice(0, n);

// ---------------------------------------------------------------- logica pura (testada sem base de dados)
function normalizar(t) {
  return String(t ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function validarConfig(chave, valor) {
  if (CONFIG_BOOL.includes(chave)) {
    return typeof valor === 'boolean' ? { ok: true, valor } : { ok: false, erro: `${chave} tem de ser verdadeiro ou falso` };
  }
  if (chave === 'resp_followup_horas') {
    const bom = Array.isArray(valor) && valor.length >= 1 && valor.length <= 4 &&
      valor.every((h) => Number.isInteger(h) && h >= 6 && h <= 720);
    return bom ? { ok: true, valor } : { ok: false, erro: 'resp_followup_horas: lista de 1 a 4 numeros inteiros entre 6 e 720' };
  }
  if (chave === 'resp_followup_max') {
    return Number.isInteger(valor) && valor >= 1 && valor <= 4
      ? { ok: true, valor } : { ok: false, erro: 'resp_followup_max: inteiro entre 1 e 4' };
  }
  if (chave === 'resp_followup_max_dia') {
    return Number.isInteger(valor) && valor >= 1 && valor <= 30
      ? { ok: true, valor } : { ok: false, erro: 'resp_followup_max_dia: inteiro entre 1 e 30' };
  }
  return { ok: false, erro: `chave desconhecida: ${chave}` };
}

/** Junta os valores guardados (validados) com os defeitos. Valor invalido na base volta ao defeito. */
function cfg(s) {
  const c = { ...DEFAULTS, resp_followup_horas: [...DEFAULTS.resp_followup_horas] };
  for (const k of Object.keys(DEFAULTS)) {
    if (s && s[k] !== undefined && validarConfig(k, s[k]).ok) c[k] = s[k];
  }
  return c;
}
const ativo = (c, flag) => c.resp_ativo === true && c[flag] === true;

function ramoCompativel(ramos, business) {
  if (!Array.isArray(ramos) || ramos.length === 0) return true;
  const b = normalizar(business);
  if (!b) return false;
  return ramos.some((r) => {
    const n = normalizar(r);
    return n.length >= 3 && (b.includes(n) || (b.length >= 3 && n.includes(b)));
  });
}

/** So https, sem credenciais, sem nomes internos nem IPs privados (a WAHA vai buscar este URL). */
function urlPublicaSegura(url) {
  const raw = String(url ?? '').trim();
  if (!raw || raw.length > 2000) return { ok: false, erro: 'URL vazio ou demasiado longo' };
  let u;
  try { u = new URL(raw); } catch { return { ok: false, erro: 'URL invalido' }; }
  if (u.protocol !== 'https:') return { ok: false, erro: 'o URL tem de comecar por https://' };
  if (u.username || u.password) return { ok: false, erro: 'o URL nao pode ter utilizador nem senha' };
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const nao = (erro) => ({ ok: false, erro });
  if (!h.includes('.') && !h.includes(':')) return nao('o endereco tem de ser publico');
  if (/\.(local|internal|localhost|lan|home|intranet)$/.test(h)) return nao('o endereco tem de ser publico');
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return nao('endereco invalido');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
      return nao('o endereco tem de ser publico');
    }
  }
  if (h.includes(':') && (h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:'))) {
    return nao('o endereco tem de ser publico');
  }
  return { ok: true, url: u.toString() };
}

function validarMaterial(inp, parcial = false) {
  if (!inp || typeof inp !== 'object' || Array.isArray(inp)) return { ok: false, erros: ['corpo invalido'] };
  const erros = [];
  const v = {};
  if (!parcial || inp.nome !== undefined) {
    const nome = typeof inp.nome === 'string' ? inp.nome.trim() : '';
    if (!nome || nome.length > 120) erros.push('nome: 1 a 120 caracteres');
    else v.nome = nome;
  }
  if (!parcial || inp.tipo !== undefined) {
    if (!TIPOS_MATERIAL.includes(inp.tipo)) erros.push('tipo: pdf, imagem ou link');
    else v.tipo = inp.tipo;
  }
  if (!parcial || inp.url !== undefined) {
    const r = urlPublicaSegura(inp.url);
    if (!r.ok) erros.push('url: ' + r.erro);
    else v.url = r.url;
  }
  if (inp.ramos !== undefined) {
    if (!Array.isArray(inp.ramos) || inp.ramos.length > 20 || inp.ramos.some((x) => typeof x !== 'string')) {
      erros.push('ramos: lista de ate 20 textos');
    } else {
      const lim = inp.ramos.map((x) => x.trim()).filter(Boolean);
      if (lim.some((x) => x.length > 40)) erros.push('ramos: cada um com ate 40 caracteres');
      else v.ramos = [...new Set(lim)];
    }
  } else if (!parcial) v.ramos = [];
  if (inp.descricao !== undefined) {
    if (typeof inp.descricao !== 'string' || inp.descricao.length > 500) erros.push('descricao: ate 500 caracteres');
    else v.descricao = inp.descricao.trim();
  } else if (!parcial) v.descricao = '';
  for (const k of ['auto', 'ativo']) {
    if (inp[k] !== undefined) {
      if (typeof inp[k] !== 'boolean') erros.push(`${k}: verdadeiro ou falso`);
      else v[k] = inp[k];
    }
  }
  if (!parcial) { if (v.auto === undefined) v.auto = false; if (v.ativo === undefined) v.ativo = true; }
  if (erros.length) return { ok: false, erros };
  if (parcial && Object.keys(v).length === 0) return { ok: false, erros: ['nada para alterar'] };
  return { ok: true, valor: v };
}

/**
 * Decide o que fazer com um lead. row: { status, interest, stage, agent_paused, last_out, last_in, enviados, ja_alertou }
 * Devolve null | { tipo:'agendar', n, quando } | { tipo:'alerta', horas }
 */
function decidirFollowup(row, c, agora) {
  if (!row || !['sent', 'replied'].includes(row.status)) return null;
  if (!row.last_out) return null;
  const out = new Date(row.last_out).getTime();
  // o lead falou depois da nossa ultima mensagem: nada a fazer (e os follow-ups pendentes caem)
  if (row.last_in && new Date(row.last_in).getTime() >= out) return null;
  const horas = c.resp_followup_horas;
  const t = agora.getTime();
  if (row.interest === 'quente') {
    const limite = out + horas[0] * 3600e3;
    if (t >= limite && !row.ja_alertou) return { tipo: 'alerta', horas: Math.floor((t - out) / 3600e3) };
    return null;
  }
  if (row.agent_paused) return null;
  if (row.stage === 'encerrada') return null;
  if (row.interest && !['frio', 'morno'].includes(row.interest)) return null;
  const n = (row.enviados || 0) + 1;
  if (n > c.resp_followup_max) return null;
  const h = horas[Math.min(n - 1, horas.length - 1)];
  return { tipo: 'agendar', n, quando: new Date(out + h * 3600e3) };
}

const SIM_NAO = ['sim', 'nao', 'desconhecido'];
const URGENCIA = ['alta', 'media', 'baixa', 'desconhecida'];
const qualifVazia = () => ({ decisor: 'desconhecido', urgencia: 'desconhecida', orcamento: 'desconhecido', dores: [], evidencias: {} });

function normEnum(v, permitidos, padrao) {
  const n = normalizar(v).replace(/\s/g, '');
  return permitidos.includes(n) ? n : padrao;
}
function temEvidencia(ev, textoNorm) {
  if (typeof ev !== 'string') return false;
  const e = normalizar(ev);
  return e.length >= 4 && textoNorm.includes(e);
}
function qualifAnterior(a) {
  const b = qualifVazia();
  if (!a || typeof a !== 'object') return b;
  b.decisor = normEnum(a.decisor, SIM_NAO, 'desconhecido');
  b.urgencia = normEnum(a.urgencia, URGENCIA, 'desconhecida');
  b.orcamento = normEnum(a.orcamento, SIM_NAO, 'desconhecido');
  b.dores = Array.isArray(a.dores) ? a.dores.filter((d) => typeof d === 'string').slice(0, 8) : [];
  b.evidencias = a.evidencias && typeof a.evidencias === 'object' ? { ...a.evidencias } : {};
  return b;
}

/**
 * Valida a qualificacao devolvida pela IA. Um campo so muda se a IA citar uma frase (evidencia) que
 * existe mesmo nas mensagens do lead. "desconhecido" nunca apaga o que ja se sabe.
 * Devolve o novo objeto, ou null se nada mudou.
 */
function validarQualificacao(raw, textoLead, anterior) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ant = qualifAnterior(anterior);
  const res = { ...ant, dores: [...ant.dores], evidencias: { ...ant.evidencias } };
  const textoNorm = normalizar(textoLead);
  const evid = raw.evidencia && typeof raw.evidencia === 'object' ? raw.evidencia : {};
  for (const [k, perm, padrao] of [['decisor', SIM_NAO, 'desconhecido'], ['urgencia', URGENCIA, 'desconhecida'], ['orcamento', SIM_NAO, 'desconhecido']]) {
    const v = normEnum(raw[k], perm, padrao);
    if (v === padrao) continue;
    if (!temEvidencia(evid[k], textoNorm)) continue;
    res[k] = v;
    res.evidencias[k] = clip(evid[k], 160);
  }
  if (Array.isArray(raw.dores)) {
    for (const it of raw.dores.slice(0, 6)) {
      if (!it || typeof it !== 'object') continue;
      const dor = clip(it.dor, 120).replace(/[.\n\r]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!dor || !temEvidencia(it.evidencia, textoNorm)) continue;
      if (res.dores.some((d) => normalizar(d) === normalizar(dor))) continue;
      res.dores.push(dor);
    }
    res.dores = res.dores.slice(0, 8);
  }
  const mudou = ['decisor', 'urgencia', 'orcamento'].some((k) => res[k] !== ant[k]) ||
    res.dores.length !== ant.dores.length;
  if (!mudou) return null;
  res.atualizado_em = new Date().toISOString();
  return res;
}

function linhaQualificacao(qf) {
  const dores = qf.dores && qf.dores.length ? qf.dores.join('; ') : 'desconhecidas';
  return `${LINHA_QUALIF} decisor: ${qf.decisor}; urgência: ${qf.urgencia}; orçamento: ${qf.orcamento}; dores: ${dores}.`;
}
function mesclarDossier(memory, qf) {
  const sem = String(memory ?? '').replace(/\n?Qualificação \(auto\):[^.\n]*\./g, '').trim();
  const linha = linhaQualificacao(qf);
  const sobra = DOSSIER_MAX - linha.length - 1;
  const base = sem.length > sobra ? sem.slice(0, Math.max(0, sobra)).trim() : sem;
  return (base ? base + '\n' : '') + linha;
}

function limparTexto(t) {
  return String(t ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\*\*|__/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .trim()
    .replace(/^["“'`]+|["”'`]+$/g, '')
    .trim()
    .slice(0, 700);
}

function extrairAudio(p) {
  if (!p || typeof p !== 'object') return null;
  const m = p.media && typeof p.media === 'object' ? p.media : null;
  const d = p._data && typeof p._data === 'object' ? p._data : {};
  const mime = String((m && m.mimetype) || d.mimetype || '').toLowerCase();
  const tipo = String(p.type || d.type || '').toLowerCase();
  if (!p.hasMedia) return null;
  if (!(mime.startsWith('audio/') || tipo === 'ptt' || tipo === 'audio')) return null;
  const am = d.message && d.message.audioMessage ? d.message.audioMessage : {};
  const num = (...vs) => { for (const v of vs) { const n = Number(v); if (v !== undefined && v !== null && Number.isFinite(n)) return n; } return null; };
  return {
    url: m && typeof m.url === 'string' && m.url ? m.url : null,
    mimetype: mime || 'audio/ogg',
    segundos: num(d.seconds, d.duration, am.seconds, m && m.duration),
    tamanho: num(d.size, am.fileLength),
    erro: m && m.error ? String(m.error) : null,
  };
}
function extensaoAudio(mime) {
  const m = String(mime).toLowerCase();
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('wav')) return 'wav';
  if (m.includes('webm')) return 'webm';
  return 'ogg';
}
const etiquetaAlerta = (kind) => ETIQUETAS[kind] || null;

// ---------------------------------------------------------------- arranque
function init(deps) {
  const falta = ['db', 'getSettings', 'setSetting', 'audit', 'raiseAlert', 'sendWhatsApp', 'waha', 'groq',
    'agentSystem', 'blockedReason', 'inWindow', 'scheduleFrom', 'sendManual', 'confirmGate', 'C']
    .filter((k) => !deps || deps[k] === undefined);
  if (falta.length) throw new Error('resp.init: faltam ' + falta.join(', '));
  D = deps;
}
const q = (text, params) => D.db(text, params);

async function migrate(db) {
  await db(`
    CREATE TABLE IF NOT EXISTS resp_followups (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      n INT NOT NULL,
      agendado_para TIMESTAMPTZ NOT NULL,
      enviado_em TIMESTAMPTZ,
      estado TEXT NOT NULL DEFAULT 'agendado',
      texto TEXT,
      erro TEXT,
      tentativas INT NOT NULL DEFAULT 0,
      reclamado_em TIMESTAMPTZ,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS resp_followups_lead_idx ON resp_followups(lead_id, estado);
    CREATE UNIQUE INDEX IF NOT EXISTS resp_followups_unico ON resp_followups(lead_id, n)
      WHERE n > 0 AND estado IN ('agendado','enviando','enviado');
    CREATE TABLE IF NOT EXISTS resp_materiais (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      tipo TEXT NOT NULL,
      url TEXT NOT NULL,
      ramos TEXT[] NOT NULL DEFAULT '{}',
      descricao TEXT NOT NULL DEFAULT '',
      auto BOOLEAN NOT NULL DEFAULT FALSE,
      ativo BOOLEAN NOT NULL DEFAULT TRUE,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS resp_materiais_log (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      material_id INT NOT NULL REFERENCES resp_materiais(id) ON DELETE CASCADE,
      estado TEXT NOT NULL,
      origem TEXT,
      motivo TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS resp_materiais_log_idx ON resp_materiais_log(lead_id, material_id);
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS qualificacao JSONB;
  `);
}

// ---------------------------------------------------------------- guardas de envio (UMA so, usada por follow-up e materiais)
const nao = (motivo, temporario) => ({ ok: false, motivo, temporario });

async function enviadosHoje() {
  const { rows } = await q(
    `SELECT count(*)::int AS n FROM messages WHERE direction='out' AND (source='campaign' OR counts_in_limit)
     AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`, [D.C.tz]);
  return rows[0].n;
}

/**
 * tipo: 'followup' | 'material'. donoPediu: o dono pediu este envio (ignora agent_paused e auto_reply).
 * Verifica: lead existe e nao bloqueado (blockedReason: opted_out, cancelled...), em conversa, agente nao em pausa,
 * queue_paused, janela, limite diario e, nos follow-ups, teto diario proprio e intervalo entre envios proativos.
 */
async function guardasEnvio(leadId, { tipo, donoPediu = false } = {}) {
  const { rows } = await q('SELECT * FROM leads WHERE id=$1', [leadId]);
  const lead = rows[0];
  if (!lead) return nao('lead nao encontrado', false);
  const br = D.blockedReason(lead);
  if (br) return nao(br, false);
  if (!['sent', 'replied'].includes(lead.status)) return nao('o lead ainda nao foi contactado', false);
  if (lead.agent_paused && !donoPediu) return nao('a conversa foi assumida pelo dono (agente em pausa)', false);
  const s = await D.getSettings();
  if (s.queue_paused) return nao('a fila esta em pausa', true);
  if (s.auto_reply === false && !donoPediu) return nao('as respostas automaticas estao desligadas', true);
  const sch = D.scheduleFrom(s);
  if (!D.inWindow(sch)) return nao('fora da janela de envio', true);
  if ((await enviadosHoje()) >= sch.dailyLimit) return nao('limite diario atingido', true);
  if (tipo === 'followup') {
    const c = cfg(s);
    const { rows: [fu] } = await q(
      `SELECT count(*)::int AS n FROM resp_followups WHERE estado='enviado'
       AND enviado_em >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`, [D.C.tz]);
    if (fu.n >= c.resp_followup_max_dia) return nao('teto diario de follow-ups atingido', true);
    const { rows: [ult] } = await q(
      `SELECT GREATEST(
         (SELECT max(enviado_em) FROM resp_followups),
         (SELECT max(created_at) FROM messages WHERE source='campaign' AND direction='out'
            AND created_at > now() - interval '1 day')) AS t`);
    if (ult.t && Date.now() - new Date(ult.t).getTime() < Math.max(1, sch.intervalMin) * 60000 - 5000) {
      return nao('intervalo minimo entre envios ainda nao passou', true);
    }
  }
  if (typeof D.guardaExtra === 'function') {
    const m = await D.guardaExtra(lead, tipo);
    if (m) return nao(String(m), true);
  }
  return { ok: true, lead, s, sch };
}

async function maxMsgId(leadId) {
  const { rows } = await q('SELECT coalesce(max(id),0)::int AS id FROM messages WHERE lead_id=$1', [leadId]);
  return rows[0].id;
}
/** sendManual grava source='manual'; estas mensagens sao do agente. */
async function marcarComoAgente(leadId, depoisDeId, body) {
  await q(
    `UPDATE messages SET source='agent' WHERE lead_id=$1 AND id>$2 AND direction='out' AND source='manual' AND body=$3`,
    [leadId, depoisDeId, body]);
}

// ---------------------------------------------------------------- 1. follow-up
async function candidatos() {
  const { rows } = await q(`
    SELECT l.id, l.phone, l.name, l.business, l.status, l.interest, l.stage, l.agent_paused,
      (SELECT max(created_at) FROM messages m WHERE m.lead_id=l.id AND m.direction='out') AS last_out,
      GREATEST(l.last_inbound_at, (SELECT max(created_at) FROM messages m WHERE m.lead_id=l.id AND m.direction='in')) AS last_in,
      (SELECT count(*)::int FROM resp_followups f WHERE f.lead_id=l.id AND f.estado='enviado') AS enviados
    FROM leads l
    WHERE l.status IN ('sent','replied') AND ($1 = '' OR l.phone <> $1)
      -- Etapa C: quem tem proposta, consulta ou rascunho a espera do dono nao recebe follow-up automatico
      AND NOT EXISTS (SELECT 1 FROM fch_propostas p WHERE p.lead_id=l.id AND p.estado IN ('pendente','aprovada'))
      AND NOT EXISTS (SELECT 1 FROM fch_consultas c WHERE c.lead_id=l.id AND c.estado IN ('proposta','aguarda_dono','confirmada'))
      AND NOT EXISTS (SELECT 1 FROM fch_rascunhos r WHERE r.lead_id=l.id AND r.estado='pendente')
    ORDER BY l.id LIMIT 500`, [D.C.testNumber || '']);
  const { rows: al } = await q("SELECT lead_id, max(criado_em) AS t FROM resp_followups WHERE estado='alerta' GROUP BY lead_id");
  const alMap = new Map(al.map((r) => [r.lead_id, new Date(r.t).getTime()]));
  for (const r of rows) {
    const t = alMap.get(r.id);
    r.ja_alertou = !!(t && r.last_out && t >= new Date(r.last_out).getTime());
  }
  return rows;
}

async function planear(c, agora) {
  await q("UPDATE resp_followups SET estado='falhou', erro='interrompido durante o envio' WHERE estado='enviando' AND reclamado_em < now() - interval '30 minutes'");
  const rows = await candidatos();
  const { rows: ag } = await q("SELECT id, lead_id, n, agendado_para FROM resp_followups WHERE estado='agendado'");
  const agPorLead = new Map(ag.map((r) => [r.lead_id, r]));
  const validos = new Set();
  const alertas = [];
  for (const r of rows) {
    const d = decidirFollowup(r, c, agora);
    if (!d) continue;
    if (d.tipo === 'alerta') { alertas.push({ row: r, horas: d.horas }); continue; }
    validos.add(r.id);
    const cur = agPorLead.get(r.id);
    if (!cur) {
      await q(
        `INSERT INTO resp_followups(lead_id, n, agendado_para, estado) VALUES($1,$2,$3,'agendado')
         ON CONFLICT (lead_id, n) WHERE n > 0 AND estado IN ('agendado','enviando','enviado') DO NOTHING`,
        [r.id, d.n, d.quando]);
    } else if (cur.n !== d.n || Math.abs(new Date(cur.agendado_para).getTime() - d.quando.getTime()) > 60000) {
      await q('UPDATE resp_followups SET n=$2, agendado_para=$3 WHERE id=$1', [cur.id, d.n, d.quando]);
    }
  }
  for (const [leadId, cur] of agPorLead) {
    if (!validos.has(leadId)) {
      await q("UPDATE resp_followups SET estado='cancelado', erro='o lead respondeu ou deixou de ser elegivel' WHERE id=$1", [cur.id]);
    }
  }
  return alertas;
}

async function emitirAlertas(alertas, s) {
  if (!alertas.length || !D.inWindow(D.scheduleFrom(s))) return; // nada de avisos a meio da noite
  for (const { row, horas } of alertas) {
    try {
      await D.raiseAlert(row, 'resp_silencio', `Lead quente parou de responder ha ${horas} horas. Nao enviei nada: decide se o contactas.`);
      await q("INSERT INTO resp_followups(lead_id, n, agendado_para, estado) VALUES($1,0,now(),'alerta')", [row.id]);
    } catch (e) {
      log('alerta', e.message);
    }
  }
}

function tarefaFollowup(n) {
  return `

TAREFA AGORA: escrever o follow-up número ${n} para este lead, que ainda não respondeu à tua última mensagem.
- Máximo 2 frases curtas, em português de Angola, tom humano e simples.
- Acrescenta valor novo: um ângulo diferente, um exemplo concreto ou uma pergunta fácil de responder. Usa só factos que constam do teu prompt ou do dossier; nunca inventes números, clientes ou promessas.
- Não repitas a abertura nem reformules a mensagem anterior. Não peças desculpa por insistir e não pressiones.
- Deixa uma saída fácil (por exemplo, dizer que agora não é a altura).
- Sem emojis, sem markdown, sem aspas à volta. Devolve APENAS o texto da mensagem.`;
}

async function escreverFollowup(lead, n, s) {
  const { rows } = await q("SELECT direction, body FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 20", [lead.id]);
  const hist = rows.reverse();
  const primeira = hist.find((m) => m.direction === 'out');
  const msgs = [{ role: 'system', content: D.agentSystem(lead, s, primeira && primeira.body, false) + tarefaFollowup(n) }];
  for (const m of hist) {
    const role = m.direction === 'out' ? 'assistant' : 'user';
    const last = msgs[msgs.length - 1];
    if (last.role === role) last.content += '\n' + m.body; else msgs.push({ role, content: m.body });
  }
  msgs.push({ role: 'user', content: '[Instrução interna do sistema; não é o cliente a falar] Escreve agora o follow-up.' });
  const m = await D.groq(msgs, { temperature: 0.7 });
  const texto = limparTexto(m && m.content);
  if (texto.length < 10) throw new Error('a IA devolveu um follow-up vazio');
  return texto;
}

async function falhaFollowup(f, erro) {
  const fim = f.tentativas + 1 >= MAX_TENTATIVAS;
  await q('UPDATE resp_followups SET tentativas=tentativas+1, erro=$2, estado=$3 WHERE id=$1',
    [f.id, clip(erro, 300), fim ? 'falhou' : 'agendado']);
}

/** Devolve 'enviado' | 'adiado' | 'cancelado' | 'erro' */
async function processarFollowup(f, c) {
  let g = await guardasEnvio(f.lead_id, { tipo: 'followup' });
  if (!g.ok) {
    if (g.temporario) return 'adiado';
    await q("UPDATE resp_followups SET estado='cancelado', erro=$2 WHERE id=$1", [f.id, g.motivo]);
    return 'cancelado';
  }
  const cand = (await candidatos()).find((r) => r.id === f.lead_id);
  const d = cand && decidirFollowup(cand, c, new Date());
  if (!d || d.tipo !== 'agendar' || d.n !== f.n) {
    await q("UPDATE resp_followups SET estado='cancelado', erro='ja nao e elegivel' WHERE id=$1", [f.id]);
    return 'cancelado';
  }
  let texto;
  try {
    texto = await escreverFollowup(g.lead, f.n, g.s);
  } catch (e) {
    await falhaFollowup(f, e.message);
    return 'erro';
  }
  g = await guardasEnvio(f.lead_id, { tipo: 'followup' }); // a IA demorou: confirma tudo outra vez antes de enviar
  if (!g.ok) {
    if (!g.temporario) await q("UPDATE resp_followups SET estado='cancelado', erro=$2 WHERE id=$1", [f.id, g.motivo]);
    return g.temporario ? 'adiado' : 'cancelado';
  }
  const { rowCount } = await q("UPDATE resp_followups SET estado='enviando', reclamado_em=now() WHERE id=$1 AND estado='agendado'", [f.id]);
  if (!rowCount) return 'adiado';
  const antes = await maxMsgId(g.lead.id);
  let r;
  try {
    r = await D.sendManual({ lead: g.lead, phone: g.lead.phone }, texto, true);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r || !r.ok) {
    await q("UPDATE resp_followups SET estado='agendado' WHERE id=$1", [f.id]);
    await falhaFollowup({ ...f }, (r && (r.error || r.motivo)) || 'falha no envio');
    return 'erro';
  }
  await marcarComoAgente(g.lead.id, antes, texto);
  await q("UPDATE resp_followups SET estado='enviado', enviado_em=now(), texto=$2 WHERE id=$1", [f.id, texto]);
  await D.audit('agent', 'resp_followup_enviado', { lead_id: g.lead.id, n: f.n }, { ok: true });
  return 'enviado';
}

async function tick() {
  if (!D || aCorrer) return;
  aCorrer = true;
  try {
    const s = await D.getSettings();
    const c = cfg(s);
    if (!ativo(c, 'resp_followup_ativo')) return;
    const alertas = await planear(c, new Date());
    await emitirAlertas(alertas, s);
    const { rows } = await q("SELECT * FROM resp_followups WHERE estado='agendado' AND agendado_para <= now() ORDER BY agendado_para, id LIMIT 5");
    for (const f of rows) {
      const r = await processarFollowup(f, c);
      if (r === 'enviado' || r === 'adiado') break; // um envio por minuto; guarda temporaria vale para todos
    }
  } catch (e) {
    log('tick', e.message);
  } finally {
    aCorrer = false;
  }
}

// ---------------------------------------------------------------- 2. notas de voz
async function descarregar(mediaUrl) {
  let u;
  try { u = new URL(mediaUrl); } catch { throw new Error('media.url invalido'); }
  if (!u.pathname.startsWith('/api/files/')) throw new Error('media.url fora de /api/files/');
  // a WAHA pode devolver localhost no URL: usamos sempre o endereco da nossa WAHA
  const alvo = String(D.C.wahaUrl).replace(/\/+$/, '') + u.pathname + u.search;
  const res = await fetch(alvo, { headers: { 'X-Api-Key': D.C.wahaKey || '' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`a WAHA respondeu ${res.status} ao descarregar o audio`);
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > MAX_AUDIO_BYTES) throw new Error('ficheiro acima de 10 MB');
  const chunks = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_AUDIO_BYTES) { await reader.cancel().catch(() => {}); throw new Error('ficheiro acima de 10 MB'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function transcrever(info) {
  if (info.erro) return { ok: false, motivo: 'a WAHA nao conseguiu descarregar o audio: ' + info.erro };
  if (info.segundos != null && info.segundos > MAX_AUDIO_SEG) return { ok: false, motivo: 'audio com mais de 2 minutos' };
  if (info.tamanho != null && info.tamanho > MAX_AUDIO_BYTES) return { ok: false, motivo: 'ficheiro acima de 10 MB' };
  if (!info.url) return { ok: false, motivo: 'a WAHA nao enviou o ficheiro (media.url vazio)' };
  const buf = await descarregar(info.url);
  const chave = process.env.GROQ_VOICE_KEY || D.C.groqKey;
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: info.mimetype.split(';')[0] }), 'audio.' + extensaoAudio(info.mimetype));
  fd.append('model', 'whisper-large-v3-turbo');
  fd.append('language', 'pt');
  fd.append('temperature', '0');
  fd.append('response_format', 'verbose_json');
  fd.append('prompt', PROMPT_STT);
  const url = process.env.RESP_STT_URL || 'https://api.groq.com/openai/v1/audio/transcriptions';
  const res = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + chave }, body: fd, signal: AbortSignal.timeout(30000) });
  if (!res.ok) return { ok: false, motivo: `a Groq respondeu ${res.status} na transcricao` };
  const j = await res.json();
  if (Number(j.duration) > MAX_AUDIO_SEG) return { ok: false, motivo: 'audio com mais de 2 minutos' };
  const texto = clip(j.text, 2000);
  if (!texto) return { ok: false, motivo: 'transcricao vazia' };
  return { ok: true, texto };
}

async function falhaAudio(lead, p, motivo) {
  const wid = p.id ? String(p.id) : null;
  await q("INSERT INTO messages(lead_id, direction, source, body) VALUES($1,'in','whatsapp','[áudio] (não foi possível transcrever)')", [lead.id]);
  if (wid) await q("INSERT INTO messages(lead_id, direction, source, body, wid) VALUES($1,'marker','wid','',$2)", [lead.id, wid]);
  await q("UPDATE leads SET last_inbound_at=now(), status=CASE WHEN status='sent' THEN 'replied' ELSE status END WHERE id=$1", [lead.id]);
  await D.audit('system', 'resp_audio_falhou', { lead_id: lead.id, motivo }, { ok: false });
  const s = await D.getSettings();
  const { rows } = await q('SELECT * FROM leads WHERE id=$1', [lead.id]);
  const l = rows[0];
  if (!l || D.blockedReason(l) || l.agent_paused || s.auto_reply === false) return;
  const { rows: rec } = await q(
    "SELECT 1 FROM messages WHERE lead_id=$1 AND direction='out' AND body=$2 AND created_at > now() - interval '6 hours' LIMIT 1",
    [l.id, TEXTO_PEDIR_ESCRITA]);
  if (rec.length) return;
  const espera = pausaMs();
  if (espera) await sleep(espera + Math.random() * 4000);
  const antes = await maxMsgId(l.id);
  const r = await D.sendManual({ lead: l, phone: l.phone }, TEXTO_PEDIR_ESCRITA, false); // pedido de resposta: nao conta no limite
  if (r && r.ok) await marcarComoAgente(l.id, antes, TEXTO_PEDIR_ESCRITA);
}

/**
 * Chamado pelo webhook quando a mensagem nao tem texto. Devolve "[áudio] <texto>" ou '' (nao e audio, funcionalidade
 * desligada, lead desconhecido ou falha). Nunca lanca erros: uma falha aqui nao pode derrubar o webhook.
 */
async function audioParaTexto(p, phone) {
  let wid = '';
  try {
    if (!D) return '';
    const info = extrairAudio(p);
    if (!info) return '';
    const s = await D.getSettings();
    if (!ativo(cfg(s), 'resp_audio_ativo')) return '';
    wid = p.id ? String(p.id) : '';
    if (wid) {
      if (emVoo.has(wid)) return '';
      const { rows: dup } = await q('SELECT 1 FROM messages WHERE wid=$1 LIMIT 1', [wid]);
      if (dup.length) return '';
    }
    const { rows } = await q('SELECT * FROM leads WHERE phone=$1', [phone]);
    const lead = rows[0];
    if (!lead || !['sent', 'replied'].includes(lead.status) || D.blockedReason(lead)) return '';
    if (wid) emVoo.add(wid);
    let r;
    try {
      r = await transcrever(info);
    } catch (e) {
      r = { ok: false, motivo: e.message };
    }
    if (r.ok) return '[áudio] ' + r.texto;
    log('audio sem transcricao:', r.motivo);
    await falhaAudio(lead, p, r.motivo);
    return '';
  } catch (e) {
    log('audio', e.message);
    return '';
  } finally {
    if (wid) emVoo.delete(wid);
  }
}

// ---------------------------------------------------------------- 3. materiais
async function materiaisParaLead(lead) {
  const { rows } = await q('SELECT * FROM resp_materiais WHERE ativo ORDER BY id');
  const { rows: log_ } = await q("SELECT material_id FROM resp_materiais_log WHERE lead_id=$1 AND estado IN ('enviado','sugerido')", [lead.id]);
  const ja = new Set(log_.map((r) => r.material_id));
  return rows.filter((m) => !ja.has(m.id) && ramoCompativel(m.ramos, lead.business)).slice(0, 15);
}

/** Envia um material a UM lead com as mesmas guardas dos follow-ups. origem: 'auto' | 'dono'. */
async function enviarMaterial(leadId, material, { origem }) {
  if (!material || !material.ativo) return { ok: false, error: 'material inativo ou inexistente' };
  const g = await guardasEnvio(leadId, { tipo: 'material', donoPediu: origem === 'dono' });
  if (!g.ok) return { ok: false, error: g.motivo, temporario: g.temporario };
  const lead = g.lead;
  if (origem !== 'dono') {
    if (!ramoCompativel(material.ramos, lead.business)) return { ok: false, error: 'o material nao e do ramo deste lead' };
    const { rows } = await q("SELECT 1 FROM resp_materiais_log WHERE lead_id=$1 AND material_id=$2 AND estado='enviado' LIMIT 1", [lead.id, material.id]);
    if (rows.length) return { ok: false, error: 'este material ja foi enviado a este lead' };
  }
  const legenda = clip(material.descricao || material.nome, 300);
  const antes = await maxMsgId(lead.id);
  try {
    if (material.tipo === 'link') {
      const texto = `${material.nome}: ${material.url}`;
      const r = await D.sendManual({ lead, phone: lead.phone }, texto, true);
      if (!r || !r.ok) return { ok: false, error: (r && (r.error || r.motivo)) || 'falha no envio' };
      await marcarComoAgente(lead.id, antes, texto);
    } else {
      if (material.tipo === 'imagem') {
        await D.sendWhatsApp(lead.phone, legenda, material.url);
      } else {
        const nome = normalizar(material.nome).replace(/\s+/g, '-').slice(0, 60) || 'documento';
        await D.waha('/api/sendFile', {
          chatId: lead.phone + '@c.us',
          file: { mimetype: 'application/pdf', filename: nome + '.pdf', url: material.url },
          caption: legenda,
        });
      }
      await q("INSERT INTO messages(lead_id, direction, source, body, counts_in_limit) VALUES($1,'out','agent',$2,TRUE)",
        [lead.id, `[material enviado] ${material.nome} (${material.tipo})`]);
    }
  } catch (e) {
    return { ok: false, error: 'falha no envio: ' + e.message };
  }
  await q("INSERT INTO resp_materiais_log(lead_id, material_id, estado, origem) VALUES($1,$2,'enviado',$3)", [lead.id, material.id, origem]);
  await D.audit(origem === 'dono' ? 'agent' : 'system', 'resp_material_enviado', { lead_id: lead.id, material_id: material.id, origem }, { ok: true });
  return { ok: true };
}

async function tratarSugestao(lead, bruto, razao, c) {
  const id = Number.isInteger(bruto) ? bruto : parseInt(bruto, 10);
  if (!Number.isInteger(id)) return;
  const { rows } = await q('SELECT * FROM resp_materiais WHERE id=$1 AND ativo', [id]);
  const mat = rows[0];
  if (!mat || !ramoCompativel(mat.ramos, lead.business)) return;
  const { rows: ja } = await q("SELECT 1 FROM resp_materiais_log WHERE lead_id=$1 AND material_id=$2 AND estado IN ('enviado','sugerido') LIMIT 1", [lead.id, mat.id]);
  if (ja.length) return;
  let motivo = '';
  if (c.resp_materiais_auto === true && mat.auto === true) {
    const espera = pausaMs();
    if (espera) await sleep(espera + Math.random() * 3000); // depois do texto da resposta, nao colado
    const r = await enviarMaterial(lead.id, mat, { origem: 'auto' });
    if (r.ok) return;
    motivo = r.error || 'guardas de envio';
  }
  await q("INSERT INTO resp_materiais_log(lead_id, material_id, estado, origem, motivo) VALUES($1,$2,'sugerido','ia',$3)", [lead.id, mat.id, motivo || null]);
  const extra = motivo ? ` Nao enviei sozinho: ${motivo}.` : '';
  await D.raiseAlert(lead, 'resp_material', clip(`Sugestao: enviar "${mat.nome}" (${mat.tipo}). ${razao || ''}${extra}`, 400));
}

// ---------------------------------------------------------------- 4. qualificacao + ligacao ao respond()
const TAREFA_QUALIF = `

CAMPOS ADICIONAIS NO MESMO JSON (qualificação do lead). Acrescenta o campo "qualificacao":
"qualificacao": {"decisor":"sim|nao|desconhecido","urgencia":"alta|media|baixa|desconhecida","orcamento":"sim|nao|desconhecido","dores":[{"dor":"resumo curto","evidencia":"trecho literal do lead"}],"evidencia":{"decisor":"trecho literal","urgencia":"trecho literal","orcamento":"trecho literal"}}
Regras: usa "desconhecido" ou "desconhecida" sempre que o lead não disse. Só preenches decisor, urgencia ou orcamento se o próprio lead o disse, e nesse caso copia em "evidencia" um trecho CURTO e LITERAL (até 12 palavras) da mensagem dele. decisor "sim" = ele decide ou é dono; "nao" = diz que depende de outra pessoa. orcamento "sim" = disse que tem ou aceita investir; "nao" = disse que não tem. Cada dor leva o seu trecho literal. Nunca inventes nem deduzas.`;

function tarefaMateriais(mats) {
  const lista = mats.map((m) => `${m.id} | ${m.nome} | ${m.tipo} | ${clip(m.descricao, 120)}`).join('\n');
  return `

MATERIAIS DISPONÍVEIS (id | nome | tipo | descrição):
${lista}
Acrescenta ao JSON o campo "material_sugerido": o id numérico de UM material desta lista, só se ajudar claramente o que o lead pediu ou precisa agora; caso contrário null (é o normal). Usa apenas ids desta lista. Não prometas nem anuncies o envio no texto da resposta: quem decide o envio é o dono.`;
}

/** Texto a acrescentar ao REPLY_TASK. Vazio quando as funcionalidades estao desligadas (comportamento igual ao de hoje). */
async function replyTaskExtra(lead, s) {
  try {
    if (!D) return '';
    const c = cfg(s || (await D.getSettings()));
    let t = '';
    if (ativo(c, 'resp_qualificacao_ativo')) t += TAREFA_QUALIF;
    if (ativo(c, 'resp_materiais_ativo')) {
      const mats = await materiaisParaLead(lead);
      if (mats.length) t += tarefaMateriais(mats);
    }
    return t;
  } catch (e) {
    log('replyTaskExtra', e.message);
    return '';
  }
}

async function guardarQualificacao(leadId, out) {
  if (!out || typeof out.qualificacao !== 'object') return;
  const { rows } = await q('SELECT id, memory, qualificacao FROM leads WHERE id=$1', [leadId]);
  if (!rows[0]) return;
  const { rows: msgs } = await q("SELECT body FROM messages WHERE lead_id=$1 AND direction='in' ORDER BY id DESC LIMIT 60", [leadId]);
  const nova = validarQualificacao(out.qualificacao, msgs.map((m) => m.body).join('\n'), rows[0].qualificacao);
  if (!nova) return;
  await q('UPDATE leads SET qualificacao=$2::jsonb, memory=$3 WHERE id=$1', [leadId, JSON.stringify(nova), mesclarDossier(rows[0].memory, nova)]);
}

/** Chamado no fim do respond(), depois de a resposta ter sido enviada. Nunca lanca erros. */
async function depoisDaResposta(lead, out) {
  try {
    if (!D || !lead) return;
    const c = cfg(await D.getSettings());
    if (ativo(c, 'resp_qualificacao_ativo')) await guardarQualificacao(lead.id, out);
    if (ativo(c, 'resp_materiais_ativo') && out && out.material_sugerido !== undefined && out.material_sugerido !== null) {
      const { rows } = await q('SELECT * FROM leads WHERE id=$1', [lead.id]);
      if (rows[0]) await tratarSugestao(rows[0], out.material_sugerido, out.reason, c);
    }
  } catch (e) {
    log('depoisDaResposta', e.message);
  }
}

// ---------------------------------------------------------------- estado, rotas e ferramentas
async function estado() {
  const s = await D.getSettings();
  const c = cfg(s);
  const { rows: [f] } = await q(`SELECT
      count(*) FILTER (WHERE estado='agendado')::int AS agendados,
      count(*) FILTER (WHERE estado='enviado' AND enviado_em >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1))::int AS enviados_hoje,
      count(*) FILTER (WHERE estado='alerta' AND criado_em >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1))::int AS alertas_hoje
    FROM resp_followups`, [D.C.tz]);
  const { rows: [m] } = await q('SELECT count(*)::int AS total, count(*) FILTER (WHERE ativo)::int AS ativos FROM resp_materiais');
  return { config: c, followups: f, materiais: m };
}

function registarRotas(app) {
  const express = require('express');
  const r = express.Router();
  r.use((req, res, next) => {
    if (!D || !D.C.appToken || req.get('x-app-token') !== D.C.appToken) return res.sendStatus(401);
    next();
  });
  r.use(express.json({ limit: '64kb' }));
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
    log(req.method, req.path, e.message);
    res.status(500).json({ error: 'erro interno' });
  });
  const idDe = (req) => { const n = Number(req.params.id); return Number.isInteger(n) && n > 0 ? n : null; };

  r.get('/config', wrap(async (_req, res) => res.json(await estado())));
  r.put('/config', wrap(async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const chaves = Object.keys(body);
    if (!chaves.length || chaves.length > 12) return res.status(400).json({ error: 'nada para alterar' });
    const novos = {};
    for (const k of chaves) {
      const v = validarConfig(k, body[k]);
      if (!v.ok) return res.status(400).json({ error: v.erro });
      novos[k] = v.valor;
    }
    for (const [k, v] of Object.entries(novos)) {
      await D.setSetting(k, v);
      await D.audit('app', 'resp_config', { chave: k, valor: v }, { ok: true });
    }
    res.json(await estado());
  }));

  r.get('/materiais', wrap(async (_req, res) => {
    const { rows } = await q('SELECT * FROM resp_materiais ORDER BY id DESC LIMIT 200');
    res.json(rows);
  }));
  r.post('/materiais', wrap(async (req, res) => {
    const v = validarMaterial(req.body);
    if (!v.ok) return res.status(400).json({ error: v.erros.join('; ') });
    const m = v.valor;
    const { rows } = await q(
      'INSERT INTO resp_materiais(nome, tipo, url, ramos, descricao, auto, ativo) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [m.nome, m.tipo, m.url, m.ramos, m.descricao, m.auto, m.ativo]);
    await D.audit('app', 'resp_material_criado', { id: rows[0].id, nome: m.nome }, { ok: true });
    res.status(201).json(rows[0]);
  }));
  r.put('/materiais/:id', wrap(async (req, res) => {
    const id = idDe(req);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    const v = validarMaterial(req.body, true);
    if (!v.ok) return res.status(400).json({ error: v.erros.join('; ') });
    const campos = Object.keys(v.valor);
    const sets = campos.map((k, i) => `${k}=$${i + 2}`).join(', ');
    const { rows } = await q(`UPDATE resp_materiais SET ${sets}, atualizado_em=now() WHERE id=$1 RETURNING *`, [id, ...campos.map((k) => v.valor[k])]);
    if (!rows[0]) return res.status(404).json({ error: 'material nao encontrado' });
    await D.audit('app', 'resp_material_alterado', { id, campos }, { ok: true });
    res.json(rows[0]);
  }));
  const apagar = wrap(async (req, res) => {
    const id = idDe(req);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    const { rowCount } = await q('DELETE FROM resp_materiais WHERE id=$1', [id]);
    if (!rowCount) return res.status(404).json({ error: 'material nao encontrado' });
    await D.audit('app', 'resp_material_apagado', { id }, { ok: true });
    res.json({ ok: true });
  });
  r.delete('/materiais/:id', apagar);
  r.post('/materiais/:id/apagar', apagar); // a app so usa GET, POST, PUT e PATCH

  r.get('/followups', wrap(async (req, res) => {
    const p = [];
    const where = [];
    const lead = Number(req.query.lead_id);
    if (Number.isInteger(lead) && lead > 0) { p.push(lead); where.push(`lead_id=$${p.length}`); }
    if (typeof req.query.estado === 'string' && /^[a-z]{3,12}$/.test(req.query.estado)) { p.push(req.query.estado); where.push(`estado=$${p.length}`); }
    const { rows } = await q(`SELECT * FROM resp_followups ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 100`, p);
    res.json(rows);
  }));
  r.post('/followups/:id/cancelar', wrap(async (req, res) => {
    const id = idDe(req);
    if (!id) return res.status(400).json({ error: 'id invalido' });
    const { rowCount } = await q("UPDATE resp_followups SET estado='cancelado', erro='cancelado pelo dono' WHERE id=$1 AND estado='agendado'", [id]);
    if (!rowCount) return res.status(404).json({ error: 'follow-up agendado nao encontrado' });
    await D.audit('app', 'resp_followup_cancelado', { id }, { ok: true });
    res.json({ ok: true });
  }));

  app.use('/api/resp', r);
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'resp_estado',
      description: 'Mostra o estado da etapa "mais respostas": o que está ligado, follow-ups agendados e enviados hoje, alertas de leads quentes calados e materiais.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resp_listar_materiais',
      description: 'Lista os materiais da biblioteca (pdf, imagem ou link) com id, nome, tipo, ramos e descrição.',
      parameters: { type: 'object', properties: { so_ativos: { type: 'boolean', description: 'true para listar só os ativos' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resp_enviar_material',
      description: 'Envia AGORA um material a UM lead. Usa só quando o dono pedir expressamente. Respeita a janela de envio, o limite diário, a fila em pausa e os leads bloqueados; se não puder, devolve o motivo e não envia.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, material_id: { type: 'integer' } },
        required: ['lead_id', 'material_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resp_definir',
      description: 'Liga ou desliga uma funcionalidade da etapa "mais respostas" ou muda um número. Chaves booleanas (usa "ligado"): resp_ativo, resp_followup_ativo, resp_audio_ativo, resp_materiais_ativo, resp_materiais_auto, resp_qualificacao_ativo. Números (usa "numero"): resp_followup_max (1 a 4), resp_followup_max_dia (1 a 30). Horas entre follow-ups (usa "horas", lista de 1 a 4 inteiros entre 6 e 720): resp_followup_horas. Ligar algo pede confirmação do dono.',
      parameters: {
        type: 'object',
        properties: {
          chave: {
            type: 'string',
            enum: ['resp_ativo', 'resp_followup_ativo', 'resp_audio_ativo', 'resp_materiais_ativo', 'resp_materiais_auto',
              'resp_qualificacao_ativo', 'resp_followup_max', 'resp_followup_max_dia', 'resp_followup_horas'],
          },
          ligado: { type: 'boolean' },
          numero: { type: 'integer' },
          horas: { type: 'array', items: { type: 'integer' } },
          confirm: { type: 'boolean', description: 'true só depois de o dono confirmar' },
        },
        required: ['chave'],
      },
    },
  },
];

const EXPLICACAO = {
  resp_ativo: 'o interruptor geral da etapa "mais respostas"',
  resp_followup_ativo: 'os follow-ups automáticos (dentro da janela, ao ritmo do intervalo, máximo por dia e por lead)',
  resp_audio_ativo: 'a transcrição das notas de voz recebidas',
  resp_materiais_ativo: 'as sugestões de materiais pela IA (só te avisa)',
  resp_materiais_auto: 'o envio automático de materiais marcados como automáticos',
  resp_qualificacao_ativo: 'a qualificação automática dos leads',
};

async function toolImpl(name, a, ctx) {
  if (!D) return { error: 'a etapa resp_ nao foi inicializada' };
  switch (name) {
    case 'resp_estado':
      return estado();
    case 'resp_listar_materiais': {
      const { rows } = await q(`SELECT id, nome, tipo, ramos, descricao, auto, ativo FROM resp_materiais ${a.so_ativos ? 'WHERE ativo' : ''} ORDER BY id LIMIT 100`);
      return { materiais: rows };
    }
    case 'resp_enviar_material': {
      const c = cfg(await D.getSettings());
      if (!ativo(c, 'resp_materiais_ativo')) return { error: 'os materiais estao desligados (resp_materiais_ativo)' };
      const leadId = Number(a.lead_id);
      const matId = Number(a.material_id);
      if (!Number.isInteger(leadId) || !Number.isInteger(matId)) return { error: 'lead_id e material_id tem de ser numeros inteiros' };
      const { rows } = await q('SELECT * FROM resp_materiais WHERE id=$1', [matId]);
      if (!rows[0]) return { error: 'material nao encontrado' };
      const r = await enviarMaterial(leadId, rows[0], { origem: 'dono' });
      return r.ok ? { ok: true, enviado: rows[0].nome } : { error: r.error, enviado: false };
    }
    case 'resp_definir': {
      const chave = a.chave;
      let valor;
      if (CONFIG_BOOL.includes(chave)) valor = a.ligado;
      else if (chave === 'resp_followup_horas') valor = a.horas;
      else valor = a.numero;
      const v = validarConfig(chave, valor);
      if (!v.ok) return { error: v.erro };
      const pede = (CONFIG_BOOL.includes(chave) && v.valor === true) || (chave === 'resp_followup_max_dia' && v.valor > 10);
      if (pede) {
        const resumo = CONFIG_BOOL.includes(chave)
          ? `Ligar ${EXPLICACAO[chave]}.`
          : `Subir o teto diário de follow-ups para ${v.valor}.`;
        const g = D.confirmGate('resp_definir', a, ctx, resumo, {});
        if (g.stop) return g.stop;
      }
      await D.setSetting(chave, v.valor);
      await D.audit('agent', 'resp_definir', { chave, valor: v.valor }, { ok: true });
      return { ok: true, chave, valor: v.valor };
    }
    default:
      return { error: 'ferramenta desconhecida: ' + name };
  }
}

module.exports = {
  init, migrate, registarRotas, tick, TOOLS, toolImpl,
  audioParaTexto, replyTaskExtra, depoisDaResposta, etiquetaAlerta,
  _candidatos: () => candidatos(),
  // exportado para testes
  _puro: {
    normalizar, validarConfig, cfg, ramoCompativel, urlPublicaSegura, validarMaterial, decidirFollowup,
    validarQualificacao, mesclarDossier, limparTexto, extrairAudio, extensaoAudio, DEFAULTS,
  },
  _int: { guardasEnvio, enviarMaterial, planear, processarFollowup },
};
