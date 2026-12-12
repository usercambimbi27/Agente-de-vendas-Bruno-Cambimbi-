// LIGACAO DAS ETAPAS: liga todas as etapas (B, C, D, E, A) uma unica vez, com valores seguros,
// e define como se completam. Depois desta migracao, o que o dono ligar ou desligar no Perfil fica como esta.
//
// Valores escolhidos (so o que envia sem o dono ver continua desligado):
//  - envios a leads com aprovacao do dono: continuam a exigir aprovacao (fch_supervisionado, pos-venda, propostas);
//  - esc_email_ativo fica desligado (precisa de SMTP configurado); resp_materiais_auto fica desligado
//    (o agente sugere materiais, o envio automatico e escolha do dono).
const VERSAO = 'etapas_ligadas_v1';

const LIGADAS = Object.freeze({
  // Etapa B: seguranca do numero
  seg_ativo: true,
  seg_aquecimento_ativo: true,
  seg_monitor_ativo: true,
  seg_variacao_ativo: true,
  seg_limites_ativo: true,
  seg_dias_ativos: [1, 2, 3, 4, 5, 6], // segunda a sabado (a prospeccao ja corria ao sabado)
  // Etapa C: fechar
  fch_ativo: true,
  fch_agenda_ativo: true,
  fch_objecoes_ativo: true,
  // Etapa D: gerir
  ger_ativo: true,
  ger_relatorio_whatsapp: true,
  // Etapa E: escalar
  esc_ativo: true,
  esc_ordenar_por_score: true,
  esc_hora_ativo: true,
  esc_posvenda_ativo: true,
  // Etapa A: mais respostas
  resp_ativo: true,
  resp_followup_ativo: true,
  resp_audio_ativo: true,
  resp_materiais_ativo: true,
  resp_qualificacao_ativo: true,
  // Gestão de leads
  lead_ativo: true,
});

/** 'AAAA-MM-DD' (hora de Luanda) do primeiro envio ja feito, para o aquecimento nao recomecar num numero que ja esta em uso. */
async function inicioDoAquecimento(db, tz) {
  const { rows } = await db(
    "SELECT to_char((min(created_at) AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS d FROM messages WHERE direction='out'", [tz || 'Africa/Luanda']);
  return rows[0] && rows[0].d ? rows[0].d : null;
}

async function ligarTodas({ db, getSettings, setSetting, tz }) {
  if (process.env.SEM_LIGAR_ETAPAS === '1') return { feito: false, motivo: 'SEM_LIGAR_ETAPAS' }; // so para testes que partem de tudo desligado
  const s = await getSettings();
  if (s[VERSAO] === true) return { feito: false };
  const novo = { ...LIGADAS };
  if (!s.seg_aquecimento_inicio) {
    const d = await inicioDoAquecimento(db, tz);
    if (d) novo.seg_aquecimento_inicio = d;
  }
  for (const [k, v] of Object.entries(novo)) await setSetting(k, v);
  await setSetting(VERSAO, true);
  return { feito: true, chaves: Object.keys(novo).length };
}

module.exports = { VERSAO, LIGADAS, ligarTodas, inicioDoAquecimento };
