'use strict';
/**
 * ETAPA GESTAO DE LEADS (prefixo lead_)
 *
 *  1. lead_pesquisar       pesquisa leads (so leitura)
 *  2. lead_alterar_estado  quente | morno | frio | ganho | perdido | pausado (mais de 10 leads pede confirmacao)
 *  3. lead_editar          nome, negocio, telefone e notas de um lead
 *  4. lead_importar        importa texto colado (mais de 50 pede confirmacao); fica 'pending', NAO envia
 *  5. lead_juntar          detecta e junta duplicados (juntar pede sempre confirmacao; uma transaccao por grupo)
 *
 * Nao cria tabelas: reaproveita leads, messages, ger_etiquetas, ger_notas, ger_tarefas, fch_propostas e seg_bloqueio.
 * Nao importa nada do server.js: recebe as pecas por init(deps). Nunca contorna as guardas (opted_out, cancelado,
 * lista de bloqueio, numero de teste).
 */
const seg = require('./seg'); // so as funcoes puras de bloqueio (corresponde); o seg.js nao tem dependencias

// ---------------------------------------------------------------- constantes
const NOMES = ['lead_pesquisar', 'lead_alterar_estado', 'lead_editar', 'lead_importar', 'lead_juntar'];
const INTERESSES = ['quente', 'morno', 'frio', 'ganho', 'perdido'];
const ESTADOS = [...INTERESSES, 'pausado'];
const STATUS = ['pending', 'sent', 'replied', 'failed', 'cancelled', 'opted_out'];
const ALIAS_STATUS = {
  pendente: 'pending', pendentes: 'pending', enviado: 'sent', enviados: 'sent', respondeu: 'replied', respondido: 'replied',
  falhou: 'failed', falhado: 'failed', cancelado: 'cancelled', cancelados: 'cancelled', saiu: 'opted_out', optout: 'opted_out',
  'opted-out': 'opted_out',
};
// quanto maior, mais restritivo/avancado: na juncao ganha o maior (nunca se volta a enviar a quem ja recebeu)
const RANK_STATUS = { pending: 0, failed: 1, sent: 2, replied: 3, cancelled: 4, opted_out: 5 };
const ORDENAR = {
  recentes: 'l.created_at DESC, l.id DESC',
  resposta: 'l.last_inbound_at DESC NULLS LAST, l.id DESC',
  prioridade: 'l.priority DESC, l.last_inbound_at DESC NULLS LAST, l.id DESC',
};
const TZ_DEFAULT = 'Africa/Luanda';
const LIMITE_IDS = 200;
const GATE_ESTADO = 10; // mais de 10 leads: confirmacao
const MAX_IMPORT = 500;
const GATE_IMPORT = 50; // mais de 50 novos: confirmacao
const MAX_GRUPOS = 50; // grupos de duplicados juntados por chamada
const MOSTRAR_GRUPOS = 15;
const COLUNAS_TEXTO_MESCLA = ['name', 'business', 'image_url', 'message', 'brief', 'stage', 'interest', 'referral_note'];
const SEM_FK = [['seg_eventos', 'lead_id'], ['fch_objecoes', 'lead_id']]; // tabelas com lead_id mas sem chave estrangeira

let D = null; // dependencias injetadas por init()
const q = (text, params) => D.db(text, params);

// ---------------------------------------------------------------- logica pura (testada sem base de dados)
const nul = (v) => v === undefined || v === null || v === '';
const digitos = (s) => String(s == null ? '' : s).replace(/\D/g, '');
const limpaTxt = (v, max) => {
  if (v === undefined || v === null) return null;
  const t = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
};
const escapeLike = (s) => String(s).replace(/[\\%_]/g, '\\$&');
const inteiroPositivo = (v) => (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v.trim()))) && Number.isInteger(Number(v)) && Number(v) > 0;

/** Igual ao normalizePhone do server.js (usado quando o modulo corre sem init, nos testes puros). Devolve '' se invalido. */
function telefoneBase(raw) {
  let d = digitos(raw);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d.startsWith('9')) d = '244' + d;
  return d.length >= 11 ? d : '';
}
const np = (x) => ((D && D.normalizePhone ? D.normalizePhone(x) : telefoneBase(x)) || null);
/** Formas em que o mesmo numero pode estar guardado em leads antigos (com e sem indicativo). */
function formasDoNumero(canon) {
  const f = new Set([canon]);
  if (canon.startsWith('244') && canon.length === 12) f.add(canon.slice(3));
  return [...f];
}

/** Interpreta uma data da pesquisa. 'AAAA-MM-DD' (dia em Luanda), 'AAAA-MM-DDTHH:MM' (hora de Luanda) ou com Z/offset. */
function parseData(v) {
  if (nul(v)) return { vazio: true };
  const s = String(v).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4] || 0, m[5] || 0, m[6] || 0].map(Number);
    const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
    if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || h > 23 || mi > 59 || se > 59) {
      return { erro: `data invalida: ${s}` };
    }
    return { local: m[4] ? `${m[1]}-${m[2]}-${m[3]}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(se).padStart(2, '0')}` : s };
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = new Date(s.replace(' ', 'T'));
    if (!Number.isNaN(t.getTime())) return { ts: t.toISOString() };
  }
  return { erro: `data invalida: "${s}" (usa AAAA-MM-DD)` };
}

function lerBool(v) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return null;
}

/**
 * Constroi o WHERE (alias l) e os parametros a partir dos filtros da pesquisa. Sempre parametrizado.
 * opc: { testNumber, tz }. Devolve { where, params } ou { erro }.
 */
function construirFiltro(f, opc = {}) {
  f = f && typeof f === 'object' && !Array.isArray(f) ? f : {};
  const params = [];
  const w = [];
  const p = (v) => { params.push(v); return '$' + params.length; };
  let tzp = null;
  const instante = (d) => {
    if (d.ts) return `${p(d.ts)}::timestamptz`;
    if (!tzp) tzp = p(opc.tz || TZ_DEFAULT);
    return `(${p(d.local)}::timestamp AT TIME ZONE ${tzp})`;
  };

  if (opc.testNumber) w.push(`l.phone <> ${p(String(opc.testNumber))}`);

  const texto = limpaTxt(f.texto, 80);
  if (texto) {
    const like = '%' + escapeLike(texto) + '%';
    const alts = [`l.name ILIKE ${p(like)} ESCAPE '\\'`, `l.business ILIKE ${p(like)} ESCAPE '\\'`];
    const dig = digitos(texto);
    if (dig.length >= 3) alts.push(`l.phone LIKE ${p('%' + dig + '%')}`);
    w.push('(' + alts.join(' OR ') + ')');
  }

  if (!nul(f.estado)) {
    const e = String(f.estado).trim().toLowerCase();
    if (INTERESSES.includes(e)) w.push(`l.interest = ${p(e)}`);
    else if (e === 'pausado') w.push('l.agent_paused = TRUE');
    else {
      const st = ALIAS_STATUS[e] || (STATUS.includes(e) ? e : null);
      if (!st) return { erro: `estado invalido "${e}"; usa um de: ${[...ESTADOS, ...STATUS].join(', ')}` };
      w.push(`l.status = ${p(st)}`);
    }
  }

  if (!nul(f.interesse)) {
    const i = String(f.interesse).trim().toLowerCase();
    if (!INTERESSES.includes(i)) return { erro: `interesse invalido "${i}"; usa um de: ${INTERESSES.join(', ')}` };
    w.push(`l.interest = ${p(i)}`);
  }

  const et = limpaTxt(f.etiqueta, 40);
  if (et) w.push(`EXISTS (SELECT 1 FROM ger_etiquetas e WHERE e.lead_id = l.id AND lower(e.etiqueta) = lower(${p(et)}))`);

  const resp = parseData(f.respondeu_desde);
  if (resp.erro) return { erro: `respondeu_desde: ${resp.erro}` };
  if (!resp.vazio) w.push(`l.last_inbound_at >= ${instante(resp)}`);

  const sem = parseData(f.sem_resposta_desde);
  if (sem.erro) return { erro: `sem_resposta_desde: ${sem.erro}` };
  // contactado e sem resposta desde essa data (quem nunca foi contactado nao conta como "sem resposta")
  if (!sem.vazio) {
    const t = instante(sem);
    w.push(`(l.sent_at IS NOT NULL AND (l.last_inbound_at IS NULL OR l.last_inbound_at < ${t}))`);
  }

  if (!nul(f.com_proposta)) {
    const b = lerBool(f.com_proposta);
    if (b === null) return { erro: 'com_proposta tem de ser true ou false' };
    w.push(`${b ? '' : 'NOT '}EXISTS (SELECT 1 FROM fch_propostas fp WHERE fp.lead_id = l.id)`);
  }

  return { where: w.length ? w.join(' AND ') : 'TRUE', params };
}

/** Parte uma linha em campos. Delimitador: ';' se existir, senao TAB, senao ','. Aceita aspas duplas. */
function partirLinha(linha) {
  const delim = linha.includes(';') ? ';' : linha.includes('\t') ? '\t' : ',';
  const campos = [];
  let cur = '';
  let aspas = false;
  for (let i = 0; i < linha.length; i++) {
    const c = linha[i];
    if (aspas) {
      if (c === '"' && linha[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') aspas = false; else cur += c;
    } else if (c === '"') aspas = true;
    else if (c === delim) { campos.push(cur); cur = ''; } else cur += c;
  }
  campos.push(cur);
  return { campos: campos.map((x) => x.trim()), delim, temDelim: linha.includes(delim) };
}

/**
 * Interpreta o texto colado: linhas "nome; negocio; telefone", CSV, ou so numeros.
 * Devolve { itens: [{linha, nome, negocio, telefone, bruto}], invalidos: [{linha, bruto, motivo}], total, cabecalho }.
 */
function parseImportacao(texto, normalizar = telefoneBase) {
  const linhas = String(texto == null ? '' : texto).split(/\r?\n/);
  const itens = [];
  const invalidos = [];
  let total = 0;
  let cabecalho = false;
  const telDe = (campo) => {
    const c = String(campo || '');
    if (!c || (c.match(/[a-zA-ZÀ-ÿ]/g) || []).length > 2) return '';
    const d = digitos(c);
    if (d.length < 9) return '';
    return normalizar(c) || '';
  };
  linhas.forEach((bruto0, i) => {
    const bruto = bruto0.replace(/\u00a0/g, ' ').trim();
    if (!bruto) return;
    const numLinha = i + 1;
    const { campos, temDelim } = partirLinha(bruto);
    const temLetras = /[a-zA-ZÀ-ÿ]/.test(bruto);

    // cabecalho (primeira linha util, sem nenhum telefone valido)
    if (total === 0 && !cabecalho && /\b(nome|name|telefone|telemovel|phone|contacto|neg[oó]cio|empresa)\b/i.test(bruto) && !campos.some((c) => telDe(c))) {
      cabecalho = true;
      return;
    }
    total++;

    if (!temLetras) { // so numeros: uma linha pode ter varios separados por ; , ou TAB
      const lista = temDelim ? campos.filter(Boolean) : [bruto];
      if (!lista.length) { invalidos.push({ linha: numLinha, bruto: bruto.slice(0, 60), motivo: 'linha vazia' }); return; }
      if (lista.length > 1) total += lista.length - 1;
      for (const c of lista) {
        const t = telDe(c) || normalizar(c) || '';
        if (t) itens.push({ linha: numLinha, nome: null, negocio: null, telefone: t, bruto: c.slice(0, 60) });
        else invalidos.push({ linha: numLinha, bruto: c.slice(0, 60), motivo: 'telefone invalido' });
      }
      return;
    }

    // registo com nome: o telefone e o ultimo campo que normaliza; os outros, por ordem, sao nome e negocio
    let idx = -1;
    for (let k = campos.length - 1; k >= 0; k--) { if (telDe(campos[k])) { idx = k; break; } }
    if (idx < 0) {
      invalidos.push({ linha: numLinha, bruto: bruto.slice(0, 60), motivo: campos.some((c) => digitos(c).length >= 5) ? 'telefone invalido' : 'sem telefone' });
      return;
    }
    const resto = campos.filter((_, k) => k !== idx).map((c) => limpaTxt(c, 160)).filter(Boolean);
    itens.push({
      linha: numLinha, nome: resto[0] ? resto[0].slice(0, 120) : null, negocio: resto[1] || null, telefone: telDe(campos[idx]), bruto: bruto.slice(0, 60),
    });
  });
  return { itens, invalidos, total, cabecalho };
}

/** Chave "nome + negocio" para detectar duplicados; so existe se ambos tiverem informacao suficiente. */
function chaveNome(nome, negocio) {
  const f = (t) => seg.normalizar(t || '').replace(/[^a-z0-9]+/g, ' ').trim();
  const n = f(nome);
  const b = f(negocio);
  return n.length >= 3 && b.length >= 3 ? `${n}|${b}` : null;
}

/**
 * Agrupa duplicados: mesmo telefone (mesmo em formatos diferentes) ou mesmo nome+negocio. Grupos que se tocam fundem-se.
 * leads: [{id, phone, name, business, status, created_at}]. Devolve grupos com o lead mais antigo em `manter`.
 */
function detectarDuplicados(leads, normalizar = telefoneBase) {
  const L = Array.isArray(leads) ? leads : [];
  const pai = L.map((_, i) => i);
  const raiz = (i) => { while (pai[i] !== i) { pai[i] = pai[pai[i]]; i = pai[i]; } return i; };
  const unir = (a, b) => { const ra = raiz(a); const rb = raiz(b); if (ra !== rb) pai[Math.max(ra, rb)] = Math.min(ra, rb); };
  const chavesTel = [];
  const chavesNome = [];
  const vistoTel = new Map();
  const vistoNome = new Map();
  L.forEach((l, i) => {
    let t = normalizar(l.phone) || '';
    if (!t) { const d = digitos(l.phone); t = d.length >= 9 ? d : ''; }
    chavesTel[i] = t || null;
    chavesNome[i] = chaveNome(l.name, l.business);
    if (t) { if (vistoTel.has(t)) unir(i, vistoTel.get(t)); else vistoTel.set(t, i); }
    if (chavesNome[i]) { const k = chavesNome[i]; if (vistoNome.has(k)) unir(i, vistoNome.get(k)); else vistoNome.set(k, i); }
  });
  const grupos = new Map();
  L.forEach((_, i) => { const r = raiz(i); if (!grupos.has(r)) grupos.set(r, []); grupos.get(r).push(i); });
  const quando = (l) => { const t = new Date(l.created_at).getTime(); return Number.isFinite(t) ? t : 0; };
  const out = [];
  for (const idxs of grupos.values()) {
    if (idxs.length < 2) continue;
    const ord = idxs.slice().sort((a, b) => quando(L[a]) - quando(L[b]) || L[a].id - L[b].id);
    const conta = (arr) => { const m = new Map(); for (const i of idxs) { const k = arr[i]; if (k) m.set(k, (m.get(k) || 0) + 1); } return [...m.values()].some((n) => n > 1); };
    const motivos = [];
    if (conta(chavesTel)) motivos.push('telefone');
    if (conta(chavesNome)) motivos.push('nome+negocio');
    const membros = ord.map((i) => L[i]);
    const saiu = membros.filter((l) => l.status === 'opted_out').length;
    out.push({
      manter: membros[0].id,
      juntar: membros.slice(1).map((l) => l.id),
      ids: membros.map((l) => l.id),
      motivo: motivos.join(' + ') || 'telefone',
      leads: membros,
      bloqueio: saiu > 0 && saiu < membros.length
        ? 'um dos leads pediu para sair (opted_out) e outro nao; nao junto automaticamente'
        : null,
    });
  }
  return out.sort((a, b) => a.manter - b.manter);
}

/**
 * Calcula o que o lead a manter (rows[0], o mais antigo) herda dos duplicados. Devolve { set, status }.
 * Estado mais restritivo/avancado ganha; o agente fica em pausa se algum estava; campos vazios sao preenchidos.
 */
function mesclarLeads(rows) {
  const [k, ...ds] = rows;
  const set = {};
  let st = k.status;
  for (const d of ds) if ((RANK_STATUS[d.status] || 0) > (RANK_STATUS[st] || 0)) st = d.status;
  if (st !== k.status) set.status = st;
  if (!k.agent_paused && ds.some((d) => d.agent_paused)) set.agent_paused = true;
  for (const c of COLUNAS_TEXTO_MESCLA) {
    if (!(c in k) || !nul(k[c])) continue;
    const d = ds.find((x) => !nul(x[c]));
    if (d) set[c] = d[c];
  }
  if ('qualificacao' in k && nul(k.qualificacao)) {
    const d = ds.find((x) => !nul(x.qualificacao));
    if (d) set.qualificacao = d.qualificacao;
  }
  if ('memory' in k) { // soma o historico (dossier) sem perder nada
    const outras = ds.filter((d) => !nul(d.memory) && d.memory !== k.memory);
    if (outras.length) {
      const partes = [];
      if (!nul(k.memory)) partes.push(String(k.memory));
      for (const d of outras) partes.push(`[Dossier do lead repetido #${d.id}]\n${d.memory}`);
      set.memory = partes.join('\n---\n').slice(0, 8000);
    }
  }
  if ('priority' in k) {
    const m = Math.max(Number(k.priority) || 0, ...ds.map((d) => Number(d.priority) || 0));
    if (m !== (Number(k.priority) || 0)) set.priority = m;
  }
  const datas = (c) => [k, ...ds].map((x) => x[c]).filter((v) => !nul(v)).map((v) => new Date(v));
  if ('last_inbound_at' in k) {
    const v = datas('last_inbound_at');
    if (v.length) { const m = new Date(Math.max(...v)); if (nul(k.last_inbound_at) || m > new Date(k.last_inbound_at)) set.last_inbound_at = m; }
  }
  if ('sent_at' in k) {
    const v = datas('sent_at');
    if (v.length) { const m = new Date(Math.min(...v)); if (nul(k.sent_at) || m < new Date(k.sent_at)) set.sent_at = m; }
  }
  if ('referred_by' in k && nul(k.referred_by)) {
    const ids = new Set(rows.map((r) => r.id));
    const d = ds.find((x) => !nul(x.referred_by) && !ids.has(x.referred_by));
    if (d) set.referred_by = d.referred_by;
  }
  return { set, status: st };
}

// ---------------------------------------------------------------- acesso a dados
const C_ = () => (D && D.C) || {};
const tzDe = () => C_().tz || TZ_DEFAULT;
const testNumber = () => C_().testNumber || null;
const numerosInternos = () => new Set([C_().testNumber, np(C_().notifyNumber || '')].filter(Boolean));

async function existe(nome, cliente) {
  const { rows } = cliente
    ? await cliente.query('SELECT to_regclass($1) IS NOT NULL AS ok', [nome])
    : await q('SELECT to_regclass($1) IS NOT NULL AS ok', [nome]);
  return rows[0].ok === true;
}

async function entradasBloqueio() {
  if (!(await existe('seg_bloqueio'))) return [];
  const { rows } = await q('SELECT tipo, valor, motivo FROM seg_bloqueio LIMIT 20000');
  return rows;
}

async function carregarLeadsParaDuplicados() {
  const { rows } = await q(
    'SELECT id, phone, name, business, status, created_at FROM leads WHERE ($1::text IS NULL OR phone <> $1::text) ORDER BY created_at, id LIMIT 50000',
    [testNumber()]);
  return rows;
}

const ativa = async () => (await D.getSettings()).lead_ativo === true;

// ---------------------------------------------------------------- 1. pesquisar
async function pesquisar(a) {
  const lim = Math.min(50, Math.max(1, parseInt(a.limite, 10) || 20));
  const ordem = ORDENAR[String(a.ordenar || 'recentes')];
  if (!ordem) return { error: 'ordenar tem de ser recentes, resposta ou prioridade' };
  const f = construirFiltro(a, { testNumber: testNumber(), tz: tzDe() });
  if (f.erro) return { error: f.erro };
  if (!nul(a.etiqueta) && !(await existe('ger_etiquetas'))) return { error: 'a etapa Gerir (etiquetas) nao esta instalada' };
  if (!nul(a.com_proposta) && !(await existe('fch_propostas'))) return { error: 'a etapa Fechar (propostas) nao esta instalada' };
  const tot = await q(`SELECT count(*)::int AS n FROM leads l WHERE ${f.where}`, f.params);
  const { rows } = await q(
    `SELECT l.id, l.name, l.business, l.status, l.interest, l.agent_paused, l.last_inbound_at
       FROM leads l WHERE ${f.where} ORDER BY ${ordem} LIMIT $${f.params.length + 1}`,
    [...f.params, lim]);
  const etiquetas = new Map();
  if (rows.length && (await existe('ger_etiquetas'))) {
    const r = await q('SELECT lead_id, etiqueta FROM ger_etiquetas WHERE lead_id = ANY($1::int[]) ORDER BY etiqueta', [rows.map((x) => x.id)]);
    for (const e of r.rows) { const l = etiquetas.get(e.lead_id) || []; if (l.length < 6) l.push(e.etiqueta); etiquetas.set(e.lead_id, l); }
  }
  return {
    total: tot.rows[0].n,
    mostrando: rows.length,
    leads: rows.map((x) => ({
      id: x.id,
      nome: x.name,
      negocio: x.business,
      estado: x.status,
      interesse: x.interest,
      pausado: x.agent_paused === true,
      ultima_resposta: x.last_inbound_at ? new Date(x.last_inbound_at).toISOString() : null,
      etiquetas: etiquetas.get(x.id) || [],
    })),
  };
}

// ---------------------------------------------------------------- 2. alterar estado
async function alterarEstado(a, ctx) {
  const estado = String(a.estado || '').trim().toLowerCase();
  if (!ESTADOS.includes(estado)) return { error: `estado invalido; usa um de: ${ESTADOS.join(', ')}` };
  const temIds = Array.isArray(a.ids) && a.ids.length > 0;
  const filtroObj = a.filtro && typeof a.filtro === 'object' && !Array.isArray(a.filtro) ? a.filtro : null;
  const temFiltro = !!filtroObj && Object.values(filtroObj).some((v) => !nul(v));
  if (temIds && temFiltro) return { error: 'indica so ids OU so filtro, nao os dois' };
  if (!temIds && !temFiltro) return { error: 'indica ids (ate 200) ou um filtro' };

  let linhas;
  let naoEncontrados = [];
  if (temIds) {
    if (a.ids.length > LIMITE_IDS) return { error: `maximo ${LIMITE_IDS} ids por chamada (recebi ${a.ids.length})` };
    if (!a.ids.every(inteiroPositivo)) return { error: 'ids tem de ser numeros inteiros positivos' };
    const ids = [...new Set(a.ids.map(Number))];
    const r = await q('SELECT id, status, interest, agent_paused FROM leads WHERE id = ANY($1::int[]) AND ($2::text IS NULL OR phone <> $2::text)', [ids, testNumber()]);
    linhas = r.rows;
    const achados = new Set(linhas.map((x) => x.id));
    naoEncontrados = ids.filter((i) => !achados.has(i));
  } else {
    const f = construirFiltro(filtroObj, { testNumber: testNumber(), tz: tzDe() });
    if (f.erro) return { error: f.erro };
    if (!nul(filtroObj.etiqueta) && !(await existe('ger_etiquetas'))) return { error: 'a etapa Gerir (etiquetas) nao esta instalada' };
    if (!nul(filtroObj.com_proposta) && !(await existe('fch_propostas'))) return { error: 'a etapa Fechar (propostas) nao esta instalada' };
    const tot = await q(`SELECT count(*)::int AS n FROM leads l WHERE ${f.where}`, f.params);
    if (tot.rows[0].n > LIMITE_IDS) return { error: `o filtro apanha ${tot.rows[0].n} leads; o maximo por chamada e ${LIMITE_IDS}. Restringe o filtro` };
    const r = await q(`SELECT l.id, l.status, l.interest, l.agent_paused FROM leads l WHERE ${f.where} ORDER BY l.id`, f.params);
    linhas = r.rows;
  }

  const bloqueados = linhas.filter((x) => x.status === 'opted_out' || x.status === 'cancelled');
  const alvo = linhas.filter((x) => x.status !== 'opted_out' && x.status !== 'cancelled');
  const poeInteresse = INTERESSES.includes(estado);
  const poePausa = estado === 'pausado' || estado === 'ganho' || estado === 'perdido';
  const mudam = alvo.filter((x) => (poeInteresse && x.interest !== estado) || (poePausa && x.agent_paused !== true));
  const base = {
    estado,
    ja_estavam: alvo.length - mudam.length,
    ignorados_bloqueados: bloqueados.length, // opted_out ou cancelados: nunca os mexo
    nao_encontrados: naoEncontrados.slice(0, 10),
  };
  if (!mudam.length) return { ok: true, alterados: 0, ...base };

  if (mudam.length > GATE_ESTADO) {
    const g = D.confirmGate('lead_alterar_estado', a, ctx,
      `Mudar o estado de ${mudam.length} leads para "${estado}"${poePausa ? ' (o agente deixa de lhes responder sozinho)' : ''}. ${bloqueados.length ? `Ignoro ${bloqueados.length} que pediram para sair ou estao cancelados.` : ''}`.trim(), {});
    if (g.stop) return g.stop;
  }

  const ids = mudam.map((x) => x.id);
  const set = poeInteresse ? (poePausa ? 'interest = $2, agent_paused = TRUE' : 'interest = $2') : 'agent_paused = TRUE';
  const params = poeInteresse ? [ids, estado] : [ids];
  const r = await q(`UPDATE leads SET ${set} WHERE id = ANY($1::int[]) AND status NOT IN ('opted_out','cancelled') RETURNING id`, params);
  const res = { ok: true, alterados: r.rowCount, ...base };
  await D.audit('agent', 'lead_alterar_estado', { estado, ids: ids.slice(0, 50), total: ids.length, por_filtro: temFiltro }, res);
  return res;
}

// ---------------------------------------------------------------- 3. editar
async function editar(a) {
  if (!inteiroPositivo(a.lead_id)) return { error: 'lead_id tem de ser um numero inteiro' };
  const id = Number(a.lead_id);
  const nome = limpaTxt(a.nome, 120);
  const negocio = limpaTxt(a.negocio, 160);
  const notas = limpaTxt(a.notas, 1000);
  const telRaw = nul(a.telefone) ? null : String(a.telefone);
  if (!nome && !negocio && !notas && telRaw === null) return { error: 'indica pelo menos um campo: nome, negocio, telefone ou notas' };
  const { rows } = await q('SELECT * FROM leads WHERE id = $1', [id]);
  const lead = rows[0];
  if (!lead) return { error: 'lead nao encontrado' };

  const set = {};
  const alterou = [];
  const avisos = [];
  if (nome && nome !== lead.name) { set.name = nome; alterou.push('nome'); }
  if (negocio && negocio !== lead.business) { set.business = negocio; alterou.push('negocio'); }

  if (telRaw !== null) {
    const novo = np(telRaw);
    if (!novo) return { error: 'telefone invalido; usa o formato 244XXXXXXXXX ou 9XXXXXXXX' };
    if (novo !== lead.phone) {
      if (lead.status === 'opted_out' || lead.status === 'cancelled') {
        return { error: `nao altero o telefone de um lead ${lead.status === 'opted_out' ? 'que pediu para sair (opted_out)' : 'cancelado'}` };
      }
      if (numerosInternos().has(novo)) return { error: 'esse numero e interno (teste ou dono) e nao pode ser de um lead' };
      const igual = await q('SELECT id, name FROM leads WHERE phone = ANY($1::text[]) AND id <> $2 LIMIT 1', [formasDoNumero(novo), id]);
      if (igual.rows[0]) return { error: `o telefone ${novo} ja pertence ao lead ${igual.rows[0].id} (${igual.rows[0].name || 'sem nome'}); usa lead_juntar para os juntar` };
      const b = corresponderBloqueio(await entradasBloqueio(), novo, set.business || lead.business);
      if (b) return { error: `esse numero esta na lista de bloqueio (${b.tipo}: ${b.valor}); nao o posso usar` };
      set.phone = novo;
      alterou.push('telefone');
      if (lead.status === 'sent' || lead.status === 'replied') avisos.push('o lead ja foi contactado no numero antigo; a conversa no WhatsApp continua ligada a esse numero');
    }
  }

  if (notas && !(await existe('ger_notas'))) return { error: 'a etapa Gerir (notas) nao esta instalada' };
  const cols = Object.keys(set);
  if (cols.length) {
    try {
      await q(`UPDATE leads SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...cols.map((c) => set[c])]);
    } catch (e) {
      if (e.code === '23505') return { error: 'esse telefone ja existe noutro lead; usa lead_juntar' };
      throw e;
    }
  }
  if (notas) {
    await q("INSERT INTO ger_notas(lead_id, texto, autor) VALUES($1, $2, 'agent')", [id, notas]);
    alterou.push('notas');
  }
  if (!alterou.length) return { ok: true, lead_id: id, alterou: [], nota: 'nada mudou: os valores ja eram esses' };
  const res = { ok: true, lead_id: id, alterou, ...(avisos.length ? { aviso: avisos.join('; ') } : {}) };
  await D.audit('agent', 'lead_editar', { lead_id: id, campos: alterou, telefone_novo: set.phone || undefined }, res);
  return res;
}

function corresponderBloqueio(entradas, phone, business) {
  return seg.corresponde(entradas, { phone, business });
}

// ---------------------------------------------------------------- 4. importar
async function importar(a, ctx) {
  if (typeof a.texto !== 'string' || !a.texto.trim()) return { error: 'texto em falta: cola as linhas (nome; negocio; telefone) ou so os numeros' };
  const ps = parseImportacao(a.texto, (x) => np(x) || '');
  if (ps.total > MAX_IMPORT) return { error: `maximo ${MAX_IMPORT} leads por chamada (recebi ${ps.total}); divide em partes` };
  if (!ps.total) return { error: 'nao encontrei nenhuma linha para importar' };

  const rejeitados = ps.invalidos.map((x) => ({ linha: x.linha, valor: x.bruto, motivo: x.motivo }));
  const cont = { novos: 0, repetidos: 0, invalidos: ps.invalidos.length, bloqueados: 0 };
  const rej = (it, motivo) => rejeitados.push({ linha: it.linha, valor: it.bruto, motivo });

  // repetidos dentro do proprio texto
  const unicos = [];
  const vistos = new Set();
  for (const it of ps.itens) {
    if (vistos.has(it.telefone)) { cont.repetidos++; rej(it, 'repetido no texto'); continue; }
    vistos.add(it.telefone);
    unicos.push(it);
  }

  // ja existentes (tambem em formatos antigos) e numeros internos
  const internos = numerosInternos();
  const formas = [...new Set(unicos.flatMap((it) => formasDoNumero(it.telefone)))];
  const ex = formas.length ? (await q('SELECT phone, status FROM leads WHERE phone = ANY($1::text[])', [formas])).rows : [];
  const existentes = new Map();
  for (const r of ex) existentes.set(np(r.phone) || r.phone, r.status);
  const bloq = await entradasBloqueio();

  const novos = [];
  for (const it of unicos) {
    if (internos.has(it.telefone)) { cont.bloqueados++; rej(it, 'numero interno (teste ou dono)'); continue; }
    if (existentes.has(it.telefone)) {
      const st = existentes.get(it.telefone);
      if (st === 'opted_out' || st === 'cancelled') { cont.bloqueados++; rej(it, st === 'opted_out' ? 'pediu para sair (opted_out)' : 'lead cancelado'); } else { cont.repetidos++; rej(it, 'ja existe'); }
      continue;
    }
    const b = corresponderBloqueio(bloq, it.telefone, it.negocio);
    if (b) { cont.bloqueados++; rej(it, `lista de bloqueio (${b.tipo}: ${b.valor})`); continue; }
    novos.push(it);
  }

  if (novos.length > GATE_IMPORT) {
    const g = D.confirmGate('lead_importar', a, ctx,
      `Importar ${novos.length} leads novos (ficam pendentes na fila, nada e enviado agora). Ignoro ${cont.repetidos} repetidos, ${cont.invalidos} invalidos e ${cont.bloqueados} bloqueados.`, {});
    if (g.stop) return g.stop;
  }

  if (novos.length) {
    const r = await q(
      `INSERT INTO leads(phone, name, business, status)
       SELECT t.phone, t.name, t.business, 'pending' FROM unnest($1::text[], $2::text[], $3::text[]) AS t(phone, name, business)
       ON CONFLICT (phone) DO NOTHING RETURNING id`,
      [novos.map((x) => x.telefone), novos.map((x) => x.nome), novos.map((x) => x.negocio)]);
    cont.novos = r.rowCount;
    cont.repetidos += novos.length - r.rowCount; // apareceram entretanto
  }
  const res = {
    ok: true, ...cont,
    exemplos_rejeitados: rejeitados.slice(0, 8),
    nota: 'os novos ficam pendentes na fila; nada foi enviado agora (o agendador trata do envio, com as guardas de seguranca)',
  };
  await D.audit('agent', 'lead_importar', { linhas: ps.total }, { novos: cont.novos, repetidos: cont.repetidos, invalidos: cont.invalidos, bloqueados: cont.bloqueados });
  return res;
}

// ---------------------------------------------------------------- 5. juntar
function resumoGrupo(g) {
  return {
    manter: g.manter,
    juntar: g.juntar,
    motivo: g.motivo,
    leads: g.leads.map((l) => ({ id: l.id, nome: l.name, negocio: l.business, telefone: l.phone, estado: l.status })),
    ...(g.bloqueio ? { bloqueado: g.bloqueio } : {}),
  };
}

async function moverLinhas(c, tabela, coluna, de, para) {
  // tenta mover tudo; se bater numa restricao de unicidade (ex.: mesma etiqueta nos dois), move linha a linha
  // e as que colidem ficam no duplicado (desaparecem com ele; o lead a manter ja tem o equivalente)
  await c.query('SAVEPOINT mv');
  try {
    const r = await c.query(`UPDATE ${tabela} SET ${coluna} = $1 WHERE ${coluna} = $2`, [para, de]);
    await c.query('RELEASE SAVEPOINT mv');
    return { movidas: r.rowCount, colisoes: 0 };
  } catch (e) {
    await c.query('ROLLBACK TO SAVEPOINT mv');
    if (e.code !== '23505') throw e;
  }
  const { rows } = await c.query(`SELECT ctid::text AS c FROM ${tabela} WHERE ${coluna} = $1`, [de]);
  let movidas = 0;
  let colisoes = 0;
  for (const { c: pos } of rows) {
    await c.query('SAVEPOINT mv1');
    try {
      await c.query(`UPDATE ${tabela} SET ${coluna} = $1 WHERE ctid = $2::tid`, [para, pos]);
      await c.query('RELEASE SAVEPOINT mv1');
      movidas++;
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT mv1');
      if (e.code !== '23505') throw e;
      colisoes++;
    }
  }
  return { movidas, colisoes };
}

/** Junta um grupo numa transaccao. Devolve { ok, manter, removidos, movidos } ou { ignorado } ou { erro }. */
async function juntarGrupo(ids) {
  const c = await D.pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query('SELECT * FROM leads WHERE id = ANY($1::int[]) ORDER BY created_at, id FOR UPDATE', [ids]);
    if (rows.length < 2) { await c.query('ROLLBACK'); return { ignorado: 'ja nao ha duplicados neste grupo' }; }
    const saiu = rows.filter((r) => r.status === 'opted_out').length;
    if (saiu > 0 && saiu < rows.length) {
      await c.query('ROLLBACK');
      return { ignorado: 'um dos leads pediu para sair (opted_out) e outro nao; nao junto' };
    }
    const keeper = rows[0];
    const dups = rows.slice(1);
    const dupIds = dups.map((d) => d.id);
    const movidos = {};
    const soma = (t, n) => { if (n) movidos[t] = (movidos[t] || 0) + n; };

    const fks = (await c.query(
      `SELECT c.conrelid::regclass::text AS tabela, quote_ident(a.attname) AS coluna
         FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.confrelid = 'leads'::regclass AND array_length(c.conkey, 1) = 1`)).rows
      .filter((f) => f.tabela !== 'leads' && f.tabela !== 'public.leads');
    for (const d of dupIds) {
      for (const f of fks) { const r = await moverLinhas(c, f.tabela, f.coluna, d, keeper.id); soma(f.tabela, r.movidas); }
      for (const [tab, col] of SEM_FK) {
        if (fks.some((f) => f.tabela === tab)) continue;
        if (!(await existe(tab, c))) continue;
        const r = await c.query(`UPDATE ${tab} SET ${col} = $1 WHERE ${col} = $2`, [keeper.id, d]);
        soma(tab, r.rowCount);
      }
      if (await existe('jobs', c)) await c.query('UPDATE jobs SET lead_ids = array_replace(lead_ids, $1::int, $2::int) WHERE $1::int = ANY(lead_ids)', [d, keeper.id]);
    }
    // quem foi indicado por um duplicado passa a ser indicado pelo lead que fica
    await c.query('UPDATE leads SET referred_by = $1 WHERE referred_by = ANY($2::int[]) AND id <> $1 AND NOT (id = ANY($2::int[]))', [keeper.id, dupIds]);

    // heranca de campos e estado (o mais restritivo ganha)
    const { set, status } = mesclarLeads(rows);
    const nota = `Juntado com ${dups.map((d) => `#${d.id} (${d.name || 'sem nome'}, ${d.phone})`).join('; ')}.`.slice(0, 900);
    if (await existe('ger_notas', c)) await c.query("INSERT INTO ger_notas(lead_id, texto, autor) VALUES($1, $2, 'agent')", [keeper.id, nota]);

    await c.query('DELETE FROM leads WHERE id = ANY($1::int[])', [dupIds]);
    const cols = Object.keys(set);
    if (cols.length) {
      const JSONB = new Set(['qualificacao']);
      await c.query(
        `UPDATE leads SET ${cols.map((k, i) => `${k} = $${i + 2}${JSONB.has(k) ? '::jsonb' : ''}`).join(', ')} WHERE id = $1`,
        [keeper.id, ...cols.map((k) => (JSONB.has(k) && set[k] !== null && typeof set[k] === 'object' ? JSON.stringify(set[k]) : set[k]))]);
    }
    const canon = np(keeper.phone);
    if (canon && canon !== keeper.phone) { // deixa o numero do lead que fica no formato 244XXXXXXXXX
      await c.query('SAVEPOINT fone');
      try { await c.query('UPDATE leads SET phone = $1 WHERE id = $2', [canon, keeper.id]); await c.query('RELEASE SAVEPOINT fone'); } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT fone');
        if (e.code !== '23505') throw e;
      }
    }
    await c.query('COMMIT');
    return { ok: true, manter: keeper.id, removidos: dupIds, estado_final: status, movidos };
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch { /* ja fechada */ }
    return { erro: e.message };
  } finally {
    c.release();
  }
}

async function juntar(a, ctx) {
  const modo = String(a.modo || 'detectar').trim().toLowerCase();
  if (modo !== 'detectar' && modo !== 'juntar') return { error: 'modo tem de ser detectar ou juntar' };
  const grupos = detectarDuplicados(await carregarLeadsParaDuplicados(), (x) => np(x) || '');

  if (modo === 'detectar') {
    return {
      total_grupos: grupos.length,
      mostrando: Math.min(grupos.length, MOSTRAR_GRUPOS),
      grupos: grupos.slice(0, MOSTRAR_GRUPOS).map(resumoGrupo),
      nota: grupos.length ? 'nada foi alterado; para juntar usa modo "juntar" (pede confirmacao)' : 'sem duplicados',
    };
  }

  let alvo = grupos;
  if (Array.isArray(a.ids) && a.ids.length) {
    if (!a.ids.every(inteiroPositivo)) return { error: 'ids tem de ser numeros inteiros positivos' };
    const quer = new Set(a.ids.map(Number));
    alvo = grupos.filter((g) => g.ids.some((i) => quer.has(i)));
    if (!alvo.length) return { error: 'nenhum grupo de duplicados contem esses ids (usa modo detectar)' };
  }
  const bloqueados = alvo.filter((g) => g.bloqueio);
  const juntaveis = alvo.filter((g) => !g.bloqueio).slice(0, MAX_GRUPOS);
  if (!juntaveis.length) {
    return { ok: true, grupos_juntados: 0, leads_removidos: 0, ignorados: bloqueados.map((g) => ({ manter: g.manter, motivo: g.bloqueio })), nota: 'nada para juntar' };
  }
  const apagar = juntaveis.reduce((n, g) => n + g.juntar.length, 0);
  const g = D.confirmGate('lead_juntar', a, ctx,
    `Juntar ${juntaveis.length} grupo(s) de duplicados: fico com ${juntaveis.length} lead(s) (os mais antigos: ${juntaveis.slice(0, 5).map((x) => '#' + x.manter).join(', ')}${juntaveis.length > 5 ? '...' : ''}) e apago ${apagar} repetido(s), passando-lhes as mensagens, notas, etiquetas, tarefas e propostas. Nao da para desfazer.${bloqueados.length ? ` Deixo de fora ${bloqueados.length} grupo(s) com um lead que pediu para sair.` : ''}`, {});
  if (g.stop) return g.stop;

  const feitos = [];
  const erros = [];
  const ignorados = bloqueados.map((x) => ({ manter: x.manter, motivo: x.bloqueio }));
  const movidos = {};
  for (const grp of juntaveis) {
    const r = await juntarGrupo(grp.ids);
    if (r.ok) {
      feitos.push({ manter: r.manter, removidos: r.removidos, estado_final: r.estado_final });
      for (const [t, n] of Object.entries(r.movidos)) movidos[t] = (movidos[t] || 0) + n;
    } else if (r.ignorado) ignorados.push({ manter: grp.manter, motivo: r.ignorado });
    else erros.push({ manter: grp.manter, erro: r.erro });
  }
  const res = {
    ok: erros.length === 0,
    grupos_juntados: feitos.length,
    leads_removidos: feitos.reduce((n, x) => n + x.removidos.length, 0),
    movidos,
    ignorados,
    ...(erros.length ? { erros } : {}),
    ...(alvo.length - bloqueados.length > juntaveis.length ? { restam: alvo.length - bloqueados.length - juntaveis.length } : {}),
  };
  await D.audit('agent', 'lead_juntar', { grupos: feitos.slice(0, 20) }, { grupos_juntados: res.grupos_juntados, leads_removidos: res.leads_removidos, erros: erros.length });
  return res;
}

// ---------------------------------------------------------------- ferramentas (descricoes curtas: limite de tokens da Groq)
const FILTRO_PROPS = {
  texto: { type: 'string', description: 'nome, negocio ou telefone (ou parte)' },
  estado: { type: 'string', description: 'quente|morno|frio|ganho|perdido|pausado ou pending|sent|replied|failed|cancelled|opted_out' },
  interesse: { type: 'string', enum: INTERESSES },
  etiqueta: { type: 'string' },
  respondeu_desde: { type: 'string', description: 'AAAA-MM-DD' },
  sem_resposta_desde: { type: 'string', description: 'AAAA-MM-DD' },
  com_proposta: { type: 'boolean' },
};

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lead_pesquisar',
      description: 'Pesquisa leads por texto, estado, interesse, etiqueta, datas de resposta ou proposta. Devolve o total e uma lista curta (id, nome, negócio, estado, última resposta, etiquetas). Só leitura.',
      parameters: {
        type: 'object',
        properties: {
          ...FILTRO_PROPS,
          limite: { type: 'integer', description: '1 a 50 (20 por defeito)' },
          ordenar: { type: 'string', enum: ['recentes', 'resposta', 'prioridade'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lead_alterar_estado',
      description: 'Muda o estado de leads (ids até 200, ou um filtro) para quente, morno, frio, ganho, perdido ou pausado. Ganho, perdido e pausado param as respostas automáticas. Mais de 10 leads pede confirmação do dono.',
      parameters: {
        type: 'object',
        properties: {
          estado: { type: 'string', enum: ESTADOS },
          ids: { type: 'array', items: { type: 'integer' } },
          filtro: { type: 'object', properties: FILTRO_PROPS, description: 'alternativa a ids' },
          confirm: { type: 'boolean' },
        },
        required: ['estado'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lead_editar',
      description: 'Altera o nome, o negócio, o telefone ou acrescenta uma nota a um lead. O telefone é validado e tem de ser único; se já existir noutro lead, recusa e sugere lead_juntar.',
      parameters: {
        type: 'object',
        properties: {
          lead_id: { type: 'integer' },
          nome: { type: 'string' },
          negocio: { type: 'string' },
          telefone: { type: 'string' },
          notas: { type: 'string' },
        },
        required: ['lead_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lead_importar',
      description: 'Importa leads de texto colado (linhas "nome; negócio; telefone", CSV ou só números), até 500. Ignora inválidos, repetidos e bloqueados. Ficam pendentes na fila, não envia nada. Mais de 50 novos pede confirmação.',
      parameters: {
        type: 'object',
        properties: { texto: { type: 'string' }, confirm: { type: 'boolean' } },
        required: ['texto'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lead_juntar',
      description: 'Detecta (modo detectar, só lista) ou junta (modo juntar, pede confirmação) leads duplicados: fica o mais antigo, com as mensagens, notas, etiquetas, tarefas e propostas dos outros. Nunca junta se só um pediu para sair.',
      parameters: {
        type: 'object',
        properties: {
          modo: { type: 'string', enum: ['detectar', 'juntar'] },
          ids: { type: 'array', items: { type: 'integer' }, description: 'só os grupos com estes leads' },
          confirm: { type: 'boolean' },
        },
      },
    },
  },
];

// ---------------------------------------------------------------- ligacao ao servidor
function init(deps) {
  D = deps;
}

/**
 * Sem tabelas novas. So deixa a etapa ligada na primeira vez (se o setting nunca existiu), como o etapas.js faz com as
 * outras: o que o dono mudar depois fica como esta (ON CONFLICT DO NOTHING). Idempotente.
 */
async function migrate(db) {
  if (process.env.SEM_LIGAR_ETAPAS === '1') return { ligado: false };
  const r = await db("INSERT INTO settings(key, value) VALUES('lead_ativo', 'true'::jsonb) ON CONFLICT (key) DO NOTHING");
  return { ligado: (r && r.rowCount) === 1 };
}

async function toolImpl(name, a, ctx) {
  if (!NOMES.includes(name)) return undefined; // nao e desta etapa
  if (!D) return { error: 'a etapa lead_ nao foi inicializada' };
  if (!(await ativa())) return { error: 'a etapa Gestão de leads está desligada (lead_ativo)' };
  const args = a && typeof a === 'object' && !Array.isArray(a) ? a : {};
  const c = ctx || { turn: 0, userMessage: '' };
  switch (name) {
    case 'lead_pesquisar': return pesquisar(args);
    case 'lead_alterar_estado': return alterarEstado(args, c);
    case 'lead_editar': return editar(args);
    case 'lead_importar': return importar(args, c);
    case 'lead_juntar': return juntar(args, c);
    default: return undefined;
  }
}

module.exports = {
  init, migrate, TOOLS, toolImpl,
  _puro: {
    telefoneBase, formasDoNumero, parseData, construirFiltro, parseImportacao, partirLinha, chaveNome,
    detectarDuplicados, mesclarLeads, escapeLike, ESTADOS, INTERESSES, RANK_STATUS,
  },
};
