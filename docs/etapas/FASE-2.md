FASE 2 - O AGENTE CONTROLA A APP

FICHEIROS (completos; substituem os atuais, com o mesmo caminho)
backend/server.js                 inclui a Fase 1 e acrescenta as ações de ecrã
backend/package.json              igual ao da Fase 1
backend/test/e2e.test.js          11 verificações (acrescenta ui_actions)
app/src/lib/acoes-ui.ts           NOVO: lista branca das ações de ecrã (zod)
app/src/lib/acoes-ui.test.ts      NOVO: teste da lista branca (vitest; opcional)
app/src/lib/agente.functions.ts   ações validadas, Parar tudo e Retomar tudo
app/src/components/Agente.tsx     estado em tempo real, botão Parar tudo, ações
app/src/routes/index.tsx          Agente sempre montado e confirmação da fila

VARIÁVEIS DE AMBIENTE
Nenhuma nova (Railway nem Netlify). Alteração no GROQ_MODEL: o backend só aceita openai/gpt-oss-120b (por defeito, se a variável estiver vazia) ou openai/gpt-oss-20b. Qualquer outro valor é trocado por 120b, com um aviso nos registos do Railway. Confirma no Railway que GROQ_MODEL é um destes dois.

ORDEM PARA PUBLICAR
1. Backend (Railway): substitui server.js e package.json. Se ainda não publicaste a Fase 1, isto inclui-a.
2. App (Netlify): substitui agente.functions.ts, Agente.tsx e index.tsx e acrescenta acoes-ui.ts. O acoes-ui.test.ts só serve se a app já tiver vitest; se não tiver, ignora-o.

O QUE FICOU IMPLEMENTADO (secção B)
Backend: a resposta de POST /api/agent passa a trazer ui_actions (lista, vazia quando não há). Só existem quatro tipos: navigate(tab), open_lead(lead_id), refresh, deliver_queue. O servidor valida o separador e confirma que o lead existe, sem repetidos e com o máximo de 5. Novas ferramentas do agente: ui_navigate, ui_open_lead, ui_refresh, ui_deliver_queue.
App: o servidor da app volta a validar cada ação com zod e descarta o que não estiver na lista; o ecrã só executa os quatro tipos (nunca código vindo do agente).
- navigate muda de separador. open_lead abre o dossier do lead no separador Agente (filtro Todos), mesmo que não esteja entre os mais recentes, e leva-te até ele. refresh atualiza. deliver_queue abre uma confirmação no ecrã (Cancelar / Entregar); nada é entregue sem tocares em Entregar.
- Separador Agente: barra fixa no topo com o estado (fila ativa ou em pausa, respostas ligadas ou desligadas) e o botão vermelho "Parar tudo", sempre visível ao deslizar. O cartão de estado mostra janela, enviados hoje e se está a enviar, fora da janela ou em pausa. Os dados atualizam a cada 10 segundos enquanto o separador está aberto.
- "Parar tudo" não passa pela IA nem pede confirmação (chama POST /api/control/stop). Só mostra "Tudo parado" quando o servidor confirma; se falhar, aparece um aviso vermelho "NÃO consegui parar". Quando está tudo parado, o botão passa a "Retomar tudo" (esse pede confirmação).

DECISÕES QUE TOMEI (diz-me se preferes diferente)
1. O Agente fica sempre montado (só escondido) no index.tsx. Sem isto, quando o agente muda de separador a conversa com ele perdia-se. A atualização a cada 10 segundos só corre com o separador visível.
2. "Entregar a fila" usa a mesma fila do botão Autorizar fila para WhatsApp: leads em prospecção, com telefone, ainda não enviados por WhatsApp nem prospectados antes (máximo 100). Leads que ainda estão no Repositório sem passar à Prospecção não entram.
3. Se já houver outra operação em curso na app (por exemplo a ler um PDF), o pedido de entrega é recusado com um aviso em vez de abrir a confirmação.
4. Não mexi no texto "20 por dia, das 09:00 às 13:50" do aviso que aparece depois de entregar: continua fixo, por isso fica desatualizado se mudares a janela pelo agente. Posso passar a lê-lo do estado do agente se quiseres.

O QUE VERIFIQUEI E O QUE NÃO
- Backend: 11 verificações passaram (inclui as ações de ecrã e a auditoria do pedido de entrega).
- App: verificação de tipos sem erros nos ficheiros alterados e 3 testes da lista branca a passar. Fi-la com módulos auxiliares simulados para o que não veio no pacote (ai.functions, historico, Conversas, pdf e outros), por isso não corri a compilação completa da app nem o ecrã em si: os passos manuais abaixo são o teste real.

10 PASSOS DE TESTE MANUAL (telemóvel)
1. Abre o separador Agente. A barra do topo mostra o estado e "Parar tudo". Desliza a página: a barra fica sempre visível.
2. Confirma o cartão: "Hoje: X de Y", a janela e "a enviar agora", "fora da janela" ou "fila em pausa".
3. Toca em "Parar tudo". Em menos de 2 segundos a barra fica vermelha com "Tudo parado" e o cartão diz "fila em pausa".
4. Toca em "Retomar tudo" e confirma. Volta ao normal.
5. No chat do agente escreve "Abre o repositório". A app muda para o Repositório. Volta ao Agente: a conversa continua lá.
6. Escreve "Mostra-me o lead <número>". A app vai ao Agente, abre o filtro Todos, abre o dossier desse lead e leva-te até ele.
7. Escreve "Atualiza os dados". O ecrã atualiza sem mudar de separador.
8. Escreve "Entrega a fila ao agente". Aparece a janela "Entregar N leads ao agente?". Toca em Cancelar: nada é entregue.
9. Repete o pedido e toca em Entregar. Aparece o aviso de leads entregues e o agente passa a ter os leads na fila.
10. Noutro telemóvel (ou pedindo ao agente "pausa os envios") muda o estado: em até 10 segundos a barra do Agente mostra "Fila em pausa". Se desligares os dados e tocares em "Parar tudo", deve aparecer o aviso vermelho "NÃO consegui parar".
