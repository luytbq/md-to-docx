import { Document, Packer, Paragraph, TextRun, HeadingLevel, Bookmark,
         AlignmentType, BorderStyle, ShadingType, LevelFormat, LevelSuffix, Header, Footer, PageNumber,
         Tab, TabStopType, SectionType, TableOfContents } from 'docx';
import { makeRuns } from '../parser/inline.js';
import { slugify } from '../parser/slug.js';
import { mdTable } from './table.js';
import { codeBlock } from './code.js';
import { imageBlock } from './image.js';
import { mermaidBlockParagraphs } from './mermaid.js';
import { resolveVar } from '../config.js';

const HL = [null, HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3,
            HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];

const PAGE_SIZES = { A4: [11906, 16838], Letter: [12240, 15840] };

// Options from a `<!-- @toc … -->` directive. `levels` is a heading-style range for the
// field's \o switch ("1-3", or a single number N meaning "1-N"); `hyperlink` (default on)
// makes each entry click-to-jump. Anything else warns and is ignored.
function tocOpts(block, warnings) {
  const opts = block.opts ?? {};
  let levels = '1-3';
  let hyperlink = true;
  for (const [key, val] of Object.entries(opts)) {
    if (key === 'levels') {
      const m = String(val).match(/^([1-6])(?:-([1-6]))?$/);
      if (m && (!m[2] || Number(m[1]) <= Number(m[2]))) levels = m[2] ? `${m[1]}-${m[2]}` : `1-${m[1]}`;
      else warnings.push({ type: 'toc', message: `invalid @toc value "levels=${val}" (expected N or N-M within 1-6)` });
    } else if (key === 'hyperlink') {
      if (/^(false|no|0)$/i.test(String(val))) hyperlink = false;
      else if (!/^(true|yes|1)$/i.test(String(val)))
        warnings.push({ type: 'toc', message: `invalid @toc value "hyperlink=${val}" (expected true/false)` });
    } else {
      warnings.push({ type: 'toc', message: `unknown @toc option "${key}"` });
    }
  }
  return { levels, hyperlink };
}

// Map an align string (center/right/left/justify) to a docx AlignmentType; undefined = inherit (left).
const alignType = a => a === 'center' ? AlignmentType.CENTER
  : a === 'right' ? AlignmentType.RIGHT
  : a === 'left' ? AlignmentType.LEFT
  : a === 'justify' ? AlignmentType.JUSTIFIED : undefined;

function blank(cfg) {
  return new Paragraph({ children: [new TextRun({ text: '', font: cfg.body.font })], spacing: { after: 40 } });
}


function numberingConfig(reference, start, cfg) {
  return {
    reference,
    levels: [
      { level: 0, format: LevelFormat.DECIMAL, text: '%1.', start, alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: cfg.list.indentDXA, hanging: Math.round(cfg.list.indentDXA / 2) } } } },
      { level: 1, format: LevelFormat.LOWER_LETTER, text: '%2.', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: cfg.list.indentDXA * 2, hanging: Math.round(cfg.list.indentDXA / 2) } } } },
    ],
  };
}

// ── Heading numbering ────────────────────────────────────────────────────────
// Resolve cfg.heading.numbering: clamp from/to to [1,6] (warn on out-of-range),
// and disable numbering when from > to (warn). A numbered heading at level L maps to
// abstract-numbering level `L - from` (0-based); the counter is continuous across the
// whole document (one shared instance) so deeper levels auto-reset under Word's rules.
function resolveHeadingNumbering(hn, warnings) {
  if (!hn.enabled) return { enabled: false };
  const clamp = (raw, name, fallback) => {
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n) || n < 1 || n > 6) {
      warnings.push({ type: 'heading-numbering', message: `heading.numbering.${name}=${raw} out of range [1,6]; clamped` });
      return Number.isFinite(n) ? Math.min(6, Math.max(1, n)) : fallback;
    }
    return n;
  };
  const from = clamp(hn.from, 'from', 1);
  const to   = clamp(hn.to, 'to', 6);
  if (from > to) {
    warnings.push({ type: 'heading-numbering', message: `heading.numbering.from (${from}) > to (${to}); numbering disabled` });
    return { enabled: false };
  }
  return { enabled: true, from, to };
}

// Build the docx multilevel numbering config (one DECIMAL level per numbered depth):
// %1, %1.%2, %1.%2.%3 … with an optional trailing dot and the chosen suffix. The level
// style pins indent to 0 so the heading text stays flush (no list-style hanging indent).
function headingNumberingConfig(hn, num) {
  const suffix = hn.separator === 'tab' ? LevelSuffix.TAB
               : hn.separator === 'none' ? LevelSuffix.NOTHING : LevelSuffix.SPACE;
  const levels = [];
  for (let k = 0; k <= num.to - num.from; k++) {
    const text = Array.from({ length: k + 1 }, (_, j) => `%${j + 1}`).join('.') + (hn.trailingDot ? '.' : '');
    levels.push({ level: k, format: LevelFormat.DECIMAL, text, alignment: AlignmentType.LEFT, suffix,
      style: { paragraph: { indent: { left: 0, hanging: 0 } } } });
  }
  return { reference: 'heading', levels };
}

// ── Running header/footer (3 zones + tokens) ─────────────────────────────────

// Expand a zone string into TextRuns: {page}/{pages} become page-number fields, every
// other {var} resolves through the document variables (e.g. {doc.title}, {date}); an
// unresolved token and ordinary text stay literal.
function runningRuns(text, runOpts, vars) {
  const out = [];
  for (const part of String(text).split(/(\{[a-zA-Z_][\w.]*\})/g)) {
    if (part === '') continue;
    const tok = /^\{([a-zA-Z_][\w.]*)\}$/.exec(part);
    if (!tok)                    { out.push(new TextRun({ ...runOpts, text: part })); continue; }
    if (tok[1] === 'page')       { out.push(new TextRun({ ...runOpts, children: [PageNumber.CURRENT] })); continue; }
    if (tok[1] === 'pages')      { out.push(new TextRun({ ...runOpts, children: [PageNumber.TOTAL_PAGES] })); continue; }
    const v = resolveVar(vars, tok[1]);
    out.push(new TextRun({ ...runOpts, text: v !== undefined ? String(v) : part }));
  }
  return out;
}

// Build a header/footer paragraph: left zone at the start, center after a center tab,
// right after a right tab — the standard 3-zone OOXML layout.
function runningParagraph(zones, cfg, CW, vars) {
  const runOpts = {
    font:  zones.font ?? cfg.footer.font ?? cfg.body.font,
    size:  (Number(zones.size) || cfg.footer.size || cfg.body.size) * 2,
    color: String(zones.color ?? cfg.footer.color ?? cfg.body.color),
  };
  const children = [];
  if (zones.left)   children.push(...runningRuns(zones.left, runOpts, vars));
  if (zones.center) children.push(new TextRun({ children: [new Tab()] }), ...runningRuns(zones.center, runOpts, vars));
  if (zones.right)  children.push(new TextRun({ children: [new Tab()] }), ...runningRuns(zones.right, runOpts, vars));
  const border = zones.border_top    ? { top:    { style: BorderStyle.SINGLE, size: 4, color: cfg.table.border } }
               : zones.border_bottom ? { bottom: { style: BorderStyle.SINGLE, size: 4, color: cfg.table.border } }
               : undefined;
  return new Paragraph({
    tabStops: [{ type: TabStopType.CENTER, position: Math.round(CW / 2) }, { type: TabStopType.RIGHT, position: CW }],
    ...(border ? { border } : {}),
    children,
  });
}

// Drop exactly the FIRST blank block immediately following a heading (gated by
// skipHeading) or a pagebreak (always), AND the FIRST blank block immediately
// BEFORE a pagebreak (always). The second+ consecutive blank is kept in each
// direction, so an author who deliberately adds vertical space still gets it.
export function dropBlankAroundBreaks(blocks, skipHeading) {
  const out = [];
  let prevType = null;
  for (const b of blocks) {
    // drop 1 blank AFTER heading (gated) or pagebreak (always)
    if (b.type === 'blank' &&
        ((prevType === 'heading' && skipHeading) || prevType === 'pagebreak')) {
      prevType = 'blank';   // mark as consumed → the next blank survives
      continue;
    }
    // drop 1 blank BEFORE pagebreak (always)
    if (b.type === 'pagebreak' && out.length && out[out.length - 1].type === 'blank') {
      out.pop();
    }
    out.push(b);
    prevType = b.type;
  }
  return out;
}

export async function buildDocument(blocks, cfg, { baseDir, keepMermaidText = false, splitTall = false, header = null, footer = null, vars = {} } = {}) {
  const warnings = [];
  blocks = dropBlankAroundBreaks(blocks, cfg.heading.skipBlankAfter);
  const PAGE = PAGE_SIZES[cfg.page.size] ?? PAGE_SIZES.A4;
  const mg = typeof cfg.page.margin === 'object' ? cfg.page.margin
    : { top: cfg.page.margin, right: cfg.page.margin, bottom: cfg.page.margin, left: cfg.page.margin };
  const MG = { top: Math.round(mg.top * 567), right: Math.round(mg.right * 567), bottom: Math.round(mg.bottom * 567), left: Math.round(mg.left * 567) };
  const CW = PAGE[0] - MG.left - MG.right;

  const children = [];
  let hasMermaid = false;
  let hasTallMermaid = false;
  let hasToc = false;

  // Pre-pass: assign a bookmark id to each heading, map slug → id (GitHub-style dedupe: -1, -2…).
  // ctx carries the anchorMap (for resolving `[text](#heading)` links) and the warnings sink to makeRuns.
  const anchorMap = {};
  { const seen = {}; let n = 0;
    for (const b of blocks) {
      if (b.type !== 'heading') continue;
      let slug = slugify(b.text);
      if (seen[slug] != null) { seen[slug]++; slug = `${slug}-${seen[slug]}`; } else seen[slug] = 0;
      b.anchorId = `_h${n++}`;
      anchorMap[slug] = b.anchorId;
    }
  }
  const ctx = { anchorMap, warnings, vars, baseDir };

  // Heading numbering (native Word multilevel). `num.enabled` gates everything; a numbered
  // heading at level L gets `numbering: { reference: 'heading', level: L - num.from }`.
  const num = resolveHeadingNumbering(cfg.heading.numbering, warnings);
  let prevNumberedLevel = null;

  // The document title is not auto-rendered; `cfg.title` only feeds the `{title}`
  // header/footer token. A visible title is just normal body content the author writes.

  // Each separate numbered list needs its own instance so it restarts at 1 (a shared reference keeps counting up).
  // A list stays continuous across blank lines, nested bullets and code fenced inside an item; any
  // other content block (paragraph, heading, hr, table, unindented code, image) breaks it.
  // A list whose first top-level item is written as N (N > 1) starts counting at N, as in
  // CommonMark; docx sets the start per reference, so each distinct N gets its own reference.
  const RESETS_NUMBERING = b => !['numbered', 'blank', 'bullet'].includes(b.type) && b.listLevel == null;
  let numInstance = 0;
  let inNumberedList = false;
  let numRef = 'number';
  const numStarts = new Set();

  // Collapse hard page breaks onto the next renderable block so the break rides
  // on real content instead of an empty paragraph (which renders as a blank line
  // atop the new page). `blank` blocks are skipped (they land at the end of the
  // previous page, never carry the break), so the flag lands on the next real
  // content block. A trailing page break (only blanks / nothing after it) is
  // dropped — no empty page. Consecutive page breaks collapse to one.
  const renderBlocks = [];
  { let pendingBreak = false;
    for (const b of blocks) {
      if (b.type === 'pagebreak') { pendingBreak = true; continue; }
      if (pendingBreak && b.type !== 'blank') { b.pageBreakBefore = true; pendingBreak = false; }
      renderBlocks.push(b);
    }
  }

  // ── Skip page numbering on the first N "pages" ───────────────────────────────
  // `skip_on_first_page` on @header/@footer accepts a bool (=1) or an integer N. The
  // numbered body then starts after the N-th explicit page break (@pagebreak), split
  // into its own Word section: the leading section carries no header/footer (fully
  // blank, incl. borders) and the body section restarts page numbering at 1. N counts
  // page-break-delimited segments, not rendered pages — content that overflows onto extra
  // pages without an explicit break stays in the same segment. With fewer than N breaks we
  // fall back to a Word title-page (blanks page 1 only, no restart) and warn.
  const parseSkip = z => {
    if (!z) return 0;
    const v = z.skip_on_first_page;
    if (v === true || v === 'true') return 1;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const skipN = Math.max(parseSkip(header), parseSkip(footer));
  const breakBlocks = renderBlocks.filter(b => b.pageBreakBefore === true);
  const effSkipN = Math.min(skipN, breakBlocks.length);
  if (skipN >= 1 && effSkipN >= 1) {
    const boundary = breakBlocks[effSkipN - 1];
    boundary.pageBreakBefore = false;   // the section break itself starts the new page
    boundary._isSectionBoundary = true;
  }
  if (skipN >= 1 && effSkipN < skipN)
    warnings.push({ type: 'skip-pages', message: `skip_on_first_page=${skipN} needs ${skipN} @pagebreak boundary(ies) to restart numbering; found ${breakBlocks.length} — ${effSkipN >= 1 ? `skipping the first ${effSkipN}` : 'blanking the first page only (no renumber)'}` });

  let splitIndex = -1;
  for (const b of renderBlocks) {
    if (b._isSectionBoundary) splitIndex = children.length;
    if (RESETS_NUMBERING(b)) inNumberedList = false;

    if (b.type === 'heading') {
      const h = cfg.heading.h[b.level];
      const hAlign = h.align === 'center' ? AlignmentType.CENTER : h.align === 'right' ? AlignmentType.RIGHT : undefined;
      const hRuns = makeRuns(b.text, { bold: h.bold, italics: h.italic, color: h.color, size: h.size * 2 }, cfg, ctx);
      const hPara = { heading: HL[b.level], children: b.anchorId ? [new Bookmark({ id: b.anchorId, children: hRuns })] : hRuns };
      if (hAlign) hPara.alignment = hAlign;
      if (b.pageBreakBefore) hPara.pageBreakBefore = true;
      if (num.enabled && b.level >= num.from && b.level <= num.to) {
        const expectedMax = prevNumberedLevel == null ? num.from : prevNumberedLevel + 1;
        if (b.level > expectedMax)
          warnings.push({ type: 'heading-numbering', message: `h${b.level} "${b.text}" skips a level (no intervening h${expectedMax}); Word will show gaps like 1.0.1` });
        prevNumberedLevel = b.level;
        hPara.numbering = { reference: 'heading', level: b.level - num.from };
      }
      children.push(new Paragraph(hPara));

    } else if (b.type === 'paragraph') {
      const align = b.align || cfg.body.align;   // per-paragraph @style align overrides the document-wide body.align default
      const pAlign = alignType(align);
      const pPara = { children: makeRuns(b.text, {}, cfg, ctx), spacing: cfg.body.spacing };
      if (pAlign) pPara.alignment = pAlign;
      if (b.pageBreakBefore) pPara.pageBreakBefore = true;
      children.push(new Paragraph(pPara));

    } else if (b.type === 'quote') {
      const q = cfg.quote;
      const base = { italics: q.italic, color: q.color };
      const border = q.borderColor ? { left: { style: BorderStyle.SINGLE, size: q.borderSize, color: q.borderColor, space: 8 } } : undefined;
      b.paras.forEach((text, pi) => {
        const opts = { children: makeRuns(text, base, cfg, ctx), indent: { left: q.indentDXA }, spacing: q.spacing };
        if (border) opts.border = border;
        if (q.fill) opts.shading = { fill: q.fill, type: ShadingType.CLEAR };
        if (pi === 0 && b.pageBreakBefore) opts.pageBreakBefore = true;
        children.push(new Paragraph(opts));
      });

    } else if (b.type === 'bullet') {
      children.push(new Paragraph({ numbering: { reference: 'bullet', level: b.indent }, children: makeRuns(b.text, {}, cfg, ctx), spacing: cfg.list.spacing, alignment: alignType(cfg.body.align), pageBreakBefore: b.pageBreakBefore }));

    } else if (b.type === 'numbered') {
      if (!inNumberedList) {
        numInstance++; inNumberedList = true;
        numRef = b.indent === 0 && b.num > 1 ? `number-${b.num}` : 'number';
        if (numRef !== 'number') numStarts.add(b.num);
      }
      children.push(new Paragraph({ numbering: { reference: numRef, level: b.indent, instance: numInstance }, children: makeRuns(b.text, {}, cfg, ctx), spacing: cfg.list.spacing, alignment: alignType(cfg.body.align), pageBreakBefore: b.pageBreakBefore }));

    } else if (b.type === 'codeblock') {
      if (b.lang === 'mermaid') {
        hasMermaid = true;
        const { paras, tall } = mermaidBlockParagraphs(b.code, cfg, { CW, PAGE, MG }, splitTall, keepMermaidText, warnings, b.pageBreakBefore, b.opts);
        if (tall) hasTallMermaid = true;
        children.push(...paras, blank(cfg));
      } else {
        const indentLeft = b.listLevel != null ? cfg.list.indentDXA * (b.listLevel + 1) : undefined;
        children.push(...codeBlock(b.lang, b.code, cfg, b.pageBreakBefore, indentLeft), blank(cfg));
      }

    } else if (b.type === 'image') {
      children.push(...imageBlock(b, cfg, CW, baseDir, warnings, ctx, b.pageBreakBefore));

    } else if (b.type === 'table') {
      children.push(mdTable(b, cfg, CW, ctx, b.pageBreakBefore), blank(cfg));

    } else if (b.type === 'toc') {
      hasToc = true;
      const { levels, hyperlink } = tocOpts(b, warnings);
      // A TableOfContents is not a Paragraph, so it can't carry pageBreakBefore itself —
      // a collapsed @pagebreak lands on an empty paragraph pushed just before it.
      if (b.pageBreakBefore) children.push(new Paragraph({ children: [], pageBreakBefore: true }));
      children.push(new TableOfContents('Table of Contents', { hyperlink, headingStyleRange: levels }));

    } else if (b.type === 'hr') {
      children.push(new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: cfg.table.border } }, spacing: { before: 120, after: 120 }, children: [new TextRun('')], pageBreakBefore: b.pageBreakBefore }));

    } else {
      children.push(blank(cfg));
    }
  }

  const headingStyles = cfg.heading.h.slice(1).map((h, i) => ({
    id: `Heading${i + 1}`, name: `Heading ${i + 1}`, basedOn: 'Normal', next: 'Normal', quickFormat: true,
    run: { font: cfg.heading.font, size: h.size * 2, bold: h.bold, italics: h.italic, color: h.color },
    paragraph: { spacing: h.spacing, outlineLevel: i },
  }));

  // Word renders TOC entries with its built-in TOC1..9 styles (theme font — mismatched
  // with the document body). Override the levels we can emit so entries follow the body
  // font/size, with a growing left indent per level and tight line spacing.
  const tocStyles = !hasToc ? [] : Array.from({ length: 6 }, (_, i) => ({
    id: `TOC${i + 1}`, name: `toc ${i + 1}`, basedOn: 'Normal', next: 'Normal',
    run: { font: cfg.body.font, size: cfg.body.size * 2, color: cfg.body.color },
    paragraph: { spacing: { line: 240, lineRule: 'auto', before: 40, after: 40 }, indent: { left: 200 * i } },
  }));

  const bullets = Array.isArray(cfg.list.bullets) ? cfg.list.bullets : ['•', '◦', '▪'];

  // Running header/footer. A `@header`/`@footer` directive (3 zones + tokens) wins;
  // otherwise legacy `cfg.footer.pageNumber` renders a right-aligned page number.
  if (footer && footer.page_number && !footer.left && !footer.center && !footer.right) footer.right = '{page}';
  const emptyPara = () => new Paragraph({ children: [] });
  const footerZones = footer ?? (cfg.footer.pageNumber ? { right: '{page}' } : null);
  const mkHeader = () => new Header({ children: [runningParagraph(header, cfg, CW, vars)] });
  const mkFooter = () => new Footer({ children: [runningParagraph(footerZones, cfg, CW, vars)] });

  const basePage = { size: { width: PAGE[0], height: PAGE[1] }, margin: MG };
  let sectionsOpt;
  if (splitIndex > 0) {
    // Two sections: blank front matter, then the numbered body restarting at page 1.
    const bodyHF = {};
    if (header)      bodyHF.headers = { default: mkHeader() };
    if (footerZones) bodyHF.footers = { default: mkFooter() };
    sectionsOpt = [
      { properties: { type: SectionType.NEXT_PAGE, page: basePage }, children: children.slice(0, splitIndex) },
      { properties: { type: SectionType.NEXT_PAGE, page: { ...basePage, pageNumbers: { start: 1 } } }, children: children.slice(splitIndex), ...bodyHF },
    ];
  } else {
    // Single section. When skip was requested but couldn't be split (too few page
    // breaks), fall back to a Word title-page that blanks only the first page.
    const titlePage = skipN >= 1;
    let headersOpt, footersOpt;
    if (header) {
      headersOpt = { default: mkHeader() };
      if (titlePage) headersOpt.first = new Header({ children: [emptyPara()] });
    }
    if (footerZones) {
      footersOpt = { default: mkFooter() };
      if (titlePage) footersOpt.first = new Footer({ children: [emptyPara()] });
    }
    sectionsOpt = [{
      properties: { page: basePage, ...(titlePage ? { titlePage: true } : {}) },
      children,
      ...(headersOpt ? { headers: headersOpt } : {}),
      ...(footersOpt ? { footers: footersOpt } : {}),
    }];
  }

  const doc = new Document({
    // The library can't compute page numbers, so a TOC ships as a dirty field;
    // updateFields makes Word offer to populate it on open. Only set when a TOC
    // exists, so ordinary documents don't trigger the prompt.
    ...(hasToc ? { features: { updateFields: true } } : {}),
    numbering: {
      config: [
        {
          reference: 'bullet',
          levels: bullets.map((ch, i) => ({
            level: i, format: LevelFormat.BULLET, text: ch, alignment: AlignmentType.LEFT,
            style: { run: { font: cfg.body.font }, paragraph: { indent: { left: cfg.list.indentDXA * (i + 1), hanging: Math.round(cfg.list.indentDXA / 2) } } },
          })),
        },
        numberingConfig('number', 1, cfg),
        ...[...numStarts].map(n => numberingConfig(`number-${n}`, n, cfg)),
        ...(num.enabled ? [headingNumberingConfig(cfg.heading.numbering, num)] : []),
      ],
    },
    styles: {
      default: { document: { run: { font: cfg.body.font, size: cfg.body.size * 2, color: cfg.body.color }, paragraph: { spacing: { line: cfg.body.spacing.line, lineRule: cfg.body.spacing.lineRule } } } },
      paragraphStyles: [
        ...headingStyles,
        ...tocStyles,
        {
          id: 'CodeBlock', name: 'Code Block', basedOn: 'Normal', next: 'Normal',
          run: { font: cfg.code.font, size: cfg.code.size * 2, color: cfg.code.color },
          paragraph: { shading: { fill: cfg.code.fill, type: ShadingType.CLEAR }, spacing: cfg.code.spacing, indent: { left: cfg.code.indentDXA, right: cfg.code.indentDXA } },
        },
        {
          id: 'MermaidCodeBlock', name: 'Mermaid Code Block', basedOn: 'Normal', next: 'Normal',
          run: { font: cfg.mermaidCode.font, size: cfg.mermaidCode.size * 2, color: cfg.mermaidCode.color },
          paragraph: { shading: { fill: cfg.mermaidCode.fill, type: ShadingType.CLEAR }, spacing: cfg.code.spacing, indent: { left: cfg.code.indentDXA, right: cfg.code.indentDXA } },
        },
      ],
    },
    sections: sectionsOpt,
  });

  const buffer = await Packer.toBuffer(doc);
  return { buffer, warnings, meta: { hasMermaid, hasTallMermaid } };
}
