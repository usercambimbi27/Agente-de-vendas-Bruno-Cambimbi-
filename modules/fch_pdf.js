// Gerador minimo de PDF (A4, so texto, Helvetica padrao do PDF). Sem dependencias.
// Porque nao uma biblioteca: a proposta e so texto e tabela simples; assim o Railway nao ganha
// nenhuma dependencia nova (nada que possa falhar no build) e o resultado e totalmente testavel.
'use strict';

// Larguras da Helvetica (AFM), em milesimos de em, para os caracteres ASCII 32..126.
const W = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
  1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
  333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];

const SUBST = { '“': '"', '”': '"', '‘': "'", '’': "'", '–': '-', '—': '-', '…': '...', '\u00a0': ' ', '•': '-' };
function limpar(s) {
  let o = '';
  for (const ch of String(s)) {
    const c = SUBST[ch] !== undefined ? SUBST[ch] : ch;
    for (const x of c) {
      const code = x.codePointAt(0);
      o += code === 10 ? '\n' : code < 32 ? ' ' : code <= 255 ? x : '?';
    }
  }
  return o;
}
function larguraChar(ch) {
  const c = ch.charCodeAt(0);
  if (c >= 32 && c <= 126) return W[c - 32];
  return 556; // letras acentuadas: largura da base (aprox.)
}
function largura(txt, size, bold) {
  let w = 0;
  for (const ch of txt) w += larguraChar(ch);
  return (w / 1000) * size * (bold ? 1.07 : 1);
}
function quebrar(txt, size, bold, maxW) {
  const out = [];
  for (const par of limpar(txt).split('\n')) {
    let linha = '';
    for (const palavra of par.split(/ +/).filter(Boolean)) {
      let p = palavra;
      while (largura(p, size, bold) > maxW) { // palavra maior que a linha: corta
        let k = p.length;
        while (k > 1 && largura(p.slice(0, k), size, bold) > maxW) k--;
        if (linha) { out.push(linha); linha = ''; }
        out.push(p.slice(0, k));
        p = p.slice(k);
      }
      const t = linha ? linha + ' ' + p : p;
      if (largura(t, size, bold) <= maxW) linha = t;
      else { out.push(linha); linha = p; }
    }
    out.push(linha);
  }
  return out;
}
const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

// doc: { titulo, subtitulo, linhasTopo: [txt], contexto, itens: [{nome, descricao, qtd, preco, subtotal}], total, notas: [txt], formatar(n) }
function gerarPdf(doc) {
  const PW = 595, PH = 842, M = 50, CW = PW - 2 * M;
  const paginas = [];
  let ops = [];
  let y = PH - M;
  const nova = () => { if (ops.length) paginas.push(ops.join('\n')); ops = []; y = PH - M; };
  const texto = (t, x, yy, size, bold, cor) => {
    ops.push(`${(cor || [0, 0, 0]).join(' ')} rg BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(2)} ${yy.toFixed(2)} Td (${esc(limpar(t))}) Tj ET`);
  };
  const linhaH = (yy, cor) => ops.push(`${cor.join(' ')} RG 0.8 w ${M} ${yy.toFixed(2)} m ${PW - M} ${yy.toFixed(2)} l S`);
  const garantir = (h) => { if (y - h < M + 40) nova(); };
  const par = (t, size, bold, opts = {}) => {
    const lh = size * 1.4;
    for (const l of quebrar(t, size, bold, (opts.largura || CW))) {
      garantir(lh);
      y -= lh;
      texto(l, (opts.x || M), y, size, bold, opts.cor);
    }
  };
  const verde = [0.05, 0.4, 0.2];
  par(doc.titulo || 'Proposta', 22, true, { cor: verde });
  if (doc.subtitulo) par(doc.subtitulo, 12, false, { cor: [0.3, 0.3, 0.3] });
  y -= 6; linhaH(y, verde); y -= 8;
  for (const l of doc.linhasTopo || []) par(l, 10.5, false);
  if (doc.contexto) { y -= 8; par('Contexto', 12, true, { cor: verde }); par(doc.contexto, 10.5, false); }

  y -= 12;
  par('Proposta', 12, true, { cor: verde });
  y -= 4;
  const cx = { nome: M, qtd: M + 300, un: M + 345, sub: M + 430 };
  garantir(30);
  y -= 14;
  texto('Item', cx.nome, y, 9.5, true, [0.3, 0.3, 0.3]);
  texto('Qtd', cx.qtd, y, 9.5, true, [0.3, 0.3, 0.3]);
  texto('Preço unit.', cx.un, y, 9.5, true, [0.3, 0.3, 0.3]);
  texto('Subtotal', cx.sub, y, 9.5, true, [0.3, 0.3, 0.3]);
  y -= 4; linhaH(y, [0.7, 0.7, 0.7]);
  for (const it of doc.itens || []) {
    const nome = quebrar(it.nome, 10.5, true, 280);
    const desc = it.descricao ? quebrar(it.descricao, 9.5, false, 280) : [];
    garantir(nome.length * 14.5 + desc.length * 13 + 14);
    y -= 15;
    const topo = y;
    nome.forEach((l, i) => { if (i) y -= 14.5; texto(l, cx.nome, y, 10.5, true); });
    texto(String(it.qtd), cx.qtd, topo, 10.5, false);
    texto(doc.formatar(it.preco), cx.un, topo, 10, false);
    texto(doc.formatar(it.subtotal), cx.sub, topo, 10, true);
    for (const l of desc) { y -= 13; texto(l, cx.nome, y, 9.5, false, [0.35, 0.35, 0.35]); }
    y -= 6; linhaH(y, [0.88, 0.88, 0.88]);
  }
  garantir(40);
  y -= 22;
  texto('Total', cx.un - 20, y, 12, true);
  texto(doc.formatar(doc.total), cx.sub, y, 12, true, verde);
  y -= 8;
  for (const n of doc.notas || []) { y -= 4; par(n, 9.5, false, { cor: [0.3, 0.3, 0.3] }); }
  nova();

  // montagem dos objetos
  const objs = [];
  const add = (s) => { objs.push(Buffer.from(s, 'latin1')); return objs.length; };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('PAGES');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const ids = [];
  for (const conteudo of paginas) {
    const stream = Buffer.from(conteudo, 'latin1');
    const cid = objs.length + 1;
    objs.push(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, 'latin1'), stream, Buffer.from('\nendstream', 'latin1')]));
    const pid = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${cid} 0 R >>`);
    ids.push(pid);
  }
  objs[1] = Buffer.from(`<< /Type /Pages /Kids [${ids.map((i) => i + ' 0 R').join(' ')}] /Count ${ids.length} >>`, 'latin1');
  const partes = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offs = [];
  let pos = partes[0].length;
  objs.forEach((o, i) => {
    offs.push(pos);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]);
    partes.push(b);
    pos += b.length;
  });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) xref += String(o).padStart(10, '0') + ' 00000 n \n';
  xref += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  partes.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(partes);
}

module.exports = { gerarPdf, quebrar, largura, limpar };
