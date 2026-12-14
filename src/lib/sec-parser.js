/**
 * SEC File Parser
 *
 * Parses SpecsIntact .SEC files (XML-based SGML) into a flat array of
 * content blocks suitable for the editor.
 *
 * Usage (browser):
 *   import { parseSEC } from './sec-parser.js'
 *   const blocks = parseSEC(xmlString)
 *
 * Usage (Node CLI):
 *   node tools/parse-sec.js input.sec output.json
 */

import { clampColumns } from './table-limits.js';

// Inline tags that carry semantic meaning (data-driven)
const INLINE_MARK_TAGS = new Set(['RID', 'SRF', 'SUB', 'ENG', 'MET', 'TAI', 'TST', 'URL', 'HLS', 'ATT']);

// Inline tags that are pure formatting
const INLINE_FORMAT_TAGS = new Set([
  'BLD', 'ITA', 'UND', 'HL1', 'HL2', 'HL3', 'HL4',
  'SBS', 'SPS', 'CTR'
]);

// Tags to skip entirely
const SKIP_TAGS = new Set([
  'BRK', 'BRL', 'AST', 'NED', 'PGE', 'MTA', 'END', 'EOD'
]);

/**
 * Escape a raw XML attribute value for safe interpolation into a
 * double-quoted HTML attribute. Source .SEC files are untrusted input
 * (uploaded to the collab server by any client) — an unescaped `"` in an
 * OPT attribute would let a crafted file break out of `data-opt="..."`
 * and inject arbitrary attributes/markup into the block's stored HTML.
 */
function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escape a decoded XML text node for inclusion in block HTML. The XML
 * parser has already turned `&lt;img onerror=…&gt;` in the source file back
 * into the literal text `<img onerror=…>`; pushing that raw into block.html
 * makes it live markup at every innerHTML / dangerouslySetInnerHTML sink
 * (TableBlock cells, TitleBlock, PreformattedBlock, the comment/lint
 * scratch divs, print windows) — a stored XSS reachable by any client that
 * uploads a crafted .SEC into a collab room. sec-serializer's
 * walkNodeToSgml decodes these entities back to text and re-escapes for
 * XML, so the round trip is lossless.
 */
function escapeHtmlText(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Table internals that elemToHtmlNoTab skips at its top level.
const TABLE_INTERNAL_TAGS = new Set([
  'TAB', 'WBK', 'TDA', 'ROW', 'CEL', 'DTA', 'COL', 'STS', 'STY', 'ALN'
]);

/**
 * Convert an XML element to HTML string with semantic mark spans.
 *
 * Output is whitespace-collapsed, and each element's content is trimmed.
 * That used to be done with `.replace(/\s+/g, ' ').trim()` on the joined
 * string at every recursion level, which rescanned the same text once per
 * ancestor (O(depth x length)). The emitter below produces the same string
 * in one pass: a space is written only between two pieces of content in the
 * same element, and whitespace at the start or end of an element is dropped.
 */
function elemToHtml(elem) {
  return renderInline(elem, false);
}

/**
 * Same as elemToHtml but skips TAB children (for TXT blocks that contain embedded tables).
 */
function elemToHtmlNoTab(elem) {
  return renderInline(elem, true);
}

function renderInline(elem, skipTableInternals) {
  const ctx = { out: [], pending: false, started: false };
  emitChildren(ctx, elem, skipTableInternals);
  return ctx.out.join('');
}

// Write non-whitespace content, preceded by one space if whitespace is pending.
function emitAtom(ctx, str) {
  if (ctx.pending) {
    ctx.out.push(' ');
    ctx.pending = false;
  }
  ctx.out.push(str);
  ctx.started = true;
}

// Emit a child element's content as its own trim scope, optionally wrapped.
function emitScoped(ctx, elem, open, close) {
  if (open) emitAtom(ctx, open);
  const outerStarted = ctx.started;
  ctx.started = false;
  emitChildren(ctx, elem, false);
  if (ctx.started) ctx.pending = false; // trailing whitespace inside elem
  ctx.started = outerStarted || ctx.started;
  if (close) ctx.out.push(close);
}

function emitChildren(ctx, elem, skipTableInternals) {
  for (const node of elem.childNodes) {
    if (node.nodeType === 3) { // Text node
      const words = node.textContent.split(/\s+/);
      for (let i = 0; i < words.length; i++) {
        if (i > 0 && ctx.started) ctx.pending = true;
        if (words[i]) emitAtom(ctx, escapeHtmlText(words[i]));
      }
    } else if (node.nodeType === 1) { // Element node
      const tag = node.tagName;

      if (skipTableInternals && TABLE_INTERNAL_TAGS.has(tag)) {
        // Skip table internals
      } else if (INLINE_MARK_TAGS.has(tag)) {
        const cls = `mark-${tag.toLowerCase()}`;
        const opt = (tag === 'TAI') ? node.getAttribute('OPT') : null;
        const optAttr = opt ? ` data-opt="${escapeHtmlAttr(opt).replace(/\s+/g, ' ')}"` : '';
        emitScoped(ctx, node, `<span class="${cls}"${optAttr}>`, '</span>');
      } else if (tag === 'ADD') {
        emitScoped(ctx, node, '<ins class="mark-add">', '</ins>');
      } else if (tag === 'DEL') {
        emitScoped(ctx, node, '<del class="mark-del">', '</del>');
      } else if (tag === 'CHG') {
        emitScoped(ctx, node, '<span class="mark-chg">', '</span>');
      } else if (tag === 'BLD' || tag === 'HL3') {
        emitScoped(ctx, node, '<b>', '</b>');
      } else if (tag === 'ITA' || tag === 'HL2') {
        emitScoped(ctx, node, '<em>', '</em>');
      } else if (tag === 'UND' || tag === 'HL1') {
        emitScoped(ctx, node, '<u>', '</u>');
      } else if (SKIP_TAGS.has(tag)) {
        // Skip
      } else {
        emitScoped(ctx, node, null, null);
      }
    }
  }
}

/**
 * Convert a TBL element to HTML, preserving whitespace and converting BRK to newlines.
 * Unlike elemToHtml, this does NOT collapse whitespace — TBL content is preformatted.
 */
function elemToTblHtml(elem) {
  const parts = [];
  for (const node of elem.childNodes) {
    if (node.nodeType === 3) { // Text node — preserve whitespace (only strip leading/trailing newlines)
      parts.push(escapeHtmlText(node.textContent.replace(/^\n|\n$/g, '')));
    } else if (node.nodeType === 1) {
      const tag = node.tagName;
      if (tag === 'BRK' || tag === 'BRL') {
        parts.push('\n');
      } else if (tag === 'THD') {
        // THD rendered as bold header
        parts.push(`<b>${elemToTblHtml(node)}</b>`);
      } else if (tag === 'PGE' || tag === 'AST' || tag === 'NED') {
        // Skip print-only tags
      } else if (INLINE_MARK_TAGS.has(tag)) {
        const cls = `mark-${tag.toLowerCase()}`;
        const opt = (tag === 'TAI') ? node.getAttribute('OPT') : null;
        const optAttr = opt ? ` data-opt="${escapeHtmlAttr(opt)}"` : '';
        parts.push(`<span class="${cls}"${optAttr}>${elemToTblHtml(node)}</span>`);
      } else if (INLINE_FORMAT_TAGS.has(tag)) {
        if (tag === 'BLD' || tag === 'HL3') {
          parts.push(`<b>${elemToTblHtml(node)}</b>`);
        } else if (tag === 'ITA' || tag === 'HL2') {
          parts.push(`<em>${elemToTblHtml(node)}</em>`);
        } else if (tag === 'UND' || tag === 'HL1') {
          parts.push(`<u>${elemToTblHtml(node)}</u>`);
        } else if (tag === 'HL4') {
          parts.push(`<b>${elemToTblHtml(node)}</b>`);
        } else {
          parts.push(elemToTblHtml(node));
        }
      } else {
        parts.push(elemToTblHtml(node));
      }
    }
  }
  return parts.join('');
}

/**
 * Extract a TAB element into a table data structure.
 */
function extractTable(tabElem) {
  const tda = tabElem.querySelector('TDA');
  if (!tda) return null;

  // Bounded: the editor and exporter loop over the column count.
  const cols = clampColumns(parseInt(tda.getAttribute('COLUMNCOUNT') || '0'));
  const rows = [];

  // Extract cell fill styles from STS > STY > INT
  const styles = {};
  const stsElem = tabElem.querySelector('STS');
  // Only direct children are read here and for ROW / CEL below (the only
  // shape in reference/UFGS_M). Descendant queries per nested element made
  // a chain of nested STY / ROW / CEL cost quadratic time.
  if (stsElem) {
    for (const styElem of stsElem.children) {
      if (styElem.tagName !== 'STY') continue;
      const sid = styElem.getAttribute('SID');
      const intElem = styElem.querySelector('INT');
      if (sid && intElem) {
        const color = intElem.getAttribute('COLOR');
        const pattern = intElem.getAttribute('PATTERN');
        if (color && pattern === 'SOLID') {
          styles[sid] = { backgroundColor: color };
        }
      }
    }
  }

  // Extract column widths from COL elements
  const colElems = tda.querySelectorAll('COL');
  const colWidths = [];
  for (const col of colElems) {
    const w = col.getAttribute('WIDTH');
    if (w) colWidths.push(parseFloat(w));
  }

  // Extract row heights and cell data from ROW elements
  const rowHeights = [];
  for (const rowElem of tda.children) {
    if (rowElem.tagName !== 'ROW') continue;
    const h = rowElem.getAttribute('HEIGHT');
    rowHeights.push(h ? parseFloat(h) : null);
    const cells = [];
    for (const cel of rowElem.children) {
      if (cel.tagName !== 'CEL') continue;
      const mergeAcross = cel.getAttribute('MERGEACROSS');
      const dta = cel.querySelector('DTA');
      const styleId = cel.getAttribute('STYLEID') || undefined;
      cells.push({
        text: dta ? elemToHtml(dta) : '',
        colspan: mergeAcross ? parseInt(mergeAcross) + 1 : 1,
        styleId,
      });
    }
    rows.push(cells);
  }

  const result = { columns: cols, rows };
  if (Object.keys(styles).length > 0) result.styles = styles;
  if (colWidths.length > 0) result.colWidths = colWidths;
  if (rowHeights.some(h => h !== null)) result.rowHeights = rowHeights;
  return result;
}

/**
 * Parse a .SEC XML string into an array of editor blocks.
 *
 * @param {string} xmlString - The raw .SEC file content
 * @returns {Array} Array of block objects
 */
export function parseSEC(xmlString) {
  // Reject inline DTDs before parsing. No legitimate .SEC file declares one
  // (verified against all 689 reference/UFGS_M files), and an internal DTD
  // subset is the only way to define custom XML entities — the mechanism a
  // "billion laughs"-style entity-expansion DoS depends on. Refusing the file
  // up front avoids relying on the parser's own (unconfigurable, engine-
  // dependent) entity-expansion limits.
  if (/<!DOCTYPE|<!ENTITY/i.test(xmlString)) {
    throw new Error('XML parse error — file may be malformed: inline DOCTYPE/ENTITY declarations are not supported');
  }
  // Legacy USACE .SEC files (and older SecWriter saves) can contain bare `&`
  // characters in text content — e.g. "Concrete & Commentary" in an RTL.
  // The browser's strict XML DOMParser treats any `&` not followed by a
  // valid entity as a fatal error and silently truncates the document at
  // that point. Escape bare ampersands up front so the parse succeeds.
  const safeXml = xmlString.replace(
    /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/g,
    '&amp;'
  );
  const parser = new DOMParser();
  const doc = parser.parseFromString(safeXml, 'text/xml');
  // Even after escaping, some other malformation (unclosed tag, etc.)
  // can still produce a parsererror. Refuse to load rather than silently
  // returning a truncated tree that would later overwrite the file on disk.
  const parseError = doc.querySelector('parsererror');
  if (parseError) {
    const detail = (parseError.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new Error(`XML parse error — file may be malformed: ${detail}`);
  }
  const root = doc.documentElement;

  const blocks = [];
  let nodeId = 0;

  function nextId() {
    return `n${++nodeId}`;
  }

  const state = {
    partNum: 0,
    sptDepth: 0,
    currentSection: null,
  };

  function processElement(elem) {
    const tag = elem.tagName;

    if (tag === 'PRT') {
      state.partNum++;
      state.sptDepth = 0;
      for (const child of elem.children) processElement(child);
      return;
    }

    if (tag === 'SPT') {
      state.sptDepth++;
      for (const child of elem.children) processElement(child);
      state.sptDepth--;
      return;
    }

    if (tag === 'TTL') {
      const html = elemToHtml(elem);
      if (html) {
        const nid = nextId();
        blocks.push({
          id: nid,
          type: 'title',
          part: state.partNum,
          depth: state.sptDepth,
          html,
        });
        state.currentSection = nid;
      }
      return;
    }

    if (tag === 'TXT') {
      const tabChild = elem.querySelector('TAB');
      const html = elemToHtmlNoTab(elem);
      if (html) {
        blocks.push({
          id: nextId(),
          type: 'txt',
          part: state.partNum,
          depth: state.sptDepth,
          section: state.currentSection,
          html,
        });
      }
      if (tabChild) {
        const tdata = extractTable(tabChild);
        if (tdata && tdata.rows.length > 0) {
          blocks.push({
            id: nextId(),
            type: 'table',
            part: state.partNum,
            depth: state.sptDepth,
            section: state.currentSection,
            table: tdata,
          });
        }
      }
      return;
    }

    if (tag === 'NPR') {
      const html = elemToHtml(elem);
      if (html) {
        blocks.push({
          id: nextId(),
          type: 'note',
          part: state.partNum,
          depth: state.sptDepth,
          section: state.currentSection,
          html,
        });
      }
      return;
    }

    if (tag === 'NPG') {
      blocks.push({
        id: nextId(),
        type: 'pagebreak',
        part: state.partNum,
        depth: state.sptDepth,
        section: state.currentSection,
      });
      return;
    }

    if (tag === 'NTE' || tag === 'OLG' || tag === 'SBM') {
      for (const child of elem.children) processElement(child);
      return;
    }

    if (tag === 'OLI') {
      const html = elemToHtml(elem);
      const level = parseInt(elem.getAttribute('LEVEL') || '1');
      if (html) {
        blocks.push({
          id: nextId(),
          type: 'oli',
          part: state.partNum,
          depth: state.sptDepth,
          level,
          section: state.currentSection,
          html,
        });
      }
      return;
    }

    if (tag === 'LST') {
      const html = elemToHtml(elem);
      if (html) {
        blocks.push({
          id: nextId(),
          type: 'lst',
          part: state.partNum,
          depth: state.sptDepth,
          section: state.currentSection,
          html,
        });
      }
      return;
    }

    if (tag === 'ITM') {
      const html = elemToHtml(elem);
      if (html) {
        blocks.push({
          id: nextId(),
          type: 'item',
          part: state.partNum,
          depth: state.sptDepth,
          section: state.currentSection,
          html,
        });
      }
      return;
    }

    if (tag === 'TAB') {
      // Standalone table (not inside TXT)
      const tdata = extractTable(elem);
      if (tdata && tdata.rows.length > 0) {
        blocks.push({
          id: nextId(),
          type: 'table',
          part: state.partNum,
          depth: state.sptDepth,
          section: state.currentSection,
          table: tdata,
        });
      }
      return;
    }

    if (tag === 'TBL') {
      const html = elemToTblHtml(elem);
      if (html) {
        blocks.push({
          id: nextId(),
          type: 'tbl',
          part: state.partNum,
          depth: state.sptDepth,
          section: state.currentSection,
          html,
        });
      }
      return;
    }

    if (tag === 'REF') {
      // Parse structured reference block: ORG + RID/RTL entries.
      // The ORG is read from this REF's own children only (the only shape in
      // reference/UFGS_M), or from a revision wrapper directly under it. A
      // descendant query would also find the ORG of a REF nested through
      // NTE, which renders again as its own block below, so N nested REFs
      // would copy one ORG's text N times into the output.
      const findOrg = (parent) => {
        for (const c of parent.children) if (c.tagName === 'ORG') return c;
        return null;
      };
      let orgElem = findOrg(elem);
      if (!orgElem) {
        for (const c of elem.children) {
          if (c.tagName === 'ADD' || c.tagName === 'CHG' || c.tagName === 'DEL') {
            orgElem = findOrg(c);
            if (orgElem) break;
          }
        }
      }
      const orgText = orgElem ? elemToHtmlNoTab(orgElem) : '';
      const entries = [];

      // Extract RID/RTL pairs from direct children
      const children = Array.from(elem.children);
      for (let ci = 0; ci < children.length; ci++) {
        const child = children[ci];
        if (child.tagName === 'RID') {
          const rid = elemToHtmlNoTab(child);
          // Look for the following RTL sibling
          let rtl = '';
          for (let ri = ci + 1; ri < children.length; ri++) {
            if (children[ri].tagName === 'RTL') {
              rtl = elemToHtmlNoTab(children[ri]);
              ci = ri; // skip past the RTL
              break;
            }
            if (children[ri].tagName === 'RID') break; // next RID without RTL
          }
          if (rid) entries.push({ rid, rtl });
        }
        // NTE children inside REF — process them normally as separate blocks
        if (child.tagName === 'NTE') {
          for (const sub of child.children) processElement(sub);
        }
      }

      blocks.push({
        id: nextId(),
        type: 'ref',
        part: state.partNum,
        depth: state.sptDepth,
        section: state.currentSection,
        ref: { org: orgText, entries },
      });
      return;
    }

    // Block-level revision wrappers: tag all child blocks with revision type
    if (tag === 'ADD' || tag === 'DEL' || tag === 'CHG') {
      const prevCount = blocks.length;
      for (const child of elem.children) processElement(child);
      const rev = tag.toLowerCase();
      for (let i = prevCount; i < blocks.length; i++) {
        blocks[i].revision = rev;
      }
      return;
    }

    // Recurse into any other container
    for (const child of elem.children) processElement(child);
  }

  // Process root-level children (skip HDR, SCN, STL, DTE, MTA, etc.)
  const ROOT_CONTENT_TAGS = new Set(['NTE', 'PRT', 'TAB', 'TXT']);
  for (const child of root.children) {
    if (child.tagName === 'NTE' && state.partNum === 0) {
      for (const sub of child.children) processElement(sub);
    } else if (child.tagName === 'PRT') {
      processElement(child);
    } else if (ROOT_CONTENT_TAGS.has(child.tagName) && state.partNum === 0) {
      processElement(child);
    }
  }

  return blocks;
}

/**
 * Extract metadata from a .SEC XML string for roundtrip serialization.
 * Separate from parseSEC() — callers use both independently.
 */
export function extractMetadata(xml) {
  const meta = { sectionNumber: '00 00 00', sectionTitle: 'UNTITLED', date: '' };
  const scn = xml.match(/<SCN[^>]*>SECTION\s+([\d\s.]+)<\/SCN>/i);
  if (scn) meta.sectionNumber = scn[1].trim();
  const stl = xml.match(/<STL[^>]*>(.*?)<\/STL>/i);
  if (stl) meta.sectionTitle = stl[1].trim();
  const dte = xml.match(/<DTE[^>]*>(.*?)<\/DTE>/i);
  if (dte) meta.date = dte[1].trim();

  const mta = {};
  const mtaRegex = /<MTA\s+NAME="([^"]+)"\s+CONTENT="([^"]*)"\/>/g;
  let m;
  while ((m = mtaRegex.exec(xml)) !== null) {
    mta[m[1]] = m[2];
  }
  meta.mta = mta;

  // Capture raw HDR block for verbatim roundtrip
  const hdrMatch = xml.match(/<HDR>[\s\S]*?<\/HDR>/);
  if (hdrMatch) meta.rawHeader = hdrMatch[0];

  return meta;
}
