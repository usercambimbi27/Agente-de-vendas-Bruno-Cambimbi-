'use strict';
// Etapa E, funcao 4: e-mail pelo backend (substitui o Make).
// Fila propria (esc_email_fila), limite diario, intervalo, janela e pausa global do backend, lista de supressao
// (esc_email_supressao) e linha de saida em TODOS os e-mails. O texto e escrito pela mesma IA.
// Credenciais so em variaveis de ambiente: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM.
const crypto = require('crypto');
const { num, limparTexto, ativo } = require('./esc_util');

const EMAIL_RE = /^[^\s@<>",;]{1,64}@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/;
const MAX_LOTE = 100;
const LINHA_SAIDA = 'Se não quiser receber mais e-mails nossos, responda a este e-mail com a palavra SAIR.';

function normEmail(e) {
  const v = String(e == null ? '' : e).trim().toLowerCase();
  return v.length <= 200 && EMAIL_RE.test(v) ? v : '';
}

// ---- ligacao de saida (um clique)
const segredoSair = () => process.env.ESC_EMAIL_SECRET || process.env.APP_TOKEN || '';
const baseSair = () => (process.env.ESC_PUBLIC_URL || '').replace(/\/+$/, '');

function tokenSair(email, segredo) {
  return crypto.createHmac('sha256', segredo).update(normEmail(email)).digest('hex').slice(0, 32);
}
function tokenValido(email, t, segredo) {
  if (!segredo || typeof t !== 'string' || !/^[0-9a-f]{32}$/.test(t)) return false;
  return crypto.timingSafeEqual(Buffer.from(tokenSair(email, segredo)), Buffer.from(t));
}
function linkSair(base, email, segredo) {
  base = String(base || '').replace(/\/+$/, '');
  if (!base || !segredo) return '';
  const e = Buffer.from(normEmail(email), 'utf8').toString('base64url');
  return `${base}/esc/sair?e=${e}&t=${tokenSair(email, segredo)}`;
}

function rodape(urlSair) {
  const l = ['--', 'Bruno | KwanzaTECH', LINHA_SAIDA];
  if (urlSair) l.push(`Ou saia da lista aqui: ${urlSair}`);
  return l.join('\n');
}

// monta o e-mail final: corpo + assinatura + linha de saida (sempre)
function montarMensagem({ corpo, assunto, para, de, urlSair }) {
  const msg = {
    from: de,
    to: para,
    subject: String(assunto).replace(/[\r\n]+/g, ' ').slice(0, 200),
    text: `${String(corpo).trim()}\n\n${rodape(urlSair)}`,
  };
  if (urlSair) {
    msg.headers = { 'List-Unsubscribe': `<${urlSair}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
  }
  return msg;
}

// resposta da IA -> { assunto, corpo } ou null
function parseEmailIA(content) {
  let o;
  try {
    o = JSON.parse(String(content || '').replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const assunto = limparTexto(o.assunto, 120).replace(/\s*\n\s*/g, ' ');
  const corpo = limparTexto(o.corpo, 2000);
  return assunto.length >= 3 && corpo.length >= 20 ? { assunto, corpo } : null;
}

const TAREFA_EMAIL = `

TAREFA AGORA: escreve o PRIMEIRO E-MAIL de prospecção, na voz do Bruno. Isto é um e-mail, não uma mensagem de WhatsApp: ignora o limite de 3 frases e usa 3 a 5 frases curtas.
Estrutura: cumprimento com o nome (se existir); quem és numa frase; uma referência ao ramo formulada como hipótese (nunca afirmes que ele tem um problema); UMA pergunta simples e aberta; uma saída fácil (por exemplo: "se não for prioridade, diga-me").
Regras: texto simples, sem markdown, sem emojis, sem listas, sem links, sem preços, sem inventar factos. NÃO escrevas assinatura nem linha de saída: são acrescentadas automaticamente.
Devolve APENAS JSON: {"assunto": "até 60 caracteres, simples e sem exageros", "corpo": "o texto do e-mail"}.`;

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'esc_email_estado',
      description: 'Mostra a fila de e-mail do backend: pendentes, enviados hoje contra o limite diario, falhados e se o SMTP esta configurado. So leitura.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'esc_email_suprimir',
      description: 'Poe um endereco de e-mail na lista de supressao (nunca mais recebe e-mails nossos) e cancela os e-mails pendentes para ele. Usar quando o Bruno disser que alguem pediu para sair.',
      parameters: { type: 'object', properties: { email: { type: 'string' }, motivo: { type: 'string' } }, required: ['email'] },
    },
  },
];

function create(deps) {
  const { db, getSettings, C } = deps;
  let busy = false;
  let override = null; // testes
  let cache = null;

  function transporte() {
    if (override) return override;
    if (cache) return cache;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    if (!user || !pass) throw new Error('SMTP nao configurado: faltam SMTP_USER e SMTP_PASS no Railway');
    let nodemailer;
    try {
      nodemailer = require('nodemailer');
    } catch {
      throw new Error('o pacote nodemailer nao esta instalado (npm install nodemailer)');
    }
    const port = Number(process.env.SMTP_PORT || 465);
    cache = nodemailer.createTransport({ host: process.env.SMTP_HOST || 'smtp.gmail.com', port, secure: port === 465, auth: { user, pass } });
    return cache;
  }
  const remetente = () => process.env.SMTP_FROM || `KwanzaTECH <${process.env.SMTP_USER || 'sem-remetente@invalid'}>`;
  const smtpConfigurado = () => !!(override || (process.env.SMTP_USER && process.env.SMTP_PASS));

  async function suprimidos(emails) {
    if (!emails.length) return new Set();
    const { rows } = await db('SELECT email FROM esc_email_supressao WHERE email = ANY($1::text[])', [emails]);
    return new Set(rows.map((r) => r.email));
  }

  async function enfileirar(itens) {
    if (!Array.isArray(itens) || !itens.length) return { error: 'envia uma lista de itens' };
    if (itens.length > MAX_LOTE) return { error: `no maximo ${MAX_LOTE} e-mails de cada vez` };
    const validos = [];
    let invalidos = 0;
    for (const it of itens) {
      const email = normEmail(it && it.email);
      if (!email) { invalidos++; continue; }
      validos.push({
        email,
        nome: it.nome ? String(it.nome).slice(0, 300) : null,
        negocio: it.negocio ? String(it.negocio).slice(0, 300) : null,
        assunto: it.assunto ? limparTexto(it.assunto, 200).replace(/\s*\n\s*/g, ' ') : null,
        corpo: it.corpo ? limparTexto(it.corpo, 4000) : null,
        origem: it.id ? String(it.id).slice(0, 40) : null,
      });
    }
    const emails = [...new Set(validos.map((v) => v.email))];
    const sup = await suprimidos(emails);
    const { rows: ex } = await db(
      "SELECT DISTINCT email FROM esc_email_fila WHERE email = ANY($1::text[]) AND estado IN ('pendente','a_enviar','enviado')",
      [emails]
    );
    const jaTem = new Set(ex.map((r) => r.email));
    let colocados = 0, suprimido = 0, repetidos = 0;
    const vistos = new Set();
    for (const v of validos) {
      if (sup.has(v.email)) { suprimido++; continue; }
      if (jaTem.has(v.email) || vistos.has(v.email)) { repetidos++; continue; }
      vistos.add(v.email);
      await db(
        'INSERT INTO esc_email_fila(email, nome, negocio, assunto, corpo, origem) VALUES($1,$2,$3,$4,$5,$6)',
        [v.email, v.nome, v.negocio, v.assunto, v.corpo, v.origem]
      );
      colocados++;
    }
    const r = { colocados, suprimidos: suprimido, repetidos, invalidos };
    if (colocados || suprimido) await deps.audit('app', 'esc_email_enfileirar', { recebidos: itens.length }, r);
    return r;
  }

  async function suprimir(emailBruto, motivo, actor) {
    const email = normEmail(emailBruto);
    if (!email) return { error: 'e-mail invalido' };
    await db(
      'INSERT INTO esc_email_supressao(email, motivo) VALUES($1,$2) ON CONFLICT (email) DO NOTHING',
      [email, motivo ? String(motivo).slice(0, 200) : null]
    );
    const { rowCount } = await db("UPDATE esc_email_fila SET estado='suprimido', erro='na lista de supressao' WHERE email=$1 AND estado IN ('pendente','a_enviar')", [email]);
    const r = { ok: true, email, cancelados: rowCount };
    await deps.audit(actor, 'esc_email_suprimir', { email, motivo: motivo || null }, r);
    return r;
  }

  const hojeSql = "((now() AT TIME ZONE $1)::date AT TIME ZONE $1)";

  async function estado() {
    const s = await getSettings();
    const { rows } = await db(
      `SELECT count(*) FILTER (WHERE estado='pendente')::int AS pendentes,
              count(*) FILTER (WHERE estado='falhou')::int AS falhados,
              count(*) FILTER (WHERE estado='enviado' AND enviado_em >= ${hojeSql})::int AS hoje,
              max(enviado_em) AS ultimo_envio
       FROM esc_email_fila`,
      [C.tz]
    );
    const { rows: sp } = await db('SELECT count(*)::int AS n FROM esc_email_supressao');
    const { rows: ult } = await db('SELECT id, email, nome, estado, erro, assunto, criado_em, enviado_em FROM esc_email_fila ORDER BY id DESC LIMIT 20');
    return {
      ativo: ativo(s) && s.esc_email_ativo === true,
      smtp_configurado: smtpConfigurado(),
      ligacao_sair: !!(baseSair() && segredoSair()),
      limite_diario: num(s.esc_email_limite_dia, 30, 1, 100),
      intervalo_min: num(s.esc_email_intervalo_min, 8, 2, 240),
      enviados_hoje: rows[0].hoje,
      pendentes: rows[0].pendentes,
      falhados: rows[0].falhados,
      ultimo_envio: rows[0].ultimo_envio,
      na_supressao: sp[0].n,
      ultimos: ult,
    };
  }

  async function escreverEmail(item, s) {
    const lead = { name: item.nome, business: item.negocio, stage: null, interest: null, memory: null };
    const sys = deps.agentSystem(lead, s, null, true) + TAREFA_EMAIL;
    const user = [`Nome: ${item.nome || 'desconhecido'}`, `Ramo: ${item.negocio || 'não indicado'}`].join('\n');
    const m = await deps.groq([{ role: 'system', content: sys }, { role: 'user', content: user }], { json: true, temperature: 0.7 });
    return parseEmailIA(m.content);
  }

  const marcar = (id, est, erro) => db('UPDATE esc_email_fila SET estado=$2, erro=$3 WHERE id=$1', [id, est, erro ? String(erro).slice(0, 300) : null]);

  async function processar(item) {
    if ((await suprimidos([item.email])).size) {
      await marcar(item.id, 'suprimido', 'na lista de supressao');
      return { estado: 'suprimido' };
    }
    let { assunto, corpo } = item;
    if (!assunto || !corpo) {
      const t = await escreverEmail(item, await getSettings());
      if (!t) {
        await marcar(item.id, 'falhou', 'a IA nao devolveu um e-mail valido');
        return { estado: 'falhou' };
      }
      assunto = t.assunto;
      corpo = t.corpo;
      await db('UPDATE esc_email_fila SET assunto=$2, corpo=$3 WHERE id=$1', [item.id, assunto, corpo]);
    }
    // o dono pode ter pausado, desligado ou suprimido enquanto a IA escrevia: verifica de novo antes de enviar
    const s2 = await getSettings();
    const sup2 = (await suprimidos([item.email])).size > 0;
    if (sup2) {
      await marcar(item.id, 'suprimido', 'na lista de supressao');
      return { estado: 'suprimido' };
    }
    if (!ativo(s2) || s2.esc_email_ativo !== true || s2.queue_paused) {
      await db("UPDATE esc_email_fila SET estado='pendente', tentativas=GREATEST(tentativas-1,0) WHERE id=$1 AND estado='a_enviar'", [item.id]);
      return { estado: 'adiado' };
    }
    const urlSair = linkSair(baseSair(), item.email, segredoSair());
    const msg = montarMensagem({ corpo, assunto, para: item.email, de: remetente(), urlSair });
    await transporte().sendMail(msg);
    await db("UPDATE esc_email_fila SET estado='enviado', enviado_em=now(), erro=NULL WHERE id=$1", [item.id]);
    return { estado: 'enviado' };
  }

  // chamado por minuto (cron do backend)
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const s = await getSettings();
      if (!ativo(s) || s.esc_email_ativo !== true || s.queue_paused) return;
      if (!deps.inWindow(deps.scheduleFrom(s))) return;
      await db("UPDATE esc_email_fila SET estado='falhou', erro='interrompido a meio; confirma nos Enviados do Gmail antes de repetir' WHERE estado='a_enviar' AND a_enviar_em < now() - interval '15 minutes'");
      const limite = num(s.esc_email_limite_dia, 30, 1, 100);
      const intervalo = num(s.esc_email_intervalo_min, 8, 2, 240);
      const { rows } = await db(
        `SELECT count(*) FILTER (WHERE enviado_em >= ${hojeSql})::int AS n, max(enviado_em) AS last FROM esc_email_fila WHERE estado='enviado'`,
        [C.tz]
      );
      if (rows[0].n >= limite) return;
      if (rows[0].last && Date.now() - new Date(rows[0].last).getTime() < intervalo * 60000 - 5000) return;
      const { rows: c } = await db(
        `UPDATE esc_email_fila SET estado='a_enviar', a_enviar_em=now(), tentativas=tentativas+1
         WHERE id = (SELECT id FROM esc_email_fila WHERE estado='pendente' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING *`
      );
      if (!c.length) return;
      try {
        await processar(c[0]);
      } catch (e) {
        await marcar(c[0].id, 'falhou', e.message);
        console.error('esc email', e.message);
      }
    } catch (e) {
      console.error('esc email tick', e.message);
    } finally {
      busy = false;
    }
  }

  const impl = {
    esc_email_estado: () => estado(),
    esc_email_suprimir: (a) => suprimir(a && a.email, a && a.motivo, 'agent'),
  };

  const pagina = (titulo, corpoHtml) =>
    `<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titulo}</title><style>body{font-family:sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}button{padding:.7rem 1.2rem;font-size:1rem}</style></head><body>${corpoHtml}</body></html>`;
  const escHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function lerSair(req) {
    let email = '';
    try {
      email = normEmail(Buffer.from(String(req.query.e || ''), 'base64url').toString('utf8'));
    } catch {
      email = '';
    }
    return email && tokenValido(email, String(req.query.t || ''), segredoSair()) ? email : '';
  }

  // rotas PUBLICAS (sem x-app-token): so a ligacao de saida, protegida por assinatura HMAC
  function publicRoutes(app, wrap) {
    app.get('/esc/sair', (req, res) => {
      const email = lerSair(req);
      if (!email) return res.status(400).type('html').send(pagina('Ligação inválida', '<p>Ligação inválida ou expirada.</p>'));
      const q = `e=${encodeURIComponent(String(req.query.e))}&t=${encodeURIComponent(String(req.query.t))}`;
      res.type('html').send(pagina('Sair da lista', `<p>Confirma que <b>${escHtml(email)}</b> não quer receber mais e-mails da KwanzaTECH.</p><form method="post" action="/esc/sair?${q}"><button type="submit">Confirmar saída</button></form>`));
    });
    app.post('/esc/sair', wrap(async (req, res) => {
      const email = lerSair(req);
      if (!email) return res.status(400).type('html').send(pagina('Ligação inválida', '<p>Ligação inválida ou expirada.</p>'));
      await suprimir(email, 'saiu pela ligacao do e-mail', 'ligacao');
      res.type('html').send(pagina('Feito', '<p>Pronto. Não voltará a receber e-mails nossos.</p>'));
    }));
  }

  function routes(app, wrap) {
    app.post('/api/esc/email/enfileirar', wrap(async (req, res) => {
      const body = req.body || {};
      const r = await enfileirar(Array.isArray(body) ? body : body.itens);
      res.status(r.error ? 400 : 200).json(r);
    }));
    app.get('/api/esc/email/estado', wrap(async (_req, res) => res.json(await estado())));
    app.post('/api/esc/email/suprimir', wrap(async (req, res) => {
      const r = await suprimir((req.body || {}).email, (req.body || {}).motivo, 'app');
      res.status(r.error ? 400 : 200).json(r);
    }));
    app.get('/api/esc/email/supressao', wrap(async (_req, res) => {
      const { rows } = await db('SELECT email, motivo, criado_em FROM esc_email_supressao ORDER BY criado_em DESC LIMIT 200');
      res.json(rows);
    }));
    app.post('/api/esc/email/:id/cancelar', wrap(async (req, res) => {
      const { rowCount } = await db("UPDATE esc_email_fila SET estado='cancelado' WHERE id=$1 AND estado='pendente'", [req.params.id]);
      res.status(rowCount ? 200 : 409).json({ ok: rowCount > 0 });
    }));
    app.post('/api/esc/email/:id/repetir', wrap(async (req, res) => {
      const { rowCount } = await db("UPDATE esc_email_fila SET estado='pendente', erro=NULL WHERE id=$1 AND estado='falhou'", [req.params.id]);
      res.status(rowCount ? 200 : 409).json({ ok: rowCount > 0 });
    }));
    app.post('/api/esc/email/verificar', wrap(async (_req, res) => {
      try {
        await transporte().verify();
        res.json({ ok: true });
      } catch (e) {
        res.status(502).json({ ok: false, error: String(e.message).slice(0, 200) });
      }
    }));
  }

  return { impl, routes, publicRoutes, tick, enfileirar, suprimir, estado, _setTransporte: (t) => { override = t; } };
}

module.exports = { TOOLS, create, normEmail, tokenSair, tokenValido, linkSair, rodape, montarMensagem, parseEmailIA, LINHA_SAIDA };
