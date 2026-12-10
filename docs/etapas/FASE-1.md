FASE 1 - CONTROLO DO ENVIO (só backend, Railway)

FICHEIROS (substituir no repositório do backend)
backend/server.js            COMPLETO, substitui o atual
backend/package.json         COMPLETO, só acrescenta o script "test" (nenhuma dependência nova)
backend/test/e2e.test.js     NOVO (teste de ponta a ponta; não corre no deploy)

VARIÁVEIS DE AMBIENTE
Nenhuma nova no Railway. WINDOW_START, WINDOW_END, DAILY_LIMIT e SEND_INTERVAL_MIN continuam a existir e passam a ser o valor por defeito: quando o agente usa set_schedule, o valor guardado na base de dados tem prioridade.
Só para correr o teste num computador (nunca no Railway): TEST_DATABASE_URL, uma ligação Postgres com permissão para criar bases de dados. O teste cria uma base temporária pz_test_xxxx e apaga-a no fim.

COMO PUBLICAR
1. No repositório do backend, substitui server.js e package.json e acrescenta test/e2e.test.js.
2. O Railway faz o deploy sozinho. As migrações correm no arranque e são idempotentes: nova tabela audit_log, nova coluna messages.counts_in_limit. O estado cancelled não precisa de migração.
3. Confirma em /health que responde {"ok":true}.

O QUE FICOU IMPLEMENTADO (secção A)
Ferramentas novas do agente: pause_queue, resume_queue, cancel_lead, restore_lead, cancel_pending, stop_everything, resume_everything, send_message, set_schedule, get_audit.
Rotas novas (todas atrás de x-app-token): GET /api/audit, POST /api/control/stop, POST /api/control/resume.
/api/status agora também devolve queue_paused, window_start, window_end e interval_min (os campos antigos mantêm-se). /api/report inclui a janela, o intervalo e fila_em_pausa.
Guardas: nunca envia a opted_out nem cancelled (também nas rotas e ferramentas antigas send_now e POST /api/leads/:id/send, e nas respostas automáticas); valida o número; ações em massa pedem confirmação.

DECISÕES QUE TOMEI (diz-me se preferes diferente)
1. Confirmação: a ferramenta devolve needs_confirmation e só executa com confirm:true numa volta posterior à que mostrou o resumo, e só se a mensagem do dono tiver uma palavra de confirmação (sim, confirmo, pode, ok...) e nenhuma de recusa (não, espera...). Fica em memória durante 10 minutos; se o Railway reiniciar, pede-se de novo.
2. Rascunho da IA: se send_message não tiver text, o rascunho é sempre mostrado ao dono antes de enviar (não há como o servidor saber o que é "ambíguo").
3. "Enviar a mais de 1 lead": acrescentei o parâmetro lead_ids (máximo 10). Se algum for cancelado ou opted_out, esse é recusado e os restantes seguem após confirmação.
4. cancel_lead só cancela leads pendentes. restore_lead só restaura cancelados (um opted_out nunca volta).
5. count_in_limit:true faz uma mensagem manual contar para o limite diário (coluna messages.counts_in_limit). Por defeito não conta.
6. POST /api/control/stop e /resume existem para o botão "Parar tudo" da Fase 2: não passam pela IA, por isso atuam de imediato.
7. resume_everything liga sempre as respostas automáticas, mesmo que estivessem desligadas antes do stop.
8. A mensagem de despedida a quem pede para sair (STOP) continua a ser enviada, mesmo com "Parar tudo".

LIMITE DO TESTE
O teste do backend cobre pausar, cancelar, enviar fora do horário, guardas, parar tudo e auditoria (10 verificações passaram, em Node 22; o Railway usa Node 20, o teste só usa node:test). A transcrição de voz vive numa server function da app, por isso o teste dela entra na Fase 3 (está marcado como "todo" no ficheiro).

10 PASSOS DE TESTE MANUAL (no separador Agente, pelo telemóvel)
1. Escreve "Pausa os envios". O agente confirma. Pergunta "como está a fila?" e ele deve dizer que está em pausa. Nesta janela horária nenhum lead pendente deve ser enviado.
2. Escreve "Retoma os envios". Na próxima janela e intervalo, o agendador volta a enviar o lead mais antigo.
3. Escreve "Cancela os pendentes". Ele mostra quantos são e pede confirmação. Ainda nada foi cancelado.
4. Responde "Sim, confirmo". Os pendentes passam a cancelled. Confirma na lista de leads.
5. Escreve "Restaura o lead <número>". Esse lead volta a pending.
6. Fora da janela (por exemplo às 22:00) escreve "Envia agora ao lead <número>: Olá, tem 5 minutos?". Chega ao WhatsApp, aparece na conversa como manual e o contador de enviados hoje não sobe.
7. Pede o envio a um lead cancelado ou que pediu para sair. O agente deve recusar e explicar porquê.
8. Escreve "Janela das 08:00 às 18:00 e limite 30". Executa logo. Depois "limite 100": pede confirmação.
9. Escreve "Para tudo". Envios e respostas automáticas ficam suspensos; o estado mostra auto_reply desligado e fila em pausa. "Retoma tudo" volta a ligar.
10. Escreve "O que fizeste hoje?". O agente lista as ações (pausa, cancelamentos, envio manual, mudança de janela...), tiradas de GET /api/audit.
