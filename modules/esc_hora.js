'use strict';
// Etapa E, funcao 3: melhor hora por ramo.
// Taxa de resposta (em 48 h) por ramo, hora e dia da semana, so com amostra minima.
// Se esc_hora_ativo estiver ligado, a fila PREFERE, entre os leads pendentes, os do ramo cuja melhor hora e a hora atual.
// Nunca espera nem adia: se nenhum lead estiver "na sua hora", sai o proximo na ordem normal. Assim nunca sai da
// janela nem do limite (quem decide se ha envio continua a ser o tick() do server.js).
const { norm, pct, wilson, num, ativo } = require('./esc_util');

const DIAS = ['segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo']; // isodow 1..7
const CACHE_MS = 5 * 60 * 1000;

const mins = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};

// a hora h (0 a 23) toca a janela [ini, fim]?
function horaNaJanela(h, ini, fim) {
  const a = mins(ini);
  const b = mins(fim);
  if (a === null || b === null) return true;
  return h * 60 <= b && h * 60 + 59 >= a;
}

function bucket(rows, chave) {
  const m = new Map();
  for (const r of rows) {
    const k = r[chave];
    const c = m.get(k) || { n: 0, resp: 0 };
    c.n++;
    if (r.resp) c.resp++;
    m.set(k, c);
  }
  return m;
}

function vistaBuckets(m, minimo, nome) {
  return [...m.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([k, c]) => {
      const ic = wilson(c.resp, c.n);
      return {
        ...nome(k),
        n: c.n,
        respostas: c.resp,
        taxa: pct(c.resp / c.n),
        ic95: [pct(ic[0]), pct(ic[1])],
        suficiente: c.n >= minimo,
      };
    });
}

function melhor(buckets) {
  const ok = buckets.filter((b) => b.suficiente);
  if (!ok.length) return null;
  return ok.reduce((a, b) => (b.taxa > a.taxa ? b : a));
}

// rows: [{ ramo, hora, dia, resp }]
function agregarHora(rows, minimo, janela) {
  const porRamo = new Map();
  for (const r of rows) {
    const k = norm(r.ramo);
    if (!k) continue;
    if (!porRamo.has(k)) porRamo.set(k, { ramo: String(r.ramo).trim(), rows: [] });
    porRamo.get(k).rows.push(r);
  }
  const hv = (m) => vistaBuckets(m, minimo, (h) => ({ hora: h }));
  const dv = (m) => vistaBuckets(m, minimo, (d) => ({ dia: d, dia_nome: DIAS[d - 1] }));
  const geral = { n: rows.length, horas: hv(bucket(rows, 'hora')), dias: dv(bucket(rows, 'dia')) };
  const ramos = [...porRamo.values()].map((g) => {
    const horas = hv(bucket(g.rows, 'hora'));
    const dias = dv(bucket(g.rows, 'dia'));
    const mh = melhor(horas);
    const md = melhor(dias);
    const rec = mh
      ? {
          hora: mh.hora,
          taxa: mh.taxa,
          n: mh.n,
          na_janela: janela ? horaNaJanela(mh.hora, janela.winStart, janela.winEnd) : true,
          confianca: mh.n >= 2 * minimo ? 'media' : 'baixa',
        }
      : null;
    return { ramo: g.ramo, chave: norm(g.ramo), n: g.rows.length, horas, dias, recomendacao: rec, melhor_dia: md ? { dia: md.dia, dia_nome: md.dia_nome, taxa: md.taxa, n: md.n } : null };
  });
  ramos.sort((a, b) => b.n - a.n);
  return { minimo, geral, ramos };
}

// Preferencia estavel: primeiro os candidatos cujo ramo tem melhor hora = hora atual (e dentro da janela);
// os restantes mantem a ordem recebida. Nunca remove nem adia ninguem.
function preferirNaHora(candidatos, recPorRamo, horaAgora) {
  const na = [];
  const resto = [];
  for (const c of candidatos) {
    const r = recPorRamo.get(norm(c.business));
    (r && r.na_janela && r.hora === horaAgora ? na : resto).push(c);
  }
  return [...na, ...resto];
}

function horaAgora(tz) {
  return Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: tz }).format(new Date()));
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'esc_melhor_hora',
      description: 'Mostra a taxa de resposta em 48 horas por ramo, hora e dia da semana (so com amostra minima) e a melhor hora recomendada por ramo, com intervalo de confianca e aviso de amostra pequena. So leitura. Nunca recomendes uma hora com amostra pequena.',
      parameters: { type: 'object', properties: { ramo: { type: 'string' } } },
    },
  },
];

function create(deps) {
  const { db, getSettings, C } = deps;
  let cache = null;

  async function carregar() {
    const s = await getSettings();
    const minimo = num(s.esc_amostra_min_hora, 15, 3, 200);
    const { rows } = await db(
      `SELECT lower(trim(l.business)) AS ramo,
              extract(hour FROM fo.created_at AT TIME ZONE $1)::int AS hora,
              extract(isodow FROM fo.created_at AT TIME ZONE $1)::int AS dia,
              EXISTS (SELECT 1 FROM messages m WHERE m.lead_id = l.id AND m.direction = 'in'
                        AND m.created_at > fo.created_at AND m.created_at <= fo.created_at + interval '48 hours') AS resp
       FROM leads l
       JOIN LATERAL (SELECT created_at FROM messages WHERE lead_id = l.id AND direction = 'out' AND source IN ('campaign','manual') ORDER BY id LIMIT 1) fo ON true
       WHERE l.business IS NOT NULL AND trim(l.business) <> ''
         AND fo.created_at < now() - interval '48 hours'
         AND NOT EXISTS (SELECT 1 FROM messages m0 WHERE m0.lead_id = l.id AND m0.direction = 'in' AND m0.created_at <= fo.created_at)`,
      [C.tz]
    );
    return agregarHora(rows, minimo, deps.scheduleFrom(s));
  }

  async function relatorio(ramo) {
    const r = await carregar();
    if (ramo) {
      const k = norm(ramo);
      return { ...r, ramos: r.ramos.filter((x) => x.chave.includes(k)) };
    }
    return r;
  }

  // mapa chave-do-ramo -> recomendacao (so as que estao dentro da janela), com cache curto
  async function recomendacoes() {
    if (cache && Date.now() - cache.t < CACHE_MS) return cache.m;
    const r = await carregar();
    const m = new Map();
    for (const x of r.ramos) if (x.recomendacao) m.set(x.chave, x.recomendacao);
    cache = { t: Date.now(), m };
    return m;
  }

  const limparCache = () => { cache = null; };

  const impl = { esc_melhor_hora: (a) => relatorio(a && a.ramo) };

  function routes(app, wrap) {
    app.get('/api/esc/hora', wrap(async (req, res) => {
      const r = await relatorio(req.query.ramo);
      const s = await getSettings();
      res.json({ ...r, ativo: ativo(s) && s.esc_hora_ativo === true });
    }));
  }

  return { impl, routes, recomendacoes, relatorio, limparCache, horaAgora: () => horaAgora(C.tz) };
}

module.exports = { TOOLS, create, agregarHora, horaNaJanela, preferirNaHora, horaAgora, DIAS };
