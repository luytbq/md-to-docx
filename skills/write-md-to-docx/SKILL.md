---
name: write-md-to-docx
description: >-
  Use when authoring or editing Markdown that will be converted to .docx with the md-to-docx
  tool. Covers its directive system (@config / @doc / @header / @footer / @pagebreak / @table / @mermaid / @toc), inline
  & block @style, {doc.*}/{vars.*}/{date} variables, internal #slug links, heading numbering,
  tables, and mermaid. Write to this dialect — not plain Markdown — and verify by running the
  converter and reading its warnings.
---

# Writing Markdown for md-to-docx

md-to-docx is **not** CommonMark. It is a line-by-line parser with an HTML-comment directive
layer. Author to the rules below, then **always run the validation loop** at the end.

Full detail (every config key, default, and unit) is in [`reference.md`](reference.md). This file
is the working cheat-sheet — read `reference.md` when you need a value you don't see here.

## Rule #1 — config lives in directives, NOT YAML frontmatter

There is **no `---` frontmatter**. A leading `---` is parsed as a horizontal rule. All document
config goes in `<!-- @config … -->` / `<!-- @doc … -->` comment blocks (mini-YAML body).

```markdown
<!-- @doc
title: Quarterly Report
author: Finance Team
-->
<!-- @config
page:
  size: A4
  margin: 2
body:
  font: Arial
  size: 11
heading:
  numbering:
    enabled: true
    from: 1
    to: 3
vars:
  version: v1.0
-->
```

`@doc` keys → `{doc.*}` variables. `@config vars:` → `{vars.*}`. Later blocks win on key collision.

**Spacing** — every block type (`body`, `heading` + per-level `h1`…`h6`, `list`, `quote`, `table`,
`code`) takes `line_spacing` (multiple; default `1.5`, but `code`/`table` = `1.0`), `space_before`,
and `space_after` (pt). `heading.line_spacing` is shared by all levels unless a level overrides it.

## Directives

| Directive | Purpose | Example |
|:--|:--|:--|
| `@config` | Document styling/layout (mini-YAML body) | see above |
| `@doc` | Metadata → `{doc.*}` vars (mini-YAML body) | see above |
| `@header` / `@footer` | Running header/footer, 3 zones | `<!-- @footer center="Page {page} of {pages}" skip_on_first_page=true -->` |
| `@pagebreak` | Hard page break | `<!-- @pagebreak -->` |
| `@style` | Inline / block run styling | see below |
| `@table` | Options for the next table | `<!-- @table header=false -->`, `<!-- @table widths=30,70 -->` |
| `@mermaid` | Size (px) or page fit for the next diagram | `<!-- @mermaid width=400 -->`, `<!-- @mermaid fit=page -->` |
| `@toc` | Native Word table of contents | `<!-- @toc levels=1-3 -->` |

`@table` on the line above a table (blank lines in between are OK; any other block orphans it)
styles that table only. `header=false` (or bare `no_header`) renders the first row as a regular
body row — no bold/header fill — for key/value-style tables. `widths=30,70` fixes column widths as
relative weights (one positive number per column) when the auto split starves a long text column.
Unknown options, or a bad `widths`, emit a `table` warning.

`@toc` inserts a real Word TOC field at its position (`levels=N` or `N-M`, default `1-3`;
`hyperlink=false` to disable links). Write the TOC title yourself with a `@style` line, **not** a
`#` heading (a heading would list itself). Page numbers can't be pre-computed: Word asks
"update fields?" on open — answer Yes (LibreOffice: Tools → Update → Update All).

Header/footer args: `left=`, `center=`, `right=` (quote values with spaces), plus `size`, `color`,
`font`, `border_top`/`border_bottom`, `skip_on_first_page` (bool, or an int N to leave the
first N `@pagebreak` segments un-numbered and restart page numbering at 1 after them).
`{page}`/`{pages}` become real page-number fields **only here** (in body they stay literal).

## @style — three forms

```markdown
Inline (wrapping):  This is <!-- @style color=#cc0000 bold -->important<!-- /style --> text.
Self-close (to end of line):  Price: <!-- @style color=red bold /-->1,000,000 VND
Self-close alone (styles the NEXT line; align only works here):
<!-- @style align=center size=20 bold /-->
Centered Title On Its Own Line
```

Keys: `color`, `bg`, `highlight`, `bold`, `italic`, `underline`, `strike`, `sup`, `sub`, `font`,
`size` (pt), `align` (`left`/`center`/`right`, **paragraph-level — only when @style starts the line**).
Colors: named (`red`, `blue`, `green`, `orange`, `gray`, …) or hex (`#cc0000` / `cc0000`).
Markdown still parses inside a styled span.
Shorthand: `<mark>text</mark>` = yellow highlight (same as `highlight=yellow`).

## Variables

- `{doc.*}`, `{vars.*}`, `{date}`, `{now}` — expand **everywhere**: prose, headings, list items,
  table cells, bold/italic spans, link labels, and header/footer.
- `{page}` / `{pages}` — page-number fields **in header/footer only**; literal in body.
- Inside inline code `` `{doc.title}` `` they are **not** expanded (verbatim).
- Only those names are variables. Any other `{word}` (`/shops/{shop}`, `topic_{group_id}`,
  `{{x}}`) prints as written with no warning, so keep real placeholders as they are.
- An unresolved `{doc.*}`/`{vars.*}` stays literal and emits a `var` warning (so typos are caught).
- `\{doc.title\}` prints the braces literally instead of expanding.

## Standard Markdown + parser gotchas

Bold `**x**`, italic `*x*`, inline code `` `x` ``, external `[t](https://…)`, **internal
`[t](#heading-slug)`** (slug = GitHub-style: lowercase, spaces→`-`, punctuation stripped; Vietnamese
diacritics kept; duplicate headings get `-1`, `-2`). Tables, fenced code, images `![alt](path)`, `>`
blockquotes, `---` HR all work. An image alone in a table cell renders inside the cell (fit to its width).

Watch out — these differ from CommonMark:

- **No paragraph merging.** Each non-blank line is its own block. To extend a list item onto more
  lines, let them ride as **lazy continuation**: an unmarked line *immediately after* a bullet/numbered
  item is appended to that item **on a new line** (the newline becomes a hard line break, not a space;
  no blank line between).
- **List nesting caps at level 2**; indent is relative (2- or 4-space schemes both work). Any
  heading/unindented code/table/quote/image/HR resets the list.
- **Code inside a list item:** indent the fence (3 spaces under `1.`). It renders under the item
  and the list keeps counting after it. An unindented fence ends the list.
- **A line starting with `<!--` is consumed as a comment/directive** and won't render as text
  (except a line-starting inline `@style`, which falls through). Mid-line comments are *not* stripped.
- **Escape `\|` inside table cells.** Use `<br>` for a line break inside a cell or a styled span.
- Consecutive numbered lists restart at 1 when separated by a paragraph. A list starts at the
  number of its first item (CommonMark), so write `4.` after an interrupting block to continue.
- **One blank line right after a heading is dropped** (no extra empty paragraph below it; disable via
  `heading.skip_blank_after: false`). The blank line after a `@pagebreak` is always dropped.

## Mermaid

A ```` ```mermaid ```` fenced block renders to an image. Quote node labels containing special
characters. If rendering fails (bad syntax, or `mmdc`/Chromium unavailable) it degrades to a code
block and emits a `mermaid` warning. A diagram still taller than a page at the `min_font_pt` floor
emits a `mermaid` warning: fix it with `<!-- @mermaid fit=page -->` (shrink onto one page, text may
get small), a `height=…`, or `--split-tall-mermaid` (slice into page-height images).
Put `<!-- @mermaid width=400 -->` (px; `width` and/or `height`) on the line above a block to force
its size, overriding the auto font-scaling; one dimension keeps the aspect ratio.

## Validation loop — REQUIRED

After writing or editing the `.md`, convert it and resolve every warning before considering the
task done. `convert()` never throws — it reports problems in `warnings` instead.

```bash
npx -p @luytbq43/md-to-docx md-to-docx <file>.md
# (if md-to-docx is already a project dependency: `npx md-to-docx <file>.md`)
```

Read the printed warnings and fix the source until clean:

| Warning | Meaning | Fix |
|:--|:--|:--|
| `var` | A `{ref}` didn't resolve — left literal | Fix the typo, or declare it in `@doc`/`vars:` |
| `link` | `[t](#slug)` matched no heading | Correct the slug to the target heading's GitHub slug |
| `style` | Bad `@style` value (color/size) | Use a valid named/hex color or numeric size |
| `table` | Unknown/invalid `@table` option | Use a supported option (`header=false` / `no_header`) |
| `toc` | Unknown/invalid `@toc` option | Use `levels=N`/`N-M` (1-6) or `hyperlink=false` |
| `mermaid` | Diagram didn't render | Fix mermaid syntax; quote special-char labels |
| `image` | Image unreadable/missing | Fix the path (relative to the doc / `baseDir`) |
| `heading-numbering` | Level skip or bad `from`/`to` range | Don't skip heading levels inside the numbered range |

Programmatic equivalent: `const { warnings } = await convert(md, opts)` from `@luytbq43/md-to-docx`.
