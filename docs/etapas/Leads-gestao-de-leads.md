# INTEGRACAO.md - Gestão de leads (prefixo lead_)

Nada do `server.js` foi reescrito. Tudo o que é novo está em `modules/lead.js` e liga-se com **11 substituições de texto** (10 no `server.js`, 1 no `modules/etapas.js`). Fazer pela ordem; cada "Procura" aparece **uma só vez** no ficheiro. A etapa **não cria tabelas**: usa `leads`, `messages`, `ger_etiquetas`, `ger_notas`, `ger_tarefas`, `fch_propostas` e `seg_bloqueio`.

## 1. Ficheiros novos (copiar tal e qual, pasta `backend/`)

- `modules/lead.js` - o módulo (5 ferramentas)
- `test/lead.puro.test.js` - testes sem base de dados
- `test/lead.e2e.test.js` - teste com PostgreSQL real

## 2. `server.js` e `modules/etapas.js`

### 1. Carregar o módulo

Ficheiro: `server.js`

Procura exatamente:

```js
const esc = require('./modules/esc'); // Etapa E (Escalar)
```

Substitui por:

```js
const esc = require('./modules/esc'); // Etapa E (Escalar)
const lead = require('./modules/lead'); // Gestão de leads (lead_)
```

### 2. Migração (fim do initDb)

Ficheiro: `server.js`

Procura exatamente:

```js
  await resp.migrate(db); // etapa A (resp_)
```

Substitui por:

```js
  await resp.migrate(db); // etapa A (resp_)
  await lead.migrate(db); // Gestão de leads (lead_): sem tabelas novas; liga a etapa na primeira vez
```

### 3. Inicializar o módulo (a seguir ao bloco do token da app)

Ficheiro: `server.js`

Procura exatamente:

```js
// ---- Etapa C (Fechar)
```

Substitui por:

```js
// ---- Gestão de leads (lead_)
lead.init({ db, pool, C, getSettings, setSetting, audit, confirmGate, normalizePhone, blockedReason, raiseAlert, groq });

// ---- Etapa C (Fechar)
```

### 4. Registar as ferramentas

Ficheiro: `server.js`

Procura exatamente:

```js
TOOLS.push(...resp.TOOLS); // etapa A (resp_)
```

Substitui por:

```js
TOOLS.push(...resp.TOOLS); // etapa A (resp_)
TOOLS.push(...lead.TOOLS); // Gestão de leads (lead_)
```

### 5. Despachar no toolImpl (ramo default)

Ficheiro: `server.js`

Procura exatamente:

```js
      if (_r !== undefined) return _r;
```

Substitui por:

```js
      if (_r !== undefined) return _r;
      const _l = await lead.toolImpl(name, a, ctx); // Gestão de leads: undefined = não é desta etapa
      if (_l !== undefined) return _l;
```

### 6. Grupo de ferramentas (TOOL_GROUPS)

Ficheiro: `server.js`

Procura exatamente:

```js
  esc_: /pontua|melhor(es)? (hora|lead)|a\/?b|teste|variante|e-?mail|p[oó]s-?venda|ganho|avalia|treino|cliente ideal|escalar|indica[cç]|feedback|hora/i,
```

Substitui por:

```js
  esc_: /pontua|melhor(es)? (hora|lead)|a\/?b|teste|variante|e-?mail|p[oó]s-?venda|ganho|avalia|treino|cliente ideal|escalar|indica[cç]|feedback|hora/i,
  lead_: /pesquis|encontra|procura|duplicad|junta|import|lista de leads|estado do lead|quente|frio|ganho|perdido|edita/i,
```

### 7. toolsFor: tratar o grupo lead_ com lead_ativo (substituir a função inteira)

Ficheiro: `server.js`

Procura exatamente:

```js
function toolsFor(s, texto, extra) {
  return TOOLS.filter((t) => {
    const n = t.function.name;
    const g = Object.keys(TOOL_GROUPS).find((p) => n.startsWith(p));
    if (!g) return true;
    if (extra && extra.has(g) && (g === 'fch_' ? s.fch_ativo : g === 'ger_' ? s.ger_ativo : g === 'resp_' ? s.resp_ativo : s.esc_ativo)) return true; // pedido pelo agente
    const ativo = g === 'fch_' ? s.fch_ativo : g === 'ger_' ? s.ger_ativo : g === 'resp_' ? s.resp_ativo : s.esc_ativo;
    return (ativo || /ativ|ligar|liga |desliga/i.test(texto)) && TOOL_GROUPS[g].test(texto);
  });
}
```

Substitui por:

```js
function toolsFor(s, texto, extra) {
  const ligada = (g) => (g === 'fch_' ? s.fch_ativo : g === 'ger_' ? s.ger_ativo : g === 'resp_' ? s.resp_ativo : g === 'lead_' ? s.lead_ativo : s.esc_ativo);
  return TOOLS.filter((t) => {
    const n = t.function.name;
    const g = Object.keys(TOOL_GROUPS).find((p) => n.startsWith(p));
    if (!g) return true;
    if (extra && extra.has(g) && ligada(g)) return true; // pedido pelo agente
    return (ligada(g) || /ativ|ligar|liga |desliga/i.test(texto)) && TOOL_GROUPS[g].test(texto);
  });
}
```

### 8. pedir_ferramentas: lista válida

Ficheiro: `server.js`

Procura exatamente:

```js
    if (!['fch_', 'ger_', 'esc_', 'resp_'].includes(g)) return { error: 'grupo invalido' };
```

Substitui por:

```js
    if (!['fch_', 'ger_', 'esc_', 'resp_', 'lead_'].includes(g)) return { error: 'grupo invalido' };
```

### 9. pedir_ferramentas: enum do schema

Ficheiro: `server.js`

Procura exatamente:

```js
enum: ['fch_', 'ger_', 'esc_', 'resp_']
```

Substitui por:

```js
enum: ['fch_', 'ger_', 'esc_', 'resp_', 'lead_']
```

### 10. pedir_ferramentas: descrição

Ficheiro: `server.js`

Procura exatamente:

```js
resp_ (mais respostas: follow-ups, materiais, qualificacao, audio). Depois chama
```

Substitui por:

```js
resp_ (mais respostas: follow-ups, materiais, qualificacao, audio), lead_ (gestao de leads: pesquisar, estado, editar, importar, juntar duplicados). Depois chama
```

### 11. Prompt do agente (secção ETAPAS)

Ficheiro: `server.js`

Procura exatamente:

```js
- Escalar (esc_): pontuacao e melhor hora para a fila, e-mail, testes A/B e pos-venda.
```

Substitui por:

```js
- Escalar (esc_): pontuacao e melhor hora para a fila, e-mail, testes A/B e pos-venda.
- Gestao de leads (lead_): pesquisar leads, mudar o estado (quente, morno, frio, ganho, perdido, pausado), editar, importar texto colado e juntar duplicados. Importar nao envia nada; as operacoes em massa pedem confirmacao.
```

### 12. Ligar a etapa nas instalações novas (modules/etapas.js)

Ficheiro: `modules/etapas.js`

Procura exatamente:

```js
  resp_qualificacao_ativo: true,
```

Substitui por:

```js
  resp_qualificacao_ativo: true,
  // Gestão de leads
  lead_ativo: true,
```

## 3. Notas importantes

- **AUDITED_TOOLS: não acrescentar.** O módulo regista ele próprio a auditoria (`audit('agent', ...)`) das 4 ferramentas que alteram dados (`lead_alterar_estado`, `lead_editar`, `lead_importar`, `lead_juntar`). Se também as pusesses no `AUDITED_TOOLS`, cada ação ficava registada duas vezes. (O pedido original falava em 3 ferramentas; são 4.)
- **Ligar a etapa na base de dados que já existe.** O `etapas.js` só corre uma vez (`etapas_ligadas_v1`), por isso o passo 11 só liga a etapa em instalações novas. Para a base atual, o `lead.migrate(db)` (passo 2) cria a chave `lead_ativo = true` **só se ela nunca existiu** (`ON CONFLICT DO NOTHING`): se o dono a desligar, fica desligada. Não precisas de terminal nem de SQL.
- **Estados.** `quente`, `morno`, `frio` gravam em `interest`; `ganho` e `perdido` gravam em `interest` e põem `agent_paused = true`; `pausado` só põe `agent_paused = true`. A coluna `status` nunca é alterada por esta etapa. Quem está `opted_out` ou `cancelled` nunca é mexido.
- **Importar não envia.** Os leads novos ficam `pending`; o agendador da fila trata deles, com as guardas de segurança.
- **Juntar.** Fica o lead mais antigo. Se só um dos leads pediu para sair (`opted_out`), o grupo não é junto. Entre os restantes, ganha o estado mais restritivo (opted_out, cancelado, respondeu, enviado, ...). Cada grupo corre numa transacção; o número do lead apagado fica registado numa nota do lead que fica.
- Depois de aplicar, confirma que o ficheiro compila: `node --check server.js`.
