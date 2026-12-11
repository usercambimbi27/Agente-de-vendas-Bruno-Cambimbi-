# Etapa C (Fechar, prefixo fch_): integracao

Tudo vem DESLIGADO. Com `fch_ativo = false` o modulo nao toca na base de dados, nao muda respostas nem envia nada
(verificado: zero consultas SQL do modulo com a etapa desligada). Nenhuma dependencia nova (nem no backend, nem na app).

## Ficheiros novos

Backend (copiar para `backend/`):
- `modules/fch.js` (migracao, rotas, ferramentas, cron, supervisao, agenda, propostas, objecoes, briefing)
- `modules/fch_logica.js` (logica pura: horarios, catalogo, objecoes, lembretes)
- `modules/fch_google.js` (Google Calendar por HTTP, JWT com o `crypto` do Node)
- `modules/fch_pdf.js` (gerador de PDF sem dependencias)
- `test/fch_logica.test.js`, `test/fch.e2e.test.js`, `package.json` (so acrescenta o script `test:fch`)

App (copiar para `app/src/`):
- `lib/fch.functions.ts`, `lib/fch-logica.ts`, `lib/fch-logica.test.ts`
- `components/FecharNaConversa.tsx`, `CartaoAprovacao.tsx`, `BriefingLead.tsx`, `PropostaConversa.tsx`,
  `PerfilFechar.tsx`, `CatalogoPerfil.tsx`, `ObjecoesPerfil.tsx`

## Porque nao ha biblioteca de PDF

A proposta e so texto e uma tabela. Um gerador proprio de ~150 linhas (`fch_pdf.js`, Helvetica padrao do PDF, A4, varias paginas)
evita acrescentar uma dependencia ao Railway (menos risco de o build falhar) e e totalmente testavel. Se um dia quiseres
logotipo ou tipos de letra proprios, troca por `pdfkit` (cerca de 60 KB, sem dependencias nativas) so dentro de `fch_pdf.js`.

## Backend: pontos de ligacao em `server.js` (7 blocos pequenos)

### 1. Migracao: no fim de `initDb()`
Onde: dentro de `initDb`, depois do `await db(...)` que cria `audit_log` e `audit_log_at_idx`, antes da chave `}` da funcao.

```js
  await require('./modules/fch').migrate(db);
```

### 2. Arranque do modulo, ferramentas e rotas
Onde: logo a seguir ao bloco "Tudo o resto exige o token da app" (o `app.use('/api', (req, res, next) => { ... x-app-token ... })`),
ou seja, DEPOIS da autenticacao, para as rotas ficarem atras de `x-app-token`.

```js
// ---- Etapa C (Fechar)
const fch = require('./modules/fch').init({
  db, pool, C, getSettings, setSetting, audit, raiseAlert, groq, agentSystem,
  sendManual, waha, blockedReason, scheduleFrom, inWindow, confirmGate,
});
TOOLS.push(...fch.TOOLS);
app.use('/api/fch', fch.router);
```

### 3. Ferramentas do agente: no inicio de `toolImpl`
Onde: primeira linha dentro de `async function toolImpl(name, a, ctx) {`, antes do `switch`.

```js
  if (name.startsWith('fch_')) return fch.toolImpl(name, a, ctx);
```
O modulo regista em `audit` tudo o que o agente altera (nao e preciso mexer em `AUDITED_TOOLS`).

### 4. Respostas: duas linhas em `respond()`

4a. Contexto extra (biblioteca de objecoes, horarios livres e campos novos do JSON).
Onde: logo antes de `const m = await groq(msgs, { json: true });`

```js
  msgs[0].content += await fch.contextoExtra(lead, hist[hist.length - 1].body);
```

4b. Supervisao e confirmacao de consulta.
Onde: no bloco `if (reply) { ... }`, substituir estas duas linhas

```js
    await sendWhatsApp(lead.phone, reply);
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', 'agent', reply]);
```
por

```js
    const fr = await fch.aoResponder(lead, { reply, out, interest, ultimaIn: hist[hist.length - 1].body });
    if (fr.retido) return; // fica em fch_rascunhos a espera de aprovacao
    await sendWhatsApp(lead.phone, fr.texto);
    await db('INSERT INTO messages(lead_id, direction, source, body) VALUES($1,$2,$3,$4)', [lead.id, 'out', 'agent', fr.texto]);
```
Com `fch_ativo = false`, `aoResponder` devolve `{ texto: reply, retido: false }` e o comportamento e o de hoje.
Com a supervisao ligada, se algo falhar dentro do modulo, o texto NAO sai (falha fechada).

### 5. Cron: em `start()`
Onde: a seguir a `cron.schedule('* * * * *', tick);`

```js
  cron.schedule('* * * * *', () => fch.tick()); // lembretes, confirmacoes e propostas aprovadas
```
(`fch` tem de estar acessivel em `start()`: como o bloco 2 esta ao nivel do modulo, esta.)

### 6. Recomendado: etiqueta dos alertas novos em `raiseAlert`
Onde: a linha `const label = kind === 'quente' ? 'Lead quente' : 'Pede atendimento humano';`

```js
    const label = { quente: 'Lead quente', rascunho: 'Resposta a espera de aprovacao', consulta: 'Consulta', proposta: 'Proposta a espera de aprovacao' }[kind] || 'Pede atendimento humano';
```
Sem isto os alertas `rascunho`, `consulta` e `proposta` funcionam, mas a notificacao por WhatsApp ao dono diz "Pede atendimento humano".

### 7. Opcional: frase no prompt do agente (`agentChat`, dentro de `sys`)
```
FECHAR: com fch_listar_pendentes vês o que espera decisão (respostas retidas, consultas e propostas). Nunca inventes preços: usa fch_ver_catalogo. Só envias algo ao lead depois de o Bruno confirmar.
```

## App: pontos de ligacao (uma linha cada; nao ha ficheiros existentes reescritos)

1. `components/Conversas.tsx`, linha do `PainelDoAgente` (cerca da linha 298):
   ```tsx
   {aberta.telefone && <PainelDoAgente telefone={aberta.telefone} />}
   {aberta.telefone && <FecharNaConversa telefone={aberta.telefone} />}
   ```
   mais `import { FecharNaConversa } from "./FecharNaConversa";` no topo.
2. `routes/index.tsx`, no Perfil, a seguir a `<EnviosPerfil />` (cerca da linha 1817): `<PerfilFechar />`
   e `import { PerfilFechar } from "@/components/PerfilFechar";`.
3. `routes/index.tsx`, no ecra Inicio (topo do conteudo, por cima do painel de voz e agente): `<CartaoAprovacao />`
   e `import { CartaoAprovacao } from "@/components/CartaoAprovacao";`.

Os componentes nao mostram nada enquanto a etapa estiver desligada (o `CartaoAprovacao` e o `FecharNaConversa` falham em silencio).

Depois de copiar, corre uma vez `npx prettier --write` nos ficheiros novos da app (o eslint do projeto inclui o prettier).

## Rotas novas (todas atras de x-app-token)

`GET/PUT /api/fch/config` e `/api/fch/objecoes` funcionam sempre (para preparares tudo antes de ligar). As restantes
respondem 409 enquanto `fch_ativo` for falso: `GET /pendentes`, `GET /rascunhos?lead_id=`, `POST /rascunhos/:id/aprovar|rejeitar|nova-versao`,
`GET /briefing/:leadId`, `GET /agenda`, `POST /agenda/propor|confirmar|remarcar|cancelar`, `GET/POST /propostas`,
`GET /propostas/:id/pdf`, `POST /propostas/:id/aprovar|rejeitar`.
As chaves `fch_*` nao passam por `PUT /api/settings` (a lista branca dele nao muda): usam `PUT /api/fch/config`, que valida cada valor.

## Settings (todas com prefixo fch_)

`fch_ativo` (false), `fch_supervisionado` (off | quentes | todos), `fch_agenda_ativo` (false), `fch_objecoes_ativo` (false),
`fch_horario` ({dias:[1..5], inicio:"08:00", fim:"17:00"}), `fch_duracao_min` (30), `fch_margem_min` (0), `fch_antecedencia_min` (120),
`fch_dias_a_frente` (10), `fch_lembrete_min` (60), `fch_proposta_validade_dias` (15), `fch_catalogo` (lista de {id, nome, descricao, preco_aoa}).

## Tabelas

`fch_rascunhos`, `fch_consultas`, `fch_saida` (fila de lembretes, confirmacoes e propostas), `fch_propostas` (PDF em `bytea`),
`fch_objecoes`, `fch_briefings`. Todas com `CREATE ... IF NOT EXISTS`; `migrate(db)` pode correr varias vezes.

## Ferramentas do agente (prefixo fch_)

`fch_listar_pendentes`, `fch_briefing_lead`, `fch_aprovar_rascunho` (confirmGate), `fch_rejeitar_rascunho`, `fch_propor_horarios`,
`fch_confirmar_consulta` (confirmGate), `fch_remarcar_consulta` (confirmGate), `fch_cancelar_consulta` (confirmGate), `fch_ver_catalogo`,
`fch_rascunhar_proposta`, `fch_aprovar_proposta` (confirmGate).

## Como as guardas de envio foram respeitadas

- Resposta aprovada: `sendManual` (que ja recusa `opted_out` e `cancelled`), como pedido. Igual ao `respond()` de hoje: sem janela nem limite, porque responde a uma mensagem do lead.
- Lembrete, confirmacao de consulta e proposta em PDF (iniciados por nos): `blockedReason`, `queue_paused`, janela de envio e limite diario. Se alguma
  guarda impedir, o item fica na fila `fch_saida` e o cron volta a tentar a cada minuto, sem contornar nada. O PDF usa `waha('/api/sendFile')`
  com as mesmas guardas e o mesmo registo em `messages` que o `sendManual`.
- Lembrete adiado nunca passa da hora da consulta: depois dela e descartado e o dono recebe um alerta.
- O limite diario e so verificado (`n >= daily_limit` bloqueia); estes envios nao consomem a quota da prospecao (`counts_in_limit = false`).

## Variaveis de ambiente novas

Railway (backend). So para o Google Calendar; sem elas o modo manual funciona:
- `GOOGLE_SERVICE_ACCOUNT_JSON`: o JSON inteiro da conta de servico (ou esse JSON em base64). Partilha o calendario com o `client_email` dela, com permissao "Fazer alteracoes aos eventos".
- `GOOGLE_CALENDAR_ID`: o ID do calendario (Definicoes do calendario > Integrar calendario).
Opcionais, so para testes: `FCH_GOOGLE_API_BASE`, `FCH_GOOGLE_TOKEN_URL`.
Netlify: nenhuma variavel nova (usa a `BACKEND_TOKEN` que ja existe).

## Testes

Backend (Postgres real; Groq, WAHA e Google simulados):
```
TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres npm run test:fch
```
(`fch_logica.test.js` corre sem base de dados: `node --test test/fch_logica.test.js`.)
App: `npx vitest run src/lib/fch-logica.test.ts`, `npx tsc --noEmit`, `npx eslint .`

## 10 passos de teste manual no telemovel

1. Perfil > Fechar: liga "Etapa Fechar ligada". Confirma que nada mudou nas conversas (supervisao "Desligado").
2. Perfil > Fechar: escolhe "Todos" e, com o teu numero de teste, escreve ao agente. A resposta NAO chega ao teu telemovel; aparece o cartao "Resposta a espera de aprovacao" no Inicio e na conversa, e recebes a notificacao.
3. No cartao: "Editar", muda uma palavra e "Enviar texto editado". Chega uma so mensagem; carrega outra vez e confirma que nao duplica.
4. Escreve outra mensagem ao agente, "Pedir outra versao" e depois "Rejeitar". Nada chega.
5. Abre uma conversa de um lead quente: "Briefing para assumir" mostra 3 linhas e 2 sugestoes; "Copiar" copia sem enviar.
6. Perfil > Fechar: define dias, 08:00 as 17:00 e 30 minutos; liga "Marcacao de consultas". Peça ao agente por voz "propoe horarios ao lead X": devolve 2 horarios livres.
7. Com o teu numero de teste, aceita um horario na conversa. Sem Google: aparece "Consulta a espera da tua confirmacao"; carrega "Confirmar" e o lead recebe a confirmacao. Com Google: o evento aparece no calendario. Confirma que o lembrete sai 1 hora antes (usa uma consulta daqui a pouco mais de 1 hora; lembra-te de que a janela de envio tambem tem de estar aberta).
8. Perfil > Catalogo: cria 2 itens com precos em Kz. Na conversa: "Gerar proposta", escolhe itens, "Ver PDF" e confere os valores. Confirma que nada foi enviado ate carregares "Aprovar e enviar".
9. Perfil > Biblioteca de objecoes: cria "Preco" com os gatilhos "caro, muito caro" e uma resposta; liga a biblioteca. Escreve "isso e muito caro" com o numero de teste e confere que a resposta segue a tua.
10. Pede ao agente por voz "para tudo" e depois "aprova o rascunho X": ele pede confirmacao antes de enviar; pausa a fila e aprova uma proposta, que fica "a aguardar envio" ate retomares.

## O que NAO foi testado (honestamente)

- Nada foi corrido contra Postgres real nem contra o `server.js` fundido: o ambiente onde isto foi escrito nao tem Postgres, express nem pg, e a rede esta desligada. `test/fch.e2e.test.js` esta escrito, passa `node --check`, mas NAO foi executado. As consultas SQL do modulo (cerca de 60) nao foram executadas. Corre `npm run test:fch` antes de ligar o `fch_ativo`.
- Testado e a passar: a logica pura do backend (17 testes), a geracao do PDF (validado com leitor de PDF e renderizado), os caminhos "tudo desligado" (zero SQL) e 11 testes da logica pura da app.
- App: `tsc` estrito foi corrido com declaracoes minimas no lugar de React, TanStack, zod e sonner (a logica e as server functions passam, sem erros). Os componentes tem erros esperados nos eventos (`e` implicito) so por causa desse atalho. O `tsc`, o `vitest` e o `eslint` verdadeiros, e o prettier, nao foram corridos: faz-o depois de copiar.
- Google Calendar real: o cliente so foi desenhado contra a documentacao e um servidor simulado (no teste e2e, nao executado). A assinatura do JWT, o `freeBusy` e a criacao de evento com id proprio precisam de um teste real com a tua conta de servico.
- `POST /api/sendFile` da WAHA: esta base so usa `sendText` e `sendImage`. Confirmei no zip que o `sendFile` nao e usado em lado nenhum; e o endpoint documentado da WAHA, mas depende da versao e do motor (nos motores gratuitos alguns envios de ficheiros ficam limitados). Se falhar, a proposta fica "falhou" com o erro, o dono recebe alerta, e o PDF continua disponivel em "Ver PDF".
- Qualidade da IA: se o modelo devolve `objection`, `objection_source` e `slot_escolhido` como pedido, e se respeita "nao uses wants_human so para marcar a consulta", so se ve em conversas reais. O codigo valida tudo (so aceita horarios que ele proprio propos) e nunca confia no texto da IA para marcar.
- Janela de envio: com a janela por defeito (09:00 as 13:50), um lembrete 1 hora antes de uma consulta a tarde (por exemplo as 15:00, lembrete as 14:00) cai fora da janela e e adiado ate ela passar a consulta, sendo depois descartado com alerta. Para lembretes a tarde, alarga a janela em `set_schedule`. Nao contornei isto de proposito.
- Feriados nao sao tratados; o horario e so por dias da semana. Um evento criado diretamente no Google entre a validacao e a criacao do nosso (milissegundos) nao seria apanhado.
- Cancelar nao avisa o lead (so liberta a agenda); remarcar e confirmar avisam. Cancelar e remarcar sao feitos pelo dono, nao pelo lead.
