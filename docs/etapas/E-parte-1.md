# ETAPA E: ESCALAR (prefixo esc_) - Parte 1

Parte 1: pontuação de leads (2), e-mail pelo backend (4) e testes A/B (1).
Parte 2 (a seguir): avaliação e treino (5), melhor hora (3), pós-venda (6).

Tudo vem DESLIGADO: `esc_ativo = false`. Com a etapa desligada, os hooks abaixo devolvem `null` e o sistema
comporta-se exatamente como hoje. Não criei nenhum caminho novo de envio por WhatsApp.

## 1. Plano (5 linhas)

1. Um módulo `modules/esc.js` com `init(deps)`: recebe do `server.js` as funções reais (`db`, `getSettings`, `setSetting`, `audit`, `groq`, `agentSystem`, `confirmGate`, `scheduleFrom`, `inWindow`, `C`). Por isso NÃO é preciso mexer no `module.exports`.
2. Pontuação: ramo 35 + cidade 20 + sinais 20 + resposta histórica do ramo 25 (só com amostra mínima). Cada fator mostra os pontos e o motivo.
3. A/B: variante por hash (experiência + lead), registada em `esc_atribuicoes`; resultados calculados de `leads` e `messages`; "amostra pequena" abaixo de 30 por variante e nunca se declara vencedor sem diferença estatística.
4. E-mail: fila `esc_email_fila`, limite diário (30), intervalo (8 min), janela e pausa globais do backend, `esc_email_supressao`, linha de saída em todos os e-mails.
5. Ordem da fila: um hook de uma linha no `tick()` escolhe QUAL lead pendente sai; a janela, o limite e o intervalo continuam a ser verificados antes pelo `tick()` e as guardas de `sendLead` ficam intactas.

## 2. Ficheiros novos (copiar tal como estão)

Backend (`backend/`):
- `modules/esc.js` (entrada), `modules/esc_util.js`, `modules/esc_score.js`, `modules/esc_ab.js`, `modules/esc_email.js`
- `test/esc.unit.test.js`, `test/esc.e2e.test.js`, `test/esc.merge.test.js`

App (`app/`):
- `src/lib/esc-logic.ts`, `src/lib/esc-logic.test.ts`, `src/lib/esc.functions.ts`
- `src/components/EscMelhores.tsx`, `src/components/EscPerfil.tsx`

## 3. Backend: pontos de ligação em `server.js`

Todos são poucas linhas. Os nomes `esc.*` vêm de `const esc = require('./modules/esc');`.

### 3.1 `package.json`

Onde acrescentar: em `dependencies` e em `scripts.test`.

```json
"nodemailer": "^6.9.14"
```
```json
"test": "node --test test/e2e.test.js test/esc.unit.test.js test/esc.e2e.test.js test/esc.merge.test.js"
```
(Depois de fundir, faz `npm install` no Railway: o build faz-se sozinho ao publicar.)

### 3.2 Require

Onde acrescentar: no topo, logo a seguir a `const { Pool } = require('pg');` (linha 5).

```js
const esc = require('./modules/esc'); // Etapa E (Escalar)
```

### 3.3 Migração

Onde acrescentar: dentro de `initDb()`, depois do último `await db(...)` (o que termina com `CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at);`), antes da chave que fecha a função.

```js
  await esc.migrate(db); // Etapa E: tabelas esc_* (idempotente)
```

### 3.4 `generateOutreach`: variante A/B (2 hooks)

Onde acrescentar: dentro de `async function generateOutreach(lead, instruction)`.

Hook 1: logo na primeira linha da função (antes de `const s = await getSettings();`):

```js
  const _v = await esc.instrucaoVariante(lead); // A/B: null se nao ha experiencia ativa
  if (_v) instruction = [instruction, _v].filter(Boolean).join('\n');
```

Hook 2: substituir a última linha da função

```js
  return (m.content || '').trim().replace(/^"|"$/g, '');
```
por
```js
  const _texto = (m.content || '').trim().replace(/^"|"$/g, '');
  await esc.registarTexto(lead, _texto); // A/B: guarda o texto gerado (nunca lanca erro)
  return _texto;
```

Texto exato que a variante acrescenta à instrução (para conferires nos testes):
```
VARIANTE DE TESTE "<id>" (experiência "<nome>"): <instrução da variante>
Aplica esta variante apenas ao estilo da abertura e não contraria nenhuma das regras acima (máximo 3 frases curtas, sem emojis, uma só pergunta, saída fácil, sem inventar factos).
```

### 3.4b `tick()`: ordem da fila por pontuação

Onde acrescentar: dentro de `tick()`. Substituir estas duas linhas (a seguir às verificações de janela, limite e intervalo):

```js
    const { rows: leads } = await db("SELECT * FROM leads WHERE status='pending' ORDER BY id LIMIT 1");
```
por
```js
    const _id = await esc.escolherProximo(); // null = ordem original (por id)
    const { rows: leads } = _id
      ? await db("SELECT * FROM leads WHERE id=$1 AND status='pending'", [_id])
      : await db("SELECT * FROM leads WHERE status='pending' ORDER BY id LIMIT 1");
```
`escolherProximo` só devolve um id de um lead `pending`. Quem decide se pode enviar continua a ser o `tick()` (janela, limite diário, intervalo, `queue_paused`) e depois o `sendLead` (`opted_out`, `cancelled`, `blockedReason`). Se o hook falhar, devolve `null` e fica a ordem de hoje.

### 3.5 Ferramentas do agente

Onde acrescentar (1): a seguir ao último `TOOLS.push(...)` (o que começa na linha ~1091).

```js
TOOLS.push(...esc.TOOLS); // Etapa E
```

Onde acrescentar (2): em `toolImpl`, substituir o `default:`

```js
    default:
      return { error: 'ferramenta desconhecida' };
```
por
```js
    default: {
      const _r = await esc.toolImpl(name, a, ctx); // undefined = nao e da etapa E
      return _r !== undefined ? _r : { error: 'ferramenta desconhecida' };
    }
```
Não acrescentes as ferramentas `esc_*` a `AUDITED_TOOLS`: registam o seu próprio audit (evita linhas duplicadas).

Ferramentas novas: `esc_criar_experiencia`, `esc_ver_experiencia`, `esc_encerrar_experiencia` (com `confirmGate`), `esc_definir_perfil_cliente`, `esc_melhores`, `esc_ver_score`, `esc_email_estado`, `esc_email_suprimir`, `esc_configurar` (com `confirmGate` ao ligar qualquer função ou subir o limite de e-mail acima de 50).

### 3.6 `esc.init`, rotas

Onde acrescentar: logo a seguir à definição de `const wrap = ...` e antes de `app.get('/health', ...)`.

```js
esc.init({
  db, getSettings, setSetting, audit, groq, agentSystem, confirmGate,
  scheduleFrom, inWindow, C,
  // reservados para a Parte 2 (pos-venda e treino); a Parte 1 nao os usa
  generateOutreach, sendLead, sendManual, raiseAlert,
});
esc.mountPublic(app, wrap); // so /esc/sair (ligacao de saida dos e-mails, assinada por HMAC)
```

Onde acrescentar (2): imediatamente a seguir ao bloco do token:

```js
app.use('/api', (req, res, next) => {
  if (!C.appToken || req.get('x-app-token') !== C.appToken) return res.sendStatus(401);
  ...
});
```
acrescenta:
```js
esc.mount(app, wrap); // rotas /api/esc/* (atras do x-app-token)
```

Rotas novas (todas atrás de `x-app-token`, exceto `/esc/sair`):
`GET /api/esc/estado`, `PUT /api/esc/config`, `GET|PUT /api/esc/perfil`, `GET /api/esc/score/melhores`, `POST /api/esc/score/avaliar`, `GET /api/esc/score/lead/:id`, `GET|POST /api/esc/ab`, `GET /api/esc/ab/:id` (ou `ativa`), `POST /api/esc/ab/:id/encerrar`, `POST /api/esc/email/enfileirar`, `GET /api/esc/email/estado`, `POST /api/esc/email/suprimir`, `GET /api/esc/email/supressao`, `POST /api/esc/email/:id/cancelar`, `POST /api/esc/email/:id/repetir`, `POST /api/esc/email/verificar`, `GET|POST /esc/sair`.

### 3.7 Cron do e-mail

Onde acrescentar: em `start()`, logo a seguir a `cron.schedule('* * * * *', tick);`.

```js
  cron.schedule('* * * * *', esc.tick); // Etapa E: fila de e-mail (so faz algo se esc_ativo e esc_email_ativo)
```

### 3.8 (Opcional) uma linha no prompt do agente

No texto de `agentChat`, na secção "O QUE FAZES", podes acrescentar:
`- Etapa Escalar (ferramentas esc_*): pontuação de leads, testes A/B, e-mail pelo backend. Nunca declares um teste A/B vencedor se o veredicto disser amostra pequena ou sem diferença.`
Não é obrigatório: as descrições das ferramentas já dizem isto.

## 4. App: pontos de ligação em `src/routes/index.tsx`

### 4.1 Imports

Onde acrescentar: junto dos outros imports (a seguir a `import { EnviosPerfil } from "@/components/EnviosPerfil";`).

```tsx
import { EscMelhores } from "@/components/EscMelhores";
import { EscPerfil } from "@/components/EscPerfil";
import { enviarFilaEmail } from "@/lib/esc.functions";
```

### 4.2 Trocar o e-mail automático do Make pelo backend

Hoje, o único uso de `enviarFila` (Make) na Prospecção é o e-mail (o WhatsApp já vai para o agente). Por isso basta trocar uma linha.

Onde: linha ~143, substituir
```tsx
  const sendFn = useServerFn(enviarFila);
```
por
```tsx
  const sendFn = useServerFn(enviarFilaEmail); // e-mail pelo backend (substitui o Make)
```
`enviarFilaEmail` tem a mesma entrada (`canal`, `remetente`, `itens`) e devolve `{ ok: true, ... }` ou `{ ok: false, error }`, por isso o código à volta (`if (!r.ok)`) não muda.

Textos a acertar (para não dizerem "Make"):

- linha ~733: `` `Enviar ${fila.length} ${nome} automaticamente através do Make?${aviso}` `` -> `` `Colocar ${fila.length} ${nome} na fila de e-mail do backend?${aviso}` ``
- linha ~784: `` `${enviados} ${nome} entregues ao Make para envio.` `` -> `` `${enviados} ${nome} colocados na fila de e-mail. O backend envia ao ritmo definido.` ``

Se já não usares o Make em mais nada, remove o import `enviarFila` (o ficheiro `fila.functions.ts` pode ficar, sem uso). A app continua a escrever o texto em falta antes de enviar; o backend usa esse texto e só escreve ele próprio os e-mails que cheguem sem texto.

### 4.3 "Melhores por mexer" em Leads

Onde: no separador `tab === "repo"`, a seguir ao primeiro `</section>` (o cartão do número de "leads por mexer", linha ~928), antes de `{ready && contacts.length > 0 && (`.

```tsx
          <EscMelhores contacts={contacts} onAbrir={(id) => setOpenId(id)} />
```

### 4.4 Interruptores e cliente ideal em Perfil

Onde: a seguir a `<EnviosPerfil />` (linha ~1817).

```tsx
      <EscPerfil />
```

## 5. Variáveis de ambiente novas

Railway (backend):

| Variável | Para quê | Obrigatória |
|---|---|---|
| `SMTP_USER` | endereço Gmail que envia | sim, para e-mail |
| `SMTP_PASS` | palavra-passe de aplicação do Gmail (16 letras; exige verificação em 2 passos) | sim, para e-mail |
| `SMTP_HOST` | defeito `smtp.gmail.com` | não |
| `SMTP_PORT` | defeito `465` | não |
| `SMTP_FROM` | defeito `KwanzaTECH <SMTP_USER>` | não |
| `ESC_PUBLIC_URL` | endereço público do backend, ex. `https://teu-backend.up.railway.app` (sem barra no fim); ativa a ligação de saída de um clique | recomendada |
| `ESC_EMAIL_SECRET` | segredo para assinar as ligações de saída; se faltar, usa `APP_TOKEN` | não |

Netlify (app): nenhuma nova. A app usa `BACKEND_TOKEN` que já tens. `MAKE_EMAIL_HOOK` deixa de ser usada.

Como obter a palavra-passe de aplicação: Conta Google, Segurança, Verificação em 2 passos ligada, depois "Palavras-passe de aplicações". Gmail limita o envio diário; o defeito de 30 por dia é conservador de propósito.

## 6. Como correr os testes

Backend (precisa de Postgres):
```
node --test test/esc.unit.test.js                                   # sem base de dados
TEST_DATABASE_URL=postgres://u:p@localhost:5432/postgres node --test test/esc.e2e.test.js
TEST_DATABASE_URL=... node --test test/esc.merge.test.js            # so depois da fusao
```
App: `npx vitest run src/lib/esc-logic.test.ts`, `npx tsc --noEmit`, `npx eslint .`.

## 7. 10 passos de teste manual no telemóvel

1. Depois de publicar, abre Perfil e procura o cartão Escalar. Os 3 interruptores têm de estar Desligados.
2. Em "Cliente ideal", escreve 2 ramos, 1 cidade e 2 sinais e toca em Guardar.
3. Vai a Leads, Repositório. O cartão "Melhores por mexer" mostra os leads por pontuação. Toca num para ver os fatores (ramo, cidade, sinais, histórico) e toca em Abrir.
4. Em Perfil, liga "Etapa Escalar" e depois "Fila por pontuação" (cada um pede confirmação).
5. Entrega 3 leads ao agente com ramos diferentes. Dentro da janela, o primeiro a sair tem de ser o de maior pontuação. Fora da janela, nada sai. Quando atinge o limite diário, nada mais sai.
6. Em Perfil, cria um teste A/B com 2 variantes. Entrega mais leads e abre as mensagens enviadas: a abertura de cada lead segue a variante dele. Pergunta ao agente "como vai o teste?" e confirma que diz "amostra pequena" e não declara vencedor.
7. Diz ao agente "encerra o teste". Ele tem de pedir confirmação e só encerrar depois de tu dizeres que sim.
8. No Railway, define `SMTP_USER`, `SMTP_PASS` e `ESC_PUBLIC_URL`. Em Perfil, toca em "Verificar ligação ao e-mail": tem de confirmar.
9. Na Prospecção, canal e-mail, coloca na fila o teu próprio e-mail e um segundo teu. Liga "E-mail pelo backend". Chega um e, 8 minutos depois, o outro, ambos com a linha de saída. Abre a ligação de saída do primeiro, confirma, e vê que esse endereço passa a "na lista de saída" e não recebe mais.
10. Diz ao agente "pára tudo": o e-mail também pára. Diz "retoma tudo" e volta. No fim, desliga "Etapa Escalar" e confirma que as aberturas e a ordem da fila voltam ao normal.

## 8. O que NÃO consegui testar (honesto)

- Os testes com Postgres (`esc.e2e.test.js`, `esc.merge.test.js`) estão escritos mas NÃO os corri: neste ambiente não há Postgres nem rede. As consultas SQL só foram revistas à mão. Corre-os antes de publicar.
- Corri e passaram: os 24 testes unitários do backend (`esc.unit.test.js`), os 9 testes da lógica da app (com um substituto simples do `vitest`, não o `vitest` real) e uma chamada ao endpoint `/api/esc/score/avaliar` com uma base de dados simulada.
- `tsc` estrito: passou para `esc-logic.ts` e `esc.functions.ts` (com stubs de `@tanstack/react-start` e `sonner`). Os dois componentes `.tsx` NÃO foram verificados por tipos nem pelo `eslint`/`prettier` (faltam os tipos do React aqui); pode ser preciso `npm run format`.
- Não apliquei as alterações ao `server.js` nem ao `index.tsx` (não é meu papel fundir). Os pontos de ligação estão escritos contra o código que recebi; `esc.merge.test.js` serve para confirmar a fusão.
- Gmail e `nodemailer` reais não foram testados (sem rede; `nodemailer` nem está instalado aqui). Testei a fila com um transporte simulado.
- A WAHA e a Groq foram sempre simuladas.

Limites conhecidos de desenho:
- O lead não tem campo de cidade: o fator "cidade" procura o nome da cidade no nome, ramo, rascunho e dossier.
- A taxa de resposta histórica conta qualquer mensagem recebida (incluindo "não quero") e só usa leads WhatsApp do backend; e-mails e leads ainda no repositório não entram.
- A/B: a variante só se aplica quando o `generateOutreach` escreve a mensagem. Leads cuja mensagem já existe (rascunho da app ou reescrita) ficam fora, e aberturas que o Bruno edite deixam de contar (comparo o texto enviado com o gerado).
- A ordem por pontuação pode deixar leads de baixa pontuação para o fim; é intencional e só vale com a opção ligada.
- A resposta "SAIR" por e-mail não é lida automaticamente (o backend não lê a caixa de entrada): usa a ligação de saída ou diz ao agente "suprime fulano@...".
- `esc_email_fila`: um e-mail que fique "a enviar" mais de 15 minutos (queda a meio) passa a "falhou" e não repete sozinho, para evitar duplicados.
