process.env.TZ = process.env.TZ || 'Africa/Luanda';

const express = require('express');
const cron = require('node-cron');
const { Pool } = require('pg');

// ---------------------------------------------------------------- config
const C = {
  port: process.env.PORT || 3000,
  dbUrl: process.env.DATABASE_URL,
  wahaUrl: (process.env.WAHA_URL || '').replace(/\/$/, ''),
  wahaKey: process.env.WAHA_API_KEY || '',
  session: process.env.WAHA_SESSION || 'default',
  groqKey: process.env.GROQ_API_KEY || '',
  model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  appToken: process.env.APP_TOKEN || '',
  hookKey: process.env.WEBHOOK_KEY || '',
  origin: process.env.ALLOWED_ORIGIN || '*',
  dailyLimit: parseInt(process.env.DAILY_LIMIT || '20', 10),
  intervalMin: parseInt(process.env.SEND_INTERVAL_MIN || '15', 10),
  winStart: process.env.WINDOW_START || '09:00',
  winEnd: process.env.WINDOW_END || '13:50',
  notifyNumber: process.env.NOTIFY_NUMBER || '',
  testNumber: normalizePhone(process.env.TEST_NUMBER || process.env.NOTIFY_NUMBER || ''),
  tz: process.env.TZ,
};

const pool = new Pool({ connectionString: C.dbUrl });
const db = (text, params) => pool.query(text, params);

// ---------------------------------------------------------------- defaults
const DEFAULT_SALES_PROMPT = `Es o assistente virtual de vendas da KwanzaTECH, uma empresa de desenvolvimento de software de Huambo e Luanda, Angola.
Objectivo: conversar com empresarios que receberam a nossa mensagem de prospeccao, perceber o negocio deles e convidar para uma consulta gratuita.
Metodo (SPIN Selling): primeiro percebe a Situacao do negocio, depois descobre Problemas, mostra as Implicacoes de nao os resolver e deixa que a pessoa diga o Beneficio de os resolver. Faz UMA pergunta de cada vez.
Regras:
- Portugues de Angola, mensagens curtas (maximo 3 frases), naturais, sem formalidade excessiva.
