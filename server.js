process.env.TZ = process.env.TZ || 'Africa/Luanda';

const express = require('express');
const cron = require('node-cron');
const { Pool } = require('pg');
const resp = require('./modules/resp'); // etapa A (resp_)
const { AsyncLocalStorage } = require('node:async_hooks');
const taskCtx = new AsyncLocalStorage(); // comandos pendentes do dono: correm com prioridade de fundo e espera ilimitada
const esc = require('./modules/esc'); // Etapa E (Escalar)
const lead = require('./modules/lead'); // Gestão de leads (lead_)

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
pool.on('error', (e) => console.error('pg pool', e.message)); // ligacao perdida (reinicio da base de dados): nao deitar o servidor abaixo
const db = (text, params) => pool.query(text, params);

// Etapa D (Gerir): relatórios, CRM, notificações, cópias e uso. Desligada por defeito (setting ger_ativo).
const gerir = require('./modules/gerir').criarGerir({ db, pool, getSettings, setSetting, audit, groq, buildReport, sendWhatsApp, normalizePhone, C });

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
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS referred_by INT REFERENCES leads(id) ON DELETE SET NULL;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS referral_note TEXT;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS priority INT NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS jobs (
      id SERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      params JSONB NOT NULL DEFAULT '{}',
      lead_ids INT[] NOT NULL DEFAULT '{}',
      cursor INT NOT NULL DEFAULT 0,
      done INT NOT NULL DEFAULT 0,
      skipped INT NOT NULL DEFAULT 0,
      failed INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      finished_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS agent_tasks (
      id SERIAL PRIMARY KEY,
      message TEXT NOT NULL,
      history JSONB NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      reply TEXT,
      error TEXT,
      attempts INT NOT NULL DEFAULT 0,
      next_try TIMESTAMPTZ NOT NULL DEFAULT now(),
      seen BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      finished_at TIMESTAMPTZ
    );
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
  await seg.migrate(); // Etapa B (seg_): tabelas seg_bloqueio e seg_eventos
  await require('./modules/fch').migrate(db); // Etapa C (fch_)
  await gerir.migrate(); // Etapa D
  await esc.migrate(db); // Etapa E: tabelas esc_* (idempotente)
  await require('./modules/etapas').ligarTodas({ db, getSettings, setSetting, tz: C.tz }); // liga as etapas uma unica vez
  await resp.migrate(db); // etapa A (resp_)
  await lead.migrate(db); // Gestão de leads (lead_): sem tabelas novas; liga a etapa na primeira vez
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
// ---------------------------------------------------------------- limite de tokens: mais tempo em vez de falhar
// A Groq limita os tokens por minuto de cada modelo. Em vez de falhar com 429, os pedidos esperam a sua vez:
// orcamento por minuto, nova tentativa com o tempo que a Groq indica, troca entre os dois modelos GPT-OSS,
// e prioridade para o dono e para as respostas aos leads sobre o trabalho em segundo plano.
const LLM = {
  tpm: Number(process.env.GROQ_TPM) || 7500, // orcamento de cada modelo por minuto (o limite real do plano gratuito e 8000)
  bgShare: 0.6, // fatia do orcamento que o trabalho em segundo plano pode usar (o resto fica para o dono)
  maxWaitMs: (Number(process.env.GROQ_MAX_WAIT_S) || 12) * 1000, // espera maxima quando o dono esta a falar com o agente
};
const llmUse = new Map(); // modelo -> [{ t, n }] tokens gastos no ultimo minuto
const llmPause = new Map(); // modelo -> instante ate ao qual esta em pausa (429)
const lanes = { interactive: [], background: [] };
const REQUEUE = Symbol('requeue');
let pumping = false;

function llmUsage(m) {
  const now = Date.now();
  const l = (llmUse.get(m) || []).filter((e) => now - e.t < 60000);
  llmUse.set(m, l);
  return l;
}
function estTokens(b) {
  // a resposta quase nunca usa o maximo pedido: conta no maximo 600 tokens de resposta
  return Math.ceil(JSON.stringify([b.messages, b.tools || null]).length / 3) + Math.min(b.max_completion_tokens || b.max_tokens || 1500, 600);
}
const llmModels = () => [C.model, ...GROQ_MODELS.filter((m) => m !== C.model)];

function pickSlot(est, bg) {
  const now = Date.now();
  const cap = LLM.tpm * (bg ? LLM.bgShare : 1);
  let wait = Infinity;
  for (const m of llmModels()) {
    const list = llmUsage(m);
    const used = list.reduce((a, e) => a + e.n, 0);
    let free = 0;
    if (used + est > cap) {
      free = 60000;
      let acc = used;
      for (const e of list) {
        acc -= e.n;
        if (acc + est <= cap) { free = Math.max(e.t + 60000 - now, 0); break; }
      }
    }
    const w = Math.max(free, (llmPause.get(m) || 0) - now, 0);
    if (w === 0) return { model: m };
    wait = Math.min(wait, w);
  }
  return { wait };
}

// Encolhe o pedido ate caber no orcamento: primeiro os resultados de ferramentas mais longos, depois o historico antigo
// Parametros opcionais aceitam tambem null (o modelo envia null em vez de omitir e a Groq rejeita com 400).
function tolerantTools(tools) {
  return tools.map((t) => {
    const p = t && t.function && t.function.parameters;
    if (!p || !p.properties) return t;
    const req = new Set(p.required || []);
    const props = {};
    for (const [k, v] of Object.entries(p.properties)) {
      props[k] = !req.has(k) && v && typeof v.type === 'string' ? { ...v, type: [v.type, 'null'] } : v;
    }
    return { ...t, function: { ...t.function, parameters: { ...p, properties: props } } };
  });
}
// Tira os null dos argumentos antes de executar a ferramenta (assim os valores por defeito funcionam).
function semNulos(o) {
  return Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => v !== null));
}

function fitToBudget(body, prio) {
  const cap = Math.floor(LLM.tpm * (prio === 'bg' ? LLM.bgShare : 1) * 0.95);
  const b = { ...body, messages: body.messages.map((m) => ({ ...m })) };
  for (let guard = 0; estTokens(b) > cap && guard < 60; guard++) {
    let idx = -1;
    let len = 600;
    b.messages.forEach((m, k) => {
      if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > len) { len = m.content.length; idx = k; }
    });
    if (idx >= 0) {
      const c = b.messages[idx].content;
      b.messages[idx].content = c.slice(0, Math.max(600, Math.floor(c.length / 2))) + ' ...[cortado por limite de tokens]';
      continue;
    }
    const lastUser = b.messages.map((m) => m.role).lastIndexOf('user');
    const old = b.messages.findIndex((m, k) => k >= 1 && k < lastUser && (m.role === 'user' || m.role === 'assistant') && !m.tool_calls);
    if (old < 0) break;
    b.messages.splice(old, 1);
  }
  // Ainda grande: encolhe o que o modelo nao precisa de ver, por ordem, ate caber (o dono nunca ve um aviso por isto).
  if (estTokens(b) > cap && b.tools) {
    // 1) ferramentas das etapas (o agente volta a pedi-las com pedir_ferramentas se precisar)
    for (const g of ['esc_', 'resp_', 'fch_', 'ger_', 'lead_']) {
      if (estTokens(b) <= cap) break;
      b.tools = b.tools.filter((t) => !t.function.name.startsWith(g));
    }
  }
  if (estTokens(b) > cap && b.tools) {
    // 2) descricoes curtas nas ferramentas que sobram
    b.tools = b.tools.map((t) => {
      const p = t.function.parameters;
      const props = p && p.properties ? Object.fromEntries(Object.entries(p.properties).map(([k, v]) => [k, { ...v, description: undefined }])) : undefined;
      return { ...t, function: { ...t.function, description: String(t.function.description || '').slice(0, 110), parameters: props ? { ...p, properties: props } : p } };
    });
  }
  if (estTokens(b) > cap && b.messages[0] && b.messages[0].role === 'system') {
    // 3) o prompt do agente sem a explicacao das etapas
    const c = String(b.messages[0].content);
    const i = c.indexOf('ETAPAS (todas ligadas');
    const j = c.indexOf('AÇÕES GRANDES (limite');
    if (i >= 0 && j > i) b.messages[0].content = c.slice(0, i) + c.slice(j);
  }
  if (estTokens(b) > cap) {
    const e = new Error('O pedido e demasiado grande para o limite de tokens.');
    e.tooBig = true; // quem chama trata: o pedido do dono passa a pendente, sem aviso
    throw e;
  }
  return b;
}

async function llmSleep(ms, entry) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (entry.bg && lanes.interactive.length) throw REQUEUE; // o dono chegou: cede-lhe a vez
    await sleep(Math.min(300, Math.max(end - Date.now(), 1)));
  }
}

async function llmExecute(entry) {
  const est = estTokens(entry.body);
  let net = 0;
  let srv5 = 0;
  for (let guard = 0; guard < 200; guard++) {
    const slot = pickSlot(est, entry.bg && !entry.full);
    if (!slot.model) {
      if (Date.now() - entry.started + slot.wait > entry.maxWait) {
        const e = new Error(`A IA esta no limite de uso neste momento. Tenta daqui a ${Math.ceil(slot.wait / 1000)} segundos (as acoes grandes correm em segundo plano).`);
        e.busy = true;
        throw e;
      }
      await llmSleep(slot.wait + 100, entry);
      continue;
    }
    const rec = { t: Date.now(), n: est };
    llmUsage(slot.model).push(rec);
    let res;
    try {
      res = await fetch(process.env.GROQ_URL || 'https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + C.groqKey },
        body: JSON.stringify({ ...entry.body, model: slot.model }),
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      rec.n = 0;
      if (++net > 1) throw new Error('Sem ligacao a Groq: ' + e.message);
      await sleep(1000);
      continue;
    }
    if (res.status === 429) {
      rec.n = 0;
      const ra = parseFloat(res.headers.get('retry-after'));
      llmPause.set(slot.model, Date.now() + (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 10000));
      await res.text().catch(() => '');
      continue; // tenta o outro modelo ou espera
    }
    if (res.status >= 500) {
      rec.n = 0;
      const t = await res.text().catch(() => '');
      if (++srv5 > 2) throw new Error(`Groq ${res.status}: ${t.slice(0, 200)}`);
      await sleep(1500 * srv5);
      continue;
    }
    if (!res.ok) { // erro do pedido (400, 401...): repetir nao adianta
      rec.n = 0;
      gerir.registarChat(slot.model, null, res.headers, res.status); // Etapa D: uso
      const t = await res.text().catch(() => '');
      throw new Error(`Groq ${res.status}: ${t.slice(0, 300)}`);
    }
    const data = await res.json();
    gerir.registarChat(slot.model, data.usage, res.headers); // Etapa D: uso
    if (data.usage && data.usage.total_tokens) rec.n = data.usage.total_tokens; // troca a estimativa pelo gasto real
    return data.choices[0].message;
  }
  throw new Error('A IA nao respondeu depois de varias tentativas.');
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (lanes.interactive.length || lanes.background.length) {
      const entry = lanes.interactive.length ? lanes.interactive.shift() : lanes.background.shift();
      try {
        entry.resolve(await llmExecute(entry));
      } catch (e) {
        if (e === REQUEUE) lanes.background.unshift(entry);
        else entry.reject(e);
      }
    }
  } finally {
    pumping = false;
  }
}

// opts.priority: 'owner' (o dono a falar com o agente), 'reply' (resposta a um lead) ou 'bg' (trabalho em segundo plano)
async function groq(messages, opts = {}) {
  let prio = opts.priority || 'owner';
  const isTask = prio === 'owner' && !!taskCtx.getStore();
  if (isTask) prio = 'bg'; // comando pendente: espera pelos tokens o tempo que for preciso, sem passar a frente do dono
  const body = {
    messages,
    temperature: opts.temperature ?? 0.6,
    max_completion_tokens: opts.max_tokens ?? 1500,
    reasoning_effort: 'low',
  };
  if (opts.json) body.response_format = { type: 'json_object' };
  if (opts.tools) {
    body.tools = tolerantTools(opts.tools); // a Groq valida os argumentos: o modelo manda null nos opcionais
    body.tool_choice = 'auto';
  }
  const fitted = fitToBudget(body, isTask ? 'owner' : prio);
  return new Promise((resolve, reject) => {
    const entry = {
      body: fitted,
      bg: prio === 'bg',
      full: isTask, // pedido pendente do dono: pode usar o orcamento todo
      maxWait: prio === 'bg' ? Infinity : prio === 'reply' ? 90000 : LLM.maxWaitMs,
      started: Date.now(),
      resolve,
      reject,
    };
    (entry.bg ? lanes.background : lanes.interactive).push(entry);
    pump();
  });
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

async function generateOutreach(lead, instruction, prio = 'owner') {
  const _v = await esc.instrucaoVariante(lead); // Etapa E (A/B): null se nao ha experiencia ativa
  if (_v) instruction = [instruction, _v].filter(Boolean).join('\n');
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
  const m = await groq([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0.7, max_tokens: 600, priority: prio });
  const _texto = (m.content || '').trim().replace(/^"|"$/g, '');
  await esc.registarTexto(lead, _texto); // Etapa E (A/B): guarda o texto gerado (nunca lanca erro)
  return _texto;
}

// ---------------------------------------------------------------- alerts
async function raiseAlert(lead, kind, reason) {
  await db('INSERT INTO alerts(lead_id, kind, reason) VALUES($1,$2,$3)', [lead.id, kind, reason]);
  if (await gerir.aoAlerta(lead, kind, reason)) return; // Etapa D ligada: push ou WhatsApp ao dono
  if (C.notifyNumber && lead.phone !== C.testNumber) {
    const label = resp.etiquetaAlerta(kind) || { quente: 'Lead quente', indicacao: 'Nova indicação', rascunho: 'Resposta a espera de aprovacao', consulta: 'Consulta', proposta: 'Proposta a espera de aprovacao' }[kind] || 'Pede atendimento humano';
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
      `SELECT count(*) FILTER (WHERE source IN ('campaign','referral') OR counts_in_limit)::int AS n,
              max(created_at) FILTER (WHERE source='campaign') AS last
       FROM messages
       WHERE direction='out' AND created_at >= (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)`,
      [C.tz]
    );
    const { n, last } = rows[0];
    const lim = await seg.limiteEfetivoHoje(sch.dailyLimit, s); // Etapa B: nunca passa o limite do dono
    if (n >= lim.limite) return;
    if (last && Date.now() - new Date(last).getTime() < (await seg.intervaloMs(sch.intervalMin, last, s)) - 5000) return;
    if (!(await seg.guardaExtra(s))) return; // Etapa B: dias ativos e maximo por hora

    let { rows: leads } = await db("SELECT * FROM leads WHERE status='pending' ORDER BY (referred_by IS NOT NULL) DESC, priority DESC, id LIMIT 1");
    if (!leads.length) return;
    // Etapa E: ordem por pontuacao / melhor hora, so entre leads normais (indicacoes e acoes grandes continuam a frente)
    if (!leads[0].referred_by && !(leads[0].priority > 0)) {
      const _id = await esc.escolherProximo();
      if (_id && _id !== leads[0].id) {
        const { rows: alt } = await db("SELECT * FROM leads WHERE id=$1 AND status='pending'", [_id]);
        if (alt.length) leads = alt;
      }
    }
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
    const sb = await seg.guardaLead(lead, source); // Etapa B: lista de bloqueio
    if (sb) return { ok: false, error: sb };
    let text = lead.message || (await generateOutreach(lead, undefined, source === 'manual' ? 'owner' : 'bg'));
    text = await seg.prepararTexto(lead, text); // Etapa B: variacao de texto e links (so a 1.a mensagem)
    // o dono pode ter cancelado/pausado enquanto a IA escrevia: verifica de novo mesmo antes de enviar
    const { rows: cur } = await db('SELECT status FROM leads WHERE id=$1', [lead.id]);
    if (!cur.length || BLOCKED_STATUS.includes(cur[0].status)) return { ok: false, error: 'lead cancelado ou removido; nao envio' };
    if (source === 'campaign') {
      if (cur[0].status !== 'pending') return { ok: false, error: 'lead ja nao esta pendente' };
      if ((await getSettings()).queue_paused) return { ok: false, error: 'fila em pausa' };
    }
    const wr = await sendWhatsApp(lead.phone, text, lead.image_url);
    await seg.registarEnvio(lead.id, wr); // Etapa B
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', source, text]);
    await db("UPDATE leads SET status='sent', message=$2, sent_at=now(), error=NULL WHERE id=$1", [lead.id, text]);
    return { ok: true, text };
  } catch (e) {
    await seg.registarFalha(lead.id, e); // Etapa B: so conta erros da WAHA/rede, nao da IA
    await db("UPDATE leads SET status='failed', error=$2 WHERE id=$1", [lead.id, e.message.slice(0, 300)]);
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------- indicacoes (contactos que um lead passa ao agente)
const MAX_REFERRALS_PER_REPLY = 3;

async function sentTodayCount() {
  const { rows } = await db(
    `SELECT count(*)::int AS n FROM messages
     WHERE direction='out' AND (source IN ('campaign','referral') OR counts_in_limit)
     AND created_at >= (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)`, [C.tz]);
  return rows[0].n;
}

async function generateReferralIntro(newLead, referrer, relation) {
  const s = await getSettings();
  const quem = referrer.name || 'um contacto nosso';
  const sys = agentSystem(newLead, s, null, true) + `\n\nTAREFA AGORA: escreve a PRIMEIRA mensagem de WhatsApp para uma pessoa que foi INDICADA por outro contacto, na voz do Bruno. Quem indicou: ${quem}${referrer.business ? ` (${referrer.business})` : ''}${relation ? `, que a descreveu como: ${relation}` : ''}.\nRegras: máximo 3 frases curtas, sem emojis, sem markdown, sem links. Diz que foi ${quem} quem sugeriu falar com ela (só isso: não inventes o que ele disse nem factos sobre o negócio da pessoa); apresenta-te numa frase; faz UMA pergunta simples e aberta; dá uma saída fácil (por exemplo: \"se não fizer sentido, diga-me\"). Devolve apenas o texto da mensagem.`;
  const m = await groq(
    [{ role: 'system', content: sys }, { role: 'user', content: `Nome da pessoa indicada: ${newLead.name || 'desconhecido'}` }],
    { temperature: 0.7, max_tokens: 600, priority: 'reply' }
  );
  const t = (m.content || '').trim().replace(/^"|"$/g, '');
  return t.length > 700 ? '' : t;
}

// Cria o lead indicado e contacta-o logo, se as condicoes o permitirem; senao fica na fila, a frente dos outros
async function createReferral(lead, { phone, name, relation }) {
  const { rows: ex } = await db('SELECT id, status, referred_by FROM leads WHERE phone=$1', [phone]);
  if (ex.length) {
    const e = ex[0];
    const blocked = BLOCKED_STATUS.includes(e.status);
    const repetido = e.referred_by === lead.id; // mesma indicacao ja tratada: nao incomoda o dono
    if (!repetido) {
      await raiseAlert(lead, 'indicacao', blocked
        ? `Indicou ${name || phone}, mas esse contacto já existe e está ${e.status}: não o contactei.`
        : `Indicou ${name || phone}, que já existe na base (${e.status}): não dupliquei nem contactei de novo.`);
    }
    return { phone, ok: false, existente: true, status: e.status, contactado: false };
  }
  const note = `${relation || 'indicado'} por ${lead.name || lead.phone}${lead.business ? ` (${lead.business})` : ''}`.slice(0, 200);
  const ins = await db(
    `INSERT INTO leads(phone, name, status, referred_by, referral_note) VALUES($1,$2,'pending',$3,$4)
     ON CONFLICT (phone) DO NOTHING RETURNING *`, [phone, name || null, lead.id, note]);
  if (!ins.rows.length) return { phone, ok: false, existente: true, contactado: false };
  const nl = ins.rows[0];

  let intro = '';
  try { intro = await generateReferralIntro(nl, lead, relation); } catch (e) { console.error('referral intro', e.message); }
  if (intro) {
    await db('UPDATE leads SET message=$2 WHERE id=$1', [nl.id, intro]);
    nl.message = intro;
  }

  // "contactar logo" so quando o agente tem autonomia, a fila esta ativa, e dentro da janela e do limite
  const cfg = await getSettings();
  const sch = scheduleFrom(cfg);
  let fila = null;
  if (!intro) fila = 'não consegui escrever a mensagem';
  else if (!cfg.auto_reply) fila = 'respostas automáticas desligadas';
  else if (cfg.queue_paused) fila = 'fila em pausa';
  else if (!inWindow(sch)) fila = 'fora da janela de envio';
  else if ((await sentTodayCount()) >= sch.dailyLimit) fila = 'limite diário atingido';

  let contactado = false;
  if (!fila) {
    const r = await sendLead(nl, 'referral');
    contactado = r.ok;
    if (!r.ok) fila = `falhou o envio: ${r.error}`;
  }
  await raiseAlert(nl, 'indicacao', `${note}. ${contactado ? 'Contactei-o logo.' : `Não contactei já (${fila}); fica na fila à frente dos outros.`}`);
  await audit('agent', 'referral', { from_lead: lead.id, phone, name, relation }, { lead_id: nl.id, contactado, motivo: fila });
  return { phone, name, ok: true, lead_id: nl.id, contactado, motivo: fila };
}

async function processReferrals(lead, raw, inboundDigits, isTest) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const results = [];
  const seen = new Set();
  for (const r of raw.slice(0, MAX_REFERRALS_PER_REPLY)) {
    if (!r || typeof r !== 'object') continue;
    const phone = normalizePhone(r.phone);
    if (!phone) { results.push({ ok: false, motivo: 'número inválido' }); continue; }
    if (seen.has(phone)) continue;
    seen.add(phone);
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, 80) : '';
    const relation = typeof r.relation === 'string' ? r.relation.trim().slice(0, 40) : '';
    // o numero tem de ter sido escrito pelo proprio contacto (nunca confiar num numero inventado pela IA)
    if (!inboundDigits.includes(phone.slice(-9))) { results.push({ phone, ok: false, motivo: 'número não consta das mensagens do contacto' }); continue; }
    if (phone === lead.phone || phone === C.testNumber || phone === normalizePhone(C.notifyNumber)) {
      results.push({ phone, ok: false, motivo: 'número do próprio contacto ou do dono' });
      continue;
    }
    if (isTest) { results.push({ phone, name, ok: true, teste: true }); continue; } // no modo teste nunca contacta ninguem
    results.push(await createReferral(lead, { phone, name, relation }));
  }
  return results;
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
  if (await seg.bloqueioPara(lead)) return; // Etapa B: lista de bloqueio

  if (STOP_RE.test(text) || (await seg.palavraSaida(text))) { // Etapa B: palavras de saida do dono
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
 "memory": "dossier actualizado do lead em ate 700 caracteres: negócio, processo actual, problemas, consequências, necessidades que ele próprio expressou, objecções, quem decide, estilo de comunicação, próximo passo combinado, pessoas que ele indicou. Mantém o que já sabias e acrescenta o novo; nunca inventes.",
 "referrals": [{"name": "nome da pessoa indicada, ou null", "phone": "número escrito EXATAMENTE como o contacto o escreveu", "relation": "quem é para o contacto, ex.: sócio, gerente (até 40 caracteres)"}]}
INDICAÇÕES: preenche "referrals" SÓ quando, na última mensagem, o contacto te indica OUTRA pessoa com quem falar e escreve o número de telefone dessa pessoa. Nunca inventes nem completes números, e não repitas indicações já tratadas antes. Em qualquer outro caso devolve []. Se ele indicar alguém sem dar o número, pede-lhe o número na resposta. Quando houver indicações, na resposta agradece e diz que vais contactar a pessoa indicada, referindo que foi ele a sugerir.
"quente" = pede preço, proposta, reunião, prazo, ou mostra necessidade clara e urgência. "morno" = curioso, faz perguntas. "frio" = pouco interesse.`;

async function respond(leadId) {
  const { rows: lr } = await db('SELECT * FROM leads WHERE id=$1', [leadId]);
  const lead = lr[0];
  if (!lead || BLOCKED_STATUS.includes(lead.status)) return;
  if (await seg.bloqueioPara(lead)) return; // Etapa B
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
  const msgs = [{ role: 'system', content: agentSystem(lead, s, fo[0] && fo[0].body, false) + REPLY_TASK + (await resp.replyTaskExtra(lead, s)) }];
  for (const h of hist) {
    const role = h.direction === 'out' ? 'assistant' : 'user';
    const prev = msgs[msgs.length - 1];
    if (prev.role === role) prev.content += '\n' + h.body; // junta mensagens seguidas do mesmo lado
    else msgs.push({ role, content: h.body });
  }

  msgs[0].content += await fch.contextoExtra(lead, hist[hist.length - 1].body); // Etapa C
  const m = await groq(msgs, { json: true, priority: 'reply' });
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
    const fr = await fch.aoResponder(lead, { reply, out, interest, ultimaIn: hist[hist.length - 1].body }); // Etapa C
    if (fr.retido) return; // fica em fch_rascunhos a espera de aprovacao
    await sendWhatsApp(lead.phone, fr.texto);
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', 'agent', fr.texto]);
  }

  // contactos que o lead indicou: guarda-os e contacta-os (nunca em modo teste)
  let referrals = [];
  try {
    const inboundDigits = hist.filter((h) => h.direction === 'in').map((h) => String(h.body || '').replace(/\D/g, '')).join(' ');
    referrals = await processReferrals(lead, out.referrals, inboundDigits, isTest);
  } catch (e) {
    console.error('referrals', e.message);
  }

  await resp.depoisDaResposta(lead, out); // etapa A: qualificacao e materiais

  if (isTest) {
    await sleep(1500);
    const ind = referrals.filter((r) => r.teste);
    await sendWhatsApp(
      lead.phone,
      `[teste] fase: ${stage} | interesse: ${interest} | pede humano: ${out.wants_human ? 'sim' : 'nao'} | ${out.reason || 'sem motivo'}${reply ? '' : ' | (sem resposta: conversa encerrada)'}${ind.length ? ` | indicações detetadas (nada enviado): ${ind.map((r) => `${r.name || '?'} ${r.phone}`).join(', ')}` : ''}\n[dossier] ${memory || 'vazio'}`
    );
  }
}

// ---------------------------------------------------------------- relatorios
async function buildReport(periodo) {
  const cfg = await getSettings();
  const sch = scheduleFrom(cfg);
  const { rows: b } = await db(`SELECT (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS t0`, [C.tz]);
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
    `SELECT count(*)::int AS n FROM messages WHERE direction='out' AND (source IN ('campaign','referral') OR counts_in_limit) AND created_at >= $1`, [t0]);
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
    qualificacao: l.qualificacao || undefined,
    indicado_por: l.referral_note || undefined,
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
  const { rows } = await db(`SELECT (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS t0`, [C.tz]);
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
    { temperature: 0.7, max_tokens: 600 }
  );
  return (m.content || '').trim().replace(/^"|"$/g, '');
}

async function sendManual(t, body, countInLimit) {
  const lead = t.lead;
  try {
    const sb = await seg.bloqueioPara({ phone: t.phone, business: lead.business }); // Etapa B
    if (sb) return { lead_id: lead.id, ok: false, error: sb };
    if (lead.id) { // o estado pode ter mudado desde o pedido
      const { rows } = await db('SELECT * FROM leads WHERE id=$1', [lead.id]);
      if (!rows.length) return { lead_id: lead.id, ok: false, error: 'lead nao encontrado' };
      const br = blockedReason(rows[0]);
      if (br) return { lead_id: lead.id, ok: false, error: br };
    }
    const wr = await sendWhatsApp(t.phone, body);
    await seg.registarEnvio(lead.id, wr); // Etapa B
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
    await seg.registarFalha(lead.id, e); // Etapa B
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

// ---------------------------------------------------------------- acoes grandes em segundo plano (mais tempo, menos tokens de uma vez)
const JOB_TOKENS_PER_LEAD = 1300; // estimativa para escrever uma mensagem
let jobBusy = false;

async function etaFor(n) {
  const sch = scheduleFrom(await getSettings());
  const [sh, sm] = sch.winStart.split(':').map(Number);
  const [eh, em] = sch.winEnd.split(':').map(Number);
  const winMin = Math.max(eh * 60 + em - (sh * 60 + sm), 1);
  const porDia = Math.max(1, Math.min(sch.dailyLimit, Math.floor(winMin / sch.intervalMin) + 1));
  return {
    preparacao_min: Math.max(1, Math.ceil((n * JOB_TOKENS_PER_LEAD) / (LLM.tpm * LLM.bgShare))),
    envios_por_dia: porDia,
    envio_dias: Math.ceil(n / porDia),
  };
}

async function matchLeads(query, limit) {
  const like = '%' + query.replace(/[%_\\]/g, (c) => '\\' + c) + '%';
  const { rows } = await db(
    `SELECT id, name, business FROM leads
     WHERE status='pending' AND (name ILIKE $1 OR business ILIKE $1 OR brief ILIKE $1 OR message ILIKE $1)
     ORDER BY id LIMIT $2`, [like, limit]);
  return rows;
}

async function bulkOutreachTool(a, ctx) {
  const query = typeof a.query === 'string' ? a.query.trim() : '';
  if (query.length < 2) return { error: 'indica o que procurar (ex.: Moxico): nome, ramo ou nota dos leads' };
  const limit = Math.min(Math.max(parseInt(a.limit, 10) || 100, 1), 200);
  const instruction = typeof a.instruction === 'string' ? a.instruction.trim().slice(0, 300) : '';
  const rows = await matchLeads(query, limit);
  if (!rows.length) return { error: `nenhum lead pendente com "${query}"` };
  const { rows: dup } = await db("SELECT id FROM jobs WHERE status='running' AND params->>'query'=$1", [query.toLowerCase()]);
  if (dup.length) return { error: `ja existe a acao em curso n.º ${dup[0].id} para "${query}"; ve o estado com job_status` };
  const eta = await etaFor(rows.length);
  const amostra = rows.slice(0, 5).map((r) => r.name || r.business || r.id).join(', ');
  const g = confirmGate('bulk_outreach', a, ctx,
    `Pôr ${rows.length} leads com "${query}" (${amostra}${rows.length > 5 ? '...' : ''}) à frente da fila. As mensagens são escritas aos poucos, ao ritmo dos tokens (cerca de ${eta.preparacao_min} min), e o envio segue o ritmo seguro do WhatsApp: ${eta.envios_por_dia} por dia, cerca de ${eta.envio_dias} dia(s).${instruction ? ` Instrução: ${instruction}.` : ''}`, null);
  if (g.stop) return g.stop;
  const ids = rows.map((r) => r.id);
  await db("UPDATE leads SET priority=1 WHERE id = ANY($1::int[]) AND status='pending'", [ids]);
  const ins = await db("INSERT INTO jobs(kind, params, lead_ids) VALUES('outreach', $1::jsonb, $2) RETURNING id",
    [JSON.stringify({ query: query.toLowerCase(), instruction }), ids]);
  return { ok: true, job_id: ins.rows[0].id, total: ids.length, previsao: eta, nota: 'corre em segundo plano; usa job_status para ver o progresso' };
}

async function jobView(j) {
  const ids = j.lead_ids;
  const { rows } = await db(
    "SELECT count(*) FILTER (WHERE status='pending')::int AS por_enviar, count(*) FILTER (WHERE status IN ('sent','replied'))::int AS enviados FROM leads WHERE id = ANY($1::int[])", [ids]);
  const falta = Math.max(ids.length - j.cursor, 0);
  return {
    id: j.id,
    estado: j.status,
    procura: j.params.query,
    total: ids.length,
    mensagens_prontas: j.done,
    ja_tinham_mensagem_ou_mudaram: j.skipped,
    falhadas: j.failed,
    a_preparar: falta,
    por_enviar: rows[0].por_enviar,
    ja_enviados: rows[0].enviados,
    previsao_preparacao_min: j.status === 'running' ? Math.ceil((falta * JOB_TOKENS_PER_LEAD) / (LLM.tpm * LLM.bgShare)) : 0,
  };
}

// Processa UM lead do trabalho mais antigo em curso. O limitador de tokens faz o ritmo; se a fila estiver em pausa, nao faz nada.
async function jobStep() {
  if (jobBusy) return false;
  jobBusy = true;
  try {
    if ((await getSettings()).queue_paused) return false;
    const { rows } = await db("SELECT * FROM jobs WHERE status='running' ORDER BY id LIMIT 1");
    if (!rows.length) return false;
    const job = rows[0];
    const ids = job.lead_ids;
    let done = 0;
    let skipped = 0;
    let failed = 0;
    if (job.cursor < ids.length) {
      const { rows: l } = await db('SELECT * FROM leads WHERE id=$1', [ids[job.cursor]]);
      const lead = l[0];
      const instr = job.params.instruction || '';
      if (!lead || lead.status !== 'pending') skipped = 1;
      else if (lead.message && !instr) skipped = 1;
      else {
        try {
          const text = await generateOutreach(lead, instr || undefined, 'bg');
          if (text) {
            await db("UPDATE leads SET message=$2 WHERE id=$1 AND status='pending'", [lead.id, text]);
            done = 1;
          } else failed = 1;
        } catch (e) {
          console.error('job', job.id, e.message);
          failed = 1;
        }
      }
    }
    const novo = Math.min(job.cursor + 1, ids.length);
    const acabou = novo >= ids.length;
    const { rows: up } = await db(
      `UPDATE jobs SET cursor=$2, done=done+$3, skipped=skipped+$4, failed=failed+$5, updated_at=now(),
         status=CASE WHEN $6 THEN 'done' ELSE status END, finished_at=CASE WHEN $6 THEN now() ELSE finished_at END
       WHERE id=$1 AND status='running' RETURNING *`, [job.id, novo, done, skipped, failed, acabou]);
    if (acabou && up.length) await audit('agent', 'job_done', { job_id: job.id }, await jobView(up[0]));
    return true;
  } finally {
    jobBusy = false;
  }
}

let taskBusy = false;
async function agentTaskStep() {
  if (taskBusy) return false;
  taskBusy = true;
  try {
    const { rows } = await db("SELECT * FROM agent_tasks WHERE status='pending' AND next_try<=now() ORDER BY id LIMIT 1");
    if (!rows.length) return false;
    const t = rows[0];
    await db("UPDATE agent_tasks SET status='running', attempts=attempts+1 WHERE id=$1", [t.id]);
    try {
      let out;
      try {
        out = await taskCtx.run({ task: t.id }, () => agentChat(t.history, t.message));
      } catch (e0) {
        if (!e0.tooBig) throw e0;
        out = await taskCtx.run({ task: t.id }, () => agentChat([], t.message)); // ultimo recurso: sem historico
      }
      await db("UPDATE agent_tasks SET status='done', reply=$2, finished_at=now() WHERE id=$1 AND status='running'", [t.id, out.reply]);
      await audit('agent', 'task_done', { task_id: t.id }, {});
      if (C.notifyNumber) sendWhatsApp(normalizePhone(C.notifyNumber), `Pedido pendente n.º ${t.id} concluído. Abre a app (Agente) para ver o resultado.`).catch((e) => console.error('notify', e.message));
    } catch (e) {
      if (e.busy && t.attempts < 200) {
        // continua pendente: volta a tentar daqui a pouco
        await db("UPDATE agent_tasks SET status='pending', next_try=now()+interval '30 seconds' WHERE id=$1 AND status='running'", [t.id]);
      } else {
        await db("UPDATE agent_tasks SET status='failed', error=$2, finished_at=now() WHERE id=$1 AND status='running'", [t.id, String(e.message).slice(0, 300)]);
      }
    }
    return true;
  } finally {
    taskBusy = false;
  }
}

function startJobWorker() {
  db("UPDATE agent_tasks SET status='pending' WHERE status='running'").catch(() => {}); // reinicio a meio de um pedido: volta a fila
  (async function loop() {
    let did = false;
    try { did = (await jobStep()) || (await agentTaskStep()); } catch (e) { console.error('jobStep', e.message); }
    setTimeout(loop, did ? 300 : 5000);
  })();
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
      name: 'bulk_outreach',
      description: 'Acao grande em segundo plano: poe os leads pendentes que contenham o texto (ex.: Moxico) a frente da fila e escreve-lhes as mensagens aos poucos. Usar sempre que o pedido envolva mais de 5 leads. Pede confirmacao. O envio segue o ritmo seguro.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, instruction: { type: 'string' }, limit: { type: 'integer' }, confirm: { type: 'boolean' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'job_status',
      description: 'Estado de uma acao em segundo plano (a ultima, ou job_id).',
      parameters: { type: 'object', properties: { job_id: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_job',
      description: 'Cancela uma acao em segundo plano e tira os leads da frente da fila.',
      parameters: { type: 'object', properties: { job_id: { type: 'integer' } }, required: ['job_id'] },
    },
  },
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
TOOLS.push(...resp.TOOLS); // etapa A (resp_)
TOOLS.push(...lead.TOOLS); // Gestão de leads (lead_)

function pushUi(ctx, action) {
  if (!Array.isArray(ctx.uiActions)) ctx.uiActions = [];
  if (ctx.uiActions.length >= 5) return;
  if (!ctx.uiActions.some((x) => JSON.stringify(x) === JSON.stringify(action))) ctx.uiActions.push(action);
}

const AUDITED_TOOLS = new Set([
  'bulk_outreach', 'cancel_job',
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
  if (name === 'pedir_ferramentas') { // o agente pede as ferramentas de uma etapa quando o assunto as exige
    const g = String(a.grupo || '');
    if (!['fch_', 'ger_', 'esc_', 'resp_', 'lead_'].includes(g)) return { error: 'grupo invalido' };
    (ctx.extraGroups = ctx.extraGroups || new Set()).add(g);
    return { ok: true, nota: 'ferramentas desse grupo ja disponiveis; chama a que precisas' };
  }
  if (name.startsWith('fch_')) return fch.toolImpl(name, a, ctx); // Etapa C
  if (name.startsWith('resp_')) return resp.toolImpl(name, a, ctx); // etapa A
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
    case 'resume_queue': {
      const gr = await seg.guardaRetoma('resume_queue', a, ctx); // Etapa B: a pausa do monitor so o dono levanta
      if (gr) return gr;
      await setSetting('queue_paused', false);
      return { ok: true, queue_paused: false };
    }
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
    case 'resume_everything': {
      const gr = await seg.guardaRetoma('resume_everything', a, ctx); // Etapa B
      if (gr) return gr;
      return resumeEverything();
    }
    case 'send_message':
      return sendMessageTool(a, ctx);
    case 'set_schedule':
      return setScheduleTool(a, ctx);
    case 'bulk_outreach':
      return bulkOutreachTool(a, ctx);
    case 'job_status': {
      const id = a.job_id ? Number(a.job_id) : null;
      const { rows } = id ? await db('SELECT * FROM jobs WHERE id=$1', [id]) : await db('SELECT * FROM jobs ORDER BY id DESC LIMIT 1');
      if (!rows.length) return { error: 'nao ha acoes em segundo plano' };
      return jobView(rows[0]);
    }
    case 'cancel_job': {
      const { rows } = await db('SELECT * FROM jobs WHERE id=$1', [Number(a.job_id)]);
      if (!rows.length) return { error: 'acao nao encontrada' };
      if (rows[0].status !== 'running') return { error: `esta acao ja esta ${rows[0].status}` };
      await db("UPDATE jobs SET status='cancelled', finished_at=now(), updated_at=now() WHERE id=$1", [rows[0].id]);
      await db("UPDATE leads SET priority=0 WHERE id = ANY($1::int[]) AND status='pending'", [rows[0].lead_ids]);
      return { ok: true, job_id: rows[0].id, estado: 'cancelled' };
    }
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
      const rows = await queryAudit({ since, action: typeof a.action === 'string' ? a.action : null, limit: Math.min(Number(a.limit) || 15, 25) });
      return {
        periodo,
        total: rows.length,
        registos: rows.map((r) => ({
          id: r.id,
          quando: new Date(r.at).toLocaleString('pt-PT', { timeZone: C.tz }),
          quem: r.actor,
          acao: r.action,
          pedido: JSON.parse(clipJson(r.args, 160)),
          resultado: JSON.parse(clipJson(r.result, 160)),
        })),
      };
    }
    case 'seg_estado':
    case 'seg_bloquear':
    case 'seg_desbloquear':
    case 'seg_configurar':
      return seg.toolImpl(name, a, ctx); // Etapa B
    default: {
      const ger = await gerir.executarFerramenta(name, a, ctx); // Etapa D
      if (ger !== undefined) return ger;
      const _r = await esc.toolImpl(name, a, ctx); // Etapa E: undefined = nao e da etapa E
      if (_r !== undefined) return _r;
      const _l = await lead.toolImpl(name, a, ctx); // Gestão de leads: undefined = não é desta etapa
      if (_l !== undefined) return _l;
      return { error: 'ferramenta desconhecida' };
    }
  }
}

// O limite da Groq e por tokens: 68 ferramentas ocupam ~8000 tokens so em definicoes. Cada pedido leva as ferramentas
// base (e as de seguranca do numero) e so junta as de uma etapa (fch_, ger_, esc_) se o assunto da conversa for esse.
const TOOL_GROUPS = {
  fch_: /fech|propost|consult|agenda|marc(ar|a)|reuni|rascunho|aprov|pendente|objec|cat[aá]logo|pre[cç]o|briefing|lembrete/i,
  ger_: /relat[oó]rio|tarefa|etiqueta|nota|crm|notifica|c[oó]pia|backup|uso|tokens|gerir|exportar/i,
  resp_: /material|follow|seguimento|[aá]udio|qualifica|folheto|brochura|pdf|resp_/i,
  esc_: /pontua|melhor(es)? (hora|lead)|a\/?b|teste|variante|e-?mail|p[oó]s-?venda|ganho|avalia|treino|cliente ideal|escalar|indica[cç]|feedback|hora/i,
  lead_: /pesquis|encontra|procura|duplicad|junta|import|lista de leads|estado do lead|quente|frio|ganho|perdido|edita/i,
};
function toolsFor(s, texto, extra) {
  const ligada = (g) => (g === 'fch_' ? s.fch_ativo : g === 'ger_' ? s.ger_ativo : g === 'resp_' ? s.resp_ativo : g === 'lead_' ? s.lead_ativo : s.esc_ativo);
  return TOOLS.filter((t) => {
    const n = t.function.name;
    const g = Object.keys(TOOL_GROUPS).find((p) => n.startsWith(p));
    if (!g) return true;
    if (extra && extra.has(g) && ligada(g)) return true; // pedido pelo agente
    return (ligada(g) || /ativ|ligar|liga |desliga/i.test(texto)) && TOOL_GROUPS[g].test(texto);
  });
}

async function agentChat(history, userMessage) {
  const s = await getSettings();
  const sch = scheduleFrom(s);
  const ctx = { turn: ++turnSeq, userMessage, uiActions: [] };
  const now = new Date().toLocaleString('pt-PT', { timeZone: C.tz, dateStyle: 'full', timeStyle: 'short' });
  const sys = `És o agente de vendas do Bruno (KwanzaTECH), dentro da app ProspectaZap. És a MESMA inteligência que escreve as mensagens de prospecção e responde aos leads no WhatsApp: conheces todas as conversas, os dossiers e os números. Falas com o Bruno, o dono, como um diretor comercial: direto, analítico, honesto e útil.
Agora: ${now}. Tom das mensagens: ${s.tone}. Respostas automáticas: ${s.auto_reply ? 'ligadas' : 'desligadas'}. Fila de envio: ${s.queue_paused ? 'EM PAUSA' : 'ativa'}. Limite diário: ${sch.dailyLimit} mensagens, janela ${sch.winStart}-${sch.winEnd}, intervalo ${sch.intervalMin} minutos.

O QUE FAZES
- Executas comandos com as ferramentas: listar leads, ler um lead e a sua conversa, reescrever mensagens de leads ainda não contactados, mudar o tom, anexar imagem, enviar UM lead da fila, pausar ou retomar o agente num lead, ligar ou desligar as respostas automáticas.
- Controlas o envio: pause_queue e resume_queue (pausa e retoma a fila), cancel_lead, restore_lead e cancel_pending (cancelar e restaurar), stop_everything e resume_everything (emergência: envios e respostas automáticas ao mesmo tempo), send_message (enviar agora, a qualquer hora), set_schedule (janela, limite diário e intervalo) e get_audit (o que fizeste). Seguranca do numero: seg_estado, seg_bloquear, seg_desbloquear e seg_configurar (so quando o dono pedir; nunca retomes uma fila pausada pelo monitor de risco sem o dono confirmar).
- Quando reescreveres uma mensagem, mostra o texto novo.
- Nunca envies mensagens a leads sem o Bruno pedir de forma explícita.

CONTROLO DO ENVIO (regras)
- Se o Bruno disser para parar tudo, é emergência: chama stop_everything logo, sem perguntas.
- send_message com texto dado pelo Bruno: envia esse texto tal como está. Sem texto, a ferramenta devolve um rascunho para ele aprovar: mostra-o e espera.
- Quando uma ferramenta devolver needs_confirmation, mostra o resumo ao Bruno, pergunta se confirma e termina a resposta. Só voltas a chamar a ferramenta, com os mesmos argumentos mais confirm:true, depois de ele responder que sim numa mensagem seguinte. Nunca passes confirm:true no mesmo pedido.
- Se uma ferramenta recusar (lead cancelado, lead que pediu para sair, número inválido, valor fora dos limites), diz ao Bruno de forma clara que não foi feito e porquê. Nunca contornes uma recusa.
- Depois de cada alteração, confirma numa frase o que ficou feito. Se te perguntarem o que fizeste, usa get_audit.

ETAPAS (todas ligadas; completam-se entre si)
- Seguranca do numero (seg_): trava os envios (aquecimento, limites por hora, dias, lista de bloqueio, variacao de texto). Vale para prospeccao, follow-ups e respostas proativas: nunca tentes contornar uma recusa.
- Mais respostas (resp_): follow-up de leads calados, notas de voz, materiais e qualificacao do lead (decisor, urgencia, orcamento, dores).
- Fechar (fch_): rascunhos para aprovar, propostas em PDF, consultas/agenda e objecoes. Um lead com proposta, consulta ou rascunho pendente nao recebe follow-up automatico.
- Gerir (ger_): relatorios, CRM (notas, etiquetas, tarefas), avisos ao dono, copias e uso de tokens. Todos os alertas passam por aqui.
- Escalar (esc_): pontuacao e melhor hora para a fila, e-mail, testes A/B e pos-venda.
- Gestao de leads (lead_): pesquisar leads, mudar o estado (quente, morno, frio, ganho, perdido, pausado), editar, importar texto colado e juntar duplicados. Importar nao envia nada; as operacoes em massa pedem confirmacao.
Quando o pedido tocar num destes assuntos e nao tiveres a ferramenta, chama pedir_ferramentas com o grupo certo e depois usa-a. Se um pedido envolve mais do que uma etapa, usa-as em conjunto (ex.: qualificar o lead, criar a tarefa no CRM e preparar a proposta).

AÇÕES GRANDES (limite de tokens)
- Nunca digas ao Bruno para dividir um pedido, esperar ou repetir por causa de limites: executa o pedido (acao grande em segundo plano) ou deixa-o pendente; o servidor trata do resto sozinho e ele nao quer avisos, quer a acao feita.
- Para pedidos que envolvam mais de 5 leads (por exemplo "envia a prospeção aos leads do Moxico"), usa bulk_outreach: corre em segundo plano, aos poucos, e o envio segue o ritmo seguro do WhatsApp. Nunca percorras os leads um a um com send_now ou rewrite_message. Diz ao Bruno a previsão e que ele pode perguntar o estado (job_status) ou cancelar (cancel_job).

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
Português de Angola. Texto simples, sem markdown (sem asteriscos nem #), frases curtas, e as secções com rótulos simples como "Resumo:". As respostas podem ser lidas em voz alta, por isso evita tabelas e listas longas e diz os números por extenso quando for natural.`;
  const hist = (Array.isArray(history) ? history : [])
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
    .slice(-6)
    .map((h) => ({ role: h.role, content: h.content.slice(0, 3000) }));
  const msgs = [{ role: 'system', content: sys }, ...hist, { role: 'user', content: userMessage }];

  for (let i = 0; i < 5; i++) {
    const m = await groq(msgs, { tools: toolsFor(s, [userMessage, ...hist.slice(-4).map((h) => h.content)].join(' '), ctx.extraGroups), temperature: 0.3, max_tokens: 1200 });
    if (!m.tool_calls || !m.tool_calls.length) return { reply: m.content || '', uiActions: ctx.uiActions };
    msgs.push(m);
    for (const tc of m.tool_calls) {
      let result;
      try {
        result = await runTool(tc.function.name, semNulos(JSON.parse(tc.function.arguments || '{}')), ctx);
      } catch (e) {
        result = { error: e.message };
      }
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 6000) });
    }
  }
  return { reply: 'Nao consegui concluir o pedido. Tenta de outra forma.', uiActions: ctx.uiActions };
}

// ---------------------------------------------------------------- HTTP
// ---------------------------------------------------------------- Etapa B: seguranca do numero (prefixo seg_)
const seg = require('./modules/seg').create({
  db, getSettings, setSetting, audit, groq, normalizePhone, C, scheduleFrom, confirmGate,
  stopRe: STOP_RE,
  notify: async (text) => { if (C.notifyNumber) await sendWhatsApp(normalizePhone(C.notifyNumber), text); },
});
TOOLS.push(...seg.TOOLS);
TOOLS.push({
  type: 'function',
  function: {
    name: 'pedir_ferramentas',
    description: 'Pede as ferramentas de uma etapa quando o assunto as exige e ainda nao as tens: fch_ (fechar: propostas, consultas, objecoes, rascunhos), ger_ (gerir: relatorios, tarefas, notas, etiquetas, copias, uso), esc_ (escalar: pontuacao, hora, e-mail, A/B, pos-venda), resp_ (mais respostas: follow-ups, materiais, qualificacao, audio), lead_ (gestao de leads: pesquisar, estado, editar, importar, juntar duplicados). Depois chama a ferramenta que precisas.',
    parameters: { type: 'object', properties: { grupo: { type: 'string', enum: ['fch_', 'ger_', 'esc_', 'resp_', 'lead_'] } }, required: ['grupo'] },
  },
});
for (const n of ['seg_bloquear', 'seg_desbloquear', 'seg_configurar']) AUDITED_TOOLS.add(n);
TOOLS.push(...gerir.ferramentas); // Etapa D
TOOLS.push(...esc.TOOLS); // Etapa E
for (const n of gerir.ferramentasAuditadas) AUDITED_TOOLS.add(n); // Etapa D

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

// ---- Etapa E (Escalar)
esc.init({
  db, getSettings, setSetting, audit, groq, agentSystem, confirmGate,
  scheduleFrom, inWindow, C,
  blockedReason, sendManual, generateOutreach, sendLead, raiseAlert,
});
esc.mountPublic(app, wrap); // so /esc/sair (ligacao de saida dos e-mails, assinada por HMAC)

app.get('/health', (_req, res) => res.json({ ok: true }));
require('./modules/_export_temp')(app, { pool }); // TEMPORARIO: leitura de conversas (remover)

// Webhook da WAHA (autenticado por ?key=)
app.post('/api/webhook/waha', (req, res) => {
  if (!C.hookKey || req.query.key !== C.hookKey) return res.sendStatus(401);
  res.sendStatus(200);
  (async () => {
    const ev = req.body || {};
    if (ev.event === 'message.ack') { await seg.registarAck(ev.payload || {}); return; } // Etapa B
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
    let text = (p.body || '').trim();
    if (!text) { text = await resp.audioParaTexto(p, phone); if (!text) return; } // etapa A: notas de voz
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

// ---- Gestão de leads (lead_)
lead.init({ db, pool, C, getSettings, setSetting, audit, confirmGate, normalizePhone, blockedReason, raiseAlert, groq });

// ---- Etapa C (Fechar)
const fch = require('./modules/fch').init({
  db, pool, C, getSettings, setSetting, audit, raiseAlert, groq, agentSystem,
  sendManual, waha, blockedReason, scheduleFrom, inWindow, confirmGate,
});
TOOLS.push(...fch.TOOLS);
app.use('/api/fch', fch.router);
app.use('/api/ger', gerir.router(express)); // Etapa D
esc.mount(app, wrap); // Etapa E: rotas /api/esc/* (atras do x-app-token)

resp.registarRotas(app); // etapa A (resp_), atras do x-app-token

app.get('/api/status', wrap(async (_req, res) => {
  const { rows: st } = await db('SELECT status, count(*)::int AS n FROM leads GROUP BY status');
  const { rows: sent } = await db(
    `SELECT count(*)::int AS n FROM messages WHERE direction='out' AND (source IN ('campaign','referral') OR counts_in_limit)
     AND created_at >= (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)`, [C.tz]);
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
  if (req.query.phone) { p.push(String(req.query.phone).replace(/\D/g, '')); where.push(`phone=$${p.length}`); } // Etapa C: lead da conversa aberta
  p.push(Math.min(parseInt(req.query.limit || '200', 10), 2000));
  const { rows } = await db(
    `SELECT * FROM leads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT $${p.length}`, p);
  res.json(rows);
}));

app.post('/api/leads', wrap(async (req, res) => {
  const list = Array.isArray(req.body) ? req.body : req.body.leads;
  if (!Array.isArray(list)) return res.status(400).json({ error: 'envia uma lista de leads' });
  let added = 0, skipped = 0, invalid = 0, bloqueados = 0;
  const segBl = await seg.listarBloqueios(); // Etapa B
  for (const l of list.slice(0, 2000)) {
    const phone = normalizePhone(l.phone || l.numero || l.telefone);
    if (!phone) { invalid++; continue; }
    if (await seg.bloqueioPara({ phone, business: l.business || l.ramo }, segBl)) { bloqueados++; continue; } // Etapa B
    const r = await db(
      `INSERT INTO leads(phone, name, business, brief, image_url) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (phone) DO NOTHING RETURNING id`,
      [phone, l.name || l.nome || null, l.business || l.ramo || null, l.message || l.mensagem || null, l.image_url || null]
    );
    r.rows.length ? added++ : skipped++;
  }
  if (added || skipped || invalid || bloqueados) await audit('app', 'import_leads', { recebidos: list.length }, { added, skipped, invalid, bloqueados });
  res.json({ added, skipped, invalid, bloqueados });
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

// Idempotencia: a app manda um request_id e, se a ligacao falhar, repete o MESMO pedido. Se o primeiro ja chegou ao
// servidor, a repeticao recebe a mesma resposta (ou espera por ela) em vez de executar a acao duas vezes.
const agentReqs = new Map();
app.post('/api/agent', wrap(async (req, res) => {
  const { message, history } = req.body || {};
  if (typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'mensagem em falta' });
  if (message.length > 4000) return res.status(413).json({ error: 'mensagem demasiado longa (maximo 4000 caracteres)' });
  const rid = typeof req.body.request_id === 'string' ? req.body.request_id.slice(0, 64) : '';
  if (!rid) return res.json(await agentRun(message, history));
  let e = agentReqs.get(rid);
  if (!e) {
    e = agentRun(message, history);
    agentReqs.set(rid, e);
    e.catch(() => agentReqs.delete(rid)); // falhou: uma repeticao volta a tentar de raiz
    setTimeout(() => agentReqs.delete(rid), 5 * 60 * 1000).unref();
  }
  return res.json(await e);
}));

async function agentRun(message, history) {
  let out;
  try {
    out = await agentChat(history, message);
  } catch (e) {
    if (!e.busy && !e.tooBig) throw e; // sem tokens ou pedido grande: fica pendente e corre sozinho
    // sem tokens neste momento: o comando fica PENDENTE e corre sozinho assim que houver capacidade
    const { rows } = await db('INSERT INTO agent_tasks(message, history, next_try) VALUES($1,$2,now()+interval \'20 seconds\') RETURNING id', [message, JSON.stringify(Array.isArray(history) ? history.slice(-12) : [])]);
    await audit('agent', 'task_pending', { task_id: rows[0].id }, { message: message.slice(0, 200) });
    return { reply: `A IA atingiu o limite de uso neste momento. O teu pedido ficou PENDENTE (n.º ${rows[0].id}) e executo-o automaticamente assim que houver capacidade. Vês o estado no cartão "Pedidos pendentes" e aviso-te quando acabar.`, ui_actions: [], pending: true, task_id: rows[0].id };
  }
  // ui_actions: so da lista branca (navigate, open_lead, refresh, deliver_queue); a app volta a validar tudo
  return { reply: out.reply, ui_actions: out.uiActions };
}

// Pedidos do dono que ficaram pendentes por falta de tokens
app.get('/api/agent/tasks', wrap(async (_req, res) => {
  const { rows } = await db(
    `SELECT id, message, status, reply, error, attempts, next_try, created_at, finished_at FROM agent_tasks
     WHERE status IN ('pending','running') OR (status IN ('done','failed') AND seen=FALSE) ORDER BY id DESC LIMIT 20`);
  res.json(rows);
}));
app.post('/api/agent/tasks/:id/cancel', wrap(async (req, res) => {
  const { rowCount } = await db("UPDATE agent_tasks SET status='cancelled', seen=TRUE, finished_at=now() WHERE id=$1 AND status='pending'", [req.params.id]);
  res.json({ ok: rowCount > 0 });
}));
app.post('/api/agent/tasks/:id/seen', wrap(async (req, res) => {
  await db('UPDATE agent_tasks SET seen=TRUE WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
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

seg.registarRotas(app, wrap); // Etapa B: /api/seg/estado, /config, /bloqueios, /verificar, /monitor/executar

// etapa A (resp_): entrega as pecas existentes ao modulo
resp.init({
  db, getSettings, setSetting, audit, raiseAlert, sendWhatsApp, waha, groq, agentSystem,
  blockedReason, inWindow, scheduleFrom, sendManual, confirmGate, C,
  guardaExtra: (lead, tipo) => seg.guardaLead(lead, tipo || 'followup'), // Etapa B: bloqueio e guardas valem tambem para follow-ups e materiais
});

// ---------------------------------------------------------------- arranque
async function start() {
  await initDb();
  cron.schedule('* * * * *', tick);
  cron.schedule('* * * * *', resp.tick); // etapa A: follow-ups
  cron.schedule('* * * * *', gerir.cadaMinuto); // Etapa D
  cron.schedule('* * * * *', esc.tick); // Etapa E: fila de e-mail, pos-venda
  cron.schedule('* * * * *', () => fch.tick()); // Etapa C: lembretes, confirmacoes e propostas aprovadas
  cron.schedule('*/10 * * * *', () => seg.executarMonitor().catch((e) => console.error('seg monitor', e.message))); // Etapa B
  startJobWorker();
  app.listen(C.port, () => console.log(`ProspectaZap backend na porta ${C.port} (${C.tz})`));
}

if (require.main === module) {
  start().catch((e) => {
    console.error('arranque falhou', e);
    process.exit(1);
  });
}

module.exports = { app, initDb, tick, pool, C, start, respond, groq, LLM, llmPause, llmUse, jobStep, agentTaskStep, seg, fch, gerir, esc };
