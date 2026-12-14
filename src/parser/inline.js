import { TextRun, ExternalHyperlink, InternalHyperlink, UnderlineType } from 'docx';
import { slugify } from './slug.js';
import { parseArgs, parseStyleOpts } from './directive.js';
import { resolveVar } from '../config.js';

// Inline markdown grammar. Alternatives are tried left-to-right; whichever named group
// participated tells makeRuns which kind of run to emit. The `@style` directive is listed
// FIRST so its `<!-- … -->` delimiters win before `*`/`_`/`` ` `` touch the wrapped text.
// `**`/`__` (bold) are listed before `*`/`_` (italic) so `**x**` reads as bold, not italic.
// The `(?<!\w)…(?!\w)` guards stop `_`/`__` from matching mid-word (e.g. `my_var_name`).
const INLINE_RE = new RegExp([
  /<!--\s*@style(?<styleArgs>[^>]*?)-->(?<styleBody>[\s\S]*?)<!--\s*@?\/style\s*-->/, // @style…/style
  /<mark>(?<markBody>[\s\S]*?)<\/mark>/i,               // <mark>highlight</mark>
  /\*\*(?<boldStars>[^*]+)\*\*/,                          // **bold**
  /(?<!\w)__(?<boldUnders>[^_]+)__(?!\w)/,                // __bold__
  /\*(?<italStars>[^*]+)\*/,                              // *italic*
  /(?<!\w)_(?<italUnders>[^_]+)_(?!\w)/,                  // _italic_
  /`(?<code>[^`]+)`/,                                     // `inline code`
  /\[(?<linkText>[^\]]+)\]\((?<url>https?:\/\/[^)]+)\)/,  // [text](https://…)
  /\[(?<anchorText>[^\]]+)\]\((?<anchor>#[^)]+)\)/,       // [text](#heading)
  /\\(?<escBrace>[{}])/,                                  // \{ \} → literal brace
  /\{(?<var>[a-zA-Z_][\w.]*)\}/,                          // {variable} / {doc.title}
].map(piece => piece.source).join('|'), 'g');

/**
 * Parse inline markdown (bold, italic, code, external + internal links) into a
 * docx TextRun/ExternalHyperlink/InternalHyperlink array.
 *
 * Scans the text for inline tokens; the gaps between tokens become plain runs.
 *
 * @param {string} text
 * @param {object} base   - base TextRun options (size, color, bold, italics) layered onto every run
 * @param {object} cfg    - full config object
 * @param {object} [ctx]  - render context: { anchorMap, warnings }
 *   - anchorMap: slug → bookmark id, for resolving `[text](#heading)` internal links
 *   - warnings:  array collecting `{ type, message }` (e.g. unresolved internal link)
 */
export function makeRuns(text, base = {}, cfg, ctx = {}) {
  const plain = t => new TextRun({ text: t, font: cfg.body.font, ...base });
  if (!text) return [plain('')];

  // `<br>`/`<br/>` → manual line break. Emitted from *plain* text only (not pre-split at the top),
  // so a `<br>` inside an @style span survives — the span is matched as one token first and its
  // body recurses through here. Common in table cells, where a literal newline can't exist.
  const pushPlain = t => {
    t.split(/<br\s*\/?>/i).forEach((seg, i) => {
      if (i > 0) runs.push(new TextRun({ break: 1 }));
      if (seg) runs.push(plain(seg));
    });
  };

  // `<!-- @style args /-->` is a *self-closing* style tag: it styles the rest of the line, no
  // explicit `<!-- /style -->` needed. Rewrite it into the wrapping form (drop the `/`, append a
  // close at the end) so the INLINE_RE `@style` alternative handles it; the recursion on the styled
  // body normalizes any further self-close tags nested inside.
  text = expandSelfCloseStyle(text);

  const runs = [];
  let pos = 0; // index just past the previously emitted slice

  for (const m of text.matchAll(INLINE_RE)) {
    const g = m.groups;
    if (m.index > pos) pushPlain(text.slice(pos, m.index)); // plain text before this token

    const bold = g.boldStars ?? g.boldUnders;
    const italic = g.italStars ?? g.italUnders;
    if (g.styleBody != null)
      // Recurse so markdown inside the styled span still parses; the style opts layer onto base.
      runs.push(...makeRuns(g.styleBody, { ...base, ...parseStyleOpts(parseArgs(g.styleArgs), ctx.warnings) }, cfg, ctx));
    else if (g.markBody != null)
      runs.push(...makeRuns(g.markBody, { ...base, highlight: 'yellow' }, cfg, ctx));
    else if (bold != null)
      runs.push(new TextRun({ text: substituteVars(bold, ctx), font: cfg.body.font, bold: true, ...base }));
    else if (italic != null)
      runs.push(new TextRun({ text: substituteVars(italic, ctx), font: cfg.body.font, italics: true, ...base }));
    else if (g.code != null)
      // Inline code is verbatim — variables inside it are intentionally NOT expanded.
      runs.push(new TextRun({ text: g.code, font: cfg.inlineCode.font, size: (cfg.inlineCode.size || cfg.body.size) * 2, color: cfg.inlineCode.color }));
    else if (g.url != null)
      runs.push(externalLink(substituteVars(g.linkText, ctx), g.url, base, cfg));
    else if (g.escBrace != null)
      runs.push(plain(g.escBrace));
    else if (g.var != null)
      runs.push(plain(resolveVarToken(g.var, m[0], ctx)));
    else
      runs.push(internalLink(substituteVars(g.anchorText, ctx), g.anchor, base, cfg, ctx));

    pos = m.index + m[0].length;
  }
  if (pos < text.length) pushPlain(text.slice(pos));
  return runs;
}

// Rewrite the first self-closing `<!-- @style args /-->` into the wrapping `@style…/style` form,
// with the close appended at the end of the text (style applies to the rest of the line).
function expandSelfCloseStyle(text) {
  const m = text.match(/<!--\s*@style\b([^>]*?)\/-->/i);
  if (!m) return text;
  const open = `<!-- @style ${m[1].trim()} -->`;
  return text.slice(0, m.index) + open + text.slice(m.index + m[0].length) + '<!-- /style -->';
}

// Only these names are variable references. Technical prose is full of other `{name}`
// text (path parameters, topic and log templates), which must print as-is without a warning.
export function isVarName(name) {
  return /^(doc|vars)\./.test(name) || ['date', 'now', 'page', 'pages'].includes(name);
}

// Resolve a `{path}` variable token to its string value. `page`/`pages` are page-number
// fields that only have meaning in a header/footer, so in body text they stay literal.
// An unresolved variable name stays literal and pushes a `var` warning; any other name
// stays literal silently.
function resolveVarToken(name, literal, ctx) {
  if (name === 'page' || name === 'pages') return literal;
  const v = resolveVar(ctx.vars, name);
  if (v !== undefined) return String(v);
  if (isVarName(name)) ctx.warnings?.push({ type: 'var', message: `unknown variable {${name}}` });
  return literal;
}

// Resolve `{var}` references embedded in already-tokenized text (bold/italic spans, link
// labels), where the variable can't be seen as a standalone token. Unknown names stay
// literal (silently — the standalone-token path is responsible for warnings).
function substituteVars(text, ctx) {
  if (!text || text.indexOf('{') === -1) return text;
  return text.replace(/\\([{}])|\{([a-zA-Z_][\w.]*)\}/g, (lit, esc, name) =>
    esc ? esc : (name === 'page' || name === 'pages') ? lit : (resolveVar(ctx.vars, name) ?? lit));
}

// Colored, underlined text used as the clickable label of a link.
function styledLinkRun(label, base, cfg) {
  return new TextRun({ text: label, font: cfg.body.font, color: cfg.link.color, underline: { type: UnderlineType.SINGLE }, ...base });
}

function externalLink(label, url, base, cfg) {
  return new ExternalHyperlink({ link: url, children: [styledLinkRun(label, base, cfg)] });
}

// Resolve `[label](#anchor)` to a heading bookmark. The anchor map is keyed by slug, so try the
// raw key first (when the author already wrote the slug), then slugify(key) (when they wrote the
// heading text). Unresolved → plain text plus a `link` warning.
function internalLink(label, anchorRef, base, cfg, ctx) {
  const key = decodeURIComponent(anchorRef.slice(1)); // drop leading '#', undo %-encoding
  const anchorMap = ctx.anchorMap || {};
  const anchorId = anchorMap[key] || anchorMap[slugify(key)];
  if (anchorId) return new InternalHyperlink({ anchor: anchorId, children: [styledLinkRun(label, base, cfg)] });
  ctx.warnings?.push({ type: 'link', message: `no section found for ${anchorRef}` });
  return new TextRun({ text: label, font: cfg.body.font, ...base });
}
