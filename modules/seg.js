'use strict';
/**
 * ETAPA B - SEGURANCA DO NUMERO (prefixo seg_)
 *
 * Ficheiro novo. Nao altera nada do server.js: liga-se pelos pontos descritos em INTEGRACAO.md.
 *
 * Duas camadas:
 *  1) Funcoes PURAS (sem base de dados, sem rede, sem relogio escondido): rampa, limite efetivo,
 *     risco, similaridade, jitter, bloqueio, palavras. Sao as "guardas" e tem testes unitarios.
 *  2) create(deps): servico que usa a base de dados, as settings e a IA do server.js.
 *
 * Regras que este modulo cumpre:
 *  - tudo o que e novo vem DESLIGADO (seg_ativo = false e uma chave por funcao);
 *  - nunca retoma a fila sozinho (este ficheiro nunca poe queue_paused a falso);
 *  - nunca aumenta um limite definido pelo dono (o limite efetivo e sempre <= daily_limit);
 *  - a lista de bloqueio vale sempre que tiver entradas (e o dono que as cria; vazia nao muda nada).
 */

// ---------------------------------------------------------------- constantes e defaults
const NIVEIS = ['baixo', 'medio', 'alto'];
const nivelNum = (n) => Math.max(0, NIVEIS.indexOf(n));
const nivelMax = (a, b) => (nivelNum(b) > nivelNum(a) ? b : a);

const LIMIARES_DEFAULT = Object.freeze({
  falhas_medio: 3,            // falhas de envio da WAHA em 24 h
  falhas_alto: 10,
  seguidas_alto: 10,          // falhas seguidas (sem nenhum envio bem-sucedido pelo meio)
  naoquero_medio: 0.05,       // saidas ("nao quero", parar...) sobre enviados
  naoquero_alto: 0.10,
  naoquero_min_enviados: 20,  // abaixo disto a taxa nao conta (poucos dados)
  denuncias_medio: 1,         // leads distintos com palavras de denuncia/irritacao em 24 h
  denuncias_alto: 3,
  sementrega_medio: 0.3,      // enviados sem confirmacao de entrega (so se a WAHA enviar acks)
  sementrega_alto: 0.6,
  sementrega_min_envios: 10,
});

const DEFAULTS = Object.freeze({
  seg_ativo: false,
  seg_aquecimento_ativo: false,
  seg_rampa: [10, 20, 30, 40],
  seg_aquecimento_inicio: null,       // 'AAAA-MM-DD' (hora de Luanda); vazio = comeca no 1.o envio
  seg_aquecimento_parado_dias: 7,
  seg_monitor_ativo: false,
  seg_limiares: LIMIARES_DEFAULT,
  seg_variacao_ativo: false,
  seg_variacao_limiar: 0.8,
  seg_sem_links_primeira: false,
  seg_limites_ativo: false,
  seg_max_por_hora: 6,
  seg_jitter_pct: 20,
  seg_dias_ativos: [1, 2, 3, 4, 5],   // 0 = domingo ... 6 = sabado
  seg_palavras_saida: [],
  seg_palavras_denuncia: ['spam', 'denunciar', 'denuncia', 'bloquear', 'bloqueei', 'parem', 'assedio', 'irritante', 'chatice'],
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function num(v, def, min, max) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
function listaInts(v, def, min, max, maxLen) {
  if (!Array.isArray(v) || !v.length) return def.slice();
  const out = [];
  for (const x of v.slice(0, maxLen)) {
    const n = Number(x);
    if (!Number.isInteger(n) || n < min || n > max) return def.slice();
    out.push(n);
  }
  return out;
}
function listaTextos(v, def, maxLen = 50, maxChars = 40) {
  if (!Array.isArray(v)) return def.slice();
  return v.filter((x) => typeof x === 'string' && x.trim().length >= 2 && x.trim().length <= maxChars)
    .map((x) => x.trim()).slice(0, maxLen);
}

/** Le a configuracao seg_ das settings, com valores validados. Chaves em falta usam o default (desligado). */
function configDe(s = {}) {
  const ativo = s.seg_ativo === true;
  const lim = { ...LIMIARES_DEFAULT };
  if (isObj(s.seg_limiares)) {
    for (const k of Object.keys(LIMIARES_DEFAULT)) {
      if (k in s.seg_limiares) lim[k] = num(s.seg_limiares[k], LIMIARES_DEFAULT[k], 0, 100000);
    }
  }
  return {
    ativo,
    aquecimento: ativo && s.seg_aquecimento_ativo === true,
    monitor: ativo && s.seg_monitor_ativo === true,
    variacao: ativo && s.seg_variacao_ativo === true,
    semLinks: ativo && s.seg_sem_links_primeira === true,
    limites: ativo && s.seg_limites_ativo === true,
    rampa: listaInts(s.seg_rampa, DEFAULTS.seg_rampa, 1, 200, 14),
    paradoDias: Math.round(num(s.seg_aquecimento_parado_dias, 7, 1, 60)),
    limiares: lim,
    limiar: num(s.seg_variacao_limiar, 0.8, 0.3, 0.99),
    maxPorHora: Math.round(num(s.seg_max_por_hora, 6, 1, 60)),
    jitterPct: num(s.seg_jitter_pct, 20, 0, 50),
    diasAtivos: listaInts(s.seg_dias_ativos, DEFAULTS.seg_dias_ativos, 0, 6, 7),
    palavrasSaida: listaTextos(s.seg_palavras_saida, []),
    palavrasDenuncia: listaTextos(s.seg_palavras_denuncia, DEFAULTS.seg_palavras_denuncia),
  };
}

// ---------------------------------------------------------------- datas (fuso de Luanda)
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
function dataISO(date, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function diasEntre(aISO, bISO) {
  const [ya, ma, da] = aISO.split('-').map(Number);
  const [yb, mb, db_] = bISO.split('-').map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db_) - Date.UTC(ya, ma - 1, da)) / 86400000);
}
const SEMANA = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function diaSemana(date, tz) {
  const w = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(date);
  return SEMANA[w];
}
function diaAtivo(date, tz, diasAtivos) {
  return diasAtivos.includes(diaSemana(date, tz));
}

// ---------------------------------------------------------------- 1. aquecimento (puro)
/**
 * Rampa: dia 1 usa rampa[0], dia 2 usa rampa[1]... depois do fim mantem o ultimo valor.
 * Recomeca (dia 1 = hoje) se o ultimo envio foi ha MAIS de paradoDias dias.
 * Sem data de inicio, o dia 1 e hoje.
 */
function calcularRampa({ rampa, inicio, hoje, ultimoEnvio, paradoDias }) {
  const r = Array.isArray(rampa) && rampa.length ? rampa : DEFAULTS.seg_rampa;
  let ini = typeof inicio === 'string' && ISO_RE.test(inicio) ? inicio : null;
  let recomecou = false;
  if (!ini) ini = hoje;
  else if (typeof ultimoEnvio === 'string' && ISO_RE.test(ultimoEnvio) && diasEntre(ultimoEnvio, hoje) > paradoDias) {
    ini = hoje;
    recomecou = true;
  }
  const dia = Math.max(1, diasEntre(ini, hoje) + 1);
  const limite = r[Math.min(dia, r.length) - 1];
  return { dia, limite, inicio: ini, mudou: ini !== inicio, recomecou };
}

/**
 * Limite efetivo = minimo entre o limite do dono e a rampa; depois, se o risco for medio, 50%.
 * NUNCA devolve mais do que o limite do dono.
 */
function limiteEfetivo({ diario, rampa = null, fator = 1 }) {
  const d = Number.isFinite(diario) && diario > 0 ? Math.floor(diario) : 0;
  let l = d;
  if (rampa !== null && rampa !== undefined) l = Math.min(l, Math.floor(rampa));
  if (fator < 1 && l > 0) l = Math.max(1, Math.floor(l * fator));
  return Math.max(0, Math.min(l, d));
}

// ---------------------------------------------------------------- 5. limites finos (puro)
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Fator entre 1-pct/100 e 1+pct/100, determinista para a mesma semente (a hora do ultimo envio). */
function jitterFactor(seed, pct) {
  if (!pct) return 1;
  const r = mulberry32(Math.floor(Number(seed) % 2147483647) || 1)();
  return 1 + ((r * 2 - 1) * pct) / 100;
}
function intervaloComJitter(baseMin, seed, pct) {
  return Math.max(60000, Math.round(baseMin * 60000 * jitterFactor(seed, pct)));
}

// ---------------------------------------------------------------- texto (puro)
function normalizar(t) {
  return String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
function tokens(t) {
  return normalizar(t).replace(/https?:\/\/\S+/g, ' url ').split(/[^a-z0-9]+/).filter(Boolean);
}
function shingles(t, k = 3) {
  const w = tokens(t);
  if (!w.length) return new Set();
  if (w.length < k) return new Set([w.join(' ')]);
  const s = new Set();
  for (let i = 0; i + k <= w.length; i++) s.add(w.slice(i, i + k).join(' '));
  return s;
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
function similaridade(a, b, k = 3) {
  return jaccard(shingles(a, k), shingles(b, k));
}
/** Maior similaridade entre o texto e uma lista de textos recentes. */
function maxSimilaridade(texto, recentes, k = 3) {
  const sa = shingles(texto, k);
  let valor = 0;
  let indice = -1;
  (recentes || []).forEach((r, i) => {
    const v = jaccard(sa, shingles(r, k));
    if (v > valor) { valor = v; indice = i; }
  });
  return { valor, indice };
}
const LINK_RE = /(https?:\/\/\S+|www\.\S+|\b(?:wa\.me|bit\.ly|t\.me)\/\S+)/gi;
const temLinks = (t) => { LINK_RE.lastIndex = 0; return LINK_RE.test(String(t || '')); };
function listaLinks(t) {
  return (String(t || '').match(LINK_RE) || []).map((x) => x.replace(/[.,;:!?)]+$/, ''));
}
function removerLinks(t) {
  return String(t || '').replace(LINK_RE, '').replace(/[ \t]{2,}/g, ' ').replace(/ +([,.;:!?])/g, '$1')
    .replace(/\n{3,}/g, '\n\n').trim();
}
/** Todos os links do original continuam no candidato. */
function mantemLinks(original, candidato) {
  const c = String(candidato || '');
  return listaLinks(original).every((l) => c.includes(l));
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function regexPalavras(lista) {
  const ps = (lista || []).map((x) => normalizar(x).trim()).filter((x) => x.length >= 2 && x.length <= 40).map(escRe);
  if (!ps.length) return null;
  return new RegExp('(?<![a-z0-9])(?:' + ps.join('|') + ')(?![a-z0-9])', 'i');
}
function contemPalavra(texto, lista) {
  const re = regexPalavras(lista);
  return !!re && re.test(normalizar(texto));
}

// ---------------------------------------------------------------- 4. bloqueio (puro)
const TIPOS_BLOQUEIO = ['telefone', 'prefixo', 'ramo'];
/** Valida e normaliza uma entrada. normalizePhone e o do server.js. */
function normalizarBloqueio({ tipo, valor }, normalizePhone) {
  if (!TIPOS_BLOQUEIO.includes(tipo)) return { erro: 'tipo tem de ser telefone, prefixo ou ramo' };
  if (typeof valor !== 'string' || !valor.trim() || valor.length > 80) return { erro: 'valor em falta ou demasiado longo' };
  if (tipo === 'telefone') {
    const p = normalizePhone(valor);
    return p ? { tipo, valor: p } : { erro: 'numero de telefone invalido' };
  }
  if (tipo === 'prefixo') {
    let d = valor.replace(/\D/g, '');
    if (d.startsWith('00')) d = d.slice(2);
    if (d.length < 3 || d.length > 13) return { erro: 'o prefixo precisa de 3 a 13 digitos, com indicativo (ex.: 244923)' };
    return { tipo, valor: d };
  }
  const r = normalizar(valor).trim();
  if (r.length < 3 || r.length > 60) return { erro: 'o ramo precisa de 3 a 60 letras' };
  return { tipo, valor: r };
}
/** Devolve a primeira entrada que apanha o contacto, ou null. */
function corresponde(entradas, { phone, business }) {
  const p = String(phone || '');
  const b = normalizar(business || '');
  for (const e of entradas || []) {
    if (e.tipo === 'telefone' && p === e.valor) return e;
    if (e.tipo === 'prefixo' && p.startsWith(e.valor)) return e;
    if (e.tipo === 'ramo' && b && b.includes(e.valor)) return e;
  }
  return null;
}
const textoBloqueio = (e) => `bloqueado pela lista de bloqueio (${e.tipo}: ${e.valor})${e.motivo ? ' - ' + e.motivo : ''}; nao envio`;

// ---------------------------------------------------------------- 2. risco (puro)
const RE_WAHA = /^(waha\b|fetch failed)|\b(econn\w*|etimedout|enotfound|socket|network|timeout|aborted|terminated)\b/i;
/** So conta como falha da WAHA o erro que vem da WAHA ou da rede, nao erros da IA. */
function ehFalhaWaha(msg) {
  const m = String(msg || '');
  if (/^groq\b/i.test(m)) return false;
  return RE_WAHA.test(m);
}
/** eventos: [{t: ms, ok: bool}] (envios bem-sucedidos e falhas). Conta as falhas no fim da sequencia. */
function falhasSeguidas(eventos) {
  const ord = [...(eventos || [])].sort((a, b) => a.t - b.t);
  let n = 0;
  for (let i = ord.length - 1; i >= 0 && !ord[i].ok; i--) n++;
  return n;
}
/** Classifica uma mensagem recebida. */
function classificarEntrada(texto, { stopRe, palavrasSaida, palavrasDenuncia }) {
  const t = String(texto || '');
  return {
    saida: (stopRe ? stopRe.test(t) : false) || contemPalavra(t, palavrasSaida),
    denuncia: contemPalavra(t, palavrasDenuncia),
  };
}
/**
 * m = { falhas24h, seguidas, enviados24h, enviados7d, saidas24h, saidas7d, denuncias24h, denuncias7d,
 *       semEntrega: null | { enviados, sem } }
 * Devolve { nivel, motivos[] } com o pior nivel encontrado.
 */
function avaliarRisco(m, L = LIMIARES_DEFAULT) {
  const motivos = [];
  let nivel = 'baixo';
  const reg = (metrica, valor, limiar, n, texto) => { motivos.push({ metrica, valor, limiar, nivel: n, texto }); nivel = nivelMax(nivel, n); };
  const v = (x) => (Number.isFinite(x) ? x : 0);
  const pct = (x) => `${Math.round(x * 1000) / 10}%`;

  if (v(m.seguidas) >= L.seguidas_alto) {
    reg('falhas_seguidas', m.seguidas, L.seguidas_alto, 'alto', `${m.seguidas} falhas de envio seguidas`);
  }
  if (v(m.falhas24h) >= L.falhas_alto) reg('falhas_24h', m.falhas24h, L.falhas_alto, 'alto', `${m.falhas24h} falhas de envio em 24 horas`);
  else if (v(m.falhas24h) >= L.falhas_medio) reg('falhas_24h', m.falhas24h, L.falhas_medio, 'medio', `${m.falhas24h} falhas de envio em 24 horas`);

  for (const [jan, env, sai] of [['24h', v(m.enviados24h), v(m.saidas24h)], ['7d', v(m.enviados7d), v(m.saidas7d)]]) {
    if (env < L.naoquero_min_enviados) continue;
    const taxa = sai / env;
    if (taxa >= L.naoquero_alto) reg('naoquero_' + jan, taxa, L.naoquero_alto, 'alto', `${pct(taxa)} dos enviados pediram para sair (${jan})`);
    else if (taxa >= L.naoquero_medio) reg('naoquero_' + jan, taxa, L.naoquero_medio, 'medio', `${pct(taxa)} dos enviados pediram para sair (${jan})`);
  }

  if (v(m.denuncias24h) >= L.denuncias_alto) reg('denuncias_24h', m.denuncias24h, L.denuncias_alto, 'alto', `${m.denuncias24h} contactos com palavras de denuncia ou irritacao em 24 horas`);
  else if (v(m.denuncias24h) >= L.denuncias_medio) reg('denuncias_24h', m.denuncias24h, L.denuncias_medio, 'medio', `${m.denuncias24h} contacto(s) com palavras de denuncia ou irritacao em 24 horas`);

  if (m.semEntrega && v(m.semEntrega.enviados) >= L.sementrega_min_envios) {
    const taxa = v(m.semEntrega.sem) / m.semEntrega.enviados;
    if (taxa >= L.sementrega_alto) reg('sem_entrega', taxa, L.sementrega_alto, 'alto', `${pct(taxa)} das mensagens sem entrega confirmada`);
    else if (taxa >= L.sementrega_medio) reg('sem_entrega', taxa, L.sementrega_medio, 'medio', `${pct(taxa)} das mensagens sem entrega confirmada`);
  }
  return { nivel, motivos };
}
/**
 * Decide o que fazer depois de avaliar. NUNCA devolve "retomar": so o dono retoma.
 */
function decidirAcoes({ nivelAnterior, nivelNovo, filaPausada }) {
  const ant = NIVEIS.includes(nivelAnterior) ? nivelAnterior : 'baixo';
  return {
    pausar: nivelNovo === 'alto' && !filaPausada,
    alertar: nivelNum(nivelNovo) > nivelNum(ant) && nivelNovo !== 'baixo',
    desceu: nivelNum(nivelNovo) < nivelNum(ant),
    fator: nivelNovo === 'baixo' ? 1 : 0.5,
  };
}
/** Janelas de contagem: nunca antes do marco (momento em que o dono retomou a fila). */
function janelas(agora, marco) {
  const m = marco ? new Date(marco).getTime() : 0;
  return {
    desde24: new Date(Math.max(agora - 24 * 3600000, m)),
    desde7: new Date(Math.max(agora - 7 * 86400000, m)),
  };
}
function idDeEnvio(resp) {
  if (!resp || typeof resp !== 'object') return null;
  const id = resp.id;
  if (typeof id === 'string') return id.slice(0, 200);
  if (id && typeof id._serialized === 'string') return id._serialized.slice(0, 200);
  return null;
}

// ---------------------------------------------------------------- servico
function create(deps) {
  const { db, getSettings, setSetting, audit, groq, normalizePhone, C } = deps;
  const log = deps.log || console;
  const STOP_RE = deps.stopRe || null;

  // ---- migracao idempotente
  async function migrate() { return migrateDb(db); }

  // ---- registos (so quando seg_ativo; escrevem apenas nas tabelas seg_)
  async function registarEnvio(leadId, resp) {
    try {
      if (!configDe(await getSettings()).ativo) return;
      await db('INSERT INTO seg_eventos(tipo, lead_id, wid) VALUES($1,$2,$3)', ['envio_ok', leadId || null, idDeEnvio(resp)]);
    } catch (e) { log.error('seg.registarEnvio', e.message); }
  }
  async function registarFalha(leadId, erro) {
    try {
      if (!configDe(await getSettings()).ativo) return;
      if (!ehFalhaWaha(erro && erro.message ? erro.message : erro)) return;
      await db('INSERT INTO seg_eventos(tipo, lead_id, detalhe) VALUES($1,$2,$3)',
        ['envio_falha', leadId || null, String(erro && erro.message ? erro.message : erro).slice(0, 300)]);
    } catch (e) { log.error('seg.registarFalha', e.message); }
  }
  async function registarAck(p) {
    try {
      if (!configDe(await getSettings()).ativo) return;
      const wid = idDeEnvio(p);
      const ack = Number(p && p.ack);
      if (!wid || !Number.isInteger(ack)) return;
      await db('INSERT INTO seg_eventos(tipo, wid, valor) VALUES($1,$2,$3)', ['ack', wid, ack]);
    } catch (e) { log.error('seg.registarAck', e.message); }
  }

  // ---- 1. aquecimento
  async function ultimoEnvioISO() {
    const { rows } = await db("SELECT max(created_at) AS t FROM messages WHERE direction='out'");
    return rows[0] && rows[0].t ? dataISO(new Date(rows[0].t), C.tz) : null;
  }
  /** Usado pelo tick(): { limite, diario, rampa, fator }. Com a seguranca desligada devolve exatamente o limite do dono. */
  async function limiteEfetivoHoje(dailyLimit, s, { persistir = true } = {}) {
    const sett = s || (await getSettings());
    const c = configDe(sett);
    const out = { limite: dailyLimit, diario: dailyLimit, rampa: null, fator: 1 };
    if (!c.ativo) return out;
    let rampaLimite = null;
    if (c.aquecimento) {
      const r = calcularRampa({
        rampa: c.rampa, inicio: sett.seg_aquecimento_inicio, hoje: dataISO(new Date(), C.tz),
        ultimoEnvio: await ultimoEnvioISO(), paradoDias: c.paradoDias,
      });
      if (persistir && r.mudou) {
        await setSetting('seg_aquecimento_inicio', r.inicio);
        if (r.recomecou) await audit('seg', 'seg_aquecimento_recomecou', { parado_mais_de_dias: c.paradoDias }, { inicio: r.inicio });
      }
      out.rampa = { dia: r.dia, limite: r.limite, inicio: r.inicio, recomecou: r.recomecou };
      rampaLimite = r.limite;
    }
    if (c.monitor && (sett.seg_nivel === 'medio' || sett.seg_nivel === 'alto')) out.fator = 0.5;
    out.limite = limiteEfetivo({ diario: dailyLimit, rampa: rampaLimite, fator: out.fator });
    return out;
  }

  // ---- 5. limites finos
  /** Intervalo em ms com variacao de +-pct% (determinista a partir da hora do ultimo envio). */
  async function intervaloMs(baseMin, last, s) {
    const c = configDe(s || (await getSettings()));
    if (!c.limites) return baseMin * 60000;
    return intervaloComJitter(baseMin, new Date(last).getTime(), c.jitterPct);
  }
  /** Dias da semana ativos e maximo por hora. true = pode enviar. */
  async function guardaExtra(s) {
    const c = configDe(s || (await getSettings()));
    if (!c.limites) return true;
    if (!diaAtivo(new Date(), C.tz, c.diasAtivos)) return false;
    const { rows } = await db("SELECT count(*)::int AS n FROM messages WHERE direction='out' AND source='campaign' AND created_at > now() - interval '1 hour'");
    return rows[0].n < c.maxPorHora;
  }

  // ---- 4. bloqueio
  async function listarBloqueios() {
    const { rows } = await db('SELECT id, tipo, valor, motivo, criado_em FROM seg_bloqueio ORDER BY id');
    return rows;
  }
  /** Texto do motivo se o contacto esta bloqueado, senao null. Vale SEMPRE (tabela vazia = nada muda). */
  async function bloqueioPara(contacto, lista) {
    const e = corresponde(lista || (await listarBloqueios()), contacto || {});
    return e ? textoBloqueio(e) : null;
  }
  /** Para o sendLead: se estiver bloqueado e for prospeccao automatica, cancela o lead (nao fica a travar a fila). */
  async function guardaLead(lead, source) {
    const motivo = await bloqueioPara({ phone: lead.phone, business: lead.business });
    if (!motivo) return null;
    if (source === 'campaign') {
      await db("UPDATE leads SET status='cancelled', error=$2 WHERE id=$1 AND status='pending'", [lead.id, motivo.slice(0, 300)]);
    }
    return motivo;
  }
  async function palavraSaida(texto) {
    return contemPalavra(texto, configDe(await getSettings()).palavrasSaida);
  }
  async function leadsAfetados(entrada) {
    const { rows } = await db("SELECT id, phone, business, status FROM leads");
    const lista = [entrada];
    const todos = rows.filter((l) => corresponde(lista, l));
    return { pendentes: todos.filter((l) => l.status === 'pending'), total: todos.length };
  }
  async function adicionarBloqueio(entrada, motivo) {
    const { rows } = await db(
      `INSERT INTO seg_bloqueio(tipo, valor, motivo) VALUES($1,$2,$3)
       ON CONFLICT (tipo, valor) DO UPDATE SET motivo = COALESCE(EXCLUDED.motivo, seg_bloqueio.motivo)
       RETURNING id, tipo, valor, motivo, criado_em`,
      [entrada.tipo, entrada.valor, motivo ? String(motivo).slice(0, 200) : null]);
    const af = await leadsAfetados(rows[0]);
    let cancelados = 0;
    if (af.pendentes.length) {
      const r = await db("UPDATE leads SET status='cancelled', error=$2 WHERE id = ANY($1::int[]) AND status='pending' RETURNING id",
        [af.pendentes.map((l) => l.id), textoBloqueio(rows[0]).slice(0, 300)]);
      cancelados = r.rows.length;
    }
    return { bloqueio: rows[0], leads_cancelados: cancelados, leads_abrangidos: af.total };
  }
  async function removerBloqueio(id) {
    const { rows } = await db('DELETE FROM seg_bloqueio WHERE id=$1 RETURNING id, tipo, valor', [id]);
    return rows[0] || null;
  }

  // ---- 3. variacao de texto
  async function reformular(texto, parecidos, semLinks) {
    const sys = 'Es o Bruno, da KwanzaTECH (Angola). Reescreve a mensagem de WhatsApp abaixo com o MESMO sentido e a mesma intencao, ' +
      'mas com palavras e estrutura de frases claramente diferentes, para nao parecer uma mensagem em massa. Regras: portugues de Angola, ' +
      'sem emojis, sem markdown, sem aumentar o tamanho, mantem o nome do contacto e os factos como estao, nao acrescentes precos, ' +
      'promessas nem factos novos' + (semLinks ? ', nao incluas links' : ', mantem os links exatamente como estao') + '. Devolve apenas o texto da mensagem.';
    const user = 'MENSAGEM:\n' + texto + (parecidos.length ? '\n\nMENSAGENS RECENTES A QUE NAO PODES FICAR PARECIDO:\n' + parecidos.map((p) => '- ' + String(p).slice(0, 300)).join('\n') : '');
    const m = await groq([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0.9 });
    return String((m && m.content) || '').trim().replace(/^"|"$/g, '');
  }
  /**
   * Chamado pelo sendLead antes de enviar. So atua na PRIMEIRA mensagem (lead ainda pendente).
   * Nunca lanca erro: se a IA falhar, envia o texto original.
   */
  async function prepararTexto(lead, texto) {
    try {
      const s = await getSettings();
      const c = configDe(s);
      if (!c.ativo || !texto || lead.status !== 'pending') return texto;
      let t = texto;
      if (c.semLinks && temLinks(t)) {
        const sem = removerLinks(t);
        if (sem.length >= 10) t = sem;
      }
      if (!c.variacao) return t;
      const { rows } = await db("SELECT body FROM messages WHERE direction='out' AND source IN ('campaign','manual') AND body IS NOT NULL ORDER BY id DESC LIMIT 30");
      const recentes = rows.map((r) => r.body);
      const inicial = maxSimilaridade(t, recentes);
      if (inicial.valor < c.limiar) return t;
      let melhor = { texto: t, sim: inicial.valor };
      let tentativas = 0;
      for (let i = 0; i < 2; i++) {
        tentativas++;
        const parecidos = recentes.filter((r) => similaridade(melhor.texto, r) >= c.limiar * 0.75).slice(0, 3);
        let novo = await reformular(t, parecidos, c.semLinks);
        if (c.semLinks) novo = removerLinks(novo);
        if (!novo || novo.length < 10) continue;
        if (!c.semLinks && !mantemLinks(t, novo)) continue;
        const sim = maxSimilaridade(novo, recentes).valor;
        if (sim < melhor.sim) melhor = { texto: novo, sim };
        if (sim < c.limiar) break;
      }
      const ficou = melhor.sim < c.limiar;
      await audit('seg', ficou ? 'seg_variacao_aplicada' : 'seg_variacao_insuficiente',
        { lead_id: lead.id, similaridade_inicial: Math.round(inicial.valor * 100) / 100, limiar: c.limiar, tentativas },
        { similaridade_final: Math.round(melhor.sim * 100) / 100, reformulada: melhor.texto !== t });
      return melhor.texto;
    } catch (e) {
      log.error('seg.prepararTexto', e.message);
      return texto;
    }
  }

  // ---- 2. monitor de risco
  async function recolherMetricas(s, agora = Date.now()) {
    const { desde24, desde7 } = janelas(agora, s.seg_marco);
    const c = configDe(s);
    const q = async (t, p) => (await db(t, p)).rows;

    const [env] = await q(
      `SELECT count(*) FILTER (WHERE created_at >= $1)::int AS e24, count(*)::int AS e7
       FROM messages WHERE direction='out' AND source='campaign' AND created_at >= $2`, [desde24, desde7]);
    const falhas = await q("SELECT em FROM seg_eventos WHERE tipo='envio_falha' AND em >= $1 ORDER BY em", [desde24]);
    const oks = await q(
      "SELECT created_at AS em FROM messages WHERE direction='out' AND source IN ('campaign','manual') AND created_at >= $1 ORDER BY created_at DESC LIMIT 500", [desde24]);
    const seguidas = falhasSeguidas([
      ...falhas.map((r) => ({ t: new Date(r.em).getTime(), ok: false })),
      ...oks.map((r) => ({ t: new Date(r.em).getTime(), ok: true })),
    ]);

    const entradas = await q(
      `SELECT m.lead_id, m.body, m.created_at FROM messages m JOIN leads l ON l.id = m.lead_id
       WHERE m.direction='in' AND m.created_at >= $1 AND l.phone <> $2 ORDER BY m.id DESC LIMIT 3000`, [desde7, C.testNumber || '']);
    const s24 = new Set(), s7 = new Set(), d24 = new Set(), d7 = new Set();
    const t24 = desde24.getTime();
    for (const r of entradas) {
      const k = classificarEntrada(r.body, { stopRe: STOP_RE, palavrasSaida: c.palavrasSaida, palavrasDenuncia: c.palavrasDenuncia });
      const recente = new Date(r.created_at).getTime() >= t24;
      if (k.saida) { s7.add(r.lead_id); if (recente) s24.add(r.lead_id); }
      if (k.denuncia) { d7.add(r.lead_id); if (recente) d24.add(r.lead_id); }
    }

    let semEntrega = null;
    const [acks] = await q("SELECT count(*)::int AS n FROM seg_eventos WHERE tipo='ack' AND em >= $1", [desde7]);
    if (acks.n > 0) {
      const [se] = await q(
        `SELECT count(*)::int AS enviados,
                count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM seg_eventos a WHERE a.tipo='ack' AND a.wid = e.wid AND a.valor >= 2))::int AS sem
         FROM seg_eventos e
         WHERE e.tipo='envio_ok' AND e.wid IS NOT NULL AND e.em >= $1 AND e.em <= now() - interval '30 minutes'`, [desde24]);
      semEntrega = { enviados: se.enviados, sem: se.sem };
    }
    return {
      desde24: desde24.toISOString(), desde7: desde7.toISOString(),
      falhas24h: falhas.length, seguidas,
      enviados24h: env.e24, enviados7d: env.e7,
      saidas24h: s24.size, saidas7d: s7.size,
      denuncias24h: d24.size, denuncias7d: d7.size,
      semEntrega, acksDisponiveis: acks.n > 0,
    };
  }

  async function alertar(nivel, motivos) {
    const texto = motivos.map((m) => m.texto).join('; ') || 'sem detalhe';
    try {
      await db('INSERT INTO alerts(lead_id, kind, reason) VALUES($1,$2,$3)', [null, 'seg_risco', `Risco ${nivel}: ${texto}`.slice(0, 500)]);
    } catch (e) { log.error('seg.alertar', e.message); }
    if (deps.notify) {
      try { await deps.notify(`Saude do numero: risco ${nivel}. ${texto}.${nivel === 'alto' ? ' A fila foi pausada. So o dono pode retomar.' : ''}`); }
      catch (e) { log.error('seg.notify', e.message); }
    }
  }

  let aCorrer = false;
  /** Cron de 10 em 10 minutos. Com seg_ativo ou seg_monitor_ativo desligados nao le nem altera nada. */
  async function executarMonitor({ forcar = false } = {}) {
    if (aCorrer) return { corrida: false, motivo: 'ja a correr' };
    aCorrer = true;
    try {
      let s = await getSettings();
      const c = configDe(s);
      if (!c.monitor) return { ativo: false };

      // o dono retomou a fila depois de uma pausa automatica: recomeca a contar desse momento
      if (s.seg_pausa_auto && !s.queue_paused) {
        const agoraISO = new Date().toISOString();
        await setSetting('seg_marco', agoraISO);
        await setSetting('seg_pausa_auto', null);
        await setSetting('seg_nivel', 'baixo');
        await audit('seg', 'seg_fila_retomada_pelo_dono', { pausa_automatica: s.seg_pausa_auto }, { novo_marco: agoraISO });
        s = await getSettings();
      }

      const m = await recolherMetricas(s);
      const { nivel, motivos } = avaliarRisco(m, c.limiares);
      const acoes = decidirAcoes({ nivelAnterior: s.seg_nivel, nivelNovo: nivel, filaPausada: !!s.queue_paused });

      await setSetting('seg_nivel', nivel);
      await setSetting('seg_nivel_em', new Date().toISOString());
      await setSetting('seg_motivos', motivos);

      if (acoes.pausar) {
        await setSetting('queue_paused', true);
        await setSetting('seg_pausa_auto', { em: new Date().toISOString(), nivel, motivos: motivos.map((x) => x.texto) });
        await audit('seg', 'seg_pausa_automatica',
          { motivo: motivos.map((x) => x.texto), metricas: m }, { queue_paused: true, nivel });
      } else if (acoes.desceu) {
        await audit('seg', 'seg_nivel_desceu', { de: s.seg_nivel, para: nivel }, { nivel });
      }
      if (acoes.alertar || acoes.pausar) await alertar(nivel, motivos);
      await db("DELETE FROM seg_eventos WHERE em < now() - interval '30 days'");
      return { ativo: true, nivel, motivos, pausou: acoes.pausar, metricas: m };
    } finally {
      aCorrer = false;
    }
  }

  /** O agente nao retoma uma fila pausada pelo monitor sem o dono confirmar (a pausa automatica so o dono levanta). */
  async function guardaRetoma(acao, a, ctx) {
    const s = await getSettings();
    if (!s.seg_pausa_auto) return null;
    const motivos = Array.isArray(s.seg_pausa_auto.motivos) ? s.seg_pausa_auto.motivos.join('; ') : 'risco alto';
    const g = deps.confirmGate(acao, a, ctx,
      `A fila foi pausada pelo monitor de risco (${motivos}). Retomar mesmo assim? Os contadores de risco recomecam a contar a partir de agora.`, null);
    return g.stop || null;
  }

  // ---- estado (so leitura) para a app e para o agente
  async function estado() {
    const s = await getSettings();
    const c = configDe(s);
    const sch = deps.scheduleFrom ? deps.scheduleFrom(s) : { dailyLimit: C.dailyLimit };
    const lim = await limiteEfetivoHoje(sch.dailyLimit, s, { persistir: false });
    const m = await recolherMetricas(s);
    const av = avaliarRisco(m, c.limiares);
    const { rows: hoje } = await db(
      `SELECT count(*)::int AS n FROM messages WHERE direction='out' AND (source='campaign' OR counts_in_limit)
       AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`, [C.tz]);
    const { rows: alertas } = await db("SELECT id, reason, seen, created_at FROM alerts WHERE kind='seg_risco' ORDER BY id DESC LIMIT 8");
    return {
      ativo: c.ativo,
      funcoes: { aquecimento: c.aquecimento, monitor: c.monitor, variacao: c.variacao, sem_links: c.semLinks, limites: c.limites },
      nivel_atual: av.nivel, motivos: av.motivos,
      nivel_guardado: s.seg_nivel || 'baixo', nivel_guardado_em: s.seg_nivel_em || null,
      metricas: m,
      fila_em_pausa: !!s.queue_paused,
      pausa_automatica: s.seg_pausa_auto || null,
      limite: { efetivo: lim.limite, do_dono: lim.diario, fator_risco: lim.fator, enviados_hoje: hoje[0].n },
      aquecimento: lim.rampa ? { ...lim.rampa, rampa: c.rampa } : { ativo: false, rampa: c.rampa },
      limites_finos: { max_por_hora: c.maxPorHora, jitter_pct: c.jitterPct, dias_ativos: c.diasAtivos, dia_ativo_hoje: diaAtivo(new Date(), C.tz, c.diasAtivos) },
      variacao: { limiar: c.limiar, sem_links_primeira: c.semLinks },
      limiares: c.limiares,
      palavras_saida: c.palavrasSaida, palavras_denuncia: c.palavrasDenuncia,
      bloqueios: await listarBloqueios(),
      alertas,
    };
  }

  // ---- configuracao validada (so chaves seg_ conhecidas)
  const BOOLS = {
    ativo: 'seg_ativo', aquecimento: 'seg_aquecimento_ativo', monitor: 'seg_monitor_ativo',
    variacao: 'seg_variacao_ativo', sem_links_primeira: 'seg_sem_links_primeira', limites: 'seg_limites_ativo',
  };
  function validarConfig(b) {
    const out = {};
    const erros = [];
    if (!isObj(b)) return { erros: ['corpo invalido'], out };
    for (const [k, chave] of Object.entries(BOOLS)) if (k in b) typeof b[k] === 'boolean' ? (out[chave] = b[k]) : erros.push(`${k} tem de ser verdadeiro ou falso`);
    if ('rampa' in b) {
      const r = b.rampa;
      if (Array.isArray(r) && r.length >= 1 && r.length <= 14 && r.every((x) => Number.isInteger(x) && x >= 1 && x <= 200)) out.seg_rampa = r;
      else erros.push('rampa: lista de 1 a 14 inteiros entre 1 e 200');
    }
    if ('aquecimento_inicio' in b) {
      if (b.aquecimento_inicio === null || (typeof b.aquecimento_inicio === 'string' && ISO_RE.test(b.aquecimento_inicio))) out.seg_aquecimento_inicio = b.aquecimento_inicio;
      else erros.push('aquecimento_inicio: data AAAA-MM-DD ou null');
    }
    if ('parado_dias' in b) Number.isInteger(b.parado_dias) && b.parado_dias >= 1 && b.parado_dias <= 60 ? (out.seg_aquecimento_parado_dias = b.parado_dias) : erros.push('parado_dias: 1 a 60');
    if ('variacao_limiar' in b) typeof b.variacao_limiar === 'number' && b.variacao_limiar >= 0.3 && b.variacao_limiar <= 0.99 ? (out.seg_variacao_limiar = b.variacao_limiar) : erros.push('variacao_limiar: 0,3 a 0,99');
    if ('max_por_hora' in b) Number.isInteger(b.max_por_hora) && b.max_por_hora >= 1 && b.max_por_hora <= 60 ? (out.seg_max_por_hora = b.max_por_hora) : erros.push('max_por_hora: 1 a 60');
    if ('jitter_pct' in b) typeof b.jitter_pct === 'number' && b.jitter_pct >= 0 && b.jitter_pct <= 50 ? (out.seg_jitter_pct = b.jitter_pct) : erros.push('jitter_pct: 0 a 50');
    if ('dias_ativos' in b) {
      const d = b.dias_ativos;
      if (Array.isArray(d) && d.length >= 1 && d.length <= 7 && d.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)) out.seg_dias_ativos = [...new Set(d)];
      else erros.push('dias_ativos: lista de 0 (domingo) a 6 (sabado)');
    }
    for (const [k, chave] of [['palavras_saida', 'seg_palavras_saida'], ['palavras_denuncia', 'seg_palavras_denuncia']]) {
      if (k in b) {
        const l = b[k];
        if (Array.isArray(l) && l.length <= 50 && l.every((x) => typeof x === 'string' && x.trim().length >= 2 && x.trim().length <= 40)) out[chave] = l.map((x) => x.trim());
        else erros.push(`${k}: ate 50 palavras de 2 a 40 letras`);
      }
    }
    if ('limiares' in b) {
      if (isObj(b.limiares) && Object.keys(b.limiares).every((x) => x in LIMIARES_DEFAULT && typeof b.limiares[x] === 'number' && b.limiares[x] >= 0 && b.limiares[x] <= 100000)) {
        out.seg_limiares = b.limiares;
      } else erros.push('limiares: so chaves conhecidas com numeros >= 0');
    }
    if (!erros.length && !Object.keys(out).length) erros.push('nada para alterar');
    return { out, erros };
  }

  /** Grava as chaves validadas; os limiares juntam-se aos ja guardados (nao apagam os outros). */
  async function aplicarConfig(out) {
    const final = { ...out };
    if (final.seg_limiares) {
      const atual = (await getSettings()).seg_limiares;
      final.seg_limiares = { ...(isObj(atual) ? atual : {}), ...final.seg_limiares };
    }
    for (const [k, val] of Object.entries(final)) await setSetting(k, val);
    return final;
  }

  function registarRotas(app, wrap) {
    app.get('/api/seg/estado', wrap(async (_req, res) => res.json(await estado())));
    app.get('/api/seg/config', wrap(async (_req, res) => {
      const s = await getSettings();
      const o = {};
      for (const k of Object.keys(DEFAULTS)) o[k] = k in s ? s[k] : DEFAULTS[k];
      res.json(o);
    }));
    app.put('/api/seg/config', wrap(async (req, res) => {
      const v = validarConfig(req.body);
      if (v.erros.length) return res.status(400).json({ error: v.erros.join('; ') });
      const gravado = await aplicarConfig(v.out);
      await audit('app', 'seg_config', gravado, { ok: true });
      res.json({ ok: true, alterado: Object.keys(gravado) });
    }));
    app.get('/api/seg/bloqueios', wrap(async (_req, res) => res.json(await listarBloqueios())));
    app.post('/api/seg/bloqueios', wrap(async (req, res) => {
      const n = normalizarBloqueio(req.body || {}, normalizePhone);
      if (n.erro) return res.status(400).json({ error: n.erro });
      if (n.tipo !== 'telefone' && (req.body || {}).confirmar !== true) {
        const af = await leadsAfetados(n);
        // simular:true devolve 200 (a app mostra o impacto e so depois pede confirmar:true); sem simular, 409
        return res.status((req.body || {}).simular === true ? 200 : 409).json({ precisa_confirmar: true, tipo: n.tipo, valor: n.valor, leads_pendentes_afetados: af.pendentes.length, leads_abrangidos: af.total });
      }
      const r = await adicionarBloqueio(n, (req.body || {}).motivo);
      await audit('app', 'seg_bloquear', { tipo: n.tipo, valor: n.valor, motivo: (req.body || {}).motivo || null }, r);
      res.json(r);
    }));
    const desbloquearRota = wrap(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'id invalido' });
      const r = await removerBloqueio(id);
      if (!r) return res.status(404).json({ error: 'bloqueio nao encontrado' });
      await audit('app', 'seg_desbloquear', r, { ok: true });
      res.json({ ok: true, removido: r });
    });
    app.delete('/api/seg/bloqueios/:id', desbloquearRota);
    // alias POST: o cliente da app (agente.server.ts) so fala GET, POST, PUT e PATCH
    app.post('/api/seg/bloqueios/:id/remover', desbloquearRota);
    // para a app confirmar um numero antes de lhe escrever por fora do backend (ex.: Conversas)
    app.post('/api/seg/verificar', wrap(async (req, res) => {
      const phone = normalizePhone((req.body || {}).phone);
      if (!phone) return res.status(400).json({ error: 'numero invalido' });
      const motivo = await bloqueioPara({ phone, business: (req.body || {}).business });
      res.json({ bloqueado: !!motivo, motivo });
    }));
    app.post('/api/seg/monitor/executar', wrap(async (_req, res) => res.json(await executarMonitor())));
  }

  // ---- ferramentas do agente
  const TOOLS = [
    { type: 'function', function: { name: 'seg_estado', description: 'Mostra a saude do numero de WhatsApp: nivel de risco, falhas, pedidos para sair, dia da rampa de aquecimento, limite efetivo de hoje e bloqueios. So leitura.', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'seg_bloquear', description: 'Poe um contacto na lista de bloqueio: nunca recebe mensagens. tipo: telefone (um numero), prefixo (todos os numeros que comecam por esses digitos, com indicativo) ou ramo (todos os leads desse ramo). prefixo e ramo cancelam os leads pendentes que apanham e exigem confirmacao do dono (confirm:true numa mensagem seguinte).', parameters: { type: 'object', properties: { tipo: { type: 'string', enum: TIPOS_BLOQUEIO }, valor: { type: 'string' }, motivo: { type: 'string' }, confirm: { type: 'boolean' } }, required: ['tipo', 'valor'] } } },
    { type: 'function', function: { name: 'seg_desbloquear', description: 'Tira uma entrada da lista de bloqueio (pelo id, ou por tipo e valor). Os leads que ficaram cancelados por causa do bloqueio continuam cancelados; usa restore_lead para os restaurar, se o dono pedir.', parameters: { type: 'object', properties: { id: { type: 'integer' }, tipo: { type: 'string', enum: TIPOS_BLOQUEIO }, valor: { type: 'string' } } } } },
    { type: 'function', function: { name: 'seg_configurar', description: 'Liga ou desliga as funcoes de seguranca do numero e ajusta valores simples. Booleanos: ativo (interruptor geral), aquecimento, monitor, variacao, sem_links_primeira, limites. Valores: rampa (lista de limites diarios), max_por_hora, dias_ativos (0 domingo a 6 sabado), palavras_saida (lista de palavras ou frases que contam como pedido para sair; SUBSTITUI a lista inteira, por isso envia a lista completa). DESLIGAR qualquer funcao exige confirmacao do dono (confirm:true numa mensagem seguinte). Este agente nunca retoma a fila pausada pelo monitor: so o dono, pelo botao Retomar ou pedindo resume_queue.', parameters: { type: 'object', properties: { ativo: { type: 'boolean' }, aquecimento: { type: 'boolean' }, monitor: { type: 'boolean' }, variacao: { type: 'boolean' }, sem_links_primeira: { type: 'boolean' }, limites: { type: 'boolean' }, rampa: { type: 'array', items: { type: 'integer' } }, max_por_hora: { type: 'integer' }, dias_ativos: { type: 'array', items: { type: 'integer' } }, palavras_saida: { type: 'array', items: { type: 'string' } }, confirm: { type: 'boolean' } } } } },
  ];
  const TOOL_NAMES = TOOLS.map((t) => t.function.name);

  async function toolImpl(name, a, ctx) {
    switch (name) {
      case 'seg_estado': {
        const e = await estado();
        return {
          ativo: e.ativo, funcoes: e.funcoes, risco: e.nivel_atual, motivos: e.motivos.map((m) => m.texto),
          fila_em_pausa: e.fila_em_pausa, pausa_automatica: e.pausa_automatica,
          limite_efetivo_hoje: e.limite.efetivo, limite_do_dono: e.limite.do_dono, enviados_hoje: e.limite.enviados_hoje,
          aquecimento: e.aquecimento, metricas: e.metricas, bloqueios: e.bloqueios.map((b) => ({ id: b.id, tipo: b.tipo, valor: b.valor, motivo: b.motivo })),
        };
      }
      case 'seg_bloquear': {
        const n = normalizarBloqueio(a, normalizePhone);
        if (n.erro) return { error: n.erro };
        if (n.tipo !== 'telefone') {
          const af = await leadsAfetados(n);
          const g = deps.confirmGate('seg_bloquear', a, ctx,
            `Bloquear por ${n.tipo} "${n.valor}": ${af.total} lead(s) abrangidos, dos quais ${af.pendentes.length} pendentes vao ser cancelados. Ninguem desta lista volta a receber mensagens.`, null);
          if (g.stop) return g.stop;
        }
        return adicionarBloqueio(n, a.motivo);
      }
      case 'seg_desbloquear': {
        let id = Number(a.id);
        if (!Number.isInteger(id) || id < 1) {
          const n = normalizarBloqueio({ tipo: a.tipo, valor: a.valor }, normalizePhone);
          if (n.erro) return { error: 'indica id, ou tipo e valor validos' };
          const { rows } = await db('SELECT id FROM seg_bloqueio WHERE tipo=$1 AND valor=$2', [n.tipo, n.valor]);
          if (!rows.length) return { error: 'bloqueio nao encontrado' };
          id = rows[0].id;
        }
        const r = await removerBloqueio(id);
        return r ? { ok: true, removido: r } : { error: 'bloqueio nao encontrado' };
      }
      case 'seg_configurar': {
        const { confirm, ...resto } = a || {};
        const v = validarConfig(resto);
        if (v.erros.length) return { error: v.erros.join('; ') };
        const desliga = Object.entries(v.out).filter(([k, val]) => val === false && Object.values(BOOLS).includes(k)).map(([k]) => k);
        if (desliga.length) {
          const g = deps.confirmGate('seg_configurar', a, ctx, `Desligar a seguranca do numero: ${desliga.join(', ')}. O numero fica menos protegido.`, null);
          if (g.stop) return g.stop;
        }
        const gravado = await aplicarConfig(v.out);
        return { ok: true, alterado: gravado };
      }
      default:
        return { error: 'ferramenta desconhecida' };
    }
  }

  return {
    migrate, TOOLS, TOOL_NAMES, toolImpl, registarRotas, estado, validarConfig,
    registarEnvio, registarFalha, registarAck,
    limiteEfetivoHoje, intervaloMs, guardaExtra,
    listarBloqueios, bloqueioPara, guardaLead, palavraSaida, adicionarBloqueio, removerBloqueio,
    prepararTexto, recolherMetricas, executarMonitor, guardaRetoma,
  };
}

// ---------------------------------------------------------------- migracao (exportada, idempotente)
async function migrateDb(db) {
  await db(`
    CREATE TABLE IF NOT EXISTS seg_bloqueio (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL CHECK (tipo IN ('telefone','prefixo','ramo')),
      valor TEXT NOT NULL,
      motivo TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tipo, valor)
    );
    CREATE TABLE IF NOT EXISTS seg_eventos (
      id SERIAL PRIMARY KEY,
      em TIMESTAMPTZ NOT NULL DEFAULT now(),
      tipo TEXT NOT NULL,
      lead_id INT,
      wid TEXT,
      valor INT,
      detalhe TEXT
    );
    CREATE INDEX IF NOT EXISTS seg_eventos_tipo_em_idx ON seg_eventos(tipo, em);
    CREATE INDEX IF NOT EXISTS seg_eventos_wid_idx ON seg_eventos(wid);
  `);
}
const migrate = migrateDb;

module.exports = {
  create, migrate,
  NIVEIS, DEFAULTS, LIMIARES_DEFAULT, TIPOS_BLOQUEIO,
  configDe, dataISO, diasEntre, diaSemana, diaAtivo,
  calcularRampa, limiteEfetivo, jitterFactor, intervaloComJitter,
  normalizar, tokens, shingles, jaccard, similaridade, maxSimilaridade,
  temLinks, removerLinks, mantemLinks, contemPalavra,
  normalizarBloqueio, corresponde, textoBloqueio,
  ehFalhaWaha, falhasSeguidas, classificarEntrada, avaliarRisco, decidirAcoes, janelas, idDeEnvio,
};
