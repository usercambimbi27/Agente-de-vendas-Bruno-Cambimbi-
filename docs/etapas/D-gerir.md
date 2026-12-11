# Etapa D (Gerir) — pontos de ligação

Ficheiros novos (copiar tal como estão):

- `backend/modules/gerir.js`
- `backend/test/gerir.test.js` e `backend/test/gerir-puro.test.js`
- `app/public/sw-push.js`
- `app/src/lib/gerir-logica.ts`, `gerir-logica.test.ts`, `gerir.functions.ts`, `gerir.server.ts`
- `app/src/components/GerirPerfil.tsx`, `NotificacoesPerfil.tsx`, `UsoPerfil.tsx`, `DadosPerfil.tsx`, `RelatorioInicio.tsx`, `CrmLead.tsx`

Tudo vem desligado (`ger_ativo = false`). Desligada, a Etapa D não muda nenhum comportamento: o `raiseAlert` manda o WhatsApp de sempre, o uso não é contado, o agendador não faz nada e os componentes da app não aparecem.

Estes blocos foram aplicados a uma cópia do `server.js` e o servidor arrancou sem erros (com as dependências simuladas).

---

## Backend (`backend/server.js`)

### 1. Criar o módulo — logo a seguir a `const db = (text, params) => pool.query(text, params);`

```js
// Etapa D (Gerir): relatórios, CRM, notificações, cópias e uso. Desligada por defeito (setting ger_ativo).
const gerir = require('./modules/gerir').criarGerir({ db, pool, getSettings, setSetting, audit, groq, buildReport, sendWhatsApp, normalizePhone, C });
```

As funções passadas são declarações `function` e por isso já existem neste ponto. Fica aqui em cima para o `groq()` e o `raiseAlert` o poderem usar.

### 2. Migração — no fim de `initDb()`, depois do `await db(\`...\`);`

```js
  await gerir.migrate(); // Etapa D
```

### 3. Uso da Groq — dentro de `groq()`

Onde está:

```js
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Groq ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
```

fica:

```js
  if (!res.ok) {
    gerir.registarChat(body.model, null, res.headers, res.status); // Etapa D: uso
    const t = await res.text().catch(() => '');
    throw new Error(`Groq ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  gerir.registarChat(body.model, data.usage, res.headers); // Etapa D: uso
```

`registarChat` não espera nem lança erros: nunca atrasa nem parte a chamada.

### 4. Avisos — dentro de `raiseAlert`, logo a seguir ao `INSERT INTO alerts`

```js
  if (await gerir.aoAlerta(lead, kind, reason)) return; // Etapa D ligada: push ou WhatsApp ao dono
```

Ligada, a Etapa D manda push e só usa o WhatsApp ao NOTIFY_NUMBER quando nenhum telemóvel recebe o push. Desligada, devolve `false` e o código de sempre continua.

### 5. Ferramentas do agente — logo a seguir ao `];` que fecha `const TOOLS = [`

```js
TOOLS.push(...gerir.ferramentas); // Etapa D
```

### 6. Auditoria — logo a seguir à definição de `AUDITED_TOOLS`

```js
for (const n of gerir.ferramentasAuditadas) AUDITED_TOOLS.add(n); // Etapa D
```

### 7. Execução das ferramentas — no `switch` de `toolImpl`

Onde está:

```js
    default:
      return { error: 'ferramenta desconhecida' };
```

fica:

```js
    default: {
      const ger = await gerir.executarFerramenta(name, a, ctx); // Etapa D
      if (ger !== undefined) return ger;
      return { error: 'ferramenta desconhecida' };
    }
```

Se outra etapa também mexer neste `default`, encadear: cada `executarFerramenta` devolve `undefined` para nomes que não são seus.

### 8. Rotas — logo a seguir ao bloco `app.use('/api', ...)` que verifica o `x-app-token`

```js
app.use('/api/ger', gerir.router(express)); // Etapa D
```

Tem de ficar DEPOIS da verificação do token.

### 9. Agendador — em `start()`, a seguir a `cron.schedule('* * * * *', tick);`

```js
  cron.schedule('* * * * *', gerir.cadaMinuto); // Etapa D
```

### 10. Exportar — última linha

```js
module.exports = { app, initDb, tick, pool, C, start, agentChat, gerir };
```

### 11. (Opcional) Uma linha no prompt do agente — em `agentChat`, secção "O QUE FAZES"

```
- CRM: ger_adicionar_nota, ger_etiquetar, ger_definir_valor, ger_criar_tarefa (lembretes para o Bruno; calcula vence_em a partir da data de agora, hora de Luanda), ger_tarefas_pendentes e ger_concluir_tarefa. Os lembretes notificam o Bruno; nunca enviam nada ao lead.
```

### 12. `backend/package.json`

Em `dependencies`:

```json
"web-push": "^3.6.7"
```

Em `scripts`, para correr também os testes novos:

```json
"test": "node --test test/"
```

### Para as outras etapas: `notificar`

As etapas que vivem no `server.js` recebem `gerir.notificar` nas suas dependências:

```js
await gerir.notificar(tipo, titulo, corpo, url, { chave, urgente });
```

- `tipo`: texto curto, por exemplo `b_risco_numero` (fica no histórico).
- `titulo` (até 80 caracteres), `corpo` (até 300), `url`: caminho interno da app (`/` ou `/?x=1`). URLs externos são trocados por `/`.
- `chave` (opcional): se já houve uma notificação com esta chave, não repete. Serve para "avisar uma só vez", por exemplo `b_risco:2026-12-09`.
- `urgente: true` pede entrega imediata ao telemóvel.
- Devolve `{ ok, push, whatsapp }` e nunca lança erro. Com a Etapa D desligada devolve `{ ok: false, motivo }` e não envia nada.
- Só chega ao dono. Não serve para enviar a leads.

---

## App

### 13. `app/public/sw.js` — primeira linha do ficheiro

```js
importScripts("/sw-push.js"); // Etapa D: notificações push
```

Basta mudar o `sw.js` para o telemóvel instalar a nova versão (o ficheiro já faz `skipWaiting`).

### 14. `app/src/lib/voz.functions.ts` — contar a voz

No handler de `transcreverAudio`, trocar:

```ts
    const { transcreverGroq } = await import("./voz.server");
    return transcreverGroq({ audio: data.audio, mimeType: data.mimeType, key: await chaveDaVoz() });
```

por:

```ts
    const { transcreverGroq, STT_MODEL } = await import("./voz.server");
    const { fetchComUso, esperarUso } = await import("./gerir.server"); // Etapa D: uso
    const { segundosDeAudio } = await import("./gerir-logica");
    const r = await transcreverGroq({
      audio: data.audio, mimeType: data.mimeType, key: await chaveDaVoz(),
      fetchImpl: fetchComUso({ tipo: "stt", modelo: STT_MODEL, segundos: segundosDeAudio(data.audio.length, data.mimeType) }),
    });
    await esperarUso();
    return r;
```

No handler de `falarComGroq`, trocar:

```ts
    const { sintetizarGroq } = await import("./voz.server");
    return sintetizarGroq({ text: data.text, speed: data.speed, key: await chaveDaVoz() });
```

por:

```ts
    const { sintetizarGroq, TTS_MODEL } = await import("./voz.server");
    const { fetchComUso, esperarUso } = await import("./gerir.server"); // Etapa D: uso
    const r = await sintetizarGroq({
      text: data.text, speed: data.speed, key: await chaveDaVoz(),
      fetchImpl: fetchComUso({ tipo: "tts", modelo: TTS_MODEL, caracteres: Math.min(data.text.length, 400) }),
    });
    await esperarUso();
    return r;
```

`transcreverGroq` e `sintetizarGroq` já aceitam `fetchImpl`; o `voz.server.ts` não muda. Com a Etapa D desligada, o backend responde logo "ignorado".

### 15. `app/src/routes/index.tsx` — Perfil

Imports, junto ao de `EnviosPerfil`:

```tsx
import { GerirPerfil } from "@/components/GerirPerfil";
import { NotificacoesPerfil } from "@/components/NotificacoesPerfil";
import { UsoPerfil } from "@/components/UsoPerfil";
import { DadosPerfil } from "@/components/DadosPerfil";
```

Logo a seguir a `<EnviosPerfil />`:

```tsx
      <GerirPerfil />
      <NotificacoesPerfil />
      <UsoPerfil />
      <DadosPerfil />
```

### 16. `app/src/components/Agente.tsx` — Início

Import:

```tsx
import { RelatorioInicio } from "./RelatorioInicio";
```

No `return`, logo a seguir ao bloco `{erro && ( ... )}` que vem depois do título "Início":

```tsx
      <RelatorioInicio falante={falante} />
```

Usa o mesmo `falante` do agente, para nunca haver duas vozes ao mesmo tempo.

### 17. `app/src/components/PainelDoAgente.tsx` — CRM na conversa

Import:

```tsx
import { CrmLead } from "./CrmLead";
```

Logo a seguir ao bloco `{aberto && ( <p ...>{lead.memory || ...}</p> )}`:

```tsx
      {aberto && <CrmLead leadId={lead.id} />}
```

Fica fora do botão (em `Agente.tsx` o dossier está dentro de um `<button>`, onde não se podem pôr campos de texto).
