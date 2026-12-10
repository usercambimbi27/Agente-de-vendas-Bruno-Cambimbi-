INDICAÇÕES: O AGENTE SABE LIDAR COM CONTACTOS QUE UM LEAD LHE PASSA

O QUE FAZ
Quando um lead diz "fala com o meu sócio, o número é 923 555 111", o agente:
1. Agradece ao lead e diz que vai contactar a pessoa.
2. Guarda a pessoa como novo lead, ligada a quem a indicou (e com a nota "sócio indicado por Rui (Padaria Sol)").
3. Escreve a primeira mensagem a dizer que foi o Rui quem sugeriu falar com ela, sem inventar o que o Rui disse, com uma pergunta aberta e uma saída fácil ("se não fizer sentido, diga-me").
4. Contacta a pessoa logo, como pediste, e avisa-te com um alerta "Nova indicação" (na app e no WhatsApp do dono). A ação fica no registo de auditoria como "referral".
Se o lead indicar alguém sem dar o número, o agente pede o número na resposta.

QUANDO NÃO CONTACTA LOGO (fica criado e à frente da fila)
- Respostas automáticas desligadas, fila em pausa (incluindo "Parar tudo"), fora da janela de envio ou limite diário atingido. Quando as condições voltarem, a indicação sai antes dos outros leads da fila.
- A mensagem de apresentação já fica escrita; o alerta diz o motivo.

GUARDAS
- O número tem de ter sido escrito pelo próprio lead nas mensagens dele. Se a IA inventar ou completar um número, é ignorado.
- Nunca contacta quem já pediu para sair ou foi cancelado (avisa-te). Se o número já existe na base, não duplica nem volta a contactar. A mesma indicação repetida não gera novo alerta.
- No máximo 3 indicações por resposta. O número do próprio lead ou o teu são ignorados.
- Conta para o limite diário (como a prospeção). Em modo teste (o teu número de teste) nunca contacta ninguém: só diz, na mensagem [teste], o que detetou.

FICHEIROS (cumulativos: substituem os da Fase 2)
backend/server.js, backend/test/e2e.test.js, app/src/components/Agente.tsx (só o rótulo "Nova indicação" no alerta).
Variáveis novas: nenhuma. Duas colunas novas na tabela leads (referred_by, referral_note) criadas sozinhas no arranque.

CORREÇÃO QUE FIZ NO CAMINHO
O "hoje" do contador de enviados e do limite diário começava às 02:00 em Luanda em vez de às 00:00 (conversão de data no Postgres). Só se notava entre as 00:00 e as 02:00. Corrigi em todos os sítios.

O QUE VERIFIQUEI E O QUE NÃO
- Backend: 12 verificações passam, incluindo 9 casos de indicação (válida, repetida, número inventado, lead que pediu para sair, número do próprio, máximo de 3, fila em pausa, ordem na fila, modo teste).
- Não testei com o modelo real da Groq: nos testes a Groq é simulada. A deteção depende de o gpt-oss seguir a instrução nova; por isso o teste real abaixo (passos 1 a 3) é importante.
- Não trata cartões de contacto do WhatsApp partilhados: só números escritos em texto.

DECISÕES QUE TOMEI
- "Contactar logo" respeita o "Parar tudo", a janela e o limite diário, porque contactar um desconhecido de madrugada ou com tudo parado seria pior para ti. Se preferires ignorar a janela, diz-me.
- A pessoa indicada recebe uma mensagem sem ter dado autorização; por isso a mensagem é curta, identifica quem indicou e tem saída fácil.

10 PASSOS DE TESTE
1. Publica o backend (Railway) e a app (Netlify).
2. Do teu número de teste, escreve ao agente: "Fala com o meu sócio Paulo, o número é 923 000 111." Deves receber a resposta de agradecimento e a mensagem [teste] com "indicações detetadas (nada enviado)". Ninguém é contactado.
3. Com um amigo como lead (que já recebeu uma mensagem), pede-lhe que responda a indicar o número de outro amigo. Esse segundo amigo recebe a mensagem a mencionar o primeiro.
4. No separador Agente aparece o alerta "Nova indicação" e recebes o aviso no WhatsApp do dono.
5. Pergunta ao agente "mostra o lead <número do segundo amigo>": o dossier mostra "indicado_por".
6. Repete a indicação do mesmo número: não há novo lead, nem nova mensagem, nem novo alerta.
7. Indica o número de um lead que pediu para sair: o alerta diz que não foi contactado.
8. Escreve "Para tudo" e repete com um número novo: o lead é criado mas não é contactado; o alerta explica porquê.
9. Escreve "Retoma tudo": na próxima janela de envio, a indicação sai antes dos outros leads.
10. Pergunta "O que fizeste hoje?": aparece a ação "referral" com quem indicou quem.
