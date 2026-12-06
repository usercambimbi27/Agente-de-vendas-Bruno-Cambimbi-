process.env.TZ = process.env.TZ || 'Africa/Luanda';

const express = require('express');
const cron = require('node-cron');
const { Pool } = require('pg');

// ---------------------------------------------------------------- config
const C = {
  port: process.env.PORT || 3000,
  dbUrl: process.env.DATABASE_URL,
  wahaUrl: (process.env.WAHA_URL || '').replace(/\/$/, ''),
  wahaKey: process.env.WAHA_API_KEY || '',
  session: process.env.WAHA_SESSION || 'default',
  groqKey: process.env.GROQ_API_KEY || '',
  model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  appToken: process.env.APP_TOKEN || '',
  hookKey: process.env.WEBHOOK_KEY || '',
  origin: process.env.ALLOWED_ORIGIN || '*',
  dailyLimit: parseInt(process.env.DAILY_LIMIT || '20', 10),
  intervalMin: parseInt(process.env.SEND_INTERVAL_MIN || '15', 10),
  winStart: process.env.WINDOW_START || '09:00',
  winEnd: process.env.WINDOW_END || '13:50',
  notifyNumber: process.env.NOTIFY_NUMBER || '',
  testNumber: normalizePhone(process.env.TEST_NUMBER || process.env.NOTIFY_NUMBER || ''),
  tz: process.env.TZ,
};

const pool = new Pool({ connectionString: C.dbUrl });
const db = (text, params) => pool.query(text, params);

// ---------------------------------------------------------------- defaults
const DEFAULT_SALES_PROMPT = `Es o assistente virtual de vendas da KwanzaTECH, uma empresa de desenvolvimento de software de Huambo e Luanda, Angola.
Objectivo: conversar com empresarios que receberam a nossa mensagem de prospeccao, perceber o negocio deles e convidar para uma consulta gratuita.
Metodo (SPIN Selling): primeiro percebe a Situacao do negocio, depois descobre Problemas, mostra as Implicacoes de nao os resolver e deixa que a pessoa diga o Beneficio de os resolver. Faz UMA pergunta de cada vez.
Regras:
- Portugues de Angola, mensagens curtas (maximo 3 frases), naturais, sem formalidade excessiva.
- Nunca inventes precos, prazos ou promessas. Se pedirem preco, proposta ou contrato, diz que um responsavel da KwanzaTECH vai contactar e marca wants_human=true.
- Se perguntarem quem es, diz que es o assistente virtual da KwanzaTECH.
- Nao insistas se a pessoa mostrar desinteresse. Agradece e termina com educacao.
- O objectivo final e marcar a consulta gratuita: quando houver interesse, propoe um dia e hora.`;

const DEFAULT_SETTINGS = {
  tone: 'amigavel e directo',
  auto_reply: true,
  sales_prompt: DEFAULT_SALES_PROMPT,
  images: [], // [{name, url}]
};

async function getSettings() {
  const { rows } = await db('SELECT key, value FROM settings');
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) s[r.key] = r.value;
  return s;
}
async function setSetting(key, value) {
  await db(
    'INSERT INTO settings(key, value) VALUES($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    [key, JSON.stringify(value)]
  );
}

// ---------------------------------------------------------------- database
async function initDb() {
  await db(`
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      phone TEXT UNIQUE NOT NULL,
      name TEXT,
      business TEXT,
      message TEXT,
      image_url TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      interest TEXT,
      agent_paused BOOLEAN NOT NULL DEFAULT FALSE,
      error TEXT,
      sent_at TIMESTAMPTZ,
      last_inbound_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES leads(id) ON DELETE CASCADE,
      direction TEXT NOT NULL,
      source TEXT,
      body TEXT,
      wid TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS messages_lead_idx ON messages(lead_id, id);
    CREATE INDEX IF NOT EXISTS messages_wid_idx ON messages(wid);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB);
    CREATE TABLE IF NOT EXISTS alerts (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES leads(id) ON DELETE CASCADE,
      kind TEXT,
      reason TEXT,
      seen BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

// ---------------------------------------------------------------- helpers
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d.startsWith('9')) d = '244' + d;
  return d.length >= 11 ? d : '';
}

function inWindow() {
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = C.winStart.split(':').map(Number);
  const [eh, em] = C.winEnd.split(':').map(Number);
  return cur >= sh * 60 + sm && cur <= eh * 60 + em;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- WAHA
async function waha(path, body) {
  const res = await fetch(C.wahaUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': C.wahaKey },
    body: JSON.stringify({ session: C.session, ...body }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`WAHA ${res.status}: ${t.slice(0, 200)}`);
  }
  return res.json().catch(() => ({}));
}

async function sendWhatsApp(phone, text, imageUrl) {
  const chatId = phone + '@c.us';
  if (imageUrl) {
    const ext = (imageUrl.split('?')[0].split('.').pop() || 'jpg').toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return waha('/api/sendImage', {
      chatId,
      file: { mimetype: mime, filename: 'imagem.' + ext, url: imageUrl },
      caption: text,
    });
  }
  return waha('/api/sendText', { chatId, text });
}

// ---------------------------------------------------------------- Groq
async function groq(messages, opts = {}) {
  const body = { model: C.model, messages, temperature: opts.temperature ?? 0.6 };
  if (opts.json) body.response_format = { type: 'json_object' };
  if (opts.tools) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + C.groqKey },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Groq ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  return data.choices[0].message;
}

async function generateOutreach(lead, instruction) {
  const s = await getSettings();
  const sys = `Escreves a primeira mensagem de prospeccao por WhatsApp da KwanzaTECH (desenvolvimento de software, Angola).
Tom: ${s.tone}. Portugues de Angola. Maximo 3 frases curtas, sem emojis, sem pressao.
Adapta ao ramo do contacto e termina a convidar para uma consulta gratuita. Devolve apenas o texto da mensagem.`;
  const user = `Nome: ${lead.name || 'desconhecido'}\nRamo: ${lead.business || 'nao indicado'}${
    lead.message ? `\nMensagem actual:\n${lead.message}` : ''
  }${instruction ? `\nInstrucao: ${instruction}` : ''}`;
  const m = await groq([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0.7 });
  return (m.content || '').trim();
}

// ---------------------------------------------------------------- alerts
async function raiseAlert(lead, kind, reason) {
  await db('INSERT INTO alerts(lead_id, kind, reason) VALUES($1,$2,$3)', [lead.id, kind, reason]);
  if (C.notifyNumber && lead.phone !== C.testNumber) {
    const label = kind === 'quente' ? 'Lead quente' : 'Pede atendimento humano';
    const text = `${label}: ${lead.name || lead.phone} (${lead.business || 'sem ramo'}). ${reason || ''}`.trim();
    sendWhatsApp(normalizePhone(C.notifyNumber), text).catch((e) => console.error('notify', e.message));
  }
}

// ---------------------------------------------------------------- envio espaçado
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    if (!inWindow()) return;
    const { rows } = await db(
      `SELECT count(*)::int AS n, max(created_at) AS last FROM messages
       WHERE direction='out' AND source='campaign'
       AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`,
      [C.tz]
    );
    const { n, last } = rows[0];
    if (n >= C.dailyLimit) return;
    if (last && Date.now() - new Date(last).getTime() < C.intervalMin * 60000 - 5000) return;

    const { rows: leads } = await db("SELECT * FROM leads WHERE status='pending' ORDER BY id LIMIT 1");
    if (!leads.length) return;
    await sendLead(leads[0], 'campaign');
  } catch (e) {
    console.error('tick', e.message);
  } finally {
    ticking = false;
  }
}

async function sendLead(lead, source) {
  try {
    const text = lead.message || (await generateOutreach(lead));
    await sendWhatsApp(lead.phone, text, lead.image_url);
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', source, text]);
    await db("UPDATE leads SET status='sent', message=$2, sent_at=now(), error=NULL WHERE id=$1", [lead.id, text]);
    return { ok: true, text };
  } catch (e) {
    await db("UPDATE leads SET status='failed', error=$2 WHERE id=$1", [lead.id, e.message.slice(0, 300)]);
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------- respostas automáticas
const STOP_RE = /\b(parar|pare|stop|n[aã]o quero|remover|cancelar|n[aã]o me contactem)\b/i;

async function handleInbound(lead, text) {
  await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'in', 'whatsapp', text]);
  await db(
    "UPDATE leads SET last_inbound_at=now(), status=CASE WHEN status='sent' THEN 'replied' ELSE status END WHERE id=$1",
    [lead.id]
  );

  if (lead.status === 'opted_out') return;

  if (STOP_RE.test(text)) {
    await db("UPDATE leads SET status='opted_out', interest='frio' WHERE id=$1", [lead.id]);
    await sleep(4000);
    const bye = 'Sem problema, nao voltamos a contactar. Obrigado pela atencao e muito sucesso para o seu negocio.';
    await sendWhatsApp(lead.phone, bye);
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', 'agent', bye]);
    return;
  }

  const s = await getSettings();
  if (!s.auto_reply || lead.agent_paused) return;

  const { rows: hist } = await db("SELECT direction, body FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 14", [lead.id]);
  hist.reverse();

  const sys = `${s.sales_prompt}
Tom: ${s.tone}.
Contacto: ${lead.name || 'sem nome'} | Ramo: ${lead.business || 'nao indicado'}.
Devolve APENAS JSON: {"reply": "texto a enviar", "interest": "frio|morno|quente", "wants_human": true|false, "reason": "porque classificaste assim, 1 frase"}.
"quente" = pede preco, proposta, reuniao, prazo, ou mostra necessidade clara e urgencia. "morno" = curioso, faz perguntas. "frio" = pouco interesse.`;

  const msgs = [{ role: 'system', content: sys }];
  for (const h of hist) msgs.push({ role: h.direction === 'out' ? 'assistant' : 'user', content: h.body });

  const m = await groq(msgs, { json: true });
  let out;
  try {
    out = JSON.parse(m.content);
  } catch {
    return;
  }

  const interest = ['frio', 'morno', 'quente'].includes(out.interest) ? out.interest : 'morno';
  await db('UPDATE leads SET interest=$2 WHERE id=$1', [lead.id, interest]);

  if (interest === 'quente' && lead.interest !== 'quente') await raiseAlert(lead, 'quente', out.reason);
  const isTest = lead.phone === C.testNumber;
  if (out.wants_human) {
    if (!isTest) await db('UPDATE leads SET agent_paused=TRUE WHERE id=$1', [lead.id]);
    await raiseAlert(lead, 'humano', out.reason);
  }

  if (out.reply && String(out.reply).trim()) {
    await sleep(isTest ? 2000 : 8000 + Math.random() * 17000); // pausa natural
    await sendWhatsApp(lead.phone, String(out.reply).trim());
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', 'agent', String(out.reply).trim()]);
  }

  if (isTest) {
    await sleep(1500);
    await sendWhatsApp(
      lead.phone,
      `[teste] interesse: ${interest} | pede humano: ${out.wants_human ? 'sim' : 'nao'} | ${out.reason || 'sem motivo'}`
    );
  }
}

// ---------------------------------------------------------------- agente do painel (comandos)
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_leads',
      description: 'Lista leads, opcionalmente filtrados por estado (pending, sent, replied, opted_out, failed) e interesse (frio, morno, quente).',
      parameters: {
        type: 'object',
        properties: { status: { type: 'string' }, interest: { type: 'string' }, limit: { type: 'integer' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rewrite_message',
      description: 'Reescreve a mensagem de prospeccao de um lead que ainda nao foi enviado, segundo uma instrucao.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, instruction: { type: 'string' } },
        required: ['lead_id', 'instruction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_tone',
      description: 'Muda o tom de voz usado nas mensagens e nas respostas do agente.',
      parameters: { type: 'object', properties: { tone: { type: 'string' } }, required: ['tone'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'attach_image',
      description: 'Anexa uma imagem (URL) a um lead; sera enviada junto com a mensagem. image_url vazio remove a imagem.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, image_url: { type: 'string' } },
        required: ['lead_id', 'image_url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_now',
      description: 'Envia agora a mensagem de UM lead pendente. Usar so quando o utilizador pedir explicitamente.',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' } }, required: ['lead_id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pause_agent',
      description: 'Pausa ou retoma as respostas automaticas para um lead.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, paused: { type: 'boolean' } },
        required: ['lead_id', 'paused'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_auto_reply',
      description: 'Liga ou desliga as respostas automaticas globalmente.',
      parameters: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'] },
    },
  },
];

async function runTool(name, a) {
  switch (name) {
    case 'list_leads': {
      const where = [];
      const p = [];
      if (a.status) { p.push(a.status); where.push(`status=$${p.length}`); }
      if (a.interest) { p.push(a.interest); where.push(`interest=$${p.length}`); }
      p.push(Math.min(a.limit || 15, 30));
      const { rows } = await db(
        `SELECT id, name, business, phone, status, interest, agent_paused FROM leads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT $${p.length}`,
        p
      );
      return rows;
    }
    case 'rewrite_message': {
      const { rows } = await db('SELECT * FROM leads WHERE id=$1', [a.lead_id]);
      if (!rows.length) return { error: 'lead nao encontrado' };
      if (rows[0].status !== 'pending') return { error: 'este lead ja foi contactado' };
      const text = await generateOutreach(rows[0], a.instruction);
      await db('UPDATE leads SET message=$2 WHERE id=$1', [a.lead_id, text]);
      return { new_message: text };
    }
    case 'set_tone':
      await setSetting('tone', a.tone);
      return { ok: true, tone: a.tone };
    case 'attach_image':
      await db('UPDATE leads SET image_url=$2 WHERE id=$1', [a.lead_id, a.image_url || null]);
      return { ok: true };
    case 'send_now': {
      const { rows } = await db('SELECT * FROM leads WHERE id=$1', [a.lead_id]);
      if (!rows.length) return { error: 'lead nao encontrado' };
      if (rows[0].status !== 'pending') return { error: 'este lead ja foi contactado' };
      return sendLead(rows[0], 'manual');
    }
    case 'pause_agent':
      await db('UPDATE leads SET agent_paused=$2 WHERE id=$1', [a.lead_id, !!a.paused]);
      return { ok: true };
    case 'set_auto_reply':
      await setSetting('auto_reply', !!a.enabled);
      return { ok: true, auto_reply: !!a.enabled };
    default:
      return { error: 'ferramenta desconhecida' };
  }
}

async function agentChat(history, userMessage) {
  const s = await getSettings();
  const sys = `Es o agente de vendas do Bruno (KwanzaTECH) dentro da app ProspectaZap. Executas os comandos dele com as ferramentas disponiveis (listar leads, reescrever mensagens, mudar o tom, anexar imagens, enviar um lead, pausar respostas).
Tom actual: ${s.tone}. Respostas auto: ${s.auto_reply ? 'ligadas' : 'desligadas'}.
Responde em portugues, curto. Quando reescreveres uma mensagem, mostra o texto novo. Nunca envies mensagens sem o Bruno pedir.`;
  const msgs = [{ role: 'system', content: sys }, ...(history || []).slice(-10), { role: 'user', content: userMessage }];

  for (let i = 0; i < 5; i++) {
    const m = await groq(msgs, { tools: TOOLS, temperature: 0.3 });
    if (!m.tool_calls || !m.tool_calls.length) return m.content || '';
    msgs.push(m);
    for (const tc of m.tool_calls) {
      let result;
      try {
        result = await runTool(tc.function.name, JSON.parse(tc.function.arguments || '{}'));
      } catch (e) {
        result = { error: e.message };
      }
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
    }
  }
  return 'Nao consegui concluir o pedido. Tenta de outra forma.';
}

// ---------------------------------------------------------------- HTTP
const app = express();
app.use(express.json({ limit: '5mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', C.origin);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-app-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(req.method, req.path, e.message);
  res.status(500).json({ error: e.message });
});

app.get('/health', (_req, res) => res.json({ ok: true }));

// Webhook da WAHA (autenticado por ?key=)
app.post('/api/webhook/waha', (req, res) => {
  if (!C.hookKey || req.query.key !== C.hookKey) return res.sendStatus(401);
  res.sendStatus(200);
  (async () => {
    const ev = req.body || {};
    if (ev.event !== 'message') return;
    const p = ev.payload || {};
    if (p.fromMe) return;
    const from = String(p.from || '');
    if (from.endsWith('@g.us') || from.includes('status@broadcast')) return;
    let raw = from.split('@')[0];
    if (from.endsWith('@lid')) {
      const alt = p._data?.key?.senderPn || p._data?.key?.remoteJidAlt || p.remoteJidAlt || '';
      if (alt) raw = String(alt).split('@')[0];
    }
    const phone = normalizePhone(raw) || raw;
    const text = (p.body || '').trim();
    if (!text) return;
    if (p.id) {
      const dup = await db('SELECT 1 FROM messages WHERE wid=$1 LIMIT 1', [String(p.id)]);
      if (dup.rows.length) return;
    }
    const isTest = !!C.testNumber && phone === C.testNumber;
    let { rows } = await db('SELECT * FROM leads WHERE phone=$1', [phone]);
    if (!rows.length && isTest) {
      rows = (await db(
        "INSERT INTO leads(phone, name, business, status, message) VALUES($1,'Teste','negocio de teste','sent','Mensagem de teste') RETURNING *",
        [phone]
      )).rows;
    }
    if (!rows.length) return;
    const lead = rows[0];
    if (isTest) {
      const cmd = text.toLowerCase();
      if (cmd === '/reset') {
        await db('DELETE FROM messages WHERE lead_id=$1', [lead.id]);
        await db("UPDATE leads SET status='sent', interest=NULL, agent_paused=FALSE WHERE id=$1", [lead.id]);
        await sendWhatsApp(phone, '[teste] conversa reiniciada.');
        return;
      }
      if (cmd.startsWith('/ramo ')) {
        const ramo = text.slice(6).trim();
        await db('UPDATE leads SET business=$2 WHERE id=$1', [lead.id, ramo]);
        await sendWhatsApp(phone, `[teste] ramo do lead: ${ramo}`);
        return;
      }
      if (lead.status === 'pending') {
        await db("UPDATE leads SET status='sent' WHERE id=$1", [lead.id]);
        lead.status = 'sent';
      }
    }
    if (lead.status === 'pending') return; // so responde a quem ja foi contactado
    if (p.id) await db('INSERT INTO messages(lead_id, direction, source, body, wid) VALUES($1,$2,$3,$4,$5)', [lead.id, 'marker', 'wid', '', String(p.id)]);
    await handleInbound(lead, text);
  })().catch((e) => console.error('webhook', e.message));
});

// Tudo o resto exige o token da app
app.use('/api', (req, res, next) => {
  if (!C.appToken || req.get('x-app-token') !== C.appToken) return res.sendStatus(401);
  next();
});

app.get('/api/status', wrap(async (_req, res) => {
  const { rows: st } = await db('SELECT status, count(*)::int AS n FROM leads GROUP BY status');
  const { rows: sent } = await db(
    `SELECT count(*)::int AS n FROM messages WHERE direction='out' AND source='campaign'
     AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`, [C.tz]);
  const s = await getSettings();
  res.json({
    leads: Object.fromEntries(st.map((r) => [r.status, r.n])),
    sent_today: sent[0].n,
    daily_limit: C.dailyLimit,
    window: `${C.winStart}-${C.winEnd}`,
    in_window: inWindow(),
    tone: s.tone,
    auto_reply: s.auto_reply,
  });
}));

app.get('/api/leads', wrap(async (req, res) => {
  const where = [];
  const p = [];
  if (req.query.status) { p.push(req.query.status); where.push(`status=$${p.length}`); }
  if (req.query.interest) { p.push(req.query.interest); where.push(`interest=$${p.length}`); }
  p.push(Math.min(parseInt(req.query.limit || '200', 10), 2000));
  const { rows } = await db(
    `SELECT * FROM leads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT $${p.length}`, p);
  res.json(rows);
}));

app.post('/api/leads', wrap(async (req, res) => {
  const list = Array.isArray(req.body) ? req.body : req.body.leads;
  if (!Array.isArray(list)) return res.status(400).json({ error: 'envia uma lista de leads' });
  let added = 0, skipped = 0, invalid = 0;
  for (const l of list.slice(0, 2000)) {
    const phone = normalizePhone(l.phone || l.numero || l.telefone);
    if (!phone) { invalid++; continue; }
    const r = await db(
      `INSERT INTO leads(phone, name, business, message, image_url) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (phone) DO NOTHING RETURNING id`,
      [phone, l.name || l.nome || null, l.business || l.ramo || null, l.message || l.mensagem || null, l.image_url || null]
    );
    r.rows.length ? added++ : skipped++;
  }
  res.json({ added, skipped, invalid });
}));

app.patch('/api/leads/:id', wrap(async (req, res) => {
  const allowed = ['name', 'business', 'message', 'image_url', 'agent_paused', 'status'];
  const sets = [];
  const p = [req.params.id];
  for (const k of allowed) {
    if (k in req.body) { p.push(req.body[k]); sets.push(`${k}=$${p.length}`); }
  }
  if (!sets.length) return res.status(400).json({ error: 'nada para actualizar' });
  const { rows } = await db(`UPDATE leads SET ${sets.join(',')} WHERE id=$1 RETURNING *`, p);
  res.json(rows[0] || null);
}));

app.post('/api/leads/:id/send', wrap(async (req, res) => {
  const { rows } = await db('SELECT * FROM leads WHERE id=$1', [req.params.id]);
  if (!rows.length) return res.sendStatus(404);
  res.json(await sendLead(rows[0], 'manual'));
}));

app.get('/api/leads/:id/messages', wrap(async (req, res) => {
  const { rows } = await db(
    "SELECT id, direction, source, body, created_at FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id", [req.params.id]);
  res.json(rows);
}));

app.get('/api/alerts', wrap(async (req, res) => {
  const { rows } = await db(
    `SELECT a.id, a.kind, a.reason, a.seen, a.created_at, l.id AS lead_id, l.name, l.phone, l.business
     FROM alerts a JOIN leads l ON l.id=a.lead_id
     ${req.query.all ? '' : 'WHERE a.seen=FALSE'} ORDER BY a.id DESC LIMIT 50`);
  res.json(rows);
}));

app.post('/api/alerts/:id/seen', wrap(async (req, res) => {
  await db('UPDATE alerts SET seen=TRUE WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
}));

app.get('/api/settings', wrap(async (_req, res) => res.json(await getSettings())));
app.put('/api/settings', wrap(async (req, res) => {
  for (const k of ['tone', 'auto_reply', 'sales_prompt', 'images']) {
    if (k in req.body) await setSetting(k, req.body[k]);
  }
  res.json(await getSettings());
}));

app.post('/api/agent', wrap(async (req, res) => {
  const { message, history } = req.body || {};
  if (!message) return res.status(400).json({ error: 'mensagem em falta' });
  res.json({ reply: await agentChat(history, message) });
}));

// ---------------------------------------------------------------- arranque
(async () => {
  await initDb();
  cron.schedule('* * * * *', tick);
  app.listen(C.port, () => console.log(`ProspectaZap backend na porta ${C.port} (${C.tz})`));
})().catch((e) => {
  console.error('arranque falhou', e);
  process.exit(1);
});
