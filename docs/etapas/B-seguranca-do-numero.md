# Etapa B - Segurança do número (prefixo seg_) - INTEGRACAO.md

Tudo o que a Etapa B acrescenta está em ficheiros novos. O `server.js` e o `index.tsx` recebem apenas as alterações pequenas abaixo.
Cada bloco "Procura" aparece EXATAMENTE uma vez no `server.js` atual (confirmado por teste); cola o "Substitui por" no lugar dele.

## 1. Ficheiros novos

Backend (Railway, repositório do backend):

| Ficheiro | Para quê |
|---|---|
| `modules/seg.js` | Guardas puras, monitor, bloqueio, variação, rotas e ferramentas. Exporta `migrate(db)` e `create(deps)`. |
| `test/seg.unit.test.js` | Testes unitários das guardas (sem base de dados). |
| `test/seg.servico.test.js` | Testes do serviço com base de dados simulada. |
| `test/seg.e2e.test.js` | Teste de ponta a ponta com Postgres real, Groq e WAHA simuladas. |
| `test/helpers/integrar-seg.js` e `test/helpers/seg-patches.json` | Aplicam as alterações desta página a uma cópia do `server.js` durante o teste. |
| `package.json` | Só acrescenta os scripts `test:seg` e `test:seg:rapido`. Se outra etapa também mexer nos scripts, junta as linhas. |

App (Netlify):

| Ficheiro | Para quê |
|---|---|
| `src/lib/seg-logic.ts` | Lógica pura do ecrã (textos, validações). |
| `src/lib/seg-logic.test.ts` | Testes vitest dessa lógica. |
| `src/lib/seg.functions.ts` | Server functions (o browser nunca fala com o backend). |
| `src/components/SaudeNumero.tsx` | Cartão no Perfil e ecrã "Saúde do número". |

## 2. Backend: alterações no `server.js` (23, por esta ordem)

Podes aplicá-las uma a uma, no GitHub pelo telemóvel (editar o ficheiro e procurar o texto). Nenhuma muda o comportamento enquanto `seg_ativo` for `false`.
Se outra etapa já tiver mexido no mesmo sítio, junta as duas alterações em vez de substituir.

### 01. initDb(): chamar a migracao da Etapa B (no fim da funcao)

Procura:

```js
    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);
  `);
}
```

Substitui por:

```js
    CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);
  `);
  await seg.migrate(); // Etapa B (seg_): tabelas seg_bloqueio e seg_eventos
}
```

### 02. Criar o servico seg, as ferramentas e a auditoria (logo antes de "const app = express();")

_Tem de ficar depois de TOOLS, AUDITED_TOOLS e STOP_RE existirem (ja existem nessa altura do ficheiro)._

Procura:

```js
const app = express();
```

Substitui por:

```js
// ---------------------------------------------------------------- Etapa B: seguranca do numero (prefixo seg_)
const seg = require('./modules/seg').create({
  db, getSettings, setSetting, audit, groq, normalizePhone, C, scheduleFrom, confirmGate,
  stopRe: STOP_RE,
  notify: async (text) => { if (C.notifyNumber) await sendWhatsApp(normalizePhone(C.notifyNumber), text); },
});
TOOLS.push(...seg.TOOLS);
for (const n of ['seg_bloquear', 'seg_desbloquear', 'seg_configurar']) AUDITED_TOOLS.add(n);

const app = express();
```

### 03. tick(): limite efetivo (aquecimento e risco), intervalo variavel e guardas extra

_Com seg_ativo = false estas tres linhas comportam-se exatamente como as antigas._

Procura:

```js
    if (n >= sch.dailyLimit) return;
    if (last && Date.now() - new Date(last).getTime() < sch.intervalMin * 60000 - 5000) return;
```

Substitui por:

```js
    const lim = await seg.limiteEfetivoHoje(sch.dailyLimit, s); // Etapa B: nunca passa o limite do dono
    if (n >= lim.limite) return;
    if (last && Date.now() - new Date(last).getTime() < (await seg.intervaloMs(sch.intervalMin, last, s)) - 5000) return;
    if (!(await seg.guardaExtra(s))) return; // Etapa B: dias ativos e maximo por hora
```

### 04. sendLead(): lista de bloqueio e variacao de texto (antes de gerar/enviar)

Procura:

```js
    const br = blockedReason(lead);
    if (br) return { ok: false, error: br };
    const text = lead.message || (await generateOutreach(lead));
```

Substitui por:

```js
    const br = blockedReason(lead);
    if (br) return { ok: false, error: br };
    const sb = await seg.guardaLead(lead, source); // Etapa B: lista de bloqueio
    if (sb) return { ok: false, error: sb };
    let text = lead.message || (await generateOutreach(lead));
    text = await seg.prepararTexto(lead, text); // Etapa B: variacao de texto e links (so a 1.a mensagem)
```

### 05. sendLead(): registar o envio (para a confirmacao de entrega)

Procura:

```js
    await sendWhatsApp(lead.phone, text, lead.image_url);
```

Substitui por:

```js
    const wr = await sendWhatsApp(lead.phone, text, lead.image_url);
    await seg.registarEnvio(lead.id, wr); // Etapa B
```

### 06. sendLead(): registar a falha da WAHA (antes de marcar o lead como failed)

Procura:

```js
    await db("UPDATE leads SET status='failed', error=$2 WHERE id=$1", [lead.id, e.message.slice(0, 300)]);
```

Substitui por:

```js
    await seg.registarFalha(lead.id, e); // Etapa B: so conta erros da WAHA/rede, nao da IA
    await db("UPDATE leads SET status='failed', error=$2 WHERE id=$1", [lead.id, e.message.slice(0, 300)]);
```

### 07. sendManual(): lista de bloqueio (tambem para numeros sem lead)

Procura:

```js
    if (lead.id) { // o estado pode ter mudado desde o pedido
```

Substitui por:

```js
    const sb = await seg.bloqueioPara({ phone: t.phone, business: lead.business }); // Etapa B
    if (sb) return { lead_id: lead.id, ok: false, error: sb };
    if (lead.id) { // o estado pode ter mudado desde o pedido
```

### 08. sendManual(): registar o envio

Procura:

```js
    await sendWhatsApp(t.phone, body);
```

Substitui por:

```js
    const wr = await sendWhatsApp(t.phone, body);
    await seg.registarEnvio(lead.id, wr); // Etapa B
```

### 09. sendManual(): registar a falha da WAHA

Procura:

```js
    return { lead_id: lead.id, ok: false, error: String(e.message).slice(0, 200) };
```

Substitui por:

```js
    await seg.registarFalha(lead.id, e); // Etapa B
    return { lead_id: lead.id, ok: false, error: String(e.message).slice(0, 200) };
```

### 10. handleInbound(): numero bloqueado nao recebe nada; palavras de saida configuraveis

Procura:

```js
  if (BLOCKED_STATUS.includes(lead.status)) return;

  if (STOP_RE.test(text)) {
```

Substitui por:

```js
  if (BLOCKED_STATUS.includes(lead.status)) return;
  if (await seg.bloqueioPara(lead)) return; // Etapa B: lista de bloqueio

  if (STOP_RE.test(text) || (await seg.palavraSaida(text))) { // Etapa B: palavras de saida do dono
```

### 11. respond(): uma resposta ja agendada tambem nao sai para um numero entretanto bloqueado

Procura:

```js
  if (!lead || BLOCKED_STATUS.includes(lead.status)) return;
  const s = await getSettings();
```

Substitui por:

```js
  if (!lead || BLOCKED_STATUS.includes(lead.status)) return;
  if (await seg.bloqueioPara(lead)) return; // Etapa B
  const s = await getSettings();
```

### 12. Webhook da WAHA: ler a confirmacao de entrega (evento message.ack)

_So chega alguma coisa se a WAHA estiver configurada para enviar o evento message.ack (ver variaveis/ambiente)._

Procura:

```js
    const ev = req.body || {};
    if (ev.event !== 'message') return;
```

Substitui por:

```js
    const ev = req.body || {};
    if (ev.event === 'message.ack') { await seg.registarAck(ev.payload || {}); return; } // Etapa B
    if (ev.event !== 'message') return;
```

### 13. POST /api/leads: preparar a lista de bloqueio

Procura:

```js
  let added = 0, skipped = 0, invalid = 0;
```

Substitui por:

```js
  let added = 0, skipped = 0, invalid = 0, bloqueados = 0;
  const segBl = await seg.listarBloqueios(); // Etapa B
```

### 14. POST /api/leads: ignorar bloqueados

Procura:

```js
    if (!phone) { invalid++; continue; }
```

Substitui por:

```js
    if (!phone) { invalid++; continue; }
    if (await seg.bloqueioPara({ phone, business: l.business || l.ramo }, segBl)) { bloqueados++; continue; } // Etapa B
```

### 15. POST /api/leads: resposta e auditoria com o numero de bloqueados

_O campo novo 'bloqueados' e acrescentado; os antigos mantem-se._

Procura:

```js
  if (added || skipped || invalid) await audit('app', 'import_leads', { recebidos: list.length }, { added, skipped, invalid });
  res.json({ added, skipped, invalid });
```

Substitui por:

```js
  if (added || skipped || invalid || bloqueados) await audit('app', 'import_leads', { recebidos: list.length }, { added, skipped, invalid, bloqueados });
  res.json({ added, skipped, invalid, bloqueados });
```

### 16. toolImpl(): despachar as ferramentas seg_

Procura:

```js
    default:
      return { error: 'ferramenta desconhecida' };
```

Substitui por:

```js
    case 'seg_estado':
    case 'seg_bloquear':
    case 'seg_desbloquear':
    case 'seg_configurar':
      return seg.toolImpl(name, a, ctx); // Etapa B
    default:
      return { error: 'ferramenta desconhecida' };
```

### 17. Ferramenta resume_queue: pedir confirmacao se a fila foi pausada pelo monitor de risco

_O botao Retomar da app (POST /api/control/resume) nao muda: e o dono a carregar._

Procura:

```js
    case 'resume_queue':
      await setSetting('queue_paused', false);
      return { ok: true, queue_paused: false };
```

Substitui por:

```js
    case 'resume_queue': {
      const gr = await seg.guardaRetoma('resume_queue', a, ctx); // Etapa B: a pausa do monitor so o dono levanta
      if (gr) return gr;
      await setSetting('queue_paused', false);
      return { ok: true, queue_paused: false };
    }
```

### 18. Ferramenta resume_everything: o mesmo cuidado

Procura:

```js
    case 'resume_everything':
      return resumeEverything();
```

Substitui por:

```js
    case 'resume_everything': {
      const gr = await seg.guardaRetoma('resume_everything', a, ctx); // Etapa B
      if (gr) return gr;
      return resumeEverything();
    }
```

### 19. Texto do agente: dar a conhecer as ferramentas novas

Procura:

```js
get_audit (o que fizeste).
```

Substitui por:

```js
get_audit (o que fizeste). Seguranca do numero: seg_estado, seg_bloquear, seg_desbloquear e seg_configurar (so quando o dono pedir; nunca retomes uma fila pausada pelo monitor de risco sem o dono confirmar).
```

### 20. Regex dos comandos de voz: reconhecer pedidos da Etapa B (vao para o modelo 120b)

Procura:

```js
|prospec|confirm|
```

Substitui por:

```js
|prospec|bloque|risco|aquec|sa[uú]de|confirm|
```

### 21. start(): monitor de risco de 10 em 10 minutos

Procura:

```js
  cron.schedule('* * * * *', tick);
```

Substitui por:

```js
  cron.schedule('* * * * *', tick);
  cron.schedule('*/10 * * * *', () => seg.executarMonitor().catch((e) => console.error('seg monitor', e.message))); // Etapa B
```

### 22. Rotas /api/seg/* (depois de todas as rotas existentes, antes do arranque; ficam atras do x-app-token)

Procura:

```js
// ---------------------------------------------------------------- arranque
```

Substitui por:

```js
seg.registarRotas(app, wrap); // Etapa B: /api/seg/estado, /config, /bloqueios, /verificar, /monitor/executar

// ---------------------------------------------------------------- arranque
```

### 23. module.exports: expor seg (usado nos testes)

Procura:

```js
module.exports = { app, initDb, tick, pool, C, start, agentChat };
```

Substitui por:

```js
module.exports = { app, initDb, tick, pool, C, start, agentChat, seg };
```

### Zonas do `server.js` que a Etapa B toca (para quem funde com as outras etapas)

`initDb` (fim), `tick` (3 linhas do limite e do intervalo), `sendLead` (guardas antes de gerar o texto, o envio e o `catch`), `sendManual` (início do `try`, envio e `catch`), `handleInbound` (condição do STOP), `respond` (1 linha), webhook (1 linha), importação `POST /api/leads` (3 sítios), `toolImpl` (4 `case` novos, `resume_queue`, `resume_everything`), texto do agente, regex de voz, `start()` (1 cron), fim das rotas e `module.exports`.
As etapas A, C e E que enviem mensagens a leads devem passar por `sendLead` ou `sendManual`: assim herdam sozinhas a lista de bloqueio, o limite efetivo e o registo de falhas.

## 3. App: ligar o ecrã ao Perfil (2 linhas em `src/routes/index.tsx`)

Procura:

```tsx
import { EnviosPerfil } from "@/components/EnviosPerfil";
```

Substitui por:

```tsx
import { EnviosPerfil } from "@/components/EnviosPerfil";
import { SaudeNumeroPerfil } from "@/components/SaudeNumero";
```

Procura (dentro do componente `Perfil`):

```tsx
      <EnviosPerfil />
```

Substitui por:

```tsx
      <EnviosPerfil />
      <SaudeNumeroPerfil />
```

## 4. Variáveis de ambiente

Não há variáveis novas obrigatórias. A Etapa B usa as que já existem:

| Variável | Onde | Para quê |
|---|---|---|
| `NOTIFY_NUMBER` | Railway (backend) | Já existe. É para onde vai o aviso de risco médio e alto por WhatsApp. Sem ela, o aviso fica só na app e no `audit_log`. |
| `TZ` | Railway (backend) | Já definida no código como `Africa/Luanda`. Os dias da semana ativos e o dia da rampa usam este fuso. |
| `BACKEND_TOKEN` | Netlify (app) | Já existe. As rotas `/api/seg/*` ficam atrás do mesmo `x-app-token`. |

Opcional, para a métrica "sem entrega confirmada": a WAHA tem de enviar ao backend também o evento `message.ack` (além de `message`). Isso configura-se no serviço da WAHA no Railway (variável dos eventos do webhook, ou na configuração do webhook da sessão). O nome exato depende da versão da tua WAHA; consulta a documentação dela. Sem este evento, a métrica aparece como "indisponível" e não conta para o nível de risco.

## 5. Chaves de settings (todas com prefixo seg_)

| Chave | Defeito | Significado |
|---|---|---|
| `seg_ativo` | false | Interruptor geral. Desligado, nada muda nos envios. |
| `seg_aquecimento_ativo` | false | Liga a rampa. |
| `seg_rampa` | [10,20,30,40] | Limite por dia: dia 1, dia 2... Depois do fim mantém o último valor. |
| `seg_aquecimento_inicio` | vazio | Data AAAA-MM-DD. Vazio: o dia 1 é o dia do primeiro envio com a rampa ligada. |
| `seg_aquecimento_parado_dias` | 7 | Parado mais de N dias: a rampa recomeça no dia 1. |
| `seg_monitor_ativo` | false | Liga o monitor de risco (cron de 10 em 10 minutos). |
| `seg_limiares` | ver abaixo | Limiares do monitor. |
| `seg_variacao_ativo` | false | Liga a variação de texto na 1.ª mensagem. |
| `seg_variacao_limiar` | 0,8 | Similaridade (Jaccard sobre trios de palavras) a partir da qual reformula. |
| `seg_sem_links_primeira` | false | Tira links da 1.ª mensagem. |
| `seg_limites_ativo` | false | Liga os limites finos. |
| `seg_max_por_hora` | 6 | Máximo de mensagens de prospeção por hora. |
| `seg_jitter_pct` | 20 | Variação aleatória do intervalo, em mais ou menos N%. |
| `seg_dias_ativos` | [1,2,3,4,5] | 0 domingo a 6 sábado. |
| `seg_palavras_saida` | [] | Palavras ou frases que somam ao `STOP_RE` atual. |
| `seg_palavras_denuncia` | spam, denunciar, denuncia, bloquear, bloqueei, parem, assedio, irritante, chatice | Contam como denúncia ou irritação. |

Estado interno escrito pelo monitor: `seg_nivel`, `seg_nivel_em`, `seg_motivos`, `seg_pausa_auto`, `seg_marco`.

Limiares por defeito (`seg_limiares`): falhas_medio 3, falhas_alto 10, seguidas_alto 10, naoquero_medio 0,05, naoquero_alto 0,10, naoquero_min_enviados 20, denuncias_medio 1, denuncias_alto 3, sementrega_medio 0,3, sementrega_alto 0,6, sementrega_min_envios 10.

Tabelas novas: `seg_bloqueio` (tipo, valor, motivo, criado_em) e `seg_eventos` (falhas, envios com id da mensagem, confirmações de entrega; apagados ao fim de 30 dias, só quando o monitor está ligado).

Rotas (todas atrás de `x-app-token`): `GET /api/seg/estado`, `GET` e `PUT /api/seg/config`, `GET` e `POST /api/seg/bloqueios`, `DELETE /api/seg/bloqueios/:id` (e o alias `POST /api/seg/bloqueios/:id/remover`, usado pela app), `POST /api/seg/verificar`, `POST /api/seg/monitor/executar`.

Ferramentas do agente: `seg_estado`, `seg_bloquear`, `seg_desbloquear`, `seg_configurar`.

## 6. Como cada função se comporta (decisões a conhecer)

1. Limite efetivo de hoje = mínimo entre o teu limite diário e a rampa; com risco médio ou alto guardado, a metade (nunca menos de 1). Nunca passa o teu limite.
2. A rampa conta dias de calendário em hora de Luanda. Se o número ficar parado mais de 7 dias (último envio de qualquer tipo), volta ao dia 1.
3. O monitor só conta desde o último momento em que retomaste a fila. Assim, depois de carregares em Retomar, as falhas antigas não voltam a pausar tudo. Falhas novas voltam a contar.
4. Risco alto: pausa a fila (`queue_paused`), cria alerta, avisa o `NOTIFY_NUMBER` e regista em `audit_log` (ação `seg_pausa_automatica`) o motivo e os números. O código nunca poe `queue_paused` a falso.
5. As ferramentas `resume_queue` e `resume_everything` do agente passam a pedir confirmação quando a pausa foi do monitor. O botão Retomar da app não muda.
6. Falhas contadas: só erros da WAHA ou da rede no envio (os da Groq não contam). Pedidos para sair e denúncias contam leads distintos, lidos das mensagens recebidas (o teu número de teste é ignorado).
7. Variação de texto: só na 1.ª mensagem (lead ainda pendente), compara com as últimas 30 de campanha ou manuais. No máximo 2 tentativas. Se a IA falhar, envia o texto original. Se nenhuma versão ficar abaixo do limiar, envia a menos parecida e regista `seg_variacao_insuficiente`. Com links permitidos, uma reformulação que perca um link é recusada.
8. Lista de bloqueio: vale sempre que tiver entradas, mesmo com `seg_ativo` desligado, porque só existe se tu a criares. Apanha a importação, `sendLead`, `sendManual`, a resposta automática e as respostas já agendadas. Um lead pendente bloqueado é cancelado (não fica a travar a fila); `restore_lead` não o salva, porque o bloqueio volta a apanhá-lo.
9. Bloquear prefixo ou ramo cancela os leads pendentes abrangidos e exige confirmação (no agente, `confirmGate`; na app, mostra primeiro quantos leads).
10. O alerta de risco não aparece na lista "Alertas" da app (essa lista só mostra alertas ligados a um lead). Aparece no ecrã Saúde do número, no aviso por WhatsApp e no `audit_log`.
11. Limitação conhecida: o ecrã Conversas da app envia por `chat.functions.ts` direto à WAHA, sem passar pelo backend, por isso não consulta a lista de bloqueio. A rota `POST /api/seg/verificar` existe para isso, mas ligar o Conversas é uma alteração à parte, fora desta etapa.

## 7. Testes

Backend, com Node 20 ou superior:

```
npm run test:seg:rapido      # unitários e serviço, sem base de dados
TEST_DATABASE_URL=postgres://utilizador:senha@host:5432/postgres npm run test:seg
```

App: `npm test` (vitest), `npx tsc --noEmit` e `npm run lint`.

Resultado nesta construção: 47 testes de backend sem base de dados passaram; 13 testes da lógica da app passaram (executados por um adaptador, ver secção 9); `tsc --strict` limpo no ficheiro `seg-logic.ts`; o `server.js` com as 23 alterações carrega e arranca com `express`, `pg` e `node-cron` simulados.

## 8. Dez passos de teste manual, no telemóvel

Usa números teus como leads de teste. Nada disto toca em clientes reais.

1. No Railway, faz deploy do backend; abre `/health` no browser e vê `{"ok":true}`. No Netlify, faz deploy da app. No Perfil, deve aparecer o cartão "Saúde do número" com "A segurança do número está desligada." Carrega em Abrir e confirma que todas as proteções dizem Desligado.
2. Liga "Segurança do número" e "Aquecimento gradual". Deve aparecer "Dia 1: até 10 por dia" e o limite efetivo igual ou menor ao teu limite diário.
3. No Início, pergunta ao agente: "Como está a saúde do número?" Ele deve responder com o risco, o limite de hoje e os bloqueios.
4. Bloqueia um dos teus números de teste (tipo Um número). Importa-o em Prospecção. Ele não deve aparecer nos leads. Tenta enviar-lhe mensagem pelo agente: deve recusar e dizer que está bloqueado.
5. Bloqueia um prefixo (por exemplo, os primeiros 6 dígitos de outro número de teste). A app deve mostrar quantos leads abrange e pedir confirmação; depois de aceitar, os pendentes ficam cancelados.
6. Liga "Variação de texto". Põe dois leads de teste com o mesmo rascunho. Depois de o primeiro sair, confirma no Conversas que o segundo saiu com palavras diferentes.
7. Liga o "Monitor de risco" e "Verificar agora": deve ficar em risco baixo. No Railway, para o serviço da WAHA. Deixa a fila tentar enviar a vários leads de teste e carrega em Verificar agora: com 3 falhas passa a médio (limite a metade); com 10 falhas seguidas passa a alto, a fila fica em pausa e chega o aviso.
8. Volta a ligar a WAHA. No ecrã, carrega em "Retomar envios". Verifica que o risco volta a baixo e que a fila não volta a pausar sozinha.
9. Pede ao agente: "Acrescenta 'tirem-me da lista' às palavras de saída." Com outro telemóvel, responde a um lead de teste com essa frase: o lead deve passar a "pediu para sair" e deixar de receber mensagens.
10. Liga "Limites finos" e tira o dia de hoje dos dias ativos (pede ao agente). O ecrã deve mostrar "hoje não" e a fila não envia nada. Repõe o dia de hoje e confirma que volta a enviar, com o máximo por hora respeitado.

## 9. O que NÃO consegui testar

- O teste de ponta a ponta com Postgres real (`test/seg.e2e.test.js`) está escrito e a sintaxe confere, mas não o corri: neste ambiente não há Postgres nem rede. Por isso as consultas SQL reais (métricas do monitor, contagem por hora, cancelamento em massa, migrações) só foram revistas a ler, não executadas. Corre-o antes de ligar `seg_ativo` em produção.
- O `server.js` com as alterações foi carregado com `express`, `pg` e `node-cron` simulados: confirma que carrega, migra, agenda o cron e regista as rotas, mas não envia nada de verdade.
- A app: os componentes `SaudeNumero.tsx` e `seg.functions.ts` não foram compilados nem postos pelo `eslint`, porque as dependências da app (React, TanStack, zod, sonner) não estão instaladas aqui. Só `seg-logic.ts` foi verificado com `tsc --strict`. Corre `npx tsc --noEmit` e `npm run lint` antes de publicar. Os testes vitest foram executados por um adaptador sobre `node:test`, não pelo vitest.
- O evento `message.ack` da WAHA: o formato da resposta de envio (`id`) e do evento de confirmação foi tratado nos dois formatos que conheço, mas não o confirmei na tua versão da WAHA. Se a métrica "sem entrega confirmada" ficar sempre "indisponível", é porque a WAHA não está a enviar esse evento.
- Não testei o comportamento com o WhatsApp real: os limiares por defeito são estimativas prudentes, não valores medidos no teu número. Ajusta-os com o tempo.
- Não testei a fusão com as outras etapas (A, C, D, E): se alguma alterar as mesmas linhas, junta à mão.
