# ETAPA E: ESCALAR (prefixo esc_) - Parte 2

Parte 2: avaliação e treino (5), melhor hora (3) e pós-venda e indicações (6).
A Parte 1 (pontuação, e-mail, testes A/B) continua válida e já integrada. Esta parte só acrescenta ficheiros,
substitui UM ficheiro da Parte 1 (`modules/esc.js`) e exige UMA linha nova no `server.js`.

Tudo vem DESLIGADO. As novas chaves de settings são `esc_hora_ativo = false` e `esc_posvenda_ativo = false`, e
nada funciona se `esc_ativo` estiver desligado.

## 1. Plano (5 linhas)

1. Avaliação: rubrica de 14 pontos (7 critérios, 0 a 2) em conversas com 6 ou mais mensagens, guardada em `esc_avaliacoes`. Só lê e regista; é o dono que a dispara (ferramenta ou botão).
2. Pontos fracos recorrentes só com 5 ou mais conversas avaliadas; a IA gera uma PROPOSTA (`esc_propostas`, uma de cada vez). O prompt só muda se o dono aprovar, e só se ACRESCENTA um bloco no fim; há "reverter". Treino: a IA faz de cliente (direto, formal, indeciso, "está caro"); o módulo não tem nenhum caminho de envio.
3. Melhor hora: taxa de resposta em 48 h por ramo, hora e dia, só com amostra mínima (15 por defeito). Se ligada, a fila PREFERE o ramo na sua hora; nunca espera nem adia ninguém, por isso nunca sai da janela nem do limite.
4. Pós-venda: o dono marca "ganho"; a IA prepara RASCUNHOS (boas-vindas, feedback aos 14 dias, e pedido de indicação só depois de o dono confirmar satisfação). Cada mensagem só sai quando o dono a aprova, por `sendManual`, depois de verificar pausa, janela, limite diário e `blockedReason`.
5. Indicações: só se guardam com consentimento da PESSOA indicada (a base de dados recusa `consentimento = false`); guardar não cria lead nem contacta ninguém.

## 2. Ficheiros

Backend (`backend/`):
- NOVOS: `modules/esc_avaliacao.js`, `modules/esc_hora.js`, `modules/esc_posvenda.js`
- SUBSTITUIR (versão completa): `modules/esc.js` (acrescenta as novas partes, migrações, chaves e o hook da hora)
- Testes novos: `test/esc2.unit.test.js`, `test/esc2.e2e.test.js`, `test/esc2.merge.test.js`

App (`app/`):
- NOVOS: `src/lib/esc2-logic.ts`, `src/lib/esc2-logic.test.ts`, `src/lib/esc2.functions.ts`
- NOVOS: `src/components/EscAvaliacao.tsx`, `EscTreino.tsx`, `EscHora.tsx`, `EscPosVenda.tsx`

## 3. Backend: pontos de ligação

### 3.1 `server.js`: uma linha nova

Onde: no bloco `esc.init({ ... })` que acrescentaste na Parte 1 (antes de `app.get('/health', ...)`).
Acrescenta `blockedReason` à lista (as outras funções já lá estão: `sendManual`, `generateOutreach`, `sendLead`, `raiseAlert`).

```js
esc.init({
  db, getSettings, setSetting, audit, groq, agentSystem, confirmGate,
  scheduleFrom, inWindow, C,
  blockedReason, sendManual, generateOutreach, sendLead, raiseAlert,
});
```
Sem `blockedReason`, o pós-venda recusa-se a funcionar e diz porquê (nunca envia sem a guarda).

Nada mais muda no `server.js`:
- o hook do `tick()` (`esc.escolherProximo()`) já existe e passa a tratar também a melhor hora;
- o cron `cron.schedule('* * * * *', esc.tick)` já existe e passa a preparar também os rascunhos de pós-venda (nunca envia);
- as ferramentas (`TOOLS.push(...esc.TOOLS)`) e as rotas (`esc.mount`) já existem e incluem as novas.

### 3.2 `package.json`

```json
"test": "node --test test/e2e.test.js test/esc.unit.test.js test/esc2.unit.test.js test/esc.e2e.test.js test/esc2.e2e.test.js test/esc.merge.test.js test/esc2.merge.test.js"
```

### 3.3 Ferramentas novas do agente

`esc_avaliar_conversas`, `esc_ver_avaliacoes`, `esc_propor_melhoria_prompt`, `esc_decidir_proposta` (aprovar e reverter com `confirmGate`), `esc_treinar`, `esc_melhor_hora`, `esc_marcar_ganho`, `esc_posvenda_lista`, `esc_posvenda_aprovar` (com `confirmGate`: envia WhatsApp), `esc_posvenda_satisfacao`, `esc_posvenda_registar_indicacao`, `esc_posvenda_cancelar`. A ferramenta `esc_configurar` ganhou `hora_ativo`, `posvenda_ativo` e `amostra_min_hora`.

### 3.4 Rotas novas (todas atrás de `x-app-token`)

`GET /api/esc/avaliacao`, `POST /api/esc/avaliacao/avaliar`, `GET /api/esc/avaliacao/propostas`, `POST /api/esc/avaliacao/propor`, `POST /api/esc/avaliacao/propostas/:id/(aprovar|rejeitar|reverter)`, `POST /api/esc/treino`, `GET /api/esc/hora`, `GET /api/esc/posvenda`, `POST /api/esc/posvenda/ganho`, `POST /api/esc/posvenda/preparar`, `POST /api/esc/posvenda/passos/:id/(aprovar|saltar)`, `POST /api/esc/posvenda/:leadId/(satisfacao|indicacao|cancelar)`.

As rotas que enviam ou mudam o prompt (`aprovar`) não têm `confirmGate` porque são botões da app, e a app pede confirmação com `confirm()` antes de as chamar. As ferramentas do agente têm `confirmGate`.

### 3.5 Tabelas novas (migração idempotente em `esc.migrate`)

`esc_avaliacoes`, `esc_propostas`, `esc_treino_sessoes`, `esc_posvenda`, `esc_posvenda_passos`, `esc_indicacoes`. Nenhuma tabela existente é alterada.

## 4. App: pontos de ligação em `src/routes/index.tsx`

Imports (junto dos da Parte 1):

```tsx
import { EscAvaliacao } from "@/components/EscAvaliacao";
import { EscHora } from "@/components/EscHora";
import { EscPosVenda } from "@/components/EscPosVenda";
import { EscTreino } from "@/components/EscTreino";
```

Onde: em Perfil, a seguir a `<EscPerfil />` (da Parte 1):

```tsx
      <EscHora />
      <EscAvaliacao />
      <EscTreino />
      <EscPosVenda />
```
Cada cartão é independente. Os interruptores novos (hora e pós-venda) estão dentro de `EscHora` e `EscPosVenda`.

## 5. Variáveis de ambiente novas

Nenhuma. A Parte 2 usa só o que já existe (WAHA, Groq, `BACKEND_TOKEN`).

## 6. Como correr os testes

```
node --test test/esc.unit.test.js test/esc2.unit.test.js            # sem base de dados
TEST_DATABASE_URL=postgres://u:p@localhost:5432/postgres node --test test/esc2.e2e.test.js
TEST_DATABASE_URL=... node --test test/esc2.merge.test.js            # so depois da fusao
```
App: `npx vitest run src/lib/esc2-logic.test.ts`, `npx tsc --noEmit`, `npx eslint .`.

## 7. 10 passos de teste manual no telemóvel

1. Em Perfil, confirma que os cartões Melhor hora e Pós-venda mostram os interruptores Desligados (e desativados se a etapa Escalar estiver desligada).
2. Avaliação: toca em "Avaliar até 3 conversas novas". Devem aparecer médias por critério. Com menos de 5 conversas avaliadas aparece o aviso de amostra pequena e "Gerar proposta" fica desativado.
3. Com 5 ou mais avaliadas e um critério fraco, toca em "Gerar proposta". Aparece a proposta, mas o prompt não mudou (pergunta ao agente "mostra o teu prompt de vendas" ou confirma noutro sítio).
4. Toca em Aprovar: a app pede confirmação. Depois de aprovar, o prompt passa a ter um bloco "AJUSTES APROVADOS PELO DONO" no fim. Toca em "Reverter a última proposta aprovada" e confirma que volta ao anterior.
5. Treino: escolhe "Está caro", escreve uma abertura, vê a resposta do cliente simulado, responde 2 vezes e toca em "Terminar e avaliar". Confirma que nenhuma mensagem apareceu no WhatsApp nem em Conversas.
6. Melhor hora: depois de haver envios com 48 horas completas, vê a recomendação por ramo. Ramos com poucos envios dizem "sem dados suficientes". Liga "Preferir o ramo na sua hora" e confirma que a fila continua a respeitar janela e limite diário.
7. Pós-venda: liga o interruptor. Em "Marcar como ganho", toca em Ganho num lead quente. Aparece o pós-venda com boas-vindas e feedback aos 14 dias.
8. Dentro de 1 minuto a boas-vindas passa a "por aprovar" com texto. Edita-o, toca em "Aprovar e enviar" e confirma. Chega ao cliente; fora da janela, ou com a pausa ligada, a app mostra o motivo e não envia.
9. Toca em "satisfeito": aparece um pedido de indicação como rascunho por aprovar. Em "Registar indicação", tenta guardar SEM marcar que a pessoa concordou: a app recusa. Marca e guarda: aparece "Indicação guardada" e ninguém é contactado.
10. Pede ao agente "marca o lead X como ganho" (voz ou texto) e "aprova o passo Y": ele tem de pedir confirmação antes de enviar. Põe um cliente em opted_out e confirma que o pós-venda dele se cancela sozinho.

## 8. O que NÃO consegui testar (honesto)

- Os testes com Postgres (`esc2.e2e.test.js`, `esc2.merge.test.js`, e os da Parte 1) estão escritos mas NÃO os corri: neste ambiente não há Postgres nem rede. O SQL só foi revisto à mão. Pontos a vigiar na primeira corrida: a consulta CTE das conversas elegíveis, o `DISTINCT ON`, `AT TIME ZONE $1` e o índice único parcial de propostas.
- Corri e passaram: 43 testes unitários do backend (`esc.unit` e `esc2.unit`) e 18 testes da lógica da app, com um substituto simples do `vitest` (não o `vitest` real).
- `tsc` estrito: passou em todos os ficheiros novos da app, incluindo os componentes, mas só com stubs mínimos de React, `@tanstack/react-start` e `sonner` (os tipos reais não estão instalados aqui). `eslint` e `prettier` não correram; pode ser preciso `npm run format`.
- Não apliquei nada no `server.js` nem no `index.tsx`. `esc2.merge.test.js` serve para confirmar a fusão.
- Groq e WAHA foram sempre simuladas. A qualidade real da avaliação, das propostas, do cliente de treino e dos rascunhos de pós-venda depende do modelo e NÃO foi avaliada. A avaliação por IA é uma ajuda, não uma verdade.

Limites conhecidos de desenho:
- Melhor hora: é uma preferência, não uma espera. Se nenhum lead pendente estiver "na sua hora", sai o próximo na ordem normal; assim a capacidade diária nunca é desperdiçada. Com poucos envios por dia, a maioria das horas não atinge a amostra mínima e não há recomendação.
- A hora conta só o primeiro envio de campanha ou manual a leads que não tinham escrito antes, e responder = qualquer mensagem recebida em 48 horas (inclui "não quero").
- Avaliação: só corre quando o dono a pede; não há avaliação automática. Uma conversa que cresça é avaliada de novo e conta a avaliação mais recente.
- Prompt: aprovar acrescenta um bloco; nunca reescreve. Se o prompt mudou entre a proposta e a aprovação, a aprovação é recusada (pede-se proposta nova). Reverter só funciona se o prompt não foi editado depois.
- Treino: o dono pratica contra o cliente simulado; não há modo em que o agente se treina sozinho contra a IA. A avaliação do treino não entra nas estatísticas das conversas reais.
- Pós-venda: aprovar envia logo (não agenda). Usa `sendManual`, que não tem janela nem limite próprios: por isso o módulo verifica pausa, janela e limite diário antes, e conta a mensagem no limite. Um envio que fique "a enviar" mais de 15 minutos passa a "interrompido" e não se repete sozinho (evita duplicados).
- A satisfação é registada só pelo dono (nunca deduzida pela IA); sem "satisfeito" não existe pedido de indicação.
- Indicações: guardam nome, número e consentimento da pessoa indicada. Não há ferramenta que contacte ou crie lead a partir delas: abordá-las é decisão do dono, pelo fluxo normal.
