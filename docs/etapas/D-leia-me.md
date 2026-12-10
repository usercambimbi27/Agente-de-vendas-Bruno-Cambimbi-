# Etapa D (Gerir) — configuração, testes e limites

## Variáveis de ambiente

Todas no **Railway** (backend → Variables). No Netlify não há nada novo.

| Variável | Para quê | Como obter |
|---|---|---|
| `GER_VAPID_PUBLIC` | chave pública do push | Perfil > Notificações > "Gerar as chaves VAPID" (só aparece enquanto faltam) |
| `GER_VAPID_PRIVATE` | chave privada do push (segredo) | o mesmo botão; não a partilhes nem a ponhas no Netlify |
| `GER_VAPID_SUBJECT` | contacto exigido pelos serviços de push | `mailto:` seguido do teu e-mail |
| `NOTIFY_NUMBER` | já existe; alternativa por WhatsApp | sem mudança |

Depois de pôr as três, o Railway volta a publicar sozinho.

**Porquê a biblioteca `web-push`:** cada notificação tem de ser cifrada para o telemóvel (RFC 8291) e assinada com VAPID (RFC 8292). Fazer isto à mão é fácil de errar e os erros são silenciosos (a notificação simplesmente não chega). A `web-push` é a implementação de referência em Node e não tem dependências nativas.

## Requisitos do push em cada telemóvel

- **Android (Chrome, Edge, Samsung Internet):** funciona com a app instalada ou no navegador. Para chegar com a app fechada, o Chrome tem de poder correr em segundo plano. Em alguns telemóveis (Xiaomi, Tecno, Infinix) é preciso tirar o Chrome da poupança de bateria.
- **iPhone:** só com iOS 16.4 ou mais recente e com a app instalada (Safari > Partilhar > Adicionar ao ecrã principal, e abrir pelo ícone). No Safari normal não há push: os avisos seguem por WhatsApp para o NOTIFY_NUMBER.
- **Qualquer sistema:** se nenhum telemóvel receber o push (ou nenhum estiver ligado), o aviso vai por WhatsApp para o NOTIFY_NUMBER. Isto pode ser desligado no Perfil.

## Testes

Backend, sem base de dados (corre em qualquer lado):

```
node --test test/gerir-puro.test.js
```

Backend de ponta a ponta, com Postgres real e Groq, WAHA e push simulados:

```
TEST_DATABASE_URL=postgres://utilizador:senha@localhost:5432/postgres node --test test/gerir.test.js
```

Cobre os critérios de aceitação:

- tudo desligado por defeito;
- relatório diário gerado uma só vez, mesmo com reinício;
- tarefa vencida notifica uma vez;
- push com subscrição morta é apagado e o aviso cai para o WhatsApp;
- o contador de uso bate com as chamadas simuladas;
- o restauro recusa sem confirmação e não apaga nada.

App:

```
npx vitest run src/lib/gerir-logica.test.ts && npx tsc --noEmit && npx eslint src
```

## 10 passos de teste no telemóvel

1. Publica o backend e a app. Abre o Perfil e confirma que o cartão Gestão diz "Ligada: não" e que o Início está igual a antes.
2. Liga a Gestão. Põe a hora do relatório 2 minutos à frente da hora atual.
3. Em Notificações, gera as chaves VAPID, cola-as no Railway com `GER_VAPID_SUBJECT` e espera que o Railway volte a publicar.
4. Instala a app (Android: menu > Instalar app). Abre-a pelo ícone, vai a Notificações e toca em "Ligar neste telemóvel". Autoriza.
5. Toca em "Enviar notificação de teste" e confirma que aparece.
6. Fecha a app (tira-a da lista de recentes). Espera pela hora do relatório: deve chegar "Relatório do dia pronto". Toca na notificação e confirma que a app abre o relatório.
7. No Railway, reinicia o serviço (Restart). Espera dois minutos e confirma que não chega um segundo relatório do dia e que o histórico mostra só um.
8. Diz ao agente "lembra-me de ligar ao [nome de um lead] daqui a 3 minutos". Fecha a app e confirma que o lembrete chega uma única vez.
9. Abre uma conversa > "O que o agente sabe". Põe um valor, uma etiqueta e uma nota, e confirma que aparecem. No Início, toca em "Ouvir resumo".
10. No Perfil, abre Uso e confirma que os números mexem depois de falares com o agente. Em "Exportar e cópias", faz "Fazer agora", descarrega o CSV de leads, toca em "Restaurar…" e depois em Cancelar. Confirma que nada mudou.

## O que NÃO consegui testar (honesto)

- **Testes com Postgres:** não corri `test/gerir.test.js` porque o meu ambiente não tem Postgres nem acesso à rede para instalar `pg` e `express`. O teste está escrito para correr como o `e2e.test.js`, mas pode precisar de pequenos acertos na primeira execução. O que corri: os 12 testes puros do backend (todos passam), os 6 testes da lógica da app (todos passam, com um substituto mínimo do vitest) e o arranque do `server.js` já integrado, com módulos simulados (sem erros).
- **tsc e eslint da app:** só verifiquei `gerir-logica.ts` com o tsc em modo estrito. Os componentes e as server functions não foram compilados contra as dependências reais (TanStack, zod, React), porque não as tenho instaladas.
- **Push num telemóvel real:** não testado. Testei a lógica com um push simulado. A entrega com a app fechada depende do Android e da poupança de bateria do fabricante.
- **iPhone:** não testado.
- **Limites da Groq:** os valores por defeito vêm da tabela pública do plano gratuito e podem mudar. Confirma no painel da Groq e corrige no ecrã Uso.
- **Cópias muito grandes:** as funções do Netlify não passam respostas de mais de cerca de 6 MB. Por isso, descarregar ou importar uma cópia acima de 4,5 MB pela app dá erro. A cópia na base continua a poder ser restaurada. Com o volume atual de um utilizador isto deve demorar muito a acontecer.
- **Acesso só do dono:** as rotas exigem o `x-app-token`, mas quem abrir a app no navegador consegue usar as server functions, tal como no resto da app. Se a app não tiver login, recomendo ativar a proteção por palavra-passe do Netlify, porque as exportações têm dados pessoais.
- **Testes antigos:** com a integração, o `registarChat` corre depois de cada chamada à Groq. No `e2e.test.js` antigo pode aparecer no registo uma mensagem "ger uso ..." depois de o pool fechar. Não faz falhar nenhum teste.
