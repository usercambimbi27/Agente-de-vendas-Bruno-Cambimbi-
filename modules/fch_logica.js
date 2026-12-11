// Etapa C (Fechar): logica pura, sem base de dados nem rede. Testavel com `node --test`.
'use strict';

// Africa/Luanda e UTC+1 o ano todo (sem hora de verao). Por isso o calculo e feito com deslocamento fixo.
const LUANDA_MIN = 60;
const MIN = 60000;

function paraLuanda(date) {
  const d = new Date(date.getTime() + LUANDA_MIN * MIN);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay() };
}
function deLuanda(y, m, d, h, mi) {
  return new Date(Date.UTC(y, m - 1, d, h, mi) - LUANDA_MIN * MIN);
}
function parseHHMM(s) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(s || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// ------------------------------------------------------------ definicoes (com limites)
const DEFAULTS = {
  fch_ativo: false,
  fch_supervisionado: 'off', // off | quentes | todos
  fch_horario: { dias: [1, 2, 3, 4, 5], inicio: '08:00', fim: '17:00' }, // 0 = domingo ... 6 = sabado
  fch_duracao_min: 30,
  fch_margem_min: 0,
  fch_antecedencia_min: 120,
  fch_dias_a_frente: 10,
  fch_lembrete_min: 60,
  fch_proposta_validade_dias: 15,
  fch_catalogo: [],
};

function normalizarHorario(h) {
  const erros = [];
  const dias = Array.isArray(h && h.dias) ? [...new Set(h.dias.map(Number))].filter((x) => Number.isInteger(x) && x >= 0 && x <= 6).sort() : null;
  const ini = parseHHMM(h && h.inicio);
  const fim = parseHHMM(h && h.fim);
  if (!dias || !dias.length) erros.push('dias de atendimento invalidos (0 a 6, domingo = 0)');
  if (ini === null) erros.push('hora de inicio invalida (HH:MM)');
  if (fim === null) erros.push('hora de fim invalida (HH:MM)');
  if (ini !== null && fim !== null && fim <= ini) erros.push('a hora de fim tem de ser depois da de inicio');
  const out = { dias, inicio: h && h.inicio, fim: h && h.fim };
  if (h && h.pausa_inicio) {
    const pi = parseHHMM(h.pausa_inicio);
    const pf = parseHHMM(h.pausa_fim);
    if (pi === null || pf === null || pf <= pi) erros.push('pausa invalida');
    else { out.pausa_inicio = h.pausa_inicio; out.pausa_fim = h.pausa_fim; }
  }
  return erros.length ? { ok: false, erros } : { ok: true, horario: out };
}

function inteiroEntre(v, min, max, nome) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return { erro: `${nome} tem de ser um numero inteiro entre ${min} e ${max}` };
  return { valor: n };
}

function slug(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// Catalogo: o unico sitio de onde saem precos. preco_aoa e um inteiro (kwanzas, sem centimos).
function normalizarCatalogo(arr) {
  const erros = [];
  if (!Array.isArray(arr)) return { ok: false, erros: ['o catalogo tem de ser uma lista'] };
  if (arr.length > 50) return { ok: false, erros: ['catalogo com mais de 50 itens'] };
  const vistos = new Set();
  const itens = [];
  arr.forEach((it, i) => {
    const n = i + 1;
    const nome = String((it && it.nome) || '').trim().slice(0, 120);
    const descricao = String((it && it.descricao) || '').trim().slice(0, 600);
    const preco = Number(it && it.preco_aoa);
    if (!nome) { erros.push(`item ${n}: falta o nome`); return; }
    if (!Number.isInteger(preco) || preco < 0 || preco > 1e12) { erros.push(`item ${n} (${nome}): preco_aoa tem de ser um inteiro em kwanzas`); return; }
    let id = slug((it && it.id) || nome) || 'item-' + n;
    let k = 2;
    const base = id;
    while (vistos.has(id)) id = base + '-' + k++;
    vistos.add(id);
    itens.push({ id, nome, descricao, preco_aoa: preco });
  });
  return erros.length ? { ok: false, erros } : { ok: true, itens };
}

function formatarAOA(n) {
  return String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Kz';
}

// Os precos vem SEMPRE do catalogo; o pedido so indica id e quantidade.
function montarItensProposta(pedidos, catalogo) {
  if (!Array.isArray(pedidos) || !pedidos.length) return { ok: false, erro: 'indica pelo menos um item do catalogo' };
  if (pedidos.length > 15) return { ok: false, erro: 'no maximo 15 itens por proposta' };
  const porId = new Map((catalogo || []).map((c) => [c.id, c]));
  const itens = [];
  for (const p of pedidos) {
    const c = porId.get(String(p && p.id));
    if (!c) return { ok: false, erro: `item "${p && p.id}" nao existe no catalogo; so posso usar itens do catalogo` };
    const qtd = p.qtd === undefined ? 1 : Number(p.qtd);
    if (!Number.isInteger(qtd) || qtd < 1 || qtd > 99) return { ok: false, erro: `quantidade invalida em "${c.nome}" (1 a 99)` };
    itens.push({ id: c.id, nome: c.nome, descricao: c.descricao, preco_aoa: c.preco_aoa, qtd, subtotal_aoa: c.preco_aoa * qtd });
  }
  const total = itens.reduce((a, i) => a + i.subtotal_aoa, 0);
  return { ok: true, itens, total_aoa: total };
}

// Texto livre (escrito pela IA) que vai para o PDF: nao pode conter precos, numeros de 3+ digitos, percentagens nem moeda.
function contemPreco(t) {
  return /\d{3,}|\d\s*%|\b(kz|akz|aoa|kwanzas?|usd|eur|euros?|dolares?)\b|\b\d+\s*(mil|milhoes|milhao)\b/i.test(String(t || ''));
}
function limparTexto(t, max) {
  return String(t || '').replace(/[*_`#>~]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

// ------------------------------------------------------------ horarios
function sobrepoe(a0, a1, b0, b1, margemMs) {
  return a0 < b1 + margemMs && a1 + margemMs > b0;
}

// ocupados: [{start, end}] (Date ou ISO). Devolve inicios (Date) livres, por ordem.
function gerarSlots(o) {
  const agora = o.agora instanceof Date ? o.agora : new Date(o.agora);
  const h = o.horario;
  const dur = o.duracaoMin * MIN;
  const margem = (o.margemMin || 0) * MIN;
  const ini = parseHHMM(h.inicio);
  const fim = parseHHMM(h.fim);
  const pi = h.pausa_inicio ? parseHHMM(h.pausa_inicio) : null;
  const pf = h.pausa_fim ? parseHHMM(h.pausa_fim) : null;
  const minInicio = agora.getTime() + (o.antecedenciaMin || 0) * MIN;
  const ocupados = (o.ocupados || []).map((b) => [new Date(b.start).getTime(), new Date(b.end).getTime()]).filter((b) => !isNaN(b[0]) && !isNaN(b[1]));
  const max = o.max || 40;
  const slots = [];
  const hoje = paraLuanda(agora);
  for (let i = 0; i <= (o.diasAFrente || 10) && slots.length < max; i++) {
    const base = deLuanda(hoje.y, hoje.m, hoje.d + i, 12, 0); // meio-dia evita fronteiras de dia
    const dia = paraLuanda(base);
    if (!h.dias.includes(dia.dow)) continue;
    for (let t = ini; t + o.duracaoMin <= fim && slots.length < max; t += o.duracaoMin) {
      if (pi !== null && pf !== null && t < pf && t + o.duracaoMin > pi) continue;
      const s = deLuanda(dia.y, dia.m, dia.d, Math.floor(t / 60), t % 60).getTime();
      if (s < minInicio) continue;
      if (ocupados.some((b) => sobrepoe(s, s + dur, b[0], b[1], margem))) continue;
      slots.push(new Date(s));
    }
  }
  return slots;
}

// Dois horarios para propor: o primeiro livre e o seguinte noutro dia (ou o mais afastado do mesmo dia).
function escolherPropostas(slots, n = 2) {
  if (slots.length <= 1) return slots.slice(0, n);
  const primeiro = slots[0];
  const dia0 = paraLuanda(primeiro);
  const outro = slots.find((s) => { const d = paraLuanda(s); return d.d !== dia0.d || d.m !== dia0.m; });
  const segundo = outro || slots[Math.min(slots.length - 1, 3)];
  return [primeiro, segundo].slice(0, n);
}

function formatarSlot(date) {
  const p = paraLuanda(date);
  const dias = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
  const meses = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const hh = String(p.h).padStart(2, '0') + ':' + String(p.mi).padStart(2, '0');
  return `${dias[p.dow]}, ${p.d} de ${meses[p.m - 1]}, às ${hh}`;
}
function formatarHora(date) {
  const p = paraLuanda(date);
  return String(p.h).padStart(2, '0') + ':' + String(p.mi).padStart(2, '0');
}
function formatarData(date) {
  const p = paraLuanda(date);
  return `${String(p.d).padStart(2, '0')}/${String(p.m).padStart(2, '0')}/${p.y}`;
}

// Um inicio so e aceite se for exatamente um dos slots livres calculados agora.
function slotValido(inicio, slotsLivres) {
  const t = new Date(inicio).getTime();
  return !isNaN(t) && slotsLivres.some((s) => s.getTime() === t);
}

// ------------------------------------------------------------ supervisao
function deveReter(modo, interesse) {
  if (modo === 'todos') return true;
  if (modo === 'quentes') return interesse === 'quente';
  return false;
}

// ------------------------------------------------------------ lembretes
// libertar_em = inicio - antecedencia; nao_depois = inicio. Devolve o estado em que o lembrete deve estar agora.
function estadoLembrete(agora, inicio, antecedenciaMin) {
  const a = new Date(agora).getTime();
  const i = new Date(inicio).getTime();
  if (a >= i) return 'descartar'; // a consulta ja comecou ou passou
  if (a >= i - antecedenciaMin * MIN) return 'enviar';
  return 'esperar';
}

// ------------------------------------------------------------ objecoes
const TIPOS_OBJECAO = ['preco', 'ja_tenho', 'prioridade', 'decisor', 'tempo', 'confianca'];

function semAcentos(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
function normalizarGatilhos(g) {
  const arr = Array.isArray(g) ? g : typeof g === 'string' ? g.split(/[,;\n]/) : [];
  return [...new Set(arr.map((x) => semAcentos(x).trim()).filter((x) => x.length >= 2 && x.length <= 60))].slice(0, 20);
}
function casarObjecao(texto, objecoes) {
  const t = semAcentos(texto);
  let melhor = null;
  let n = 0;
  for (const o of objecoes || []) {
    if (!o.ativo) continue;
    const c = (o.gatilhos || []).filter((g) => t.includes(semAcentos(g))).length;
    if (c > n) { n = c; melhor = o; }
  }
  return melhor;
}

module.exports = {
  LUANDA_MIN, DEFAULTS, TIPOS_OBJECAO,
  paraLuanda, deLuanda, parseHHMM, normalizarHorario, inteiroEntre, slug,
  normalizarCatalogo, formatarAOA, montarItensProposta, contemPreco, limparTexto,
  sobrepoe, gerarSlots, escolherPropostas, formatarSlot, formatarHora, formatarData, slotValido,
  deveReter, estadoLembrete, semAcentos, normalizarGatilhos, casarObjecao,
};
