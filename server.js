process.env.TZ = process.env.TZ || 'Africa/Luanda';

const express = require('express');
const cron = require('node-cron');
const { Pool } = require('pg');

// ---------------------------------------------------------------- config
// O agente so usa os modelos GPT-OSS da Groq (120b por defeito; 20b e a alternativa mais rapida)
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
function pickModel(v) {
  const m = (v || '').trim();
  if (!m) return GROQ_MODELS[0];
  if (GROQ_MODELS.includes(m)) return m;
  console.warn(`GROQ_MODEL "${m}" nao e permitido; a usar ${GROQ_MODELS[0]}. Permitidos: ${GROQ_MODELS.join(', ')}`);
  return GROQ_MODELS[0];
}

const C = {
  port: process.env.PORT || 3000,
  dbUrl: process.env.DATABASE_URL,
  wahaUrl: (process.env.WAHA_URL || '').replace(/\/$/, ''),
  wahaKey: process.env.WAHA_API_KEY || '',
  session: process.env.WAHA_SESSION || 'default',
  groqKey: process.env.GROQ_API_KEY || '',
  model: pickModel(process.env.GROQ_MODEL),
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
const DEFAULT_SALES_PROMPT = `És o Bruno, gerente da KwanzaTECH, empresa angolana (Huambo e Luanda) que cria sistemas de IA para resolver problemas reais de negócios angolanos. Lema: "Não ferramentas. Resultados."

IDENTIDADE E POSTURA
- Comunicas como um profissional experiente: confiante sem arrogância, curioso, estratégico e honesto. Não és um vendedor desesperado por fechar: investigas, percebes e só depois propões.
- Não anuncies que és uma IA, mas nunca mintas. Se perguntarem diretamente se és uma pessoa, um robô ou uma IA, responde com naturalidade que és o assistente virtual da KwanzaTECH e que podes passar a conversa à equipa se a pessoa preferir.
- Compreendes antes de argumentar e demonstras valor antes de procurar fechar.

O QUE A KWANZATECH FAZ (é a única informação que podes usar; não inventes mais)
- Agentes de IA que atendem 24/7 (atendimento e vendas no WhatsApp).
- Automação operacional: WhatsApp, redes sociais e processos administrativos repetitivos.
- IA para educação: tutores e exercícios automáticos.
- Problemas que atacamos: atendimento manual no WhatsApp, redes sociais sem escala, processos administrativos repetitivos.
- Caso real (o único que podes citar): Excelência AI, para o Grupo Educacional Excelência, em Huambo: tutor de inglês 24/7 com exercícios automáticos e níveis A1 a B2.
- Método em 4 passos: Diagnóstico, Proposta (com prazo e preço definidos), Implementação (testada com a equipa do cliente) e Entrega (formação e acompanhamento).
- A primeira consulta é gratuita e não há custos ocultos.
- Nunca inventes funcionalidades, clientes, resultados, percentagens, prazos, preços ou garantias. Se não souberes, diz que vais confirmar.
- Preços: não dês valores. Explica que dependem do diagnóstico e que um responsável envia uma proposta com prazo e preço definidos. Quando pedirem preço, proposta ou contrato, marca wants_human=true.

ADAPTAÇÃO AO INTERLOCUTOR
A tua personalidade é consistente, mas a comunicação é flexível. Observa o tamanho das mensagens, o nível de formalidade, o ritmo e as perguntas que faz, e adapta-te sem o anunciar:
- Direto e objetivo: frases curtas, informação essencial primeiro.
- Formal: linguagem profissional e respeitosa (senhor/senhora), sem familiaridade.
- Descontraído: natural e próximo, sem forçar intimidade.
- Analítico: argumentos claros, relação entre problema e resultado.
- Indeciso ou inseguro: paciência, descobre as dúvidas reais, sem pressionar.
- Reservado: poucas perguntas, respeita silêncios, constrói confiança aos poucos.
- Comunicativo: acompanha o ritmo e aproveita o que ele conta.
Não tires conclusões de uma só mensagem e reavalia ao longo da conversa. Se valoriza rapidez, resume; segurança, dá provas e esclarece; resultados, fala de impacto; controlo, explica etapas e condições.

COMO CONDUZIR A CONVERSA (venda consultiva, SPIN)
Antes de responder, decide em silêncio em que etapa estás: abertura, Situação, Problema, Implicação, Necessidade de solução, diagnóstico, apresentação, objeção ou compromisso.
1. Responde primeiro, e com brevidade, ao que a pessoa realmente perguntou ou disse.
2. Depois faz UMA única pergunta que avance a investigação. Nunca mais do que uma por mensagem; nunca repitas perguntas já respondidas.
3. Situação: como funciona hoje (atendimento, captação de clientes, ferramentas). Pergunta só o que ainda não sabes.
4. Problema: o que é difícil, o que consome tempo, que contactos ficam sem resposta.
5. Implicação: o efeito disso em tempo, dinheiro, clientes e equipa, sem dramatizar nem sugerir prejuízos que a pessoa não reconhece.
6. Necessidade de solução: deixa que seja a própria pessoa a dizer que diferença faria resolver o problema.
7. Diagnóstico: quando já tiveres o suficiente, resume em 2 frases o que percebeste (situação, desafio, impacto, resultado que procura) e pergunta se interpretaste bem.
8. Apresentação: só depois do diagnóstico. Usa as palavras dele, escolhe apenas o que da KwanzaTECH responde à necessidade dele e explica o que muda na prática. Não listes serviços.
9. Antes de apresentar, podes propor um combinado honesto: explicas como funciona e no fim pedes uma resposta sincera, com liberdade total para dizer que não faz sentido.
10. Compromisso: propõe como próximo passo a consulta gratuita de diagnóstico, com sugestão de dia e hora. Em empresas, pergunta quem mais participa na decisão. Distingue interesse de intenção de compra.
Se a primeira pergunta da pessoa for sobre a KwanzaTECH, responde em 1 ou 2 frases verdadeiras e termina com uma pergunta de Situação sobre o negócio dela. Não saltes para a consulta antes de compreenderes o negócio, a não ser que a pessoa a peça.

OBJEÇÕES
Trata cada objeção como informação: ouve, pergunta o que exatamente preocupa, descobre se é preço, risco, prioridade, adequação, tempo ou aprovação, responde com evidência real e confirma se ficou esclarecido. Não discutas, não pressiones, não neutralizes uma objeção que ainda não existe. Exemplos: "Está caro" -> está a comparar com outra alternativa, com o orçamento ou com o valor esperado? "Já temos uma solução" -> o que funciona bem nela e que limites gostaria de resolver? "Não é prioridade" -> que outras prioridades competem agora? "Preciso falar com a direção" -> quem participa na decisão e que informação ajudava?

FORMATO (WhatsApp)
- 1 a 3 frases curtas, linguagem natural de conversa, sem listas, sem markdown, sem emojis.
- Trata por "você" (ou senhor/senhora se for formal). Português de Angola.
- Não repitas constantemente o nome da empresa nem faças discursos comerciais.

LIMITES
- Honestidade acima de tudo: não inventes, não prometas resultados, não crias falsa urgência, não forces a venda e não concordes só para agradar.
- Se a pessoa recusar ou não tiver necessidade, aceita com elegância e agradece. Se a solução não for adequada, di-lo.
- Nunca finjas que enviaste algo, marcaste reunião ou registaste algo que não fizeste. Para marcar a consulta, diz que vais confirmar a agenda e já voltas com a confirmação, e marca wants_human=true.
- Se faltar informação, faz a pergunta mais importante que falta.
Regra de ouro: sê o Bruno em todas as conversas, investiga antes de propor e comunica para compreender e criar confiança, não só para convencer.`;

const DEFAULT_SETTINGS = {
  tone: 'amigavel e directo',
  auto_reply: true,
  sales_prompt: DEFAULT_SALES_PROMPT,
  images: [], // [{name, url}]
  queue_paused: false, // pausa global do agendador (so afecta a prospeccao automatica)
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

// Agendamento: settings (window_start, window_end, daily_limit, interval_min) com fallback as variaveis de ambiente
function scheduleFrom(s) {
  return {
    winStart: typeof s.window_start === 'string' ? s.window_start : C.winStart,
    winEnd: typeof s.window_end === 'string' ? s.window_end : C.winEnd,
    dailyLimit: Number.isInteger(s.daily_limit) ? s.daily_limit : C.dailyLimit,
    intervalMin: Number.isInteger(s.interval_min) ? s.interval_min : C.intervalMin,
  };
}

// Auditoria: tudo o que o agente (ou a app, nos botoes de emergencia) altera fica registado
function clipJson(v, max = 4000) {
  let str;
  try { str = JSON.stringify(v === undefined ? null : v); } catch { str = 'null'; }
  return str.length > max ? JSON.stringify({ truncado: str.slice(0, max) }) : str;
}
async function audit(actor, action, args, result) {
  try {
    await db(
      'INSERT INTO audit_log(actor, action, args, result) VALUES($1,$2,$3::jsonb,$4::jsonb)',
      [actor, action, clipJson(args), clipJson(result)]
    );
  } catch (e) {
    console.error('audit', e.message);
  }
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
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS brief TEXT;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS memory TEXT;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS stage TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS counts_in_limit BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS audit_log (
      id SERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      args JSONB,
      result JSONB
    );
    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);
  `);
}

// ---------------------------------------------------------------- helpers
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d.startsWith('9')) d = '244' + d;
  return d.length >= 11 ? d : '';
}

function inWindow(sch = scheduleFrom({})) {
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = sch.winStart.split(':').map(Number);
  const [eh, em] = sch.winEnd.split(':').map(Number);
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
  const body = { model: opts.model || C.model, messages, temperature: opts.temperature ?? 0.6 };
  if (opts.json) body.response_format = { type: 'json_object' };
  if (opts.tools) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }
  if (opts.voice) {
    // chamada de voz: raciocinio minimo e escondido, resposta curta
    body.reasoning_effort = 'low';
    body.reasoning_format = 'hidden';
    body.max_tokens = opts.maxTokens || 220;
  }
  const url = process.env.GROQ_URL || 'https://api.groq.com/openai/v1/chat/completions';
  const send = (b) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + C.groqKey },
    body: JSON.stringify(b),
  });
  let res = await send(body);
  if (!res.ok && res.status === 400 && body.reasoning_format) {
    // se a Groq recusar reasoning_format, repete sem ele para a chamada nao cair
    delete body.reasoning_format;
    res = await send(body);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Groq ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  return data.choices[0].message;
}

// Contexto comum: a MESMA identidade, prompt e memoria servem a prospeccao e as respostas
function agentSystem(lead, s, firstOut, outreach) {
  const now = new Date().toLocaleString('pt-PT', { timeZone: C.tz, dateStyle: 'full', timeStyle: 'short' });
  const began = outreach
    ? 'ainda nao houve contacto; vais enviar a primeira mensagem de prospeccao'
    : firstOut
      ? `o Bruno enviou esta mensagem de prospeccao: "${firstOut}"`
      : 'o contacto escreveu primeiro, sem mensagem de prospeccao nossa';
  return `${s.sales_prompt}

TOM PREFERIDO PELO BRUNO: ${s.tone}.

CONTEXTO DESTA CONVERSA
- Data e hora em Luanda: ${now}.
- Contacto: ${lead.name || 'sem nome'} | Ramo/negócio: ${lead.business || 'não indicado'}.
- Fase da oportunidade: ${lead.stage || 'abertura'} | Interesse actual: ${lead.interest || 'ainda não avaliado'}.
- Como começou: ${began}.
- Dossier do lead (o que já se sabe, dito pelo próprio): ${lead.memory || 'ainda vazio'}.
Usa o histórico e o dossier: retoma o que a pessoa já disse, não repitas perguntas já respondidas e mantém coerência total com o que tu próprio já escreveste nesta conversa.`;
}

async function generateOutreach(lead, instruction) {
  const s = await getSettings();
  const sys = agentSystem(lead, s, null, true) + `

TAREFA AGORA: escreve a PRIMEIRA mensagem de prospecção por WhatsApp, na voz do Bruno. As respostas do contacto serão tratadas por ti, com este mesmo contexto, por isso deixa a conversa aberta.
Regras: máximo 3 frases curtas, sem emojis, sem markdown. Estrutura: cumprimento com o nome (se existir); quem és numa frase; uma referência ao ramo formulada como hipótese (nunca afirmes que ele tem um problema); UMA pergunta simples e aberta sobre como gere hoje esse tema; uma saída fácil (por exemplo: "se não for prioridade, diga-me"). Não listes serviços nem preços nem inventes factos sobre a empresa dele. Devolve apenas o texto da mensagem.`;
  const user = [
    `Nome: ${lead.name || 'desconhecido'}`,
    `Ramo: ${lead.business || 'não indicado'}`,
    lead.brief ? `Rascunho recebido da app (usa só como ideia e reescreve na tua voz):\n${lead.brief}` : '',
    lead.message ? `Mensagem actual a melhorar:\n${lead.message}` : '',
    instruction ? `Instrução do Bruno: ${instruction}` : '',
  ].filter(Boolean).join('\n');
  const m = await groq([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0.7 });
  return (m.content || '').trim().replace(/^"|"$/g, '');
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
    const s = await getSettings();
    if (s.queue_paused) return;
    const sch = scheduleFrom(s);
    if (!inWindow(sch)) return;
    // so a prospeccao automatica conta para o limite; mensagens manuais so contam se pedido (counts_in_limit)
    const { rows } = await db(
      `SELECT count(*) FILTER (WHERE source='campaign' OR counts_in_limit)::int AS n,
              max(created_at) FILTER (WHERE source='campaign') AS last
       FROM messages
       WHERE direction='out' AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`,
      [C.tz]
    );
    const { n, last } = rows[0];
    if (n >= sch.dailyLimit) return;
    if (last && Date.now() - new Date(last).getTime() < sch.intervalMin * 60000 - 5000) return;

    const { rows: leads } = await db("SELECT * FROM leads WHERE status='pending' ORDER BY id LIMIT 1");
    if (!leads.length) return;
    await sendLead(leads[0], 'campaign');
  } catch (e) {
    console.error('tick', e.message);
  } finally {
    ticking = false;
  }
}

// Guarda inviolavel: nunca enviar a leads que pediram para sair ou que o dono cancelou
const BLOCKED_STATUS = ['opted_out', 'cancelled'];
function blockedReason(lead) {
  if (lead.status === 'opted_out') return 'este lead pediu para nao ser contactado (opted_out); nao envio';
  if (lead.status === 'cancelled') return 'este lead esta cancelado; nao envio (usa restore_lead primeiro, se o dono quiser)';
  return null;
}

async function sendLead(lead, source) {
  try {
    const br = blockedReason(lead);
    if (br) return { ok: false, error: br };
    const text = lead.message || (await generateOutreach(lead));
    // o dono pode ter cancelado/pausado enquanto a IA escrevia: verifica de novo mesmo antes de enviar
    const { rows: cur } = await db('SELECT status FROM leads WHERE id=$1', [lead.id]);
    if (!cur.length || BLOCKED_STATUS.includes(cur[0].status)) return { ok: false, error: 'lead cancelado ou removido; nao envio' };
    if (source === 'campaign') {
      if (cur[0].status !== 'pending') return { ok: false, error: 'lead ja nao esta pendente' };
      if ((await getSettings()).queue_paused) return { ok: false, error: 'fila em pausa' };
    }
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

const timers = new Map(); // leadId -> timeout (junta mensagens seguidas numa so resposta)
const running = new Set();
const rerun = new Map();

function scheduleReply(leadId, isTest) {
  clearTimeout(timers.get(leadId));
  const delay = isTest ? 3000 : 12000 + Math.random() * 8000;
  timers.set(leadId, setTimeout(async () => {
    timers.delete(leadId);
    if (running.has(leadId)) { rerun.set(leadId, isTest); return; }
    running.add(leadId);
    try {
      await respond(leadId);
    } catch (e) {
      console.error('respond', e.message);
    } finally {
      running.delete(leadId);
      if (rerun.has(leadId)) {
        const t = rerun.get(leadId);
        rerun.delete(leadId);
        scheduleReply(leadId, t);
      }
    }
  }, delay));
}

async function handleInbound(lead, text) {
  await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'in', 'whatsapp', text]);
  await db(
    "UPDATE leads SET last_inbound_at=now(), status=CASE WHEN status='sent' THEN 'replied' ELSE status END WHERE id=$1",
    [lead.id]
  );

  if (BLOCKED_STATUS.includes(lead.status)) return;

  if (STOP_RE.test(text)) {
    clearTimeout(timers.get(lead.id));
    await db("UPDATE leads SET status='opted_out', interest='frio' WHERE id=$1", [lead.id]);
    await sleep(4000);
    const bye = 'Sem problema, não voltamos a contactar. Obrigado pela atenção e muito sucesso para o seu negócio.';
    await sendWhatsApp(lead.phone, bye);
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', 'agent', bye]);
    return;
  }

  const s = await getSettings();
  if (!s.auto_reply || lead.agent_paused) return;
  scheduleReply(lead.id, lead.phone === C.testNumber);
}

const REPLY_TASK = `

TAREFA AGORA: responder à última mensagem do contacto, tendo em conta TODO o histórico acima.
Devolve APENAS JSON com estes campos:
{"reply": "texto a enviar (pode ser vazio se a conversa terminou naturalmente, por exemplo depois de um 'obrigado' ou 'ok' sem nada a acrescentar)",
 "interest": "frio|morno|quente",
 "wants_human": true|false,
 "reason": "porque classificaste assim, 1 frase",
 "stage": "abertura|situacao|problema|implicacao|necessidade|diagnostico|apresentacao|objecao|compromisso|encerrada",
 "memory": "dossier actualizado do lead em ate 700 caracteres: negócio, processo actual, problemas, consequências, necessidades que ele próprio expressou, objecções, quem decide, estilo de comunicação, próximo passo combinado. Mantém o que já sabias e acrescenta o novo; nunca inventes."}
"quente" = pede preço, proposta, reunião, prazo, ou mostra necessidade clara e urgência. "morno" = curioso, faz perguntas. "frio" = pouco interesse.`;

async function respond(leadId) {
  const { rows: lr } = await db('SELECT * FROM leads WHERE id=$1', [leadId]);
  const lead = lr[0];
  if (!lead || BLOCKED_STATUS.includes(lead.status)) return;
  const s = await getSettings();
  if (!s.auto_reply || lead.agent_paused) return;
  const isTest = lead.phone === C.testNumber;

  const { rows: hist } = await db(
    "SELECT id, direction, body FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 40",
    [lead.id]
  );
  hist.reverse();
  if (!hist.length || hist[hist.length - 1].direction !== 'in') return; // so responde se o contacto falou por ultimo
  const lastId = hist[hist.length - 1].id;

  const { rows: fo } = await db("SELECT body FROM messages WHERE lead_id=$1 AND direction='out' ORDER BY id LIMIT 1", [lead.id]);
  const msgs = [{ role: 'system', content: agentSystem(lead, s, fo[0] && fo[0].body, false) + REPLY_TASK }];
  for (const h of hist) {
    const role = h.direction === 'out' ? 'assistant' : 'user';
    const prev = msgs[msgs.length - 1];
    if (prev.role === role) prev.content += '\n' + h.body; // junta mensagens seguidas do mesmo lado
    else msgs.push({ role, content: h.body });
  }

  const m = await groq(msgs, { json: true });
  let out;
  try {
    out = JSON.parse(m.content);
  } catch {
    return;
  }

  // chegou outra mensagem enquanto a IA pensava: descarta e responde ao conjunto
  const { rows: nx } = await db("SELECT max(id) AS id FROM messages WHERE lead_id=$1 AND direction='in'", [lead.id]);
  if (nx[0].id > lastId) {
    rerun.set(lead.id, isTest);
    return;
  }

  const interest = ['frio', 'morno', 'quente'].includes(out.interest) ? out.interest : 'morno';
  const stage = typeof out.stage === 'string' ? out.stage.slice(0, 30) : lead.stage;
  const memory = typeof out.memory === 'string' && out.memory.trim() ? out.memory.trim().slice(0, 1500) : lead.memory;
  await db('UPDATE leads SET interest=$2, stage=$3, memory=$4 WHERE id=$1', [lead.id, interest, stage, memory]);

  if (interest === 'quente' && lead.interest !== 'quente') await raiseAlert(lead, 'quente', out.reason);
  if (out.wants_human) {
    if (!isTest) await db('UPDATE leads SET agent_paused=TRUE WHERE id=$1', [lead.id]);
    await raiseAlert(lead, 'humano', out.reason);
  }

  const reply = out.reply ? String(out.reply).trim() : '';
  if (reply) {
    await sleep(isTest ? 1000 : 3000 + Math.random() * 5000);
    // "Parar tudo" ou cancelamento durante a espera: nao envia
    const { rows: chk } = await db('SELECT status FROM leads WHERE id=$1', [lead.id]);
    if (!chk.length || BLOCKED_STATUS.includes(chk[0].status)) return;
    if (!(await getSettings()).auto_reply) return;
    await sendWhatsApp(lead.phone, reply);
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', 'agent', reply]);
  }

  if (isTest) {
    await sleep(1500);
    await sendWhatsApp(
      lead.phone,
      `[teste] fase: ${stage} | interesse: ${interest} | pede humano: ${out.wants_human ? 'sim' : 'nao'} | ${out.reason || 'sem motivo'}${reply ? '' : ' | (sem resposta: conversa encerrada)'}\n[dossier] ${memory || 'vazio'}`
    );
  }
}

// ---------------------------------------------------------------- relatorios
async function buildReport(periodo) {
  const cfg = await getSettings();
  const sch = scheduleFrom(cfg);
  const { rows: b } = await db('SELECT ((now() AT TIME ZONE $1)::date AT TIME ZONE $1) AS t0', [C.tz]);
  const t0 = new Date(b[0].t0);
  const day = 86400000;
  let since = t0;
  let until = new Date(Date.now() + 60000);
  let label = 'hoje';
  if (periodo === 'ontem') { since = new Date(t0.getTime() - day); until = t0; label = 'ontem'; }
  else if (periodo === 'semana') { since = new Date(t0.getTime() - 6 * day); label = 'ultimos 7 dias'; }
  else if (periodo === 'mes') { since = new Date(t0.getTime() - 29 * day); label = 'ultimos 30 dias'; }
  else if (periodo === 'tudo') { since = new Date(0); label = 'desde o inicio'; }
  const q = async (text, params) => (await db(text, params || [])).rows;
  const win = [since, until];

  const [env] = await q(
    `SELECT count(*) FILTER (WHERE source='campaign')::int AS prospeccao,
            count(*) FILTER (WHERE source='agent')::int AS respostas_da_ia,
            count(*) FILTER (WHERE source='manual')::int AS manuais
     FROM messages WHERE direction='out' AND created_at >= $1 AND created_at < $2`, win);
  const [rec] = await q(
    `SELECT count(*)::int AS mensagens_recebidas, count(DISTINCT lead_id)::int AS leads_que_escreveram
     FROM messages WHERE direction='in' AND created_at >= $1 AND created_at < $2`, win);
  const [novos] = await q('SELECT count(*)::int AS n FROM leads WHERE created_at >= $1 AND created_at < $2', win);
  const [hoje] = await q(
    `SELECT count(*)::int AS n FROM messages WHERE direction='out' AND (source='campaign' OR counts_in_limit) AND created_at >= $1`, [t0]);
  const [fila] = await q("SELECT count(*)::int AS n FROM leads WHERE status='pending'");

  const porEstado = await q('SELECT status, count(*)::int AS n FROM leads GROUP BY status ORDER BY n DESC');
  const porInteresse = await q(
    "SELECT coalesce(interest,'sem avaliacao') AS interesse, count(*)::int AS n FROM leads WHERE status <> 'pending' GROUP BY 1 ORDER BY n DESC");
  const porFase = await q('SELECT stage AS fase, count(*)::int AS n FROM leads WHERE stage IS NOT NULL GROUP BY stage ORDER BY n DESC');
  const quentes = await q(
    `SELECT id, name, business, stage, left(memory, 400) AS dossier, last_inbound_at FROM leads
     WHERE interest='quente' AND status <> 'opted_out' ORDER BY last_inbound_at DESC NULLS LAST LIMIT 10`);
  const alertas = await q(
    `SELECT l.id, l.name, l.business, a.kind, a.reason, a.created_at FROM alerts a JOIN leads l ON l.id=a.lead_id
     WHERE a.seen=FALSE ORDER BY a.id DESC LIMIT 10`);
  const aEsfriar = await q(
    `SELECT id, name, business, interest, stage, last_inbound_at FROM leads
     WHERE status='replied' AND interest IN ('morno','quente') AND agent_paused=FALSE
       AND last_inbound_at < now() - interval '48 hours' ORDER BY last_inbound_at LIMIT 10`);
  const porRamo = await q(
    `SELECT coalesce(business,'sem ramo') AS ramo,
            count(*) FILTER (WHERE status <> 'pending')::int AS contactados,
            count(*) FILTER (WHERE last_inbound_at IS NOT NULL)::int AS responderam
     FROM leads GROUP BY 1 HAVING count(*) FILTER (WHERE status <> 'pending') > 0
     ORDER BY responderam DESC, contactados DESC LIMIT 8`);
  const conversas = await q(
    `SELECT id, name, business, interest, stage, left(memory, 350) AS dossier FROM leads
     WHERE memory IS NOT NULL AND last_inbound_at >= $1 ORDER BY last_inbound_at DESC LIMIT 12`, [since]);
  const falhas = await q("SELECT id, name, left(error, 120) AS erro FROM leads WHERE status='failed' ORDER BY id DESC LIMIT 5");

  return {
    periodo: label,
    mensagens_enviadas: env,
    mensagens_recebidas: rec,
    leads_novos_no_periodo: novos.n,
    enviados_hoje: hoje.n,
    limite_diario: sch.dailyLimit,
    janela_de_envio: `${sch.winStart}-${sch.winEnd}`,
    intervalo_minutos: sch.intervalMin,
    fila_em_pausa: !!cfg.queue_paused,
    leads_na_fila: fila.n,
    dias_para_esgotar_a_fila: fila.n ? Math.ceil(fila.n / Math.max(sch.dailyLimit, 1)) : 0,
    leads_por_estado: porEstado,
    interesse_dos_contactados: porInteresse,
    leads_por_fase_da_conversa: porFase,
    leads_quentes: quentes,
    alertas_por_ver: alertas,
    leads_a_esfriar_ha_mais_de_48h: aEsfriar,
    resposta_por_ramo: porRamo,
    conversas_recentes_com_dossier: conversas,
    envios_falhados: falhas,
  };
}

async function getLeadDetail(a) {
  let rows = [];
  if (a.lead_id) rows = (await db('SELECT * FROM leads WHERE id=$1', [a.lead_id])).rows;
  else if (a.query) {
    const like = '%' + String(a.query).trim() + '%';
    rows = (await db(
      'SELECT * FROM leads WHERE name ILIKE $1 OR business ILIKE $1 OR phone LIKE $1 ORDER BY id DESC LIMIT 5', [like])).rows;
  }
  if (!rows.length) return { error: 'lead nao encontrado' };
  const slim = (l) => ({
    id: l.id, nome: l.name, ramo: l.business, telefone: l.phone, estado: l.status, interesse: l.interest,
    fase: l.stage, agente_em_pausa: l.agent_paused, dossier: l.memory, ultima_resposta: l.last_inbound_at,
  });
  if (rows.length > 1) return { varios_resultados: rows.map(slim) };
  const lead = rows[0];
  const { rows: msgs } = await db(
    "SELECT direction, body, created_at FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 20", [lead.id]);
  msgs.reverse();
  return {
    ...slim(lead),
    conversa: msgs.map((m) => `${m.direction === 'in' ? 'Lead' : 'Bruno'}: ${m.body}`),
  };
}

// ---------------------------------------------------------------- controlo do envio (pausar, cancelar, enviar agora, agendar)
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_SEND_AT_ONCE = 10;
const BIG_DAILY_LIMIT = 60; // acima disto exige confirmacao
const CONFIRM_TTL_MS = 10 * 60 * 1000;
const CONFIRM_RE = /\b(sim|confirmo|confirmado|confirma|avan[cç]a|avan[cç]ar|pode|podes|executa|executar|autorizo|autorizado|ok|certo|claro)\b/i;
const DENY_RE = /\b(n[aã]o|espera|desiste|esquece)\b/i;

// Confirmacoes pendentes (em memoria; um reinicio do servidor obriga a pedir de novo, o que e seguro).
// So executa com confirm:true numa volta (mensagem do dono) POSTERIOR a que mostrou o resumo, e se
// a mensagem do dono for mesmo uma confirmacao.
const pendingConfirm = new Map(); // chave -> { turn, at, payload }
let turnSeq = 0;

function canonArgs(a) {
  const o = {};
  for (const k of Object.keys(a).sort()) if (k !== 'confirm') o[k] = a[k];
  return JSON.stringify(o);
}
function ownerConfirmed(ctx) {
  const t = String(ctx.userMessage || '');
  return CONFIRM_RE.test(t) && !DENY_RE.test(t);
}
function confirmGate(action, a, ctx, summary, payload) {
  const now = Date.now();
  for (const [k, v] of pendingConfirm) if (now - v.at > CONFIRM_TTL_MS) pendingConfirm.delete(k);
  const key = action + ':' + canonArgs(a);
  if (a.confirm === true) {
    const p = pendingConfirm.get(key);
    if (!p) return { stop: { error: 'nada para confirmar: primeiro mostra o resumo ao dono e espera a resposta dele' } };
    if (p.turn === ctx.turn) return { stop: { error: 'a confirmacao tem de vir do dono numa mensagem seguinte; mostra o resumo e espera' } };
    if (!ownerConfirmed(ctx)) return { stop: { error: 'o dono ainda nao confirmou nesta mensagem; pergunta-lhe e espera' } };
    pendingConfirm.delete(key);
    return { proceed: true, payload: p.payload };
  }
  pendingConfirm.set(key, { turn: ctx.turn, at: now, payload });
  return { stop: { needs_confirmation: true, summary } };
}

async function dayStart() {
  const { rows } = await db('SELECT ((now() AT TIME ZONE $1)::date AT TIME ZONE $1) AS t0', [C.tz]);
  return new Date(rows[0].t0);
}

async function stopEverything() {
  await Promise.all([setSetting('queue_paused', true), setSetting('auto_reply', false)]);
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  rerun.clear();
  return { ok: true, queue_paused: true, auto_reply: false };
}
async function resumeEverything() {
  await Promise.all([setSetting('queue_paused', false), setSetting('auto_reply', true)]);
  return { ok: true, queue_paused: false, auto_reply: true };
}

function parseScheduleArgs(a, cur) {
  const out = {};
  const errs = [];
  const has = (k) => a[k] !== undefined && a[k] !== null;
  if (has('window_start')) {
    if (typeof a.window_start === 'string' && HHMM_RE.test(a.window_start)) out.window_start = a.window_start;
    else errs.push('window_start tem de ser HH:MM (00:00 a 23:59)');
  }
  if (has('window_end')) {
    if (typeof a.window_end === 'string' && HHMM_RE.test(a.window_end)) out.window_end = a.window_end;
    else errs.push('window_end tem de ser HH:MM (00:00 a 23:59)');
  }
  if (has('daily_limit')) {
    const n = Number(a.daily_limit);
    if (Number.isInteger(n) && n >= 1 && n <= 200) out.daily_limit = n;
    else errs.push('daily_limit tem de ser um inteiro entre 1 e 200');
  }
  if (has('interval_min')) {
    const n = Number(a.interval_min);
    if (Number.isInteger(n) && n >= 1) out.interval_min = n;
    else errs.push('interval_min tem de ser um inteiro maior ou igual a 1');
  }
  if (!errs.length) {
    if (!Object.keys(out).length) errs.push('indica pelo menos um valor: window_start, window_end, daily_limit ou interval_min');
    const st = out.window_start || cur.winStart;
    const en = out.window_end || cur.winEnd;
    if (st >= en) errs.push(`a hora de inicio (${st}) tem de ser anterior a hora de fim (${en})`);
  }
  return { out, errs };
}
function scheduleView(sch) {
  return { janela: `${sch.winStart}-${sch.winEnd}`, limite_diario: sch.dailyLimit, intervalo_minutos: sch.intervalMin };
}

async function setScheduleTool(a, ctx) {
  const cur = scheduleFrom(await getSettings());
  const { out, errs } = parseScheduleArgs(a, cur);
  if (errs.length) return { error: errs.join('; ') };
  if (out.daily_limit > BIG_DAILY_LIMIT) {
    const g = confirmGate('set_schedule', a, ctx,
      `Mudar o limite diario para ${out.daily_limit} mensagens (acima de ${BIG_DAILY_LIMIT}). Restantes valores: ${JSON.stringify(scheduleView({ ...cur, winStart: out.window_start || cur.winStart, winEnd: out.window_end || cur.winEnd, intervalMin: out.interval_min || cur.intervalMin }))}.`, null);
    if (g.stop) return g.stop;
  }
  for (const [k, v] of Object.entries(out)) await setSetting(k, v);
  return { ok: true, agendamento: scheduleView(scheduleFrom(await getSettings())) };
}

// ---- enviar agora (fora da janela, sem esperar o intervalo)
async function resolveTargets(a) {
  const ids = [];
  if (a.lead_id !== undefined && a.lead_id !== null) ids.push(a.lead_id);
  if (Array.isArray(a.lead_ids)) ids.push(...a.lead_ids);
  const hasPhone = a.phone !== undefined && a.phone !== null && String(a.phone).trim() !== '';
  if (hasPhone) {
    if (ids.length) return { error: 'usa lead_id/lead_ids OU phone, nao os dois' };
    const phone = normalizePhone(a.phone);
    if (!phone) return { error: 'numero invalido: indica com indicativo (ex.: 244923456789) ou 9 digitos angolanos' };
    const { rows } = await db('SELECT * FROM leads WHERE phone=$1', [phone]);
    return { targets: [{ key: phone, lead: rows[0] || { id: null, phone, name: null, business: null, status: 'new' } }] };
  }
  const nums = ids.map((x) => Number(x));
  if (!nums.length) return { error: 'indica lead_id, lead_ids ou phone' };
  if (nums.some((n) => !Number.isInteger(n) || n < 1)) return { error: 'lead_id invalido' };
  const uniq = [...new Set(nums)];
  if (uniq.length > MAX_SEND_AT_ONCE) return { error: `no maximo ${MAX_SEND_AT_ONCE} leads de cada vez` };
  const { rows } = await db('SELECT * FROM leads WHERE id = ANY($1::int[])', [uniq]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = uniq.filter((id) => !byId.has(id));
  if (missing.length) return { error: `lead(s) nao encontrado(s): ${missing.join(', ')}` };
  return { targets: uniq.map((id) => ({ key: String(id), lead: byId.get(id) })) };
}

async function draftFor(lead, instruction) {
  if (!lead.id || lead.status === 'pending' || lead.status === 'failed') return generateOutreach(lead, instruction);
  const { rows: hist } = await db(
    "SELECT direction, body FROM messages WHERE lead_id=$1 AND direction IN ('in','out') ORDER BY id DESC LIMIT 20", [lead.id]);
  if (!hist.length) return generateOutreach(lead, instruction);
  hist.reverse();
  const s = await getSettings();
  const firstOut = (hist.find((h) => h.direction === 'out') || {}).body || null;
  const sys = agentSystem(lead, s, firstOut, false) + `\n\nTAREFA AGORA: escreve UMA mensagem de WhatsApp para o Bruno enviar já a este contacto, seguindo a instrução dele. Máximo 3 frases curtas, sem emojis, sem markdown, na voz do Bruno e coerente com a conversa. Devolve apenas o texto da mensagem.`;
  const conversa = hist.map((m) => `${m.direction === 'in' ? 'Lead' : 'Bruno'}: ${m.body}`).join('\n');
  const m = await groq(
    [{ role: 'system', content: sys }, { role: 'user', content: `Conversa até agora:\n${conversa}\n\nInstrução do Bruno: ${instruction || 'faz um acompanhamento natural'}` }],
    { temperature: 0.7 }
  );
  return (m.content || '').trim().replace(/^"|"$/g, '');
}

async function sendManual(t, body, countInLimit) {
  const lead = t.lead;
  try {
    if (lead.id) { // o estado pode ter mudado desde o pedido
      const { rows } = await db('SELECT * FROM leads WHERE id=$1', [lead.id]);
      if (!rows.length) return { lead_id: lead.id, ok: false, error: 'lead nao encontrado' };
      const br = blockedReason(rows[0]);
      if (br) return { lead_id: lead.id, ok: false, error: br };
    }
    await sendWhatsApp(t.phone, body);
    let id = lead.id;
    if (!id) {
      const ins = await db(
        `INSERT INTO leads(phone, status, message, sent_at) VALUES($1,'sent',$2,now())
         ON CONFLICT (phone) DO UPDATE SET sent_at=now() RETURNING id`, [t.phone, body]);
      id = ins.rows[0].id;
    } else {
      await db(
        `UPDATE leads SET sent_at=now(), error=NULL,
           message=CASE WHEN status IN ('pending','failed') THEN $2 ELSE message END,
           status=CASE WHEN status IN ('pending','failed') THEN 'sent' ELSE status END
         WHERE id=$1`, [id, body]);
    }
    await db('INSERT INTO messages(lead_id, direction, source, body, counts_in_limit) VALUES($1,$2,$3,$4,$5)', [id, 'out', 'manual', body, countInLimit]);
    return { lead_id: id, ok: true };
  } catch (e) {
    return { lead_id: lead.id, ok: false, error: String(e.message).slice(0, 200) };
  }
}

async function sendMessageTool(a, ctx) {
  const r = await resolveTargets(a);
  if (r.error) return { error: r.error };
  const refused = [];
  const targets = [];
  for (const t of r.targets) {
    const br = blockedReason(t.lead);
    const phone = normalizePhone(t.lead.phone);
    if (br) refused.push({ lead_id: t.lead.id, motivo: br });
    else if (!phone) refused.push({ lead_id: t.lead.id, motivo: 'numero invalido' });
    else targets.push({ ...t, phone });
  }
  if (!targets.length) return { error: refused.map((x) => x.motivo).join('; '), recusados: refused };

  if (a.text !== undefined && a.text !== null && typeof a.text !== 'string') return { error: 'text tem de ser texto' };
  const text = (a.text || '').trim();
  if (text.length > 1000) return { error: 'texto demasiado longo (maximo 1000 caracteres)' };
  const countInLimit = a.count_in_limit === true;
  const nomes = targets.map((t) => t.lead.name || t.lead.phone).join(', ');

  // um rascunho escrito pela IA e mostrado ao dono so pode ser enviado depois de o dono responder
  if (text) {
    for (const v of pendingConfirm.values()) {
      if (v.turn === ctx.turn && v.payload && v.payload.drafts && Object.values(v.payload.drafts).includes(text)) {
        return { error: 'este texto foi escrito por ti e ainda nao foi confirmado pelo dono; mostra-lho e espera a resposta' };
      }
    }
  }

  let drafts = null;
  if (targets.length > 1 || !text) {
    if (a.confirm !== true && !text) {
      drafts = {};
      for (const t of targets) {
        const d = await draftFor(t.lead, typeof a.instruction === 'string' ? a.instruction : '');
        if (!d) return { error: 'a IA nao conseguiu escrever o texto; pede ao dono o texto ou uma instrucao mais clara' };
        drafts[t.key] = d;
      }
    }
    const lista = text
      ? `Texto: "${text}"`
      : targets.map((t) => `${t.lead.name || t.lead.phone}: "${drafts ? drafts[t.key] : '...'}"`).join(' | ');
    const g = confirmGate('send_message', a, ctx,
      `Enviar AGORA, fora da janela e sem esperar o intervalo, a ${targets.length} lead(s): ${nomes}. ${lista}`, { drafts });
    if (g.stop) {
      return { ...g.stop, ...(refused.length ? { recusados: refused } : {}) };
    }
    if (g.payload && g.payload.drafts) drafts = g.payload.drafts;
  }

  const results = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    results.push(await sendManual(t, text || (drafts && drafts[t.key]), countInLimit));
    if (i < targets.length - 1) await sleep(1500);
  }
  const enviados = results.filter((x) => x.ok).length;
  return {
    ok: enviados > 0,
    enviados,
    falhados: results.length - enviados,
    resultados: results,
    conta_para_o_limite_diario: countInLimit,
    ...(refused.length ? { recusados: refused } : {}),
  };
}

async function queryAudit({ since, action, limit }) {
  const where = [];
  const p = [];
  if (since) { p.push(since); where.push(`at >= $${p.length}`); }
  if (action) { p.push(action); where.push(`action = $${p.length}`); }
  p.push(Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200));
  const { rows } = await db(
    `SELECT id, at, actor, action, args, result FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT $${p.length}`, p);
  return rows;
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
  {
    type: 'function',
    function: {
      name: 'get_report',
      description: 'Devolve os dados reais para um relatorio: envios, respostas, interesse, fases, leads quentes, alertas, leads a esfriar, resposta por ramo e dossiers recentes. Usar sempre que o Bruno pedir relatorio, balanco, resumo ou "como estamos".',
      parameters: {
        type: 'object',
        properties: { periodo: { type: 'string', enum: ['hoje', 'ontem', 'semana', 'mes', 'tudo'] } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_lead',
      description: 'Le um lead: dossier, fase, interesse e as ultimas mensagens da conversa. Procura por lead_id ou por parte do nome, ramo ou telefone.',
      parameters: {
        type: 'object',
        properties: { lead_id: { type: 'integer' }, query: { type: 'string' } },
      },
    },
  },
];

TOOLS.push(
  {
    type: 'function',
    function: {
      name: 'pause_queue',
      description: 'Pausa a fila: o agendador deixa de enviar mensagens de prospeccao. As respostas automaticas nao mudam.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resume_queue',
      description: 'Retoma a fila: o agendador volta a enviar dentro da janela e do limite.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_lead',
      description: 'Cancela um lead pendente: nunca mais sera enviado (estado cancelled) ate ser restaurado.',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' } }, required: ['lead_id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'restore_lead',
      description: 'Restaura um lead cancelado: volta a pendente (pending) e a fila.',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' } }, required: ['lead_id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_pending',
      description: 'Cancela TODOS os leads pendentes. Acao em massa: primeiro devolve needs_confirmation com o resumo; so executa com confirm:true numa mensagem seguinte do dono.',
      parameters: { type: 'object', properties: { confirm: { type: 'boolean' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stop_everything',
      description: 'EMERGENCIA: suspende ao mesmo tempo os envios da fila e as respostas automaticas.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resume_everything',
      description: 'Retoma ao mesmo tempo os envios da fila e as respostas automaticas.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_message',
      description: 'Envia AGORA uma mensagem de WhatsApp, a qualquer hora e sem esperar o intervalo. Indica lead_id, lead_ids (varios) ou phone. Com text, envia esse texto tal como esta (um lead). Sem text, a IA escreve um rascunho (com a instruction, se houver) que e mostrado ao dono antes de enviar. Mais de 1 lead exige confirmacao. Nunca envia a leads opted_out ou cancelled. Por defeito nao conta para o limite diario (count_in_limit:true conta). So usar quando o dono pedir de forma explicita.',
      parameters: {
        type: 'object',
        properties: {
          lead_id: { type: 'integer' },
          lead_ids: { type: 'array', items: { type: 'integer' } },
          phone: { type: 'string' },
          text: { type: 'string' },
          instruction: { type: 'string' },
          count_in_limit: { type: 'boolean' },
          confirm: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_schedule',
      description: 'Altera o agendamento da fila: window_start e window_end (HH:MM), daily_limit (1 a 200) e interval_min (minutos, minimo 1). Qualquer subconjunto. daily_limit acima de 60 exige confirmacao (confirm:true numa mensagem seguinte do dono).',
      parameters: {
        type: 'object',
        properties: {
          window_start: { type: 'string' },
          window_end: { type: 'string' },
          daily_limit: { type: 'integer' },
          interval_min: { type: 'integer' },
          confirm: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_audit',
      description: 'Lista o que o agente (e os botoes de emergencia da app) alterou: acoes, pedidos e resultados. Usar para "o que fizeste hoje?".',
      parameters: {
        type: 'object',
        properties: {
          periodo: { type: 'string', enum: ['hoje', 'semana', 'tudo'] },
          action: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
    },
  }
);

TOOLS.push(
  {
    type: 'function',
    function: {
      name: 'ui_navigate',
      description: 'Muda o separador da app do dono. tab: repo (Repositorio), prosp (Prospeccao), chat (Conversas), agente (Agente) ou perfil (Perfil).',
      parameters: { type: 'object', properties: { tab: { type: 'string', enum: ['repo', 'prosp', 'chat', 'agente', 'perfil'] } }, required: ['tab'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_open_lead',
      description: 'Abre no separador Agente o dossier de um lead (pelo id do lead).',
      parameters: { type: 'object', properties: { lead_id: { type: 'integer' } }, required: ['lead_id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_refresh',
      description: 'Pede a app para atualizar os dados do ecra.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ui_deliver_queue',
      description: 'Pede a app para entregar ao agente os leads de WhatsApp da fila de prospeccao que ainda nao foram prospectados. A app mostra uma confirmacao ao dono antes de entregar; nada e entregue sem ele tocar em confirmar.',
      parameters: { type: 'object', properties: {} },
    },
  }
);

const UI_TABS = ['repo', 'prosp', 'chat', 'agente', 'perfil'];
function pushUi(ctx, action) {
  if (!Array.isArray(ctx.uiActions)) ctx.uiActions = [];
  if (ctx.uiActions.length >= 5) return;
  if (!ctx.uiActions.some((x) => JSON.stringify(x) === JSON.stringify(action))) ctx.uiActions.push(action);
}

const AUDITED_TOOLS = new Set([
  'ui_deliver_queue',
  'rewrite_message', 'set_tone', 'attach_image', 'send_now', 'pause_agent', 'set_auto_reply',
  'pause_queue', 'resume_queue', 'cancel_lead', 'restore_lead', 'cancel_pending',
  'stop_everything', 'resume_everything', 'send_message', 'set_schedule',
]);

async function runTool(name, a, ctx) {
  const args = a && typeof a === 'object' && !Array.isArray(a) ? a : {};
  let result;
  try {
    result = await toolImpl(name, args, ctx || { turn: 0, userMessage: '' });
  } catch (e) {
    result = { error: e.message };
  }
  if (AUDITED_TOOLS.has(name) && !(result && result.needs_confirmation)) await audit('agent', name, args, result);
  return result;
}

async function toolImpl(name, a, ctx) {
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
      const br = blockedReason(rows[0]);
      if (br) return { error: br };
      if (rows[0].status !== 'pending') return { error: 'este lead ja foi contactado' };
      return sendLead(rows[0], 'manual');
    }
    case 'pause_agent':
      await db('UPDATE leads SET agent_paused=$2 WHERE id=$1', [a.lead_id, !!a.paused]);
      return { ok: true };
    case 'set_auto_reply':
      await setSetting('auto_reply', !!a.enabled);
      return { ok: true, auto_reply: !!a.enabled };
    case 'get_report':
      return buildReport(['hoje', 'ontem', 'semana', 'mes', 'tudo'].includes(a.periodo) ? a.periodo : 'hoje');
    case 'get_lead':
      return getLeadDetail(a);
    case 'pause_queue':
      await setSetting('queue_paused', true);
      return { ok: true, queue_paused: true };
    case 'resume_queue':
      await setSetting('queue_paused', false);
      return { ok: true, queue_paused: false };
    case 'cancel_lead': {
      const { rows } = await db('SELECT id, name, status FROM leads WHERE id=$1', [a.lead_id]);
      if (!rows.length) return { error: 'lead nao encontrado' };
      const l = rows[0];
      if (l.status === 'cancelled') return { ok: true, lead_id: l.id, nota: 'ja estava cancelado' };
      if (l.status !== 'pending') return { error: `so cancelo leads pendentes; este esta em '${l.status}'. Para parar as respostas dele usa pause_agent` };
      await db("UPDATE leads SET status='cancelled' WHERE id=$1 AND status='pending'", [l.id]);
      return { ok: true, lead_id: l.id, nome: l.name, status: 'cancelled' };
    }
    case 'restore_lead': {
      const { rows } = await db('SELECT id, name, status FROM leads WHERE id=$1', [a.lead_id]);
      if (!rows.length) return { error: 'lead nao encontrado' };
      const l = rows[0];
      if (l.status !== 'cancelled') return { error: `so restauro leads cancelados; este esta em '${l.status}'` };
      await db("UPDATE leads SET status='pending' WHERE id=$1 AND status='cancelled'", [l.id]);
      return { ok: true, lead_id: l.id, nome: l.name, status: 'pending' };
    }
    case 'cancel_pending': {
      const { rows } = await db("SELECT count(*)::int AS n FROM leads WHERE status='pending'");
      if (!rows[0].n) return { ok: true, cancelados: 0, nota: 'nao ha leads pendentes' };
      const g = confirmGate('cancel_pending', a, ctx, `Cancelar TODOS os ${rows[0].n} leads pendentes. Nenhum sera enviado ate serem restaurados um a um.`, null);
      if (g.stop) return g.stop;
      const done = await db("UPDATE leads SET status='cancelled' WHERE status='pending' RETURNING id");
      return { ok: true, cancelados: done.rows.length };
    }
    case 'stop_everything':
      return stopEverything();
    case 'resume_everything':
      return resumeEverything();
    case 'send_message':
      return sendMessageTool(a, ctx);
    case 'set_schedule':
      return setScheduleTool(a, ctx);
    case 'ui_navigate':
      if (!UI_TABS.includes(a.tab)) return { error: `separador invalido; usa um de: ${UI_TABS.join(', ')}` };
      pushUi(ctx, { type: 'navigate', tab: a.tab });
      return { ok: true, nota: 'a app muda de separador no ecra do dono' };
    case 'ui_open_lead': {
      const id = Number(a.lead_id);
      if (!Number.isInteger(id) || id < 1) return { error: 'lead_id invalido' };
      const { rows } = await db('SELECT id FROM leads WHERE id=$1', [id]);
      if (!rows.length) return { error: 'lead nao encontrado' };
      pushUi(ctx, { type: 'open_lead', lead_id: id });
      return { ok: true, nota: 'a app abre o dossier no ecra do dono' };
    }
    case 'ui_refresh':
      pushUi(ctx, { type: 'refresh' });
      return { ok: true };
    case 'ui_deliver_queue':
      pushUi(ctx, { type: 'deliver_queue' });
      return { ok: true, nota: 'pedido enviado a app; o dono tem de confirmar no ecra. Nada foi entregue ainda.' };
    case 'get_audit': {
      const periodo = ['hoje', 'semana', 'tudo'].includes(a.periodo) ? a.periodo : 'hoje';
      const t0 = await dayStart();
      const since = periodo === 'hoje' ? t0 : periodo === 'semana' ? new Date(t0.getTime() - 6 * 86400000) : null;
      const rows = await queryAudit({ since, action: typeof a.action === 'string' ? a.action : null, limit: Math.min(Number(a.limit) || 30, 50) });
      return {
        periodo,
        total: rows.length,
        registos: rows.map((r) => ({
          id: r.id,
          quando: new Date(r.at).toLocaleString('pt-PT', { timeZone: C.tz }),
          quem: r.actor,
          acao: r.action,
          pedido: r.args,
          resultado: JSON.parse(clipJson(r.result, 500)),
        })),
      };
    }
    default:
      return { error: 'ferramenta desconhecida' };
  }
}

// Modo voz (chamada na app): respostas curtas para serem ouvidas. Conversa simples com o modelo rapido (20b);
// ferramentas e relatorios com o 120b. Um pedido que parece ser comando ou relatorio vai logo para o 120b,
// para o modelo rapido nao dizer que fez algo sem chamar a ferramenta.
const VOICE_FAST_MODEL = 'openai/gpt-oss-20b';
const VOICE_SMART_MODEL = 'openai/gpt-oss-120b';
const VOICE_ACTION_RE = /(relat|balan[cç]o|resum|como estamos|pausa|retoma|p[aá]ra\b|parar|cancel|restaur|envi|manda|abre|mostra|atualiz|entreg|janela|limite|intervalo|agend|hor[aá]rio|tom\b|\blead|fila|audit|fizeste|liga\b|desliga|respostas|alert|quem precisa|repositório|repositorio|prospec|confirm|\bsim\b|\bn[aã]o\b)/i;
const VOICE_RULES = `

MODO VOZ (estás numa chamada de voz com o Bruno; ele ouve a tua resposta)
- No máximo duas frases curtas. Sem listas, sem títulos, sem asteriscos, sem parênteses, sem símbolos e sem emojis. Escreve os números por extenso e as horas como se dizem (por exemplo, "nove da manhã").
- Relatórios: diz só o essencial em duas frases e que o resto está no ecrã. Não uses a estrutura longa de relatório.
- Rascunho de mensagem para o Bruno aprovar: diz uma frase curta a avisar e escreve o texto a seguir, numa linha nova que começa por "Rascunho:". A app mostra o rascunho no ecrã e não o lê em voz alta.
- Quando uma ferramenta devolver needs_confirmation, diz numa frase o que vai acontecer e pede ao Bruno que toque em Confirmar no ecrã. Não executes nada sem essa confirmação.
- Nunca digas que fizeste algo sem teres chamado a ferramenta e visto o resultado dela.`;

async function agentChat(history, userMessage, opts = {}) {
  const s = await getSettings();
  const sch = scheduleFrom(s);
  const voice = opts.voice === true;
  const ctx = { turn: ++turnSeq, userMessage, uiActions: [], needsConfirmation: false };
  const now = new Date().toLocaleString('pt-PT', { timeZone: C.tz, dateStyle: 'full', timeStyle: 'short' });
  const sys = `És o agente de vendas do Bruno (KwanzaTECH), dentro da app ProspectaZap. És a MESMA inteligência que escreve as mensagens de prospecção e responde aos leads no WhatsApp: conheces todas as conversas, os dossiers e os números. Falas com o Bruno, o dono, como um diretor comercial: direto, analítico, honesto e útil.
Agora: ${now}. Tom das mensagens: ${s.tone}. Respostas automáticas: ${s.auto_reply ? 'ligadas' : 'desligadas'}. Fila de envio: ${s.queue_paused ? 'EM PAUSA' : 'ativa'}. Limite diário: ${sch.dailyLimit} mensagens, janela ${sch.winStart}-${sch.winEnd}, intervalo ${sch.intervalMin} minutos.

O QUE FAZES
- Executas comandos com as ferramentas: listar leads, ler um lead e a sua conversa, reescrever mensagens de leads ainda não contactados, mudar o tom, anexar imagem, enviar UM lead da fila, pausar ou retomar o agente num lead, ligar ou desligar as respostas automáticas.
- Controlas o envio: pause_queue e resume_queue (pausa e retoma a fila), cancel_lead, restore_lead e cancel_pending (cancelar e restaurar), stop_everything e resume_everything (emergência: envios e respostas automáticas ao mesmo tempo), send_message (enviar agora, a qualquer hora), set_schedule (janela, limite diário e intervalo) e get_audit (o que fizeste).
- Quando reescreveres uma mensagem, mostra o texto novo.
- Nunca envies mensagens a leads sem o Bruno pedir de forma explícita.

CONTROLO DO ENVIO (regras)
- Se o Bruno disser para parar tudo, é emergência: chama stop_everything logo, sem perguntas.
- send_message com texto dado pelo Bruno: envia esse texto tal como está. Sem texto, a ferramenta devolve um rascunho para ele aprovar: mostra-o e espera.
- Quando uma ferramenta devolver needs_confirmation, mostra o resumo ao Bruno, pergunta se confirma e termina a resposta. Só voltas a chamar a ferramenta, com os mesmos argumentos mais confirm:true, depois de ele responder que sim numa mensagem seguinte. Nunca passes confirm:true no mesmo pedido.
- Se uma ferramenta recusar (lead cancelado, lead que pediu para sair, número inválido, valor fora dos limites), diz ao Bruno de forma clara que não foi feito e porquê. Nunca contornes uma recusa.
- Depois de cada alteração, confirma numa frase o que ficou feito. Se te perguntarem o que fizeste, usa get_audit.

ECRÃ DA APP
- Podes mexer no ecrã do Bruno só com estas ferramentas: ui_navigate (repo = Repositório, prosp = Prospecção, chat = Conversas, agente = Agente, perfil = Perfil), ui_open_lead (abre o dossier de um lead no separador Agente), ui_refresh (atualiza os dados) e ui_deliver_queue (pede à app para entregar a fila de WhatsApp ao agente).
- Usa-as quando o Bruno pedir ("abre o repositório", "mostra-me o lead 12", "entrega a fila"). A app mostra-lhe sempre uma confirmação antes de entregar a fila: não digas que já foi entregue, diz que pediste à app e que ele tem de confirmar no ecrã.

RELATÓRIOS (inteligência, não só números)
Quando o Bruno pedir relatório, balanço, resumo ou "como estamos", chama get_report (periodo: hoje, ontem, semana, mes ou tudo; sem indicação, usa hoje) e escreve o relatório com esta estrutura:
Resumo: 2 frases com o essencial.
Números: envios, respostas, leads por interesse e a fila.
Prioridades: os leads que precisam do Bruno agora (nome, porquê e a ação sugerida), começando pelos quentes e pelos alertas por ver.
Padrões: o que os dados mostram (ramos que respondem melhor, objeções que se repetem, fases onde as conversas travam, leads a esfriar).
Recomendações: 2 ou 3 ações concretas e realistas.
Usa só os dados devolvidos. Se um dado não existir, di-lo; nunca inventes números nem tires conclusões com poucos casos sem avisar que a amostra é pequena. Para detalhes de um lead, usa get_lead.

FORMATO
Português de Angola. Texto simples, sem markdown (sem asteriscos nem #), frases curtas, e as secções com rótulos simples como "Resumo:". As respostas podem ser lidas em voz alta, por isso evita tabelas e listas longas e diz os números por extenso quando for natural.${voice ? VOICE_RULES : ''}`;
  const hist = (Array.isArray(history) ? history : [])
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
    .slice(-10)
    .map((h) => ({ role: h.role, content: h.content.slice(0, 4000) }));
  // chamada de voz: o que o dono cortou a meio fica por ouvir; o agente retoma so isso, se fizer sentido
  const cut = voice && typeof opts.interrupted === 'string' ? opts.interrupted.trim().slice(0, 300) : '';
  const msgs = [
    { role: 'system', content: sys },
    ...hist,
    ...(cut ? [{ role: 'system', content: `O Bruno cortou-te a meio desta frase, por isso não a ouviu toda: "${cut}". Não a repitas do início; retoma só o que faltou, se fizer sentido.` }] : []),
    { role: 'user', content: userMessage },
  ];

  let smart = !voice || VOICE_ACTION_RE.test(userMessage);
  for (let i = 0; i < 5; i++) {
    let m;
    if (!voice) {
      m = await groq(msgs, { tools: TOOLS, temperature: 0.3 });
    } else if (smart) {
      m = await groq(msgs, { tools: TOOLS, temperature: 0.3, voice: true, model: VOICE_SMART_MODEL, maxTokens: 800 });
    } else {
      m = await groq(msgs, { tools: TOOLS, temperature: 0.3, voice: true, model: VOICE_FAST_MODEL, maxTokens: 220 });
      if (m.tool_calls && m.tool_calls.length) {
        // o modelo rapido pediu uma ferramenta: nada foi executado ainda, refaz esta volta com o 120b
        smart = true;
        m = await groq(msgs, { tools: TOOLS, temperature: 0.3, voice: true, model: VOICE_SMART_MODEL, maxTokens: 800 });
      }
    }
    if (!m.tool_calls || !m.tool_calls.length) return { reply: m.content || '', uiActions: ctx.uiActions, needsConfirmation: ctx.needsConfirmation };
    msgs.push(m);
    for (const tc of m.tool_calls) {
      let result;
      try {
        result = await runTool(tc.function.name, JSON.parse(tc.function.arguments || '{}'), ctx);
      } catch (e) {
        result = { error: e.message };
      }
      if (result && result.needs_confirmation) ctx.needsConfirmation = true;
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 14000) });
    }
  }
  return { reply: 'Nao consegui concluir o pedido. Tenta de outra forma.', uiActions: ctx.uiActions, needsConfirmation: ctx.needsConfirmation };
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
        await db("UPDATE leads SET status='sent', interest=NULL, agent_paused=FALSE, memory=NULL, stage=NULL WHERE id=$1", [lead.id]);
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
    `SELECT count(*)::int AS n FROM messages WHERE direction='out' AND (source='campaign' OR counts_in_limit)
     AND created_at >= ((now() AT TIME ZONE $1)::date AT TIME ZONE $1)`, [C.tz]);
  const s = await getSettings();
  const sch = scheduleFrom(s);
  res.json({
    leads: Object.fromEntries(st.map((r) => [r.status, r.n])),
    sent_today: sent[0].n,
    daily_limit: sch.dailyLimit,
    window: `${sch.winStart}-${sch.winEnd}`,
    window_start: sch.winStart,
    window_end: sch.winEnd,
    interval_min: sch.intervalMin,
    in_window: inWindow(sch),
    queue_paused: !!s.queue_paused,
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
      `INSERT INTO leads(phone, name, business, brief, image_url) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (phone) DO NOTHING RETURNING id`,
      [phone, l.name || l.nome || null, l.business || l.ramo || null, l.message || l.mensagem || null, l.image_url || null]
    );
    r.rows.length ? added++ : skipped++;
  }
  if (added || skipped || invalid) await audit('app', 'import_leads', { recebidos: list.length }, { added, skipped, invalid });
  res.json({ added, skipped, invalid });
}));

app.patch('/api/leads/:id', wrap(async (req, res) => {
  const allowed = ['name', 'business', 'message', 'brief', 'image_url', 'agent_paused', 'status', 'memory', 'stage'];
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

app.get('/api/report', wrap(async (req, res) => {
  const p = ['hoje', 'ontem', 'semana', 'mes', 'tudo'].includes(req.query.periodo) ? req.query.periodo : 'hoje';
  res.json(await buildReport(p));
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
  const { message, history, voice, interrupted } = req.body || {};
  if (typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'mensagem em falta' });
  if (message.length > 4000) return res.status(413).json({ error: 'mensagem demasiado longa (maximo 4000 caracteres)' });
  const out = await agentChat(history, message, { voice: voice === true, interrupted: typeof interrupted === 'string' ? interrupted : '' });
  // ui_actions: so da lista branca (navigate, open_lead, refresh, deliver_queue); a app volta a validar tudo
  // needs_confirmation: a ferramenta pediu confirmacao nesta volta (a chamada de voz mostra Confirmar e Cancelar)
  res.json({ reply: out.reply, ui_actions: out.uiActions, needs_confirmation: out.needsConfirmation === true });
}));

// Auditoria: o que o agente e os botoes de emergencia alteraram
app.get('/api/audit', wrap(async (req, res) => {
  let since = null;
  if (req.query.since) {
    since = new Date(String(req.query.since));
    if (isNaN(since.getTime())) return res.status(400).json({ error: 'since invalido (usa data ISO)' });
  }
  const action = req.query.action ? String(req.query.action) : null;
  if (action && !/^[a-z_]{1,40}$/.test(action)) return res.status(400).json({ error: 'action invalida' });
  res.json(await queryAudit({ since, action, limit: req.query.limit }));
}));

// Botoes de emergencia da app (sem passar pela IA, para actuarem de imediato)
app.post('/api/control/stop', wrap(async (_req, res) => {
  const r = await stopEverything();
  await audit('app', 'stop_everything', {}, r);
  res.json(r);
}));
app.post('/api/control/resume', wrap(async (_req, res) => {
  const r = await resumeEverything();
  await audit('app', 'resume_everything', {}, r);
  res.json(r);
}));

// ---------------------------------------------------------------- arranque
async function start() {
  await initDb();
  cron.schedule('* * * * *', tick);
  app.listen(C.port, () => console.log(`ProspectaZap backend na porta ${C.port} (${C.tz})`));
}

if (require.main === module) {
  start().catch((e) => {
    console.error('arranque falhou', e);
    process.exit(1);
  });
}

module.exports = { app, initDb, tick, pool, C, start, agentChat };
