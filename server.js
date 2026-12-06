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
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS brief TEXT;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS memory TEXT;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS stage TEXT;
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

  if (lead.status === 'opted_out') return;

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
  if (!lead || lead.status === 'opted_out') return;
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
      `INSERT INTO leads(phone, name, business, brief, image_url) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (phone) DO NOTHING RETURNING id`,
      [phone, l.name || l.nome || null, l.business || l.ramo || null, l.message || l.mensagem || null, l.image_url || null]
    );
    r.rows.length ? added++ : skipped++;
  }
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
