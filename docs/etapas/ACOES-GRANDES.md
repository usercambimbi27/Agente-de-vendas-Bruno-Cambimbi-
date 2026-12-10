AÇÕES GRANDES: MAIS TEMPO EM VEZ DE FALHAR NO LIMITE DE TOKENS

O PROBLEMA
A Groq deixa cada modelo gastar cerca de 8.000 tokens por minuto. Um pedido ao agente pesa por volta de 3.900 tokens só em instruções e ferramentas, e um comando faz várias voltas. Um pedido como "envia a prospeção aos leads do Moxico" passava o limite e aparecia o erro 429.

O QUE MUDOU (tudo em backend/server.js)
1. Pedidos ao modelo com ritmo. Cada pedido espera a sua vez dentro de um orçamento por minuto (7.500 tokens por modelo). Se a Groq responder 429, o backend espera o tempo que ela indica e repete; se o 120b estiver cheio, passa para o 20b (os dois são GPT-OSS e têm limites separados). Erros do próprio pedido (400) falham logo, sem repetir. Pedidos grandes são encolhidos (resultados de ferramentas e histórico antigo) para caberem.
2. Prioridades. O dono e as respostas a leads passam à frente do trabalho em segundo plano, que só pode usar 60% do orçamento. Se o dono esperar mais de 40 segundos, recebe um aviso claro ("tenta daqui a N segundos") em vez do erro técnico.
3. Ações grandes em segundo plano. Nova ferramenta bulk_outreach: para pedidos com mais de 5 leads, o agente mostra o resumo e a previsão e pede confirmação. Depois põe os leads pendentes que contêm o texto (nome, ramo ou nota, por exemplo "Moxico") à frente da fila e escreve-lhes as mensagens aos poucos, uma de cada vez, ao ritmo que os tokens permitem. O envio continua a seguir o ritmo seguro do WhatsApp (janela, limite diário e intervalo), com estes leads primeiro. Novas ferramentas: job_status (progresso) e cancel_job (cancela e tira os leads da frente).
4. Trabalho que sobrevive a reinícios (fica na base de dados), pára quando a fila está em pausa ou com "Parar tudo", e fica no registo de auditoria.
5. Cada volta do agente ficou mais leve: histórico de 6 mensagens (antes 10), resultados de ferramentas até 6.000 caracteres (antes 14.000), respostas limitadas e raciocínio "low" do GPT-OSS.

VARIÁVEIS DE AMBIENTE (opcionais, no Railway)
GROQ_TPM          orçamento de tokens por minuto de cada modelo (por defeito 7500; sobe se tiveres um plano pago com limite maior)
GROQ_MAX_WAIT_S   segundos que o dono espera antes do aviso (por defeito 40; se a Netlify cortar as funções aos 26 s, põe 20)

DECISÕES E LIMITES (diz-me se preferes diferente)
- bulk_outreach não envia: prepara e põe à frente. O ritmo do WhatsApp (20 por dia, janela, intervalo de 15 minutos, configurável) protege o número. Para 50 leads, a previsão diz-te quantos dias leva.
- Os leads são encontrados por texto no nome, ramo, rascunho ou mensagem. Não existe um campo "província"; se o Moxico só estiver na tua cabeça e não nos dados, não os apanha.
- Cada pedido ao agente continua a pesar cerca de 3.900 tokens, por isso comandos normais continuam a ser cerca de 2 por minuto. Se isto ainda for pouco, o passo seguinte é enviar só as ferramentas relevantes a cada pedido (não fiz).
- O 20b falha mais em ferramentas do que o 120b. Só entra quando o 120b está cheio.
- Na app não há ecrã das ações em segundo plano: pergunta ao agente "como vai a ação?".

O QUE VERIFIQUEI
14 verificações do backend passam (Groq simulada). Cobrem: espera com retry-after, troca de modelo, erro 400 sem repetir, erro 500, aviso ao dono, prioridade do dono, orçamento por minuto, encolher pedidos grandes, e o ciclo completo de bulk_outreach (confirmação, só pendentes, ritmo, fila em pausa, ordem de envio, cancelar, falha de um lead).
NÃO testei com a Groq real: o formato do 429 (cabeçalho retry-after) e os limites separados por modelo vêm da mensagem de erro que me mostraste e da documentação, mas só o uso real confirma.

TESTE MANUAL
1. Publica o backend. 2. Escreve "Envia a mensagem de prospeção para os leads do Moxico". O agente mostra quantos leads são e a previsão e pede confirmação. 3. Responde "Sim, confirmo". 4. Pergunta "Como vai a ação?": vês as mensagens a ficar prontas. 5. Enquanto corre, fala com o agente (por exemplo "relatório de hoje"): responde sem erro. 6. Nos envios seguintes, os leads do Moxico saem primeiro. 7. "Pára tudo": a preparação pára. "Retoma tudo": continua. 8. "Cancela a ação": os leads saem da frente. 9. Se o limite da Groq for atingido, já não aparece o erro 429: aparece o aviso para tentar daqui a alguns segundos, ou a ação simplesmente demora mais.
