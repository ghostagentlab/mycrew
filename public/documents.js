// Makes the Word, Excel, PowerPoint and PDF files the AI project manager writes. She sends the content; the page turns it
// into a file here, in the browser, so it costs nothing on the server. The libraries load only when they're needed.
const loaded = {};
const script = (src) => loaded[src] ||= new Promise((ok, no) => {
  const s = document.createElement("script");
  s.src = src; s.onload = ok; s.onerror = () => { delete loaded[src]; no(new Error("Couldn't load " + src)); };
  document.head.append(s);
});

// ---------- Simple Markdown -> blocks ----------
// Inline: **bold**, *italic*, [text](https://link) -> [{text, bold, italic, link}]
function runs(s) {
  return s.split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/).filter(Boolean).map((x) => {
    const link = x.match(/^\[([^\]]+)\]\((.+)\)$/);
    if (link) return { text: link[1], link: link[2] };
    if (/^\*\*.+\*\*$/.test(x)) return { text: x.slice(2, -2), bold: true };
    if (/^\*.+\*$/.test(x)) return { text: x.slice(1, -1), italic: true };
    return { text: x };
  });
}
function blocks(text) {
  const out = [], lines = text.split("\n");
  let para = [];
  const flush = () => { if (para.length) out.push({ type: "p", runs: runs(para.join(" ")) }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trimEnd();
    let m;
    if ((m = s.match(/^(#{1,4})\s+(.*)$/))) { flush(); out.push({ type: "h", level: m[1].length, runs: runs(m[2]) }); }
    else if ((m = s.match(/^(\s*)(?:[-*]|(\d+)[.)])\s+(.*)$/))) { flush(); out.push({ type: "li", depth: Math.min(2, Math.floor(m[1].length / 2)), number: !!m[2], first: m[2] === "1", runs: runs(m[3]) }); }
    else if ((m = s.match(/^\s*!\[([^\]]*)\]\(file:([a-f0-9]+)\)\s*$/))) { flush(); out.push({ type: "img", caption: m[1], id: m[2] }); }
    else if (s.trim().startsWith("|")) {
      flush();
      const rows = [];
      for (; i < lines.length && lines[i].trim().startsWith("|"); i++) {
        const cells = lines[i].trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells.map(runs));
      }
      i--;
      const width = Math.max(...rows.map((r) => r.length));
      out.push({ type: "table", rows: rows.map((r) => [...r, ...Array(width - r.length).fill([])]) });
    } else if (!s.trim()) flush();
    else para.push(s.trim());
  }
  flush();
  return out;
}

// A project picture as PNG, whatever kind it was. null = it was deleted.
async function picture(id) {
  const img = new Image();
  img.src = `/api/files/${id}/view`;
  try { await img.decode(); } catch { return null; }
  const scale = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement("canvas");
  c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return { url: c.toDataURL("image/png"), width: c.width, height: c.height };
}
const fit = (p, w, h) => { const s = Math.min(1, w / p.width, h / p.height); return { width: Math.round(p.width * s), height: Math.round(p.height * s) }; };
const bytesOf = (dataUrl) => Uint8Array.from(atob(dataUrl.split(",")[1]), (c) => c.charCodeAt(0));

// ---------- Makers ----------
const MAKE = {
  async word(d) {
    await script("/vendor/docx.js");
    const D = window.docx, text = (rs, o = {}) => rs.map((r) => {
      const t = new D.TextRun({ text: r.text, bold: r.bold || o.bold, italics: r.italic, ...(r.link ? { style: "Hyperlink" } : {}) });
      return r.link ? new D.ExternalHyperlink({ link: r.link, children: [t] }) : t;
    });
    const H = [D.HeadingLevel.HEADING_1, D.HeadingLevel.HEADING_2, D.HeadingLevel.HEADING_3, D.HeadingLevel.HEADING_4], children = [];
    let list = 0;
    for (const b of blocks(d.content)) {
      if (b.type === "h") children.push(new D.Paragraph({ heading: H[b.level - 1], spacing: { before: 240, after: 100 }, children: text(b.runs) }));
      if (b.type === "p") children.push(new D.Paragraph({ spacing: { after: 140 }, children: text(b.runs) }));
      if (b.type === "li") {
        if (b.number && b.first) list++;
        children.push(new D.Paragraph({ children: text(b.runs), spacing: { after: 60 }, ...(b.number ? { numbering: { reference: "n", level: b.depth, instance: list } } : { bullet: { level: b.depth } }) }));
      }
      if (b.type === "table") {
        children.push(new D.Table({ width: { size: 100, type: D.WidthType.PERCENTAGE }, rows: b.rows.map((r, i) => new D.TableRow({ tableHeader: !i, children: r.map((c) =>
          new D.TableCell({ margins: { top: 60, bottom: 60, left: 100, right: 100 }, ...(i ? {} : { shading: { fill: "E8EEF4" } }), children: [new D.Paragraph({ children: text(c, { bold: !i }) })] })) })) }), new D.Paragraph({}));
      }
      if (b.type === "img") {
        const p = await picture(b.id);
        if (p) children.push(new D.Paragraph({ children: [new D.ImageRun({ type: "png", data: bytesOf(p.url), transformation: fit(p, 600, 700) })] }));
        if (p && b.caption) children.push(new D.Paragraph({ spacing: { after: 160 }, children: [new D.TextRun({ text: b.caption, italics: true, size: 18, color: "666666" })] }));
      }
    }
    return D.Packer.toBlob(new D.Document({
      styles: { default: { document: { run: { font: "Calibri", size: 22 } } } },
      numbering: { config: [{ reference: "n", levels: [0, 1, 2].map((level) => ({ level, format: D.LevelFormat.DECIMAL, text: `%${level + 1}.`, style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } } })) }] },
      sections: [{ children }],
    }));
  },

  async excel(d) {
    await script("/vendor/exceljs.js");
    const book = new window.ExcelJS.Workbook();
    book.calcProperties.fullCalcOnLoad = true;      // formulas are worked out when it's opened
    for (const s of d.sheets) {
      const ws = book.addWorksheet(s.name, { views: [{ state: "frozen", ySplit: 1 }] });
      for (const r of s.rows) ws.addRow(r.map((v) => (typeof v === "string" && v.startsWith("=") ? { formula: v.slice(1) } : v)));
      ws.getRow(1).font = { bold: true };
      ws.columns.forEach((c, i) => { c.width = Math.min(60, Math.max(10, ...s.rows.map((r) => String(r[i] ?? "").length + 2))); });
    }
    return new Blob([await book.xlsx.writeBuffer()]);
  },

  async powerpoint(d) {
    await script("/vendor/pptxgen.js");
    const p = new window.PptxGenJS();
    p.layout = "LAYOUT_WIDE";      // 13.33 x 7.5 inches
    p.theme = { headFontFace: "Calibri", bodyFontFace: "Calibri" };
    for (const [i, s] of d.slides.entries()) {
      const slide = p.addSlide(), first = !i && s.bullets.length <= 3 && !s.picture;       // the cover
      if (first) slide.background = { color: "14283A" };
      slide.addText(s.title, first ? { x: 0.8, y: 2, w: 11.7, h: 2, fontSize: 44, bold: true, color: "FFFFFF", valign: "bottom" } : { x: 0.6, y: 0.35, w: 12.1, h: 0.9, fontSize: 30, bold: true, color: "14283A" });
      const pic = s.picture ? await picture(s.picture) : null, wide = pic ? 6.2 : 12.1;
      if (first) { if (s.bullets.length) slide.addText(s.bullets.join("\n"), { x: 0.8, y: 4.2, w: 11.7, h: 1.8, fontSize: 20, color: "A9CBE5", valign: "top" }); }
      else if (s.bullets.length) slide.addText(s.bullets.map((b) => ({ text: b, options: { bullet: true, breakLine: true, paraSpaceAfter: 8 } })), { x: 0.6, y: 1.5, w: wide, h: 5.4, fontSize: 20, color: "333333", valign: "top", fit: "shrink" });
      if (pic) {
        const w = s.bullets.length ? 5.6 : 12.1, size = fit({ width: pic.width, height: pic.height }, w * 96, 5.4 * 96);
        slide.addImage({ data: pic.url, x: s.bullets.length ? 7.1 : (13.33 - size.width / 96) / 2, y: 1.5, w: size.width / 96, h: size.height / 96 });
      }
      if (s.notes) slide.addNotes(s.notes);
    }
    return p.write({ outputType: "blob" });
  },

  async pdf(d) {
    await script("/vendor/pdfmake.js");
    await script("/vendor/pdfmake-fonts.js");
    const text = (rs) => rs.map((r) => ({ text: r.text, bold: r.bold, italics: r.italic, ...(r.link ? { link: r.link, color: "#1f5f8b", decoration: "underline" } : {}) })), content = [];
    for (const b of blocks(d.content)) {
      if (b.type === "h") content.push({ text: text(b.runs), bold: true, fontSize: [20, 15, 13, 12][b.level - 1], margin: [0, content.length ? 14 : 0, 0, 6] });
      if (b.type === "p") content.push({ text: text(b.runs), margin: [0, 0, 0, 8] });
      if (b.type === "li") {
        const kind = b.number ? "ol" : "ul", last = content.at(-1), item = { text: text(b.runs), margin: [b.depth * 14, 0, 0, 3] };
        if (last?.[kind] && !b.first) last[kind].push(item); else content.push({ [kind]: [item], margin: [0, 0, 0, 8] });
      }
      if (b.type === "table") content.push({ margin: [0, 4, 0, 12], layout: "lightHorizontalLines", table: { headerRows: 1, widths: b.rows[0].map(() => "*"), body: b.rows.map((r, i) => r.map((c) => ({ text: text(c), bold: !i }))) } });
      if (b.type === "img") {
        const p = await picture(b.id);
        if (p) content.push({ image: p.url, ...fit(p, 515, 600), margin: [0, 6, 0, 4] });
        if (p && b.caption) content.push({ text: b.caption, italics: true, fontSize: 9, color: "#666666", margin: [0, 0, 0, 10] });
      }
    }
    const pdf = window.pdfMake.createPdf({ pageSize: "A4", pageMargins: [40, 50, 40, 50], defaultStyle: { fontSize: 11, lineHeight: 1.25 }, content,
      footer: (n, all) => ({ text: `${n} / ${all}`, alignment: "center", fontSize: 8, color: "#888888", margin: [0, 16, 0, 0] }) });
    return pdf.getBlob();
  },
};

// Takes a waiting document, makes it and saves it to Files. false = another open page is already on it.
async function makeDocument(id) {
  const r = await fetch(`/api/drafts/${id}/take`, { method: "POST" });
  if (!r.ok) return false;
  const d = await r.json();
  if (d.busy) return false;
  try {
    const saved = await fetch(`/api/drafts/${id}`, { method: "PUT", body: await MAKE[d.kind](d) });
    if (!saved.ok) throw new Error((await saved.json().catch(() => ({}))).error || "couldn't save it");
  } catch (e) {
    console.error("document", d.name, e);
    await fetch(`/api/drafts/${id}/failed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ why: String(e.message || e) }) });
  }
  return true;
}
