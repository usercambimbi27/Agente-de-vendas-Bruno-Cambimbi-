'use strict';
/**
 * ETAPA D (GERIR) do ProspectaZap. Prefixo: ger_
 *
 * Relatórios automáticos, CRM leve, notificações (Web Push com alternativa por WhatsApp ao dono),
 * exportação CSV e cópias de segurança, uso e quotas da Groq.
 *
 * Regras que este módulo cumpre:
 * - Tudo desligado por defeito (setting ger_ativo = false). Desligado, não altera nada do que já existe.
 * - Nunca envia nada a leads. Só fala com o dono: push ou WhatsApp para NOTIFY_NUMBER (como o raiseAlert já fazia).
 * - Tarefas agendadas idempotentes: cada relatório, cópia e aviso é "reclamado" na base de dados com uma
 *   chave única antes de ser feito, por isso um reinício do servidor nunca o repete.
 * - Sem SQL vindo do utilizador: nomes de tabelas e colunas vêm de listas fixas ou do information_schema.
 */
const crypto = require('node:crypto');

// ---------------------------------------------------------------- configuração
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MODELO_RE = /^[\w./:-]{1,80}$/;

/**
 * Limites diários por modelo. Valores por defeito: tabela pública do plano gratuito da Groq (confirmar em
 * console.groq.com > Settings > Limits; o dono pode mudá-los no ecrã Uso). Para o Orpheus a Groq conta tokens
 * por dia; aqui usamos caracteres como aproximação.
 */
const LIMITES_GRATUITOS = {
  'openai/gpt-oss-120b': { pedidos: 1000, tokens: 200000 },
  'openai/gpt-oss-20b': { pedidos: 1000, tokens: 200000 },
  'whisper-large-v3-turbo': { pedidos: 2000, segundos: 28800 },
  'canopylabs/orpheus-v1-english': { pedidos: 100, caracteres: 3600 },
};

const PADROES = {
  ger_ativo: false,
  ger_relatorio_hora: '14:00',
  ger_relatorio_semanal: true, // sexta-feira, à mesma hora
  ger_relatorio_whatsapp: false,
  ger_backup_ativo: true,
  ger_backup_hora: '03:00',
  ger_whatsapp_alternativa: true,
  ger_limites_dia: LIMITES_GRATUITOS,
  ger_voz_min_seg_pedido: 10, // a Groq cobra no mínimo 10 s por transcrição
  ger_voz_conversa_min: 10,
};

const TIPOS_CONFIG = {
  ger_ativo: 'bool',
  ger_relatorio_hora: 'hhmm',
  ger_relatorio_semanal: 'bool',
  ger_relatorio_whatsapp: 'bool',
  ger_backup_ativo: 'bool',
  ger_backup_hora: 'hhmm',
  ger_whatsapp_alternativa: 'bool',
  ger_limites_dia: 'limites',
  ger_voz_min_seg_pedido: [0, 60],
  ger_voz_conversa_min: [1, 60],
};

function validarLimites(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const ent = Object.entries(v);
  if (ent.length > 20) return null;
  const out = {};
  for (const [modelo, lim] of ent) {
    if (!MODELO_RE.test(modelo) || !lim || typeof lim !== 'object' || Array.isArray(lim)) return null;
    const o = {};
    for (const campo of ['pedidos', 'tokens', 'segundos', 'caracteres']) {
      if (lim[campo] === undefined || lim[campo] === null || lim[campo] === '') continue;
      const n = Number(lim[campo]);
      if (!Number.isInteger(n) || n < 0 || n > 1e9) return null;
      o[campo] = n;
    }
    out[modelo] = o;
  }
  return out;
}

/** Valida as alterações de configuração vindas da app. Só aceita chaves conhecidas e valores do tipo certo. */
function validarConfig(input) {
  const valores = {};
  const erros = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { valores, erros: ['corpo inválido'] };
  for (const [k, v] of Object.entries(input)) {
    const tipo = TIPOS_CONFIG[k];
    if (!tipo) { erros.push(`${k} não é uma configuração da Etapa D`); continue; }
    if (tipo === 'bool') {
      if (typeof v === 'boolean') valores[k] = v; else erros.push(`${k} tem de ser verdadeiro ou falso`);
    } else if (tipo === 'hhmm') {
      if (typeof v === 'string' && HHMM_RE.test(v)) valores[k] = v; else erros.push(`${k} tem de ser HH:MM`);
    } else if (tipo === 'limites') {
      const l = validarLimites(v);
      if (l) valores[k] = l; else erros.push(`${k} tem um formato inválido`);
    } else {
      const n = Number(v);
      if (Number.isInteger(n) && n >= tipo[0] && n <= tipo[1]) valores[k] = n;
      else erros.push(`${k} tem de ser um número inteiro entre ${tipo[0]} e ${tipo[1]}`);
    }
  }
  return { valores, erros };
}

// ---------------------------------------------------------------- tempo (fuso do dono)
const DIAS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Data, hora e dia da semana no fuso indicado. */
function partesLocais(tz, d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = {};
  for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return { data: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}`, diaSemana: DIAS[p.weekday] };
}

/** Semana ISO de uma data YYYY-MM-DD, no formato 2026-S50. */
function semanaIso(data) {
  const [y, m, d] = data.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dia = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dia);
  const inicio = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const semana = Math.ceil(((dt - inicio) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-S${String(semana).padStart(2, '0')}`;
}

function desvioMin(tz, ms) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = Number(x.value);
  const comoUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((comoUtc - ms) / 60000);
}

/** Converte "YYYY-MM-DDTHH:MM" (hora local do dono) para Date. Devolve null se o texto for inválido. */
function localParaUtc(texto, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(String(texto || '').trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const palpite = Date.UTC(y, mo - 1, d, h, mi);
  let ms = palpite - desvioMin(tz, palpite) * 60000;
  ms = palpite - desvioMin(tz, ms) * 60000; // segunda passagem para mudanças de hora (Angola não tem)
  const volta = partesLocais(tz, new Date(ms));
  if (volta.data !== `${m[1]}-${m[2]}-${m[3]}`) return null; // por exemplo 31 de fevereiro
  return new Date(ms);
}

function formatarLocal(date, tz) {
  return new Date(date).toLocaleString('pt-PT', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' });
}

// ---------------------------------------------------------------- texto
function limpar(v, max) {
  return String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

/** Tira marcas de markdown (o agente fala em texto simples). */
function semMarkdown(t) {
  return String(t || '').replace(/\*\*?|__|`|^#+\s*/gm, '').trim();
}

/** Primeiras n frases de um texto. */
function limitarFrases(texto, n) {
  const t = semMarkdown(texto).replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const frases = t.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || [t];
  return frases.slice(0, n).map((f) => f.trim()).join(' ');
}

/** Só aceita caminhos internos da app (evita abrir sites externos a partir de uma notificação). */
function urlSegura(url) {
  const u = String(url || '/').trim();
  return /^\/(?!\/)[\w\-./?=&%#]*$/.test(u) && u.length <= 300 ? u : '/';
}

/** Guarda só os cabeçalhos de limites da Groq. */
function limparCabecalhos(h) {
  const out = {};
  const ler = (k, v) => {
    const kk = String(k).toLowerCase();
    if ((kk.startsWith('x-ratelimit-') || kk === 'retry-after') && Object.keys(out).length < 20) out[kk] = String(v).slice(0, 100);
  };
  if (!h) return out;
  if (typeof h.forEach === 'function' && typeof h.get === 'function') h.forEach((v, k) => ler(k, v));
  else if (typeof h === 'object') for (const [k, v] of Object.entries(h)) ler(k, v);
  return out;
}

// ---------------------------------------------------------------- CSV
function celulaCsv(v) {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // impede fórmulas ao abrir no Excel ou no Sheets
  if (/[";\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
/** CSV com separador ";" (o que o Excel em português espera) e BOM para os acentos. */
function paraCsv(colunas, linhas) {
  return '\ufeff' + [colunas.join(';'), ...linhas.map((l) => colunas.map((c) => celulaCsv(l[c])).join(';'))].join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------- quotas
/** Cálculo puro das quotas do dia: percentagens, alertas e quantos minutos de conversa de voz ainda cabem. */
function avaliarQuota({ hoje = [], cabecalhos = [], cfg }) {
  const limites = cfg.ger_limites_dia || {};
  const porModelo = {};
  for (const r of hoje) {
    const m = (porModelo[r.modelo] ||= { modelo: r.modelo, tipo: r.tipo, chamadas: 0, tokens: 0, segundos: 0, caracteres: 0 });
    m.chamadas += Number(r.chamadas || 0);
    m.tokens += Number(r.tokens_in || 0) + Number(r.tokens_out || 0);
    m.segundos += Number(r.segundos_cobrados || 0);
    m.caracteres += Number(r.caracteres || 0);
    if (r.tipo !== 'chat') m.tipo = r.tipo;
  }
  for (const modelo of Object.keys(limites)) {
    porModelo[modelo] ||= { modelo, tipo: /whisper/i.test(modelo) ? 'stt' : /orpheus|tts/i.test(modelo) ? 'tts' : 'chat', chamadas: 0, tokens: 0, segundos: 0, caracteres: 0 };
  }
  const cab = {};
  for (const c of cabecalhos) cab[c.modelo] = c;

  const medidas = [];
  for (const m of Object.values(porModelo)) {
    const lim = limites[m.modelo] || {};
    let pedidosUsados = m.chamadas;
    let pedidosLimite = lim.pedidos || 0;
    let fonte = 'contagem';
    const h = cab[m.modelo] && cab[m.modelo].hoje ? cab[m.modelo].cabecalhos || {} : {};
    const hl = Number(h['x-ratelimit-limit-requests']);
    const hr = Number(h['x-ratelimit-remaining-requests']);
    if (hl > 0 && Number.isFinite(hr)) { pedidosLimite = hl; pedidosUsados = Math.max(hl - hr, m.chamadas); fonte = 'groq'; }
    const add = (dim, usado, limite, f) => {
      if (limite > 0) medidas.push({ modelo: m.modelo, tipo: m.tipo, dim, usado, limite, pct: usado / limite, fonte: f });
    };
    add('pedidos', pedidosUsados, pedidosLimite, fonte);
    add('tokens', m.tokens, lim.tokens || 0, 'contagem');
    add('segundos', m.segundos, lim.segundos || 0, 'contagem');
    add('caracteres', m.caracteres, lim.caracteres || 0, 'contagem');
  }

  const NOMES = { pedidos: 'pedidos', tokens: 'tokens', segundos: 'segundos de áudio', caracteres: 'caracteres de voz' };
  const alertas = medidas
    .filter((x) => x.pct >= 0.8)
    .map((x) => ({
      chave: `q80:${x.modelo}:${x.dim}`,
      voz: x.tipo !== 'chat',
      texto: `${x.tipo === 'chat' ? 'IA' : 'Voz'}: ${Math.round(x.pct * 100)}% dos ${NOMES[x.dim]} de hoje em ${x.modelo} (${Math.round(x.usado)} de ${x.limite}).`,
    }));

  // Uma conversa de voz: cerca de 3 falas do dono por minuto; cada resposta tem 2 frases (cerca de 220 caracteres)
  // e o Falante da app pede uma síntese por frase.
  const minCfg = cfg.ger_voz_conversa_min || 10;
  const segPorFala = Math.max(Number(cfg.ger_voz_min_seg_pedido) || 0, 6);
  const resto = (tipo, dim) => {
    const ms = medidas.filter((x) => x.tipo === tipo && x.dim === dim);
    return ms.length ? Math.min(...ms.map((x) => x.limite - x.usado)) : Infinity;
  };
  const porMinuto = [
    resto('stt', 'segundos') / (3 * segPorFala),
    resto('stt', 'pedidos') / 3,
    resto('tts', 'caracteres') / (3 * 220),
    resto('tts', 'pedidos') / 6,
  ];
  const minutosVoz = Math.max(0, Math.floor(Math.min(...porMinuto)));
  const usouVoz = Object.values(porModelo).some((m) => m.tipo !== 'chat' && m.chamadas > 0);
  if (usouVoz && minutosVoz < minCfg) {
    alertas.push({
      chave: 'conversa',
      voz: true,
      texto: `A voz da Groq já não chega para uma conversa de ${minCfg} minutos hoje (cabem cerca de ${minutosVoz}). Quando a Groq recusar, a app passa para a voz do telemóvel.`,
    });
  }
  return { medidas, alertas, minutosVoz: Number.isFinite(minutosVoz) ? minutosVoz : null, conversaMin: minCfg };
}

// ---------------------------------------------------------------- cópias de segurança
const TABELAS_COPIA = ['leads', 'settings', 'messages', 'ger_etiquetas', 'ger_notas', 'ger_tarefas'];
const MAX_LINHAS = { leads: 50000, settings: 500, messages: 100000, ger_etiquetas: 50000, ger_notas: 50000, ger_tarefas: 50000 };
const COL_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** Verifica a estrutura de uma cópia (vinda da base ou de um ficheiro). Devolve uma mensagem de erro ou null. */
function validarCopia(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'A cópia não é um objeto JSON.';
  if (d.sistema !== 'prospectazap' || d.versao !== 1) return 'Este ficheiro não é uma cópia do ProspectaZap (versão 1).';
  for (const t of TABELAS_COPIA) {
    const v = d[t];
    if (v === undefined) continue;
    if (!Array.isArray(v)) return `A tabela ${t} não é uma lista.`;
    if (v.length > MAX_LINHAS[t]) return `A tabela ${t} tem linhas a mais.`;
    for (const linha of v) {
      if (!linha || typeof linha !== 'object' || Array.isArray(linha)) return `A tabela ${t} tem linhas inválidas.`;
      for (const k of Object.keys(linha)) if (!COL_RE.test(k)) return `A tabela ${t} tem uma coluna com nome inválido.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- migração
async function migrate(db) {
  await db(`
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS valor_aoa NUMERIC(14,2);
    CREATE TABLE IF NOT EXISTS ger_relatorios (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL,
      periodo TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'a_gerar',
      texto TEXT,
      resumo_falado TEXT,
      dados JSONB,
      lido BOOLEAN NOT NULL DEFAULT FALSE,
      tentativas INT NOT NULL DEFAULT 0,
      erro TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tipo, periodo)
    );
    CREATE TABLE IF NOT EXISTS ger_etiquetas (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      etiqueta TEXT NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (lead_id, etiqueta)
    );
    CREATE TABLE IF NOT EXISTS ger_notas (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      texto TEXT NOT NULL,
      autor TEXT NOT NULL DEFAULT 'app',
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ger_notas_lead_idx ON ger_notas(lead_id, id);
    CREATE TABLE IF NOT EXISTS ger_tarefas (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES leads(id) ON DELETE SET NULL,
      texto TEXT NOT NULL,
      vence_em TIMESTAMPTZ NOT NULL,
      feita BOOLEAN NOT NULL DEFAULT FALSE,
      notificada_em TIMESTAMPTZ,
      autor TEXT NOT NULL DEFAULT 'app',
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ger_tarefas_vence_idx ON ger_tarefas(vence_em) WHERE feita = FALSE AND notificada_em IS NULL;
    CREATE TABLE IF NOT EXISTS ger_push_subs (
      id SERIAL PRIMARY KEY,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      dispositivo TEXT,
      falhas INT NOT NULL DEFAULT 0,
      ultimo_ok TIMESTAMPTZ,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ger_notificacoes (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL,
      titulo TEXT,
      corpo TEXT,
      url TEXT,
      chave TEXT UNIQUE,
      canal TEXT,
      push_enviados INT NOT NULL DEFAULT 0,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ger_uso (
      dia DATE NOT NULL,
      modelo TEXT NOT NULL,
      tipo TEXT NOT NULL,
      chamadas INT NOT NULL DEFAULT 0,
      erros INT NOT NULL DEFAULT 0,
      tokens_in BIGINT NOT NULL DEFAULT 0,
      tokens_out BIGINT NOT NULL DEFAULT 0,
      segundos_audio NUMERIC(12,1) NOT NULL DEFAULT 0,
      segundos_cobrados NUMERIC(12,1) NOT NULL DEFAULT 0,
      caracteres BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (dia, modelo, tipo)
    );
    CREATE TABLE IF NOT EXISTS ger_limites (
      modelo TEXT PRIMARY KEY,
      cabecalhos JSONB,
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ger_backups (
      id SERIAL PRIMARY KEY,
      dia DATE UNIQUE,
      origem TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'a_criar',
      dados JSONB,
      tamanho INT,
      resumo JSONB,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

// ---------------------------------------------------------------- ferramentas do agente
const FERRAMENTAS = [
  {
    type: 'function',
    function: {
      name: 'ger_adicionar_nota',
      description: 'Guarda uma nota do Bruno sobre um lead (CRM). Usar quando ele pedir para anotar ou registar algo sobre um contacto. Indica lead_id ou lead_nome.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, lead_nome: { type: 'string' }, texto: { type: 'string' } },
        required: ['texto'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ger_criar_tarefa',
      description: 'Cria um lembrete para o Bruno (por exemplo "lembra-me de ligar ao Mukwa amanhã às 10"). vence_em é a data e hora de Luanda no formato YYYY-MM-DDTHH:MM, calculada a partir da data de agora. O lead é opcional. Na hora certa o Bruno recebe uma notificação. Não envia nada ao lead.',
      parameters: {
        type: 'object',
        properties: {
          texto: { type: 'string' }, vence_em: { type: 'string' }, lead_id: { type: 'integer' }, lead_nome: { type: 'string' },
        },
        required: ['texto', 'vence_em'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ger_etiquetar',
      description: 'Põe ou tira uma etiqueta curta num lead (por exemplo "escola", "voltar em janeiro"). remover=true tira a etiqueta.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, lead_nome: { type: 'string' }, etiqueta: { type: 'string' }, remover: { type: 'boolean' } },
        required: ['etiqueta'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ger_definir_valor',
      description: 'Define o valor potencial do negócio com um lead, em kwanzas (AOA). 0 apaga o valor.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, lead_nome: { type: 'string' }, valor_aoa: { type: 'number' } },
        required: ['valor_aoa'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ger_tarefas_pendentes',
      description: 'Lista os lembretes por fazer do Bruno (os atrasados primeiro). Usar quando ele perguntar o que tem para fazer.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ger_concluir_tarefa',
      description: 'Marca um lembrete como feito.',
      parameters: { type: 'object', properties: { tarefa_id: { type: 'integer' } }, required: ['tarefa_id'] },
    },
  },
];
const FERRAMENTAS_AUDITADAS = ['ger_adicionar_nota', 'ger_criar_tarefa', 'ger_etiquetar', 'ger_definir_valor', 'ger_concluir_tarefa'];
const NOMES_FERRAMENTAS = new Set(FERRAMENTAS.map((f) => f.function.name));

// ---------------------------------------------------------------- módulo
/**
 * deps: { db, pool, getSettings, setSetting, audit, groq, buildReport, sendWhatsApp, normalizePhone, C, webpush? }
 * webpush é opcional: sem ele tenta require('web-push'); se não existir, o push fica indisponível e usa-se o WhatsApp.
 */
function criarGerir(deps) {
  const { db, pool, getSettings, setSetting, audit, groq, buildReport, sendWhatsApp, normalizePhone, C } = deps;
  const tz = C.tz || 'Africa/Luanda';
  const env = deps.env || process.env;

  let cacheCfg = null;
  let cacheAte = 0;
  async function config() {
    if (cacheCfg && Date.now() < cacheAte) return cacheCfg;
    const s = await getSettings();
    const c = { ...PADROES };
    for (const k of Object.keys(PADROES)) if (s[k] !== undefined && s[k] !== null) c[k] = s[k];
    cacheCfg = c;
    cacheAte = Date.now() + 30000;
    return c;
  }
  const limparCacheConfig = () => { cacheCfg = null; };

  // ---------------- push
  let webpush = deps.webpush === undefined ? null : deps.webpush;
  if (deps.webpush === undefined) {
    try { webpush = require('web-push'); } catch { webpush = null; }
  }
  const vapid = {
    publica: (env.GER_VAPID_PUBLIC || '').trim(),
    privada: (env.GER_VAPID_PRIVATE || '').trim(),
    assunto: (env.GER_VAPID_SUBJECT || '').trim(),
  };
  let vapidPronto = false;
  function estadoPush() {
    const falta = [];
    if (!webpush) falta.push('biblioteca web-push (npm install no Railway)');
    if (!vapid.publica) falta.push('GER_VAPID_PUBLIC');
    if (!vapid.privada) falta.push('GER_VAPID_PRIVATE');
    if (!/^(mailto:|https:\/\/)/.test(vapid.assunto)) falta.push('GER_VAPID_SUBJECT (mailto:o-teu-email)');
    return { configurado: falta.length === 0, falta };
  }
  function prepararPush() {
    if (vapidPronto) return true;
    if (!estadoPush().configurado) return false;
    try {
      webpush.setVapidDetails(vapid.assunto, vapid.publica, vapid.privada);
      vapidPronto = true;
    } catch (e) {
      console.error('ger push vapid', e.message);
    }
    return vapidPronto;
  }

  async function enviarPushATodos(payload, urgente) {
    if (!prepararPush()) return 0;
    const { rows: subs } = await db('SELECT id, endpoint, p256dh, auth FROM ger_push_subs ORDER BY id');
    let ok = 0;
    for (const s of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 12 * 3600, urgency: urgente ? 'high' : 'normal' },
        );
        ok++;
        await db('UPDATE ger_push_subs SET falhas=0, ultimo_ok=now() WHERE id=$1', [s.id]);
      } catch (e) {
        const code = e && e.statusCode;
        if (code === 404 || code === 410) await db('DELETE FROM ger_push_subs WHERE id=$1', [s.id]);
        else await db('UPDATE ger_push_subs SET falhas=falhas+1 WHERE id=$1', [s.id]);
        console.error('ger push', code || '', (e && e.message) || '');
      }
    }
    return ok;
  }

  /**
   * Notifica o dono. Para as outras etapas: notificar(tipo, titulo, corpo, url, { chave, urgente }).
   * - chave (opcional): se já houve uma notificação com esta chave, não repete (útil para "avisa uma vez").
   * - Push primeiro; se nenhum dispositivo o receber, WhatsApp ao NOTIFY_NUMBER (se ger_whatsapp_alternativa).
   * - Com a Etapa D desligada não faz nada e devolve { ok:false, motivo }.
   * Nunca lança erro.
   */
  async function notificar(tipo, titulo, corpo, url, opcoes = {}) {
    try {
      const cfg = await config();
      if (!cfg.ger_ativo) return { ok: false, motivo: 'a Etapa D está desligada' };
      const t = limpar(tipo, 40).replace(/[^\w-]/g, '_') || 'geral';
      const tit = limpar(titulo, 80) || 'ProspectaZap';
      const cor = limpar(corpo, 300);
      const u = urlSegura(url);
      const chave = opcoes.chave ? limpar(opcoes.chave, 200) : null;
      const { rows } = await db(
        `INSERT INTO ger_notificacoes(tipo, titulo, corpo, url, chave) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT (chave) DO NOTHING RETURNING id`, [t, tit, cor, u, chave]);
      if (!rows.length) return { ok: true, duplicada: true };
      const id = rows[0].id;
      const push = await enviarPushATodos({ tipo: t, titulo: tit, corpo: cor, url: u, id }, opcoes.urgente === true);
      let whatsapp = false;
      if (push === 0 && cfg.ger_whatsapp_alternativa !== false && C.notifyNumber) {
        const numero = normalizePhone(C.notifyNumber);
        if (numero) {
          try {
            await sendWhatsApp(numero, cor ? `${tit}: ${cor}` : tit);
            whatsapp = true;
          } catch (e) {
            console.error('ger notificar whatsapp', e.message);
          }
        }
      }
      const canal = push ? 'push' : whatsapp ? 'whatsapp' : 'nenhum';
      await db('UPDATE ger_notificacoes SET canal=$1, push_enviados=$2 WHERE id=$3', [canal, push, id]);
      return { ok: push > 0 || whatsapp, push, whatsapp, id };
    } catch (e) {
      console.error('ger notificar', e.message);
      return { ok: false, motivo: e.message };
    }
  }

  /**
   * Chamado pelo raiseAlert existente. Devolve true se a Etapa D tratou o aviso (e o raiseAlert não deve
   * mandar o WhatsApp antigo); false se está desligada, para tudo ficar como antes.
   */
  async function aoAlerta(lead, kind, reason) {
    try {
      const cfg = await config();
      if (!cfg.ger_ativo) return false;
      if (C.testNumber && lead.phone === C.testNumber) return true; // o número de teste não gera avisos (como antes)
      const titulo = { quente: 'Lead quente', indicacao: 'Nova indicação', rascunho: 'Resposta à espera de aprovação', consulta: 'Consulta', proposta: 'Proposta à espera de aprovação', followup: 'Follow-up sem resposta', material: 'Material sugerido' }[kind] || 'Pede atendimento humano';
      const corpo = `${lead.name || lead.phone} (${lead.business || 'sem ramo'}). ${reason || ''}`.trim();
      await notificar(kind === 'quente' ? 'lead_quente' : 'pede_humano', titulo, corpo, '/', { urgente: true });
      return true;
    } catch (e) {
      console.error('ger aoAlerta', e.message);
      return false;
    }
  }

  // ---------------- uso e quotas
  let ultimaVerificacao = 0;
  async function registarUso(e) {
    const cfg = await config();
    if (!cfg.ger_ativo) return { ok: true, ignorado: true };
    const modelo = MODELO_RE.test(String(e.modelo || '')) ? String(e.modelo) : 'desconhecido';
    const tipo = ['chat', 'stt', 'tts'].includes(e.tipo) ? e.tipo : 'chat';
    const num = (v, max) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
    const erro = Number(e.estado) >= 400 ? 1 : 0;
    const segundos = num(e.segundos, 3600);
    const cobrados = tipo === 'stt' && !erro ? Math.max(segundos, Number(cfg.ger_voz_min_seg_pedido) || 0) : 0;
    const caracteres = tipo === 'tts' && !erro ? Math.round(num(e.caracteres, 100000)) : 0;
    await db(
      `INSERT INTO ger_uso(dia, modelo, tipo, chamadas, erros, tokens_in, tokens_out, segundos_audio, segundos_cobrados, caracteres)
       VALUES((now() AT TIME ZONE $1)::date, $2, $3, 1, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (dia, modelo, tipo) DO UPDATE SET
         chamadas = ger_uso.chamadas + 1, erros = ger_uso.erros + EXCLUDED.erros,
         tokens_in = ger_uso.tokens_in + EXCLUDED.tokens_in, tokens_out = ger_uso.tokens_out + EXCLUDED.tokens_out,
         segundos_audio = ger_uso.segundos_audio + EXCLUDED.segundos_audio,
         segundos_cobrados = ger_uso.segundos_cobrados + EXCLUDED.segundos_cobrados,
         caracteres = ger_uso.caracteres + EXCLUDED.caracteres`,
      [tz, modelo, tipo, erro, Math.round(num(e.tokens_in, 1e7)), Math.round(num(e.tokens_out, 1e7)), segundos, cobrados, caracteres]);
    const cab = limparCabecalhos(e.cabecalhos);
    if (Object.keys(cab).length) {
      await db(
        `INSERT INTO ger_limites(modelo, cabecalhos, atualizado_em) VALUES($1,$2::jsonb,now())
         ON CONFLICT (modelo) DO UPDATE SET cabecalhos=EXCLUDED.cabecalhos, atualizado_em=now()`,
        [modelo, JSON.stringify(cab)]);
    }
    if (Date.now() - ultimaVerificacao > 60000 || e.verificarJa) {
      ultimaVerificacao = Date.now();
      await verificarQuotas();
    }
    return { ok: true };
  }

  /** Para o groq() do server.js: regista sem atrasar nem partir a chamada. */
  function registarChat(modelo, usage, headers, estado) {
    registarUso({
      modelo, tipo: 'chat', estado: estado || 200,
      tokens_in: usage && usage.prompt_tokens, tokens_out: usage && usage.completion_tokens,
      cabecalhos: limparCabecalhos(headers),
    }).catch((err) => console.error('ger uso', err.message));
  }

  async function dadosUso() {
    const cfg = await config();
    const { rows: hoje } = await db('SELECT * FROM ger_uso WHERE dia = (now() AT TIME ZONE $1)::date ORDER BY tipo, modelo', [tz]);
    const { rows: cabecalhos } = await db(
      `SELECT modelo, cabecalhos, atualizado_em,
              (atualizado_em AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date AS hoje
       FROM ger_limites ORDER BY modelo`, [tz]);
    const { rows: semana } = await db(
      `SELECT dia::text AS dia, tipo, sum(chamadas)::int AS chamadas, sum(tokens_in + tokens_out)::bigint AS tokens,
              sum(segundos_cobrados)::float AS segundos, sum(caracteres)::bigint AS caracteres
       FROM ger_uso WHERE dia > (now() AT TIME ZONE $1)::date - 7 GROUP BY dia, tipo ORDER BY dia DESC, tipo`, [tz]);
    return { hoje, cabecalhos, semana, limites: cfg.ger_limites_dia, avaliacao: avaliarQuota({ hoje, cabecalhos, cfg }) };
  }

  async function verificarQuotas() {
    const cfg = await config();
    if (!cfg.ger_ativo) return [];
    const { hoje, cabecalhos } = await dadosUso();
    const { alertas } = avaliarQuota({ hoje, cabecalhos, cfg });
    const dia = partesLocais(tz).data;
    for (const a of alertas) {
      await notificar(a.voz ? 'quota_voz' : 'quota_ia', a.voz ? 'Quota de voz' : 'Quota da IA', a.texto, '/', { chave: `uso:${dia}:${a.chave}` });
    }
    return alertas;
  }

  // ---------------- leads e CRM
  async function resolverLead(a) {
    const id = Number(a.lead_id);
    if (Number.isInteger(id) && id > 0) {
      const { rows } = await db('SELECT id, name, phone, business FROM leads WHERE id=$1', [id]);
      return rows.length ? { lead: rows[0] } : { error: 'lead não encontrado' };
    }
    const nome = limpar(a.lead_nome, 100);
    if (!nome) return { error: 'indica lead_id ou lead_nome' };
    const { rows } = await db(
      `SELECT id, name, phone, business FROM leads WHERE name ILIKE $1 OR business ILIKE $1 OR phone LIKE $1
       ORDER BY last_inbound_at DESC NULLS LAST, id DESC LIMIT 5`, ['%' + nome.replace(/[%_\\]/g, '') + '%']);
    if (!rows.length) return { error: `não encontrei nenhum lead com "${nome}"` };
    if (rows.length > 1) {
      return {
        error: 'há vários leads com esse nome; pergunta ao Bruno qual é',
        varios_resultados: rows.map((l) => ({ id: l.id, nome: l.name, ramo: l.business })),
      };
    }
    return { lead: rows[0] };
  }

  async function adicionarNota(leadId, texto, autor) {
    const t = limpar(texto, 2000);
    if (!t) return { error: 'a nota está vazia' };
    const { rows } = await db('INSERT INTO ger_notas(lead_id, texto, autor) VALUES($1,$2,$3) RETURNING id, criado_em', [leadId, t, autor]);
    return { ok: true, nota_id: rows[0].id };
  }

  async function etiquetar(leadId, etiqueta, remover) {
    const e = limpar(etiqueta, 40).toLowerCase();
    if (!e) return { error: 'a etiqueta está vazia' };
    if (remover) {
      const r = await db('DELETE FROM ger_etiquetas WHERE lead_id=$1 AND etiqueta=$2', [leadId, e]);
      return { ok: true, removida: r.rowCount > 0, etiqueta: e };
    }
    const { rows } = await db('SELECT count(*)::int AS n FROM ger_etiquetas WHERE lead_id=$1', [leadId]);
    if (rows[0].n >= 20) return { error: 'este lead já tem 20 etiquetas' };
    await db('INSERT INTO ger_etiquetas(lead_id, etiqueta) VALUES($1,$2) ON CONFLICT DO NOTHING', [leadId, e]);
    return { ok: true, etiqueta: e };
  }

  async function definirValor(leadId, valor) {
    const v = Number(valor);
    if (!Number.isFinite(v) || v < 0 || v > 1e12) return { error: 'valor inválido (kwanzas, entre 0 e 1 bilião)' };
    await db('UPDATE leads SET valor_aoa=$1 WHERE id=$2', [v === 0 ? null : Math.round(v * 100) / 100, leadId]);
    return { ok: true, valor_aoa: v === 0 ? null : v };
  }

  async function criarTarefa({ texto, vence_em, lead_id }, autor) {
    const t = limpar(texto, 500);
    if (!t) return { error: 'o lembrete está vazio' };
    const quando = localParaUtc(vence_em, tz);
    if (!quando) return { error: 'vence_em tem de ser YYYY-MM-DDTHH:MM (hora de Luanda)' };
    if (quando.getTime() < Date.now() - 60000) return { error: 'essa hora já passou; pergunta ao Bruno para quando quer o lembrete' };
    if (quando.getTime() > Date.now() + 400 * 86400000) return { error: 'a data está demasiado longe (máximo cerca de um ano)' };
    const { rows: c } = await db('SELECT count(*)::int AS n FROM ger_tarefas WHERE feita=FALSE');
    if (c[0].n >= 500) return { error: 'há 500 lembretes por fazer; conclui alguns primeiro' };
    const { rows } = await db(
      'INSERT INTO ger_tarefas(lead_id, texto, vence_em, autor) VALUES($1,$2,$3,$4) RETURNING id',
      [lead_id || null, t, quando, autor]);
    return { ok: true, tarefa_id: rows[0].id, texto: t, vence_em_luanda: formatarLocal(quando, tz) };
  }

  async function tarefasPendentes(limite = 30) {
    const { rows } = await db(
      `SELECT t.id, t.texto, t.vence_em, t.lead_id, l.name AS lead_nome, (t.vence_em < now()) AS atrasada
       FROM ger_tarefas t LEFT JOIN leads l ON l.id = t.lead_id
       WHERE t.feita = FALSE ORDER BY t.vence_em LIMIT $1`, [limite]);
    return rows;
  }

  async function concluirTarefa(id) {
    const r = await db('UPDATE ger_tarefas SET feita=TRUE WHERE id=$1 AND feita=FALSE', [id]);
    return r.rowCount ? { ok: true } : { error: 'lembrete não encontrado ou já feito' };
  }

  async function crmDoLead(leadId) {
    const { rows: l } = await db('SELECT id, name, phone, business, valor_aoa FROM leads WHERE id=$1', [leadId]);
    if (!l.length) return null;
    const [et, no, ta] = await Promise.all([
      db('SELECT etiqueta FROM ger_etiquetas WHERE lead_id=$1 ORDER BY etiqueta', [leadId]),
      db('SELECT id, texto, autor, criado_em FROM ger_notas WHERE lead_id=$1 ORDER BY id DESC LIMIT 50', [leadId]),
      db('SELECT id, texto, vence_em, feita FROM ger_tarefas WHERE lead_id=$1 ORDER BY feita, vence_em LIMIT 50', [leadId]),
    ]);
    return {
      lead: { ...l[0], valor_aoa: l[0].valor_aoa === null ? null : Number(l[0].valor_aoa) },
      etiquetas: et.rows.map((r) => r.etiqueta),
      notas: no.rows,
      tarefas: ta.rows,
    };
  }

  /** Executa uma ferramenta ger_*. Devolve undefined se o nome não for desta etapa. */
  async function executarFerramenta(name, a, _ctx) {
    if (!NOMES_FERRAMENTAS.has(name)) return undefined;
    const cfg = await config();
    if (!cfg.ger_ativo) return { error: 'As funções de gestão (Etapa D) estão desligadas. O Bruno pode ligá-las no Perfil.' };
    const args = a && typeof a === 'object' && !Array.isArray(a) ? a : {};
    if (name === 'ger_tarefas_pendentes') {
      const rows = await tarefasPendentes(20);
      return { tarefas: rows.map((t) => ({ id: t.id, texto: t.texto, quando: formatarLocal(t.vence_em, tz), atrasada: t.atrasada, lead: t.lead_nome })) };
    }
    if (name === 'ger_concluir_tarefa') {
      const id = Number(args.tarefa_id);
      return Number.isInteger(id) && id > 0 ? concluirTarefa(id) : { error: 'tarefa_id inválido' };
    }
    if (name === 'ger_criar_tarefa') {
      let leadId = null;
      if (args.lead_id || args.lead_nome) {
        const r = await resolverLead(args);
        if (r.error) return r;
        leadId = r.lead.id;
      }
      return criarTarefa({ texto: args.texto, vence_em: args.vence_em, lead_id: leadId }, 'agente');
    }
    const r = await resolverLead(args);
    if (r.error) return r;
    if (name === 'ger_adicionar_nota') return adicionarNota(r.lead.id, args.texto, 'agente');
    if (name === 'ger_etiquetar') return etiquetar(r.lead.id, args.etiqueta, args.remover === true);
    if (name === 'ger_definir_valor') return definirValor(r.lead.id, args.valor_aoa);
    return { error: 'ferramenta desconhecida' };
  }

  // ---------------- tarefas vencidas
  async function avisarTarefasVencidas() {
    // Reclama as tarefas de forma atómica: cada uma só é marcada (e avisada) uma vez, mesmo com reinícios.
    const { rows } = await db(
      `UPDATE ger_tarefas SET notificada_em = now()
       WHERE id IN (SELECT id FROM ger_tarefas WHERE feita=FALSE AND notificada_em IS NULL AND vence_em <= now()
                    ORDER BY vence_em LIMIT 20 FOR UPDATE SKIP LOCKED)
       RETURNING id, texto, lead_id`);
    for (const t of rows) {
      let corpo = t.texto;
      if (t.lead_id) {
        const { rows: l } = await db('SELECT name, phone FROM leads WHERE id=$1', [t.lead_id]);
        if (l.length) corpo = `${t.texto} (${l[0].name || l[0].phone})`;
      }
      await notificar('tarefa_vencida', 'Lembrete', corpo, '/', { chave: `tarefa:${t.id}`, urgente: true });
    }
    return rows.length;
  }

  // ---------------- relatórios
  const SISTEMA_RELATORIO = `És o analista comercial do Bruno (KwanzaTECH) na app ProspectaZap. Recebes os dados reais de um período e escreves o relatório com esta estrutura:
Resumo: 2 frases com o essencial.
Números: envios, respostas, leads por interesse e a fila.
Prioridades: os leads que precisam do Bruno agora (nome, porquê e a ação sugerida), começando pelos quentes e pelos alertas por ver, e os lembretes atrasados.
Padrões: o que os dados mostram (ramos que respondem melhor, fases onde as conversas travam, leads a esfriar).
Recomendações: 2 ou 3 ações concretas e realistas.
Usa só os dados recebidos. Se um dado não existir, di-lo; nunca inventes números nem tires conclusões com poucos casos sem avisar que a amostra é pequena.
Português de Angola, texto simples, sem markdown, sem asteriscos, sem emojis, rótulos simples como "Resumo:".
Devolve só JSON: {"relatorio": "texto completo", "resumo_falado": "no máximo 6 frases curtas para ser ouvido, com os números por extenso"}.`;

  const SISTEMA_MATINAL = `És o agente de vendas do Bruno (KwanzaTECH). Escreve o resumo da manhã para ele ouvir enquanto se prepara: no máximo 6 frases curtas, português de Angola, sem markdown, sem listas, sem emojis, números por extenso. Diz o que aconteceu ontem, quem precisa dele hoje e os lembretes do dia. Usa só os dados recebidos. Devolve só JSON: {"resumo_falado": "..."}.`;

  async function dadosCrm() {
    const { rows: t } = await db(
      `SELECT count(*) FILTER (WHERE vence_em < now())::int AS atrasadas,
              count(*) FILTER (WHERE vence_em >= now() AND vence_em < now() + interval '24 hours')::int AS proximas_24h
       FROM ger_tarefas WHERE feita=FALSE`);
    const { rows: v } = await db(
      `SELECT coalesce(interest,'sem avaliacao') AS interesse, count(*)::int AS leads, coalesce(sum(valor_aoa),0)::float AS valor_aoa
       FROM leads WHERE valor_aoa IS NOT NULL AND status NOT IN ('opted_out','cancelled') GROUP BY 1`);
    const proximas = await tarefasPendentes(10);
    return {
      lembretes: t[0],
      proximos_lembretes: proximas.map((x) => ({ texto: x.texto, quando: formatarLocal(x.vence_em, tz), lead: x.lead_nome, atrasado: x.atrasada })),
      valor_em_aberto_por_interesse: v,
    };
  }

  async function pedirIA(sistema, dados) {
    const m = await groq(
      [{ role: 'system', content: sistema }, { role: 'user', content: JSON.stringify(dados).slice(0, 24000) }],
      { json: true, temperature: 0.3 });
    const bruto = String((m && m.content) || '').trim();
    try {
      const o = JSON.parse(bruto.replace(/^```(json)?|```$/g, ''));
      return { relatorio: semMarkdown(o.relatorio || ''), resumo: limitarFrases(o.resumo_falado || o.relatorio || '', 6) };
    } catch {
      return { relatorio: semMarkdown(bruto), resumo: limitarFrases(bruto, 6) };
    }
  }

  async function preencherRelatorio(id, tipo) {
    try {
      let texto = '';
      let resumo = '';
      let dados;
      if (tipo === 'matinal') {
        dados = { ontem: await buildReport('ontem'), crm: await dadosCrm() };
        const r = await pedirIA(SISTEMA_MATINAL, dados);
        resumo = r.resumo;
        texto = r.resumo;
      } else {
        dados = { ...(await buildReport(tipo === 'semanal' ? 'semana' : 'hoje')), crm: await dadosCrm() };
        const r = await pedirIA(SISTEMA_RELATORIO, dados);
        texto = r.relatorio;
        resumo = r.resumo;
      }
      if (!texto) throw new Error('a IA devolveu um relatório vazio');
      const dadosJson = JSON.stringify(dados);
      await db(
        `UPDATE ger_relatorios SET estado='pronto', texto=$1, resumo_falado=$2, dados=$3::jsonb, erro=NULL, atualizado_em=now() WHERE id=$4`,
        [texto, resumo, dadosJson.length > 500000 ? '{}' : dadosJson, id]);
      if (tipo !== 'matinal') {
        const titulo = tipo === 'semanal' ? 'Relatório semanal pronto' : 'Relatório do dia pronto';
        await notificar('relatorio_pronto', titulo, limitarFrases(resumo, 2), `/?ger_relatorio=${id}`, { chave: `relatorio:${id}` });
        const cfg = await config();
        if (cfg.ger_relatorio_whatsapp && C.notifyNumber) {
          const n = normalizePhone(C.notifyNumber);
          if (n) await sendWhatsApp(n, `${titulo}\n\n${texto}`.slice(0, 3500)).catch((e) => console.error('ger relatorio whatsapp', e.message));
        }
      }
      return { id, estado: 'pronto' };
    } catch (e) {
      await db(
        `UPDATE ger_relatorios SET estado='erro', tentativas=tentativas+1, erro=$1, atualizado_em=now() WHERE id=$2`,
        [String(e.message).slice(0, 300), id]);
      console.error('ger relatorio', e.message);
      return { id, estado: 'erro', erro: e.message };
    }
  }

  /** Reclama o relatório (tipo, período) com uma chave única. Se já existir, não faz nada: é isto que impede repetições. */
  async function gerarRelatorio(tipo, periodo) {
    const { rows } = await db(
      `INSERT INTO ger_relatorios(tipo, periodo, estado) VALUES($1,$2,'a_gerar') ON CONFLICT (tipo, periodo) DO NOTHING RETURNING id`,
      [tipo, periodo]);
    if (!rows.length) return null;
    return preencherRelatorio(rows[0].id, tipo);
  }

  async function retentarRelatorios() {
    const { rows } = await db(
      `UPDATE ger_relatorios SET estado='a_gerar', atualizado_em=now()
       WHERE id IN (SELECT id FROM ger_relatorios
                    WHERE (estado='erro' AND tentativas < 3 AND atualizado_em < now() - interval '10 minutes')
                       OR (estado='a_gerar' AND atualizado_em < now() - interval '15 minutes')
                    ORDER BY id LIMIT 2 FOR UPDATE SKIP LOCKED)
       RETURNING id, tipo`);
    for (const r of rows) await preencherRelatorio(r.id, r.tipo);
  }

  async function resumoMatinal() {
    const hoje = partesLocais(tz).data;
    const sel = () => db("SELECT id, estado, resumo_falado FROM ger_relatorios WHERE tipo='matinal' AND periodo=$1", [hoje]);
    let { rows } = await sel();
    if (!rows.length) {
      await gerarRelatorio('matinal', hoje);
      ({ rows } = await sel());
    } else if (rows[0].estado === 'erro') {
      await db("UPDATE ger_relatorios SET estado='a_gerar', atualizado_em=now() WHERE id=$1 AND estado='erro'", [rows[0].id]);
      await preencherRelatorio(rows[0].id, 'matinal');
      ({ rows } = await sel());
    }
    const r = rows[0];
    if (!r || r.estado !== 'pronto') return { error: 'Não consegui preparar o resumo agora. Tenta daqui a pouco.' };
    return { texto: r.resumo_falado };
  }

  // ---------------- cópias de segurança
  async function recolherCopia() {
    const q = async (sql, p) => (await db(sql, p || [])).rows;
    return {
      sistema: 'prospectazap',
      versao: 1,
      criado_em: new Date().toISOString(),
      leads: await q('SELECT * FROM leads ORDER BY id LIMIT 50000'),
      settings: await q('SELECT key, value FROM settings ORDER BY key LIMIT 500'),
      messages: await q(
        `SELECT * FROM messages WHERE direction IN ('in','out') AND created_at > now() - interval '180 days'
         ORDER BY id DESC LIMIT 30000`),
      ger_etiquetas: await q('SELECT * FROM ger_etiquetas ORDER BY id LIMIT 50000'),
      ger_notas: await q('SELECT * FROM ger_notas ORDER BY id LIMIT 50000'),
      ger_tarefas: await q('SELECT * FROM ger_tarefas ORDER BY id LIMIT 50000'),
    };
  }

  function resumoDaCopia(d) {
    const o = {};
    for (const t of TABELAS_COPIA) o[t] = Array.isArray(d[t]) ? d[t].length : 0;
    return o;
  }

  async function guardarCopia(id, dados) {
    const json = JSON.stringify(dados);
    await db("UPDATE ger_backups SET estado='pronto', dados=$1::jsonb, tamanho=$2, resumo=$3::jsonb WHERE id=$4",
      [json, Buffer.byteLength(json), JSON.stringify(resumoDaCopia(dados)), id]);
    // fica só com as 7 mais recentes
    await db(`DELETE FROM ger_backups WHERE id NOT IN (SELECT id FROM ger_backups ORDER BY criado_em DESC, id DESC LIMIT 7)`);
  }

  /** origem 'auto' usa o dia como chave única (uma por dia, mesmo com reinícios); 'manual' cria sempre uma nova. */
  async function criarCopia(origem, dia) {
    const { rows } = await db(
      `INSERT INTO ger_backups(dia, origem) VALUES($1,$2) ON CONFLICT (dia) DO NOTHING RETURNING id`,
      [origem === 'auto' ? dia : null, origem]);
    if (!rows.length) return null;
    const id = rows[0].id;
    try {
      await guardarCopia(id, await recolherCopia());
      return { id };
    } catch (e) {
      await db("UPDATE ger_backups SET estado='erro', resumo=$1::jsonb WHERE id=$2", [JSON.stringify({ erro: String(e.message).slice(0, 200) }), id]);
      throw e;
    }
  }

  async function importarCopia(dados) {
    const erro = validarCopia(dados);
    if (erro) return { error: erro };
    const { rows } = await db("INSERT INTO ger_backups(dia, origem) VALUES(NULL,'ficheiro') RETURNING id");
    await guardarCopia(rows[0].id, dados);
    return { ok: true, id: rows[0].id, resumo: resumoDaCopia(dados) };
  }

  async function colunasDe(cli, tabela) {
    const { rows } = await cli.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [tabela]);
    return new Set(rows.map((r) => r.column_name));
  }

  async function lerCopia(id) {
    const { rows } = await db("SELECT dados FROM ger_backups WHERE id=$1 AND estado='pronto'", [id]);
    return rows.length ? rows[0].dados : null;
  }

  /** O que o restauro faria: só conta linhas que ainda não existem. Não altera nada. */
  async function preverRestauro(dados) {
    const erro = validarCopia(dados);
    if (erro) return { error: erro };
    const novos = {};
    for (const t of TABELAS_COPIA) {
      const linhas = dados[t] || [];
      if (!linhas.length) { novos[t] = 0; continue; }
      if (t === 'settings') {
        const chaves = linhas.map((l) => String(l.key));
        const { rows } = await db('SELECT count(*)::int AS n FROM settings WHERE key = ANY($1)', [chaves]);
        novos[t] = linhas.length - rows[0].n;
      } else {
        const ids = linhas.map((l) => Number(l.id)).filter(Number.isInteger);
        const { rows } = await db(`SELECT count(*)::int AS n FROM ${t} WHERE id = ANY($1::int[])`, [ids]);
        novos[t] = ids.length - rows[0].n;
      }
    }
    const pendentes = (dados.leads || []).filter((l) => l.status === 'pending').length;
    return { novos, leads_pendentes_que_voltam_cancelados: pendentes };
  }

  /**
   * Restauro ADITIVO numa transação: insere só o que falta (ON CONFLICT DO NOTHING), nunca apaga nem
   * altera linhas existentes. Leads restaurados que estavam na fila voltam como 'cancelled' para não
   * serem enviados sem o dono decidir.
   */
  async function restaurar(dados) {
    const erro = validarCopia(dados);
    if (erro) return { error: erro };
    if (!pool) return { error: 'restauro indisponível: falta o pool da base de dados' };
    const cli = await pool.connect();
    const inseridos = {};
    try {
      await cli.query('BEGIN');
      for (const t of TABELAS_COPIA) {
        let linhas = Array.isArray(dados[t]) ? dados[t] : [];
        if (!linhas.length) { inseridos[t] = 0; continue; }
        if (t === 'leads') {
          linhas = linhas.map((l) => (l.status === 'pending'
            ? { ...l, status: 'cancelled', error: 'Restaurado de uma cópia: revê antes de voltar a pôr na fila.' }
            : l));
        }
        const existentes = await colunasDe(cli, t);
        const nomes = new Set();
        for (const l of linhas) for (const k of Object.keys(l)) if (COL_RE.test(k) && existentes.has(k)) nomes.add(k);
        const cols = [...nomes];
        if (!cols.length) { inseridos[t] = 0; continue; }
        const lista = cols.map((c) => `"${c}"`).join(', ');
        let total = 0;
        for (let i = 0; i < linhas.length; i += 500) {
          const lote = linhas.slice(i, i + 500).map((l) => {
            const o = {};
            for (const c of cols) if (l[c] !== undefined) o[c] = l[c];
            return o;
          });
          // linhas que apontam para um lead que não existe (nem na base nem na cópia) ficam de fora em vez de partir o restauro
          const soComLead = nomes.has('lead_id') ? ' WHERE r.lead_id IS NULL OR EXISTS (SELECT 1 FROM leads WHERE leads.id = r.lead_id)' : '';
          const r = await cli.query(
            `INSERT INTO ${t} (${lista}) SELECT ${lista} FROM json_populate_recordset(NULL::${t}, $1::json) AS r${soComLead} ON CONFLICT DO NOTHING`,
            [JSON.stringify(lote)]);
          total += r.rowCount;
        }
        inseridos[t] = total;
        if (existentes.has('id')) {
          await cli.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), GREATEST((SELECT max(id) FROM ${t}), 1))`);
        }
      }
      await cli.query('COMMIT');
      return { ok: true, inseridos };
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => {});
      return { error: 'O restauro falhou e nada foi alterado: ' + String(e.message).slice(0, 200) };
    } finally {
      cli.release();
    }
  }

  // Confirmação do restauro em dois passos: a previsão devolve um código que só serve para essa cópia durante 10 minutos.
  const codigosRestauro = new Map();
  function novoCodigo(backupId) {
    const agora = Date.now();
    for (const [k, v] of codigosRestauro) if (v.expira < agora) codigosRestauro.delete(k);
    const codigo = crypto.randomBytes(16).toString('hex');
    codigosRestauro.set(codigo, { backupId, expira: agora + 10 * 60000 });
    return codigo;
  }
  function usarCodigo(codigo, backupId) {
    const v = codigosRestauro.get(String(codigo || ''));
    if (!v || v.backupId !== backupId || v.expira < Date.now()) return false;
    codigosRestauro.delete(String(codigo));
    return true;
  }

  // ---------------- exportação CSV
  async function exportarCsv(tipo) {
    if (tipo === 'leads') {
      const { rows } = await db(
        `SELECT l.id, l.name AS nome, l.phone AS telefone, l.business AS ramo, l.status AS estado, l.interest AS interesse,
                l.stage AS fase, l.valor_aoa, l.sent_at AS enviado_em, l.last_inbound_at AS ultima_resposta, l.created_at AS criado_em,
                (SELECT string_agg(etiqueta, ', ' ORDER BY etiqueta) FROM ger_etiquetas e WHERE e.lead_id = l.id) AS etiquetas,
                l.memory AS dossier
         FROM leads l ORDER BY l.id LIMIT 50000`);
      return paraCsv(['id', 'nome', 'telefone', 'ramo', 'estado', 'interesse', 'fase', 'valor_aoa', 'etiquetas', 'enviado_em', 'ultima_resposta', 'criado_em', 'dossier'], rows);
    }
    if (tipo === 'conversas') {
      const { rows } = await db(
        `SELECT m.id, m.lead_id, l.name AS nome, l.phone AS telefone, m.direction AS direcao, m.source AS origem, m.body AS texto, m.created_at AS data
         FROM messages m JOIN leads l ON l.id = m.lead_id WHERE m.direction IN ('in','out') ORDER BY m.lead_id, m.id LIMIT 50000`);
      return paraCsv(['id', 'lead_id', 'nome', 'telefone', 'direcao', 'origem', 'texto', 'data'], rows);
    }
    if (tipo === 'notas') {
      const { rows } = await db(
        `SELECT n.id, n.lead_id, l.name AS nome, n.texto, n.autor, n.criado_em FROM ger_notas n JOIN leads l ON l.id = n.lead_id ORDER BY n.id LIMIT 50000`);
      return paraCsv(['id', 'lead_id', 'nome', 'texto', 'autor', 'criado_em'], rows);
    }
    return null;
  }

  // ---------------- agendador (a cada minuto)
  let aCorrer = false;
  async function cadaMinuto() {
    if (aCorrer) return;
    aCorrer = true;
    try {
      const cfg = await config();
      if (!cfg.ger_ativo) return;
      const agora = partesLocais(tz);
      const passos = [
        () => avisarTarefasVencidas(),
        async () => {
          if (agora.hhmm >= cfg.ger_relatorio_hora) await gerarRelatorio('diario', agora.data);
          if (cfg.ger_relatorio_semanal && agora.diaSemana === 5 && agora.hhmm >= cfg.ger_relatorio_hora) {
            await gerarRelatorio('semanal', semanaIso(agora.data));
          }
          await retentarRelatorios();
        },
        async () => {
          if (cfg.ger_backup_ativo && agora.hhmm >= cfg.ger_backup_hora) await criarCopia('auto', agora.data);
        },
      ];
      for (const p of passos) {
        try { await p(); } catch (e) { console.error('ger cron', e.message); }
      }
    } catch (e) {
      console.error('ger cron', e.message);
    } finally {
      aCorrer = false;
    }
  }

  // ---------------- rotas (montar em /api/ger DEPOIS da verificação do x-app-token)
  function router(express) {
    const r = express.Router();
    const w = (fn) => (req, res, next) => fn(req, res, next).catch((e) => {
      console.error('ger rota', e.message);
      res.status(500).json({ error: 'Erro interno na Etapa D.' });
    });
    const idDe = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 2147483647 ? n : null; };
    const corpo = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

    // configuração e push funcionam mesmo desligado (é aqui que se liga)
    r.get('/config', w(async (_req, res) => {
      const { rows } = await db('SELECT count(*)::int AS n FROM ger_push_subs');
      res.json({ config: await config(), push: { ...estadoPush(), subscricoes: rows[0].n }, notificar_whatsapp: !!C.notifyNumber });
    }));
    r.post('/config', w(async (req, res) => {
      const v = validarConfig(corpo(req));
      if (v.erros.length) return res.status(400).json({ error: v.erros.join('; ') });
      for (const [k, val] of Object.entries(v.valores)) await setSetting(k, val);
      limparCacheConfig();
      await audit('app', 'ger_config', v.valores, { ok: true });
      res.json({ ok: true, config: await config() });
    }));
    r.get('/push/chave', w(async (_req, res) => {
      const e = estadoPush();
      if (!e.configurado) return res.status(409).json({ error: 'Push por configurar: falta ' + e.falta.join(', ') + '.' });
      res.json({ chave: vapid.publica });
    }));
    r.post('/push/gerar-chaves', w(async (_req, res) => {
      if (!webpush) return res.status(409).json({ error: 'Falta a biblioteca web-push no backend.' });
      if (vapid.publica && vapid.privada) return res.status(409).json({ error: 'As chaves VAPID já estão configuradas no Railway.' });
      const k = webpush.generateVAPIDKeys();
      await audit('app', 'ger_gerar_chaves_vapid', {}, { ok: true }); // a chave privada nunca vai para a auditoria
      res.json({ GER_VAPID_PUBLIC: k.publicKey, GER_VAPID_PRIVATE: k.privateKey });
    }));
    r.post('/push/subscrever', w(async (req, res) => {
      const b = corpo(req);
      const endpoint = String(b.endpoint || '');
      const keys = b.keys && typeof b.keys === 'object' ? b.keys : {};
      const b64 = /^[A-Za-z0-9_-]{8,200}={0,2}$/;
      if (!/^https:\/\/[^\s]{10,1000}$/.test(endpoint) || !b64.test(String(keys.p256dh || '')) || !b64.test(String(keys.auth || ''))) {
        return res.status(400).json({ error: 'Subscrição inválida.' });
      }
      const { rows } = await db('SELECT count(*)::int AS n FROM ger_push_subs');
      if (rows[0].n >= 10) return res.status(409).json({ error: 'Já há 10 dispositivos com notificações. Desliga algum primeiro.' });
      await db(
        `INSERT INTO ger_push_subs(endpoint, p256dh, auth, dispositivo) VALUES($1,$2,$3,$4)
         ON CONFLICT (endpoint) DO UPDATE SET p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth, dispositivo=EXCLUDED.dispositivo, falhas=0`,
        [endpoint, keys.p256dh, keys.auth, limpar(b.dispositivo, 120)]);
      await audit('app', 'ger_push_subscrever', { dispositivo: limpar(b.dispositivo, 120) }, { ok: true });
      res.json({ ok: true });
    }));
    r.post('/push/cancelar', w(async (req, res) => {
      const endpoint = String(corpo(req).endpoint || '').slice(0, 1100);
      const x = await db('DELETE FROM ger_push_subs WHERE endpoint=$1', [endpoint]);
      await audit('app', 'ger_push_cancelar', {}, { removidas: x.rowCount });
      res.json({ ok: true, removidas: x.rowCount });
    }));

    // daqui para baixo, só com a Etapa D ligada
    r.use(w(async (_req, res, next) => {
      const cfg = await config();
      if (!cfg.ger_ativo) return res.status(409).json({ error: 'A gestão (Etapa D) está desligada. Liga-a no Perfil.', desligado: true });
      next();
    }));

    r.post('/push/teste', w(async (_req, res) => {
      res.json(await notificar('teste', 'Teste do ProspectaZap', 'As notificações estão a funcionar.', '/'));
    }));
    r.get('/notificacoes', w(async (_req, res) => {
      const { rows } = await db('SELECT id, tipo, titulo, corpo, canal, criado_em FROM ger_notificacoes ORDER BY id DESC LIMIT 30');
      res.json(rows);
    }));

    // início e relatórios
    r.get('/inicio', w(async (_req, res) => {
      const { rows: rel } = await db(
        `SELECT id, tipo, periodo, resumo_falado, criado_em FROM ger_relatorios
         WHERE estado='pronto' AND lido=FALSE AND tipo IN ('diario','semanal') ORDER BY id DESC LIMIT 1`);
      const { rows: t } = await db(
        `SELECT count(*) FILTER (WHERE vence_em < now())::int AS atrasadas,
                count(*) FILTER (WHERE (vence_em AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date)::int AS hoje
         FROM ger_tarefas WHERE feita=FALSE`, [tz]);
      res.json({ relatorio: rel[0] || null, tarefas: t[0] });
    }));
    r.get('/relatorios', w(async (_req, res) => {
      const { rows } = await db(
        `SELECT id, tipo, periodo, estado, lido, criado_em, left(resumo_falado, 300) AS resumo FROM ger_relatorios
         WHERE tipo IN ('diario','semanal') ORDER BY id DESC LIMIT 60`);
      res.json(rows);
    }));
    r.get('/relatorios/:id', w(async (req, res) => {
      const id = idDe(req.params.id);
      if (!id) return res.status(400).json({ error: 'id inválido' });
      const { rows } = await db('SELECT id, tipo, periodo, estado, texto, resumo_falado, lido, criado_em, erro FROM ger_relatorios WHERE id=$1', [id]);
      if (!rows.length) return res.status(404).json({ error: 'relatório não encontrado' });
      res.json(rows[0]);
    }));
    r.post('/relatorios/:id/lido', w(async (req, res) => {
      const id = idDe(req.params.id);
      if (!id) return res.status(400).json({ error: 'id inválido' });
      await db('UPDATE ger_relatorios SET lido=TRUE WHERE id=$1', [id]);
      res.json({ ok: true });
    }));
    r.post('/relatorios/gerar', w(async (req, res) => {
      const tipo = corpo(req).tipo === 'semanal' ? 'semanal' : 'diario';
      const agora = partesLocais(tz);
      const periodo = tipo === 'semanal' ? semanaIso(agora.data) : agora.data;
      const r1 = await gerarRelatorio(tipo, periodo);
      const { rows } = await db('SELECT id, estado FROM ger_relatorios WHERE tipo=$1 AND periodo=$2', [tipo, periodo]);
      await audit('app', 'ger_gerar_relatorio', { tipo, periodo }, rows[0] || null);
      res.json({ ...(rows[0] || {}), novo: !!r1 });
    }));
    r.post('/resumo-matinal', w(async (_req, res) => {
      const r1 = await resumoMatinal();
      if (r1.error) return res.status(503).json(r1);
      res.json(r1);
    }));

    // CRM
    r.get('/leads/:id/crm', w(async (req, res) => {
      const id = idDe(req.params.id);
      const d = id && (await crmDoLead(id));
      if (!d) return res.status(404).json({ error: 'lead não encontrado' });
      res.json(d);
    }));
    const comLead = (fn, acao) => w(async (req, res) => {
      const id = idDe(req.params.id);
      if (!id) return res.status(400).json({ error: 'id inválido' });
      const { rows } = await db('SELECT id FROM leads WHERE id=$1', [id]);
      if (!rows.length) return res.status(404).json({ error: 'lead não encontrado' });
      const out = await fn(id, corpo(req));
      await audit('app', acao, { lead_id: id, ...corpo(req) }, out);
      res.status(out.error ? 400 : 200).json(out);
    });
    r.post('/leads/:id/notas', comLead((id, b) => adicionarNota(id, b.texto, 'app'), 'ger_adicionar_nota'));
    r.post('/leads/:id/etiquetas', comLead((id, b) => etiquetar(id, b.etiqueta, b.remover === true), 'ger_etiquetar'));
    r.post('/leads/:id/valor', comLead((id, b) => definirValor(id, b.valor_aoa), 'ger_definir_valor'));
    r.get('/tarefas', w(async (_req, res) => res.json(await tarefasPendentes(100))));
    r.post('/tarefas', w(async (req, res) => {
      const b = corpo(req);
      const leadId = b.lead_id === undefined || b.lead_id === null ? null : idDe(b.lead_id);
      if (b.lead_id && !leadId) return res.status(400).json({ error: 'lead_id inválido' });
      if (leadId) {
        const { rows } = await db('SELECT id FROM leads WHERE id=$1', [leadId]);
        if (!rows.length) return res.status(404).json({ error: 'lead não encontrado' });
      }
      const out = await criarTarefa({ texto: b.texto, vence_em: b.vence_em, lead_id: leadId }, 'app');
      await audit('app', 'ger_criar_tarefa', b, out);
      res.status(out.error ? 400 : 200).json(out);
    }));
    r.post('/tarefas/:id/feita', w(async (req, res) => {
      const id = idDe(req.params.id);
      if (!id) return res.status(400).json({ error: 'id inválido' });
      const out = await concluirTarefa(id);
      await audit('app', 'ger_concluir_tarefa', { tarefa_id: id }, out);
      res.status(out.error ? 404 : 200).json(out);
    }));

    // exportação
    r.get('/exportar/:tipo', w(async (req, res) => {
      const csv = await exportarCsv(String(req.params.tipo));
      if (csv === null) return res.status(400).json({ error: 'tipo de exportação inválido (leads, conversas ou notas)' });
      await audit('app', 'ger_exportar', { tipo: req.params.tipo }, { bytes: Buffer.byteLength(csv) });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="prospectazap-${req.params.tipo}.csv"`);
      res.send(csv);
    }));

    // cópias de segurança
    r.get('/backups', w(async (_req, res) => {
      const { rows } = await db('SELECT id, dia, origem, estado, tamanho, resumo, criado_em FROM ger_backups ORDER BY criado_em DESC, id DESC LIMIT 7');
      res.json(rows);
    }));
    r.post('/backups/agora', w(async (_req, res) => {
      const out = await criarCopia('manual', null);
      await audit('app', 'ger_copia_manual', {}, out);
      res.json({ ok: true, ...out });
    }));
    r.get('/backups/:id/descarregar', w(async (req, res) => {
      const id = idDe(req.params.id);
      const dados = id && (await lerCopia(id));
      if (!dados) return res.status(404).json({ error: 'cópia não encontrada' });
      await audit('app', 'ger_descarregar_copia', { id }, { ok: true });
      res.setHeader('Content-Disposition', `attachment; filename="prospectazap-copia-${id}.json"`);
      res.json(dados);
    }));
    r.post('/backups/importar', w(async (req, res) => {
      const out = await importarCopia(corpo(req).dados);
      await audit('app', 'ger_importar_copia', {}, out);
      res.status(out.error ? 400 : 200).json(out);
    }));
    r.post('/backups/:id/previsao', w(async (req, res) => {
      const id = idDe(req.params.id);
      const dados = id && (await lerCopia(id));
      if (!dados) return res.status(404).json({ error: 'cópia não encontrada' });
      const p = await preverRestauro(dados);
      if (p.error) return res.status(400).json(p);
      res.json({ ...p, codigo: novoCodigo(id) });
    }));
    r.post('/backups/:id/restaurar', w(async (req, res) => {
      const id = idDe(req.params.id);
      const b = corpo(req);
      if (!id) return res.status(400).json({ error: 'id inválido' });
      if (b.confirmar !== true || !usarCodigo(b.codigo, id)) {
        return res.status(400).json({ error: 'Restauro não confirmado. Pede primeiro a previsão e confirma no ecrã (o código vale 10 minutos).' });
      }
      const dados = await lerCopia(id);
      if (!dados) return res.status(404).json({ error: 'cópia não encontrada' });
      const out = await restaurar(dados);
      await audit('app', 'ger_restaurar_copia', { id }, out);
      res.status(out.error ? 500 : 200).json(out);
    }));

    // uso
    r.get('/uso', w(async (_req, res) => res.json(await dadosUso())));
    r.post('/uso', w(async (req, res) => {
      const b = corpo(req);
      if (!['stt', 'tts'].includes(b.tipo)) return res.status(400).json({ error: 'tipo inválido' });
      res.json(await registarUso({ ...b, verificarJa: false }));
    }));

    return r;
  }

  return {
    migrate: () => migrate(db),
    router,
    cadaMinuto,
    notificar,
    aoAlerta,
    registarChat,
    registarUso,
    verificarQuotas,
    executarFerramenta,
    ferramentas: FERRAMENTAS,
    ferramentasAuditadas: FERRAMENTAS_AUDITADAS,
    // expostos para testes
    _interno: { gerarRelatorio, criarCopia, restaurar, preverRestauro, avisarTarefasVencidas, limparCacheConfig, config },
  };
}

module.exports = {
  criarGerir,
  migrate,
  PADROES,
  LIMITES_GRATUITOS,
  FERRAMENTAS,
  // funções puras (testadas em test/gerir-puro.test.js)
  validarConfig,
  partesLocais,
  semanaIso,
  localParaUtc,
  limitarFrases,
  urlSegura,
  limparCabecalhos,
  paraCsv,
  celulaCsv,
  avaliarQuota,
  validarCopia,
};
