// TEMPORARIO (apagar depois de usar): leitura SO DE LEITURA das conversas para analisar o modelo de vendas.
// Protegido por EXPORT_KEY (variavel de ambiente, aleatoria). Esconde telefones. Sem a chave certa responde 404.
const crypto = require('node:crypto');

const mascarar = (t) => String(t == null ? '' : t).replace(/\+?\d[\d\s-]{7,}\d/g, '***');
const fone = (p) => (p ? '***' + String(p).slice(-3) : null);

module.exports = function montar(app, { pool }) {
  app.get('/export/conversas', async (req, res) => {
    const key = process.env.EXPORT_KEY || '';
    const given = String(req.query.k || '');
    const ok = key.length >= 32 && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
    if (!ok) return res.sendStatus(404);
    const c = await pool.connect();
    try {
      await c.query('BEGIN READ ONLY');
      const q = async (sql, p) => (await c.query(sql, p)).rows;
      const out = { gerado_em: new Date().toISOString() };
      out.leads_por_status = await q('SELECT status, count(*)::int n FROM leads GROUP BY 1 ORDER BY 2 DESC');
      out.leads_por_interesse = await q("SELECT coalesce(interest,'(sem)') interest, count(*)::int n FROM leads GROUP BY 1 ORDER BY 2 DESC");
      out.leads_por_etapa = await q("SELECT coalesce(stage,'(sem)') stage, count(*)::int n FROM leads GROUP BY 1 ORDER BY 2 DESC");
      out.mensagens = await q("SELECT direction, coalesce(source,'(sem)') source, count(*)::int n FROM messages GROUP BY 1,2 ORDER BY 1,3 DESC");
      out.resposta = (await q(`SELECT
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m WHERE m.lead_id=l.id AND m.direction='out'))::int AS contactados,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m WHERE m.lead_id=l.id AND m.direction='in'))::int AS responderam FROM leads l`))[0];
      const settings = await q("SELECT key, value FROM settings WHERE key IN ('sales_prompt','tone','auto_reply','window_start','window_end','daily_limit','interval_min')");
      out.settings = Object.fromEntries(settings.map((s) => [s.key, s.value]));
      out.followups = await q('SELECT estado, n, count(*)::int AS qtd FROM resp_followups GROUP BY 1,2 ORDER BY 1,2');
      out.responderam_depois_de_followup = (await q(`SELECT count(DISTINCT f.lead_id)::int AS n FROM resp_followups f
        WHERE f.estado='enviado' AND EXISTS (SELECT 1 FROM messages m WHERE m.lead_id=f.lead_id AND m.direction='in' AND m.created_at > f.enviado_em)
        AND NOT EXISTS (SELECT 1 FROM messages m2 WHERE m2.lead_id=f.lead_id AND m2.direction='in' AND m2.created_at < f.enviado_em)`))[0].n;
      out.alertas = (await q(`SELECT a.kind, a.reason, a.seen, to_char(a.created_at,'YYYY-MM-DD HH24:MI') quando, l.name, l.business
        FROM alerts a LEFT JOIN leads l ON l.id=a.lead_id ORDER BY a.id`)).map((a) => ({ ...a, reason: mascarar(a.reason) }));
      const leads = await q(`SELECT l.id, l.name, l.business, l.phone, l.status, l.interest, l.stage, l.qualificacao, l.memory, l.agent_paused
        FROM leads l WHERE EXISTS (SELECT 1 FROM messages m WHERE m.lead_id=l.id AND m.direction='in') ORDER BY l.id`);
      const ids = leads.map((l) => l.id);
      const msgs = ids.length ? await q("SELECT lead_id, direction, coalesce(source,'') source, body, to_char(created_at AT TIME ZONE 'Africa/Luanda','YYYY-MM-DD HH24:MI') quando FROM messages WHERE lead_id = ANY($1) AND direction IN ('in','out') ORDER BY lead_id, id", [ids]) : [];
      out.conversas = leads.map((l) => ({
        id: l.id, nome: l.name, negocio: l.business, tel: fone(l.phone), status: l.status, interesse: l.interest, etapa: l.stage,
        pausado: l.agent_paused, qualificacao: l.qualificacao, dossier: mascarar(l.memory),
        mensagens: msgs.filter((m) => m.lead_id === l.id).map((m) => ({ q: m.quando, de: m.direction === 'in' ? 'LEAD' : 'NOS:' + m.source, t: mascarar(m.body) })),
      }));
      const semResposta = await q(`SELECT l.id, l.name, l.business, l.status,
        (SELECT body FROM messages m WHERE m.lead_id=l.id AND m.direction='out' ORDER BY m.id LIMIT 1) AS primeira
        FROM leads l WHERE EXISTS (SELECT 1 FROM messages m WHERE m.lead_id=l.id AND m.direction='out')
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.lead_id=l.id AND m.direction='in') ORDER BY random() LIMIT 20`);
      out.primeiras_sem_resposta = semResposta.map((s) => ({ id: s.id, nome: s.name, negocio: s.business, status: s.status, texto: mascarar(s.primeira) }));
      out.primeiras_por_frase = (await q(`WITH p AS (SELECT DISTINCT ON (lead_id) lead_id, body FROM messages WHERE direction='out' ORDER BY lead_id, id)
        SELECT left(body, 140) AS inicio, count(*)::int AS enviadas,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m WHERE m.lead_id=p.lead_id AND m.direction='in'))::int AS responderam
        FROM p GROUP BY 1 ORDER BY 2 DESC LIMIT 15`)).map((r) => ({ ...r, inicio: mascarar(r.inicio) }));
      await c.query('ROLLBACK');
      res.json(out);
    } catch (e) {
      try { await c.query('ROLLBACK'); } catch { /* ignora */ }
      res.status(500).json({ erro: e.message });
    } finally {
      c.release();
    }
  });
};
