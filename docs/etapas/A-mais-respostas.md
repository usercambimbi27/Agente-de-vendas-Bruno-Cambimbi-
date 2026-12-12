# INTEGRACAO.md - Etapa A: Mais respostas (prefixo resp_)

Quem funde: nada do server.js nem do index.tsx foi reescrito. Tudo o que é novo está em ficheiros novos e liga-se com
**12 pontos pequenos no backend** e **4 na app**. Tudo vem **desligado**; só funciona depois de o dono ligar (passo 6).

## 1. Ficheiros novos (copiar tal e qual)

Backend (Railway), pasta `backend/`:

- `modules/resp.js` - o módulo inteiro (follow-up, áudio, materiais, qualificação, rotas e ferramentas)
- `test/resp.integracao.js` - lista dos 12 pontos abaixo, em código (o teste usa-a para provar que a ligação funciona)
- `test/resp.puro.test.js` - testes sem base de dados
- `test/resp.test.js` - teste de ponta a ponta com Postgres real

App (Netlify), pasta `app/src/`:

- `lib/resp-materiais.ts` e `lib/resp-materiais.test.ts` - lógica pura e testes (vitest)
- `lib/resp.functions.ts` - server functions (o navegador nunca fala com o backend)
- `components/MateriaisPerfil.tsx` - ecrã "Materiais" no Perfil (inclui os interruptores da etapa)
- `components/QualificacaoBloco.tsx` - bloco da qualificação no painel do lead

Acrescentar `.resp-server.tmp.js` ao `.gitignore` do backend (o teste cria e apaga esse ficheiro temporário).

## 2. Backend: os 12 pontos de ligação em `server.js`

Fazer pela ordem. Cada ponto é uma substituição de texto exato. Se algum deixar de existir (porque outra etapa mexeu
nessa linha), `node --test test/resp.puro.test.js` diz qual.

#### 1. require

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
const { Pool } = require('pg');
```

Substitui por:

```js
const { Pool } = require('pg');
const resp = require('./modules/resp'); // etapa A (resp_)
```

#### 2. migracao dentro do initDb

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);
  `);
}
```

Substitui por:

```js
    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);
  `);
  await resp.migrate(db); // etapa A (resp_)
}
```

#### 3. init com as pecas do server.js

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
// ---------------------------------------------------------------- arranque
async function start() {
```

Substitui por:

```js
// etapa A (resp_): entrega as pecas existentes ao modulo
resp.init({
  db, getSettings, setSetting, audit, raiseAlert, sendWhatsApp, waha, groq, agentSystem,
  blockedReason, inWindow, scheduleFrom, sendManual, confirmGate, C,
  // guardaExtra: async (lead, tipo) => 'motivo' | null   (a etapa B liga aqui as guardas dela)
});

// ---------------------------------------------------------------- arranque
async function start() {
```

#### 4. rotas /api/resp (depois do token)

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
app.get('/api/status', wrap(
```

Substitui por:

```js
resp.registarRotas(app); // etapa A (resp_), atras do x-app-token

app.get('/api/status', wrap(
```

#### 5. cron

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
  cron.schedule('* * * * *', tick);
```

Substitui por:

```js
  cron.schedule('* * * * *', tick);
  cron.schedule('* * * * *', resp.tick); // etapa A: follow-ups
```

#### 6. webhook: notas de voz

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
    const text = (p.body || '').trim();
    if (!text) return;
    if (p.id) {
```

Substitui por:

```js
    let text = (p.body || '').trim();
    if (!text) { text = await resp.audioParaTexto(p, phone); if (!text) return; } // etapa A: notas de voz
    if (p.id) {
```

#### 7. REPLY_TASK com campos extra

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
agentSystem(lead, s, fo[0] && fo[0].body, false) + REPLY_TASK }];
```

Substitui por:

```js
agentSystem(lead, s, fo[0] && fo[0].body, false) + REPLY_TASK + (await resp.replyTaskExtra(lead, s)) }];
```

#### 8. depois da resposta (qualificacao e materiais)

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js

  if (isTest) {
    await sleep(1500);
```

Substitui por:

```js

  await resp.depoisDaResposta(lead, out); // etapa A: qualificacao e materiais

  if (isTest) {
    await sleep(1500);
```

#### 9. etiqueta dos alertas novos

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
    const label = kind === 'quente' ? 'Lead quente' : 'Pede atendimento humano';
```

Substitui por:

```js
    const label = resp.etiquetaAlerta(kind) || (kind === 'quente' ? 'Lead quente' : 'Pede atendimento humano');
```

#### 10. get_lead mostra a qualificacao

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
dossier: l.memory, ultima_resposta: l.last_inbound_at,
  });
```

Substitui por:

```js
dossier: l.memory, ultima_resposta: l.last_inbound_at,
    qualificacao: l.qualificacao || null,
  });
```

#### 11. toolImpl delega as ferramentas resp_

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
async function toolImpl(name, a, ctx) {
  switch (name) {
```

Substitui por:

```js
async function toolImpl(name, a, ctx) {
  if (name.startsWith('resp_')) return resp.toolImpl(name, a, ctx); // etapa A
  switch (name) {
```

#### 12. ferramentas novas na lista TOOLS

Onde: procura exatamente este texto (aparece uma só vez no server.js):

```js
function pushUi(ctx, action) {
```

Substitui por:

```js
TOOLS.push(...resp.TOOLS); // etapa A (resp_)

function pushUi(ctx, action) {
```


Nada mais muda: o `module.exports` fica como está.

## 3. Backend: script de testes (`package.json`)

```json
"test": "node --test test/e2e.test.js test/resp.puro.test.js test/resp.test.js"
```

## 4. App: 4 pontos

**4.1** `src/routes/index.tsx` - importar e pôr o cartão logo a seguir ao dos envios.

```tsx
import { MateriaisPerfil } from "@/components/MateriaisPerfil";
```

Onde está `<EnviosPerfil />` (no Perfil), acrescentar a seguir:

```tsx
<EnviosPerfil />
<MateriaisPerfil />
```

**4.2** `src/lib/agente.functions.ts` - no tipo `LeadAgente`, a seguir a `memory: string | null;`:

```ts
  qualificacao?: unknown; // etapa A (resp_): JSON guardado em leads.qualificacao
```

**4.3** `src/components/PainelDoAgente.tsx` - importar:

```tsx
import { QualificacaoBloco } from "./QualificacaoBloco";
```

e, imediatamente antes de `{aberto && (` (o bloco do dossier), acrescentar:

```tsx
<QualificacaoBloco valor={lead.qualificacao} />
```

**4.4** `src/components/Agente.tsx` - etiquetas dos alertas novos. Importar:

```tsx
import { etiquetaAlertaResp } from "@/lib/resp-materiais";
```

e trocar a linha do título do alerta:

```tsx
{a.kind === "quente" ? "Lead quente" : "Pede atendimento humano"}
```

por:

```tsx
{etiquetaAlertaResp(a.kind) ?? (a.kind === "quente" ? "Lead quente" : "Pede atendimento humano")}
```

## 5. Variáveis de ambiente

Nenhuma é obrigatória.

| Variável | Onde | Para quê |
| --- | --- | --- |
| `GROQ_VOICE_KEY` | Railway | Já existente. Se existir, a transcrição de áudio usa-a; senão usa `GROQ_API_KEY`. |
| `RESP_PAUSA_MS` | Railway | Opcional. Pausa (em milissegundos) antes de enviar material automático ou o pedido "escreva por favor" depois de um áudio falhado. Por defeito 3000. Os testes põem 0. |
| `RESP_STT_URL` | só testes | Endereço da Groq simulada para a transcrição. Não definir em produção. |

Na Netlify não há variáveis novas (`BACKEND_TOKEN` já existe).

Definições novas (tabela `settings`, todas por defeito desligadas ou nos valores abaixo; mudam-se no ecrã Materiais,
por `PUT /api/resp/config` ou pedindo ao agente):

| Chave | Defeito |
| --- | --- |
| `resp_ativo` | false (interruptor geral: sem ele nada funciona) |
| `resp_followup_ativo` | false |
| `resp_followup_horas` | [24, 48] (horas desde a nossa última mensagem; 1 a 4 valores entre 6 e 720) |
| `resp_followup_max` | 2 (por lead; 1 a 4) |
| `resp_followup_max_dia` | 5 (teto próprio por dia; também conta no limite diário global) |
| `resp_audio_ativo` | false |
| `resp_materiais_ativo` | false |
| `resp_materiais_auto` | false (e o material também tem de ter auto=true) |
| `resp_qualificacao_ativo` | false |

## 6. Ordem sugerida para ligar (uma de cada vez, a ver o resultado)

1. `resp_ativo` (sozinho não faz nada).
2. `resp_qualificacao_ativo` - só regista; não envia nada.
3. `resp_audio_ativo` - testar com o número de teste (ver passos de teste manual).
4. `resp_materiais_ativo` - só sugere ao dono (alerta). Carregar 1 ou 2 materiais primeiro.
5. `resp_followup_ativo` - com o limite diário e o teto `resp_followup_max_dia` baixos nos primeiros dias.
6. `resp_materiais_auto` - por último, e só com materiais marcados como automáticos.

## 6b. Para quem funde as outras etapas

- **Guardas de envio (Etapa B).** O módulo aceita `guardaExtra: async (lead, tipo) => 'motivo' | null` no `resp.init({...})`
  (ponto 3). Se devolver um motivo, o follow-up ou o material não sai e fica para depois. Assim as guardas do aquecimento e
  do monitor de risco valem também para a etapa A, sem duplicar código.
- **Intervalo entre envios.** O `tick()` existente só olha para mensagens de campanha. Os follow-ups gravam-se como
  `source='agent'` com `counts_in_limit=true` (contam no limite diário sem atrasar a prospeção). Para não saírem dois
  envios proativos no mesmo minuto, o módulo faz o seu próprio intervalo: não envia um follow-up se passou menos que
  `interval_min` desde o último follow-up ou a última mensagem de campanha.
- **Os pontos 6, 7 e 8 mexem no webhook e no `respond()`**, onde outras etapas (variação de texto, modo supervisionado,
  objeções) também vão mexer. Se for preciso, combinar: o ponto 7 é só uma soma de texto ao fim do pedido à IA, e o ponto 8 é
  uma linha depois de a resposta sair.
- **Etiquetas de alertas (ponto 9 e 4.4).** Se outra etapa também acrescentar tipos de alerta, juntar tudo num único mapa
  de etiquetas em vez de encadear `||`.
- **`sendManual`** atualiza `leads.sent_at` em cada envio. Os follow-ups usam-no (regra: um só caminho de envio), por isso
  `sent_at` passa a ser "último envio" e não "primeiro". Se algum relatório usar `sent_at` como primeiro contacto, convém
  usar a primeira mensagem de campanha.
- **Nomes das ferramentas do agente:** `resp_estado`, `resp_listar_materiais`, `resp_enviar_material`, `resp_definir`
  (com prefixo, como pede a regra 3, em vez de `listar_materiais` e `enviar_material`).
- **Auditoria:** as ferramentas do módulo registam elas próprias em `audit_log`; não é preciso acrescentar nada ao
  `AUDITED_TOOLS`.
