/**
 * SEC File Serializer
 *
 * Converts a flat array of editor blocks back into a valid SpecsIntact .SEC
 * XML string. This is the reverse of sec-parser.js.
 *
 * Usage:
 *   import { serializeSEC } from './sec-serializer.js'
 *   const xml = serializeSEC(blocks, metadata)
 */

import { computeOliItems } from './numbering.js';
import { htmlToPlainText } from './html-text.js';
import { MAX_TABLE_COLUMNS } from './table-limits.js';

/**
 * Escape XML-significant characters in text content. Required so that
 * literal `&`, `<`, `>` from user text don't break the resulting SGML
 * (e.g. "P&ID" must serialize as "P&amp;ID", otherwise re-parsing the
 * file with the browser's strict XML DOMParser fails at the bare `&`
 * and silently truncates the document).
 */
function escapeXmlText(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Deepest element nesting walked. Real inline markup nests a few levels; a
// deeper subtree is emitted as its escaped text so the recursion stays bounded.
const MAX_SGML_WALK_DEPTH = 64;

/**
 * Walk a DOM node tree and convert HTML back to SEC SGML inline tags.
 * This is the reverse of elemToHtml() from sec-parser.js.
 */
function walkNodeToSgml(node, depth = 0) {
  const parts = [];
  for (const child of node.childNodes) {
    if (child.nodeType === 3) { // Text node
      parts.push(escapeXmlText(child.textContent.replace(/\u200B/g, '')));
    } else if (child.nodeType === 1) { // Element node
      if (depth >= MAX_SGML_WALK_DEPTH) {
        parts.push(escapeXmlText(child.textContent.replace(/\u200B/g, '')));
        continue;
      }
      const tag = child.tagName.toLowerCase();
      const inner = walkNodeToSgml(child, depth + 1);

      if (tag === 'span') {
        const cls = child.getAttribute('class') || '';
        const match = cls.match(/\bmark-(\w+)\b/);
        if (match) {
          const secTag = match[1].toUpperCase();
          // Comments are editor-only, strip on export
          if (secTag === 'COMMENT' || secTag === 'COMMENT-RESOLVED') {
            parts.push(inner);
          } else if (secTag === 'TAI') {
            const opt = child.getAttribute('data-opt');
            parts.push(opt ? `<TAI OPT="${opt}">${inner}</TAI>` : `<TAI>${inner}</TAI>`);
          } else {
            parts.push(`<${secTag}>${inner}</${secTag}>`);
          }
        } else {
          parts.push(inner);
        }
      } else if (tag === 'b' || tag === 'strong') {
        parts.push(`<BLD>${inner}</BLD>`);
      } else if (tag === 'em' || tag === 'i') {
        parts.push(`<ITA>${inner}</ITA>`);
      } else if (tag === 'u') {
        parts.push(`<UND>${inner}</UND>`);
      } else if (tag === 'ins') {
        parts.push(`<ADD>${inner}</ADD>`);
      } else if (tag === 'del') {
        parts.push(`<DEL>${inner}</DEL>`);
      } else if (tag === 'br') {
        // Hard break (Shift+Enter). Emit a space so the two lines don't
        // silently fuse; children stay empty after the <br/> normalization
        // in htmlToSgml. See issue #221.
        parts.push(' ');
      } else {
        parts.push(inner);
      }
    }
  }
  return parts.join('');
}

// Check run on each string before htmlToSgml parses it, active only inside
// withSgmlParseGuard (the server store path, which bounds the DOM size).
let parseGuard = null;

export function withSgmlParseGuard(guard, fn) {
  const prev = parseGuard;
  parseGuard = guard;
  try {
    return fn();
  } finally {
    parseGuard = prev;
  }
}

/**
 * Convert editor HTML back to SEC SGML inline tags.
 * Uses DOM parsing to correctly handle nested and cross-nested spans.
 */
// Text that the XML parse below would read as exactly one text node equal to
// the input: no markup or entity (`<`, `&`), no `\r` (XML line-end
// normalization), no `]]>` and no character XML forbids (C0 controls other
// than tab/newline, surrogates, U+FFFE/U+FFFF). Surrogate pairs are excluded
// too, which only sends them to the slower path.
const PLAIN_TEXT_RE = /^[^<&\r\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]*$/;

function htmlToSgml(html) {
  if (!html) return '';
  // Plain text needs no parser: building a DOM for it gives one text node,
  // which walkNodeToSgml escapes. Skipping the parse keeps the cost of the
  // many short strings a table or reference holds linear in their length.
  if (PLAIN_TEXT_RE.test(html) && !html.includes(']]>')) {
    return escapeXmlText(html.replace(/\u200B/g, ''));
  }
  if (parseGuard) parseGuard(html);

  // Escape ampersands that aren't already entities for valid XML parsing
  let safeHtml = html.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/g, '&amp;');

  // Normalize hard breaks to self-closing form. A bare <br> is invalid under
  // strict text/xml: the lenient (linkedom) parser nests following content
  // inside it (dropping it via walkNodeToSgml's br case), and the strict
  // (browser DOMParser) parser errors out into the tag-stripping fallback
  // below — flattening every inline mark. See issue #221.
  safeHtml = safeHtml.replace(/<br\s*\/?>/gi, '<br/>');

  const parser = new DOMParser();
  const doc = parser.parseFromString(`<root>${safeHtml}</root>`, 'text/xml');

  // Check for parse errors - fall back to a tag-stripped, re-escaped text
  // run. htmlToPlainText decodes entities down to raw characters (so we
  // don't end up re-escaping a mix of decoded/undecoded ones), then
  // escapeXmlText re-escapes them \u2014 the same escaping the normal
  // walkNodeToSgml path applies to text nodes \u2014 so the exported .SEC stays
  // valid XML even when the source html was too malformed to parse (e.g. a
  // stray bare `&` or `<`).
  const parseError = doc.querySelector('parsererror');
  if (parseError) {
    return escapeXmlText(htmlToPlainText(html));
  }

  return walkNodeToSgml(doc.documentElement);
}

// Table values come from collaborators (Yjs table maps) and uploaded files.
// Counts are bounded (MAX_TABLE_COLUMNS) before they drive a loop, and only
// numbers are written into attributes.
const toCount = (v) => (Number.isInteger(v) && v > 0 ? v : 0);

// Block depth also comes from collaborators and files, and each unit of it
// emits one </SPT>. Clamp it to the editor's 0..6 range (blocks.js) so the
// SPT loops stay bounded. NaN (e.g. a missing depth) passes through, which
// keeps the old "compare false, change nothing" behaviour.
const MAX_SPT_DEPTH = 6;
const sptDepth = (v) => Math.min(Math.max(Math.trunc(Number(v)), 0), MAX_SPT_DEPTH);

/**
 * Serialize a table block back to SEC TAB XML.
 */
function serializeTable(table) {
  if (!table || !Array.isArray(table.rows) || table.rows.length === 0) return '';

  const rows = table.rows.map((r) => (Array.isArray(r) ? r : []));
  const colWidths = Array.isArray(table.colWidths) ? table.colWidths : [];
  const rowHeights = Array.isArray(table.rowHeights) ? table.rowHeights : [];
  const cols = Math.min(
    toCount(table.columns) || rows[0].reduce((sum, c) => sum + (toCount(c?.colspan) || 1), 0),
    MAX_TABLE_COLUMNS,
  );
  const lines = [];
  lines.push('<TAB BORDERS="0">');
  lines.push('<WBK>');
  lines.push('   <STS>');
  lines.push('      <STY SID="s50">');
  lines.push('         <ALN VERTICAL="BOTTOM"/>');
  lines.push('      </STY>');
  lines.push('   </STS>');
  lines.push(`   <TDA COLUMNCOUNT="${cols}" ROWCOUNT="${rows.length}">`);

  // Column definitions
  for (let i = 0; i < cols; i++) {
    const w = Number.isFinite(colWidths[i]) ? colWidths[i] : Math.round(450 / cols * 100) / 100;
    lines.push(`      <COL STYLEID="s50" AUTOWIDTH="0" WIDTH="${w}"/>`);
  }

  // Rows
  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const h = rowHeights[rowIdx];
    if (Number.isFinite(h)) {
      lines.push(`      <ROW AUTOHEIGHT="0" HEIGHT="${h.toFixed(2)}">`);
    } else {
      lines.push('      <ROW>');
    }
    for (const cell of row) {
      const span = toCount(cell?.colspan);
      const mergeAttr = span > 1 ? ` MERGEACROSS="${span - 1}"` : '';
      const cellContent = htmlToSgml(typeof cell?.text === 'string' ? cell.text : '');
      if (cellContent) {
        lines.push(`         <CEL${mergeAttr} STYLEID="s50">`);
        lines.push(`<DTA TYPE="STRING">${cellContent}</DTA>`);
        lines.push('         </CEL>');
      } else {
        lines.push(`         <CEL${mergeAttr} STYLEID="s50"/>`);
      }
    }
    lines.push('      </ROW>');
  }

  lines.push('   </TDA>');
  lines.push('</WBK>');
  lines.push('</TAB>');
  return lines.join('\r\n');
}

/**
 * Serialize a ref block back to SEC REF XML.
 */
function serializeRef(block) {
  const { org, entries } = block.ref || { org: '', entries: [] };
  const refLines = [];
  refLines.push('<REF>');
  if (org) {
    refLines.push(`<ORG>${htmlToSgml(org)}</ORG>`);
  }
  refLines.push('<BRK/><BRK/>');
  for (const { rid, rtl } of entries) {
    if (rid) {
      refLines.push(`<RID>${htmlToSgml(rid)}</RID>`);
      if (rtl) refLines.push(`<RTL>${htmlToSgml(rtl)}</RTL>`);
      refLines.push('<BRK/><BRK/>');
    }
  }
  refLines.push('</REF>');
  return refLines.join('\r\n');
}

/**
 * Serialize a tbl (unformatted table) block back to SEC TBL XML.
 * Converts \n back to <BRK/>, and <b>...</b> at the start to <THD>...</THD>.
 *
 * Strategy: extract leading <b>...</b> (which represents <THD>) first, handling
 * nested <b> tags, then process the remainder. Each segment is split on \n and
 * converted via htmlToSgml, then joined with <BRK/>.
 */
function serializeTbl(block) {
  const html = block.html || '';
  const lines = [];
  lines.push('<TBL>');

  let thdHtml = '';
  let bodyHtml = html;

  // Extract leading <b>...</b> as THD, handling nested <b> tags.
  // Match the outermost <b> that starts at the beginning of the content.
  const leadingBold = /^(<b>)/i.exec(html);
  if (leadingBold) {
    // Find the matching closing </b> by counting nesting depth
    let depth = 0;
    let i = 0;
    let endIdx = -1;
    // ASCII-only lowercase: toLowerCase() can lengthen the string (e.g. U+0130
    // becomes two code units), which would misalign indices used on `html`.
    const lowerHtml = html.replace(/[A-Z]+/g, s => s.toLowerCase());
    while (i < html.length) {
      if (lowerHtml.startsWith('<b>', i)) {
        depth++;
        i += 3;
      } else if (lowerHtml.startsWith('<b ', i)) {
        // An unterminated `<b ` (no later `>`) used to reset i to 0 via
        // indexOf(-1) + 1 and loop forever. Stop scanning instead.
        const gt = html.indexOf('>', i);
        if (gt < 0) break;
        depth++;
        i = gt + 1;
      } else if (lowerHtml.startsWith('</b>', i)) {
        depth--;
        if (depth === 0) {
          endIdx = i + 4;
          break;
        }
        i += 4;
      } else {
        i++;
      }
    }
    if (endIdx > 0) {
      // Extract the inner content of the outer <b>...</b>
      thdHtml = html.slice(3, endIdx - 4); // strip <b> and </b>
      bodyHtml = html.slice(endIdx);
    }
  }

  // Convert THD content: split on \n, convert each line, join with <BRK/>
  if (thdHtml) {
    const thdLines = thdHtml.split('\n').map(line => htmlToSgml(line));
    lines.push(`<THD>${thdLines.join('<BRK/>\r\n')}</THD>`);
  }

  // Convert body content: split on \n, convert each line, join with <BRK/>
  if (bodyHtml) {
    // If THD was present, body starts after THD — may start with \n
    const bodyLines = bodyHtml.split('\n').map(line => htmlToSgml(line));
    for (let i = 0; i < bodyLines.length; i++) {
      if (i > 0 || thdHtml) lines.push('<BRK/>');
      if (bodyLines[i]) lines.push(bodyLines[i]);
    }
  }

  lines.push('</TBL>');
  return lines.join('\r\n');
}

/**
 * Group blocks by structural hierarchy and serialize to SEC XML.
 *
 * @param {Array} blocks - Flat array of editor blocks
 * @param {Object} metadata - Optional metadata (sectionNumber, sectionTitle, date, agency)
 * @returns {string} Valid SEC XML string
 */
export function serializeSEC(blocks, metadata = {}) {
  // Precompute OLI ITEM attribute paths across the whole document so each
  // OLI line can emit its cumulative label (e.g. "a.(1)(a)1.") per UFS
  // 1-300-02 Figure A-1.
  const oliItems = computeOliItems(blocks);
  const {
    sectionNumber = '00 00 00',
    sectionTitle = 'UNTITLED',
    date = '',
    agency = 'USACE / NAVFAC / AFCEC',
  } = metadata;

  const lines = [];

  // XML declaration and root
  lines.push('<?xml version="1.0" encoding="windows-1252"?>');
  lines.push('<SEC xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://si.ksc.nasa.gov/sidownloads/xml/specsintactSEC.xsd">');
  lines.push('<MTA NAME="SUBFORMAT" CONTENT="NEW"/>');
  lines.push('<MTA NAME="AUTONUMBER" CONTENT="TRUE"/>');
  // Emit any additional MTA tags from original file metadata
  if (metadata.mta) {
    for (const [name, content] of Object.entries(metadata.mta)) {
      if (name !== 'SUBFORMAT' && name !== 'AUTONUMBER') {
        lines.push(`<MTA NAME="${name}" CONTENT="${content}"/>`);
      }
    }
  }

  // Header: use original if available, otherwise minimal
  if (metadata.rawHeader) {
    lines.push(metadata.rawHeader);
  } else {
    lines.push('<HDR><AST/>');
    lines.push(`<HL4>UNIFIED FACILITIES GUIDE SPECIFICATIONS</HL4><BRK/>`);
    lines.push('<AST/><BRK/></HDR>');
  }
  lines.push('<BRK/>');
  lines.push(`<SCN>SECTION ${sectionNumber}</SCN><BRK/>`);
  lines.push('<BRK/>');
  lines.push(`<STL>${sectionTitle}</STL><BRK/>`);
  if (date) {
    lines.push(`<DTE>${date}</DTE><BRK/>`);
  }

  // Process blocks - group into structure
  let currentPart = 0;
  let currentDepth = 0;
  let inNote = false;

  // Pre-part blocks (part === 0) - notes, tables, txt
  let firstPartIdx = blocks.findIndex(b => b.part > 0);
  if (firstPartIdx === -1) firstPartIdx = blocks.length;

  const prePartBlocks = blocks.slice(0, firstPartIdx);
  if (prePartBlocks.length > 0) {
    let noteGroupOpen = false;
    for (let i = 0; i < prePartBlocks.length; i++) {
      const block = prePartBlocks[i];
      const nextBlock = prePartBlocks[i + 1];

      if (block.type === 'note') {
        if (!noteGroupOpen) {
          lines.push('<NTE><BRK/>');
          lines.push('<AST/><BRK/>');
          noteGroupOpen = true;
        }
        lines.push(`<NPR>${htmlToSgml(block.html)}</NPR><BRK/>`);
        lines.push('<BRK/>');
        if (!nextBlock || nextBlock.type !== 'note') {
          lines.push('<AST/><BRK/></NTE>');
          lines.push('<BRK/>');
          noteGroupOpen = false;
        }
      } else if (block.type === 'table' && block.table) {
        if (noteGroupOpen) {
          lines.push('<AST/><BRK/></NTE>');
          lines.push('<BRK/>');
          noteGroupOpen = false;
        }
        lines.push(serializeTable(block.table));
        lines.push('<BRK/>');
      } else if (block.type === 'ref' && block.ref) {
        if (noteGroupOpen) {
          lines.push('<AST/><BRK/></NTE>');
          lines.push('<BRK/>');
          noteGroupOpen = false;
        }
        const refXml = serializeRef(block);
        if (block.revision) {
          const tag = block.revision.toUpperCase();
          lines.push(`<${tag}>${refXml}</${tag}>`);
        } else {
          lines.push(refXml);
        }
        lines.push('<BRK/>');
      } else if (block.type === 'pagebreak') {
        if (noteGroupOpen) {
          lines.push('<AST/><BRK/></NTE>');
          lines.push('<BRK/>');
          noteGroupOpen = false;
        }
        lines.push('<NPG/><BRK/>');
      } else if (block.type === 'txt') {
        if (noteGroupOpen) {
          lines.push('<AST/><BRK/></NTE>');
          lines.push('<BRK/>');
          noteGroupOpen = false;
        }
        lines.push(`<TXT>${htmlToSgml(block.html)}</TXT><BRK/>`);
        lines.push('<BRK/>');
      } else if (block.type === 'tbl') {
        if (noteGroupOpen) {
          lines.push('<AST/><BRK/></NTE>');
          lines.push('<BRK/>');
          noteGroupOpen = false;
        }
        lines.push(serializeTbl(block));
        lines.push('<BRK/>');
      }
    }
    if (noteGroupOpen) {
      lines.push('<AST/><BRK/></NTE>');
      lines.push('<BRK/>');
    }
  }

  // Process remaining blocks (part > 0)
  const partBlocks = blocks.filter(b => b.part > 0);
  if (partBlocks.length === 0) {
    lines.push('</SEC>');
    return lines.join('\r\n');
  }

  // Group into parts
  const parts = new Map();
  for (const block of partBlocks) {
    if (!parts.has(block.part)) parts.set(block.part, []);
    parts.get(block.part).push(block);
  }

  for (const [partNum, partBlockList] of parts) {
    lines.push('<PRT>');

    // Track open SPT depth to close them properly
    let openSptDepth = 0;

    // Track whether we're in a note group
    let noteGroupOpen = false;

    // Helper: close note group if open
    function closeNoteGroup() {
      if (noteGroupOpen) {
        lines.push('<AST/><BRK/></NTE>');
        lines.push('<BRK/>');
        noteGroupOpen = false;
      }
    }

    // Helper: wrap a line in revision tags if block has revision property
    function revWrap(line, block) {
      if (!block.revision) return line;
      const tag = block.revision.toUpperCase();
      return `<${tag}>${line}</${tag}>`;
    }

    // Helper: adjust SPT depth for content blocks
    function adjustDepthForContent(block) {
      const depth = sptDepth(block.depth);
      while (openSptDepth > depth) {
        lines.push('</SPT>');
        openSptDepth--;
      }
    }

    for (let i = 0; i < partBlockList.length; i++) {
      const block = partBlockList[i];
      const nextBlock = partBlockList[i + 1];

      // Title block
      if (block.type === 'title') {
        closeNoteGroup();

        const targetDepth = sptDepth(block.depth);

        // Close SPTs to reach the right depth
        while (openSptDepth > targetDepth) {
          lines.push('</SPT>');
          openSptDepth--;
        }

        // Open new SPTs if needed (depth > 0 means we're in a subpart)
        if (targetDepth > 0) {
          // If we're at the same depth, close the previous SPT first
          if (openSptDepth === targetDepth) {
            lines.push('</SPT>');
            openSptDepth--;
          }
          lines.push('<SPT>');
          openSptDepth = targetDepth;
        }

        lines.push(revWrap(`<TTL>${htmlToSgml(block.html)}</TTL>`, block) + '<BRK/>');
        continue;
      }

      // Note blocks - group consecutive notes into NTE
      if (block.type === 'note') {
        adjustDepthForContent(block);
        if (!noteGroupOpen) {
          lines.push('<NTE><BRK/>');
          lines.push('<AST/><BRK/>');
          noteGroupOpen = true;
        }
        lines.push(revWrap(`<NPR>${htmlToSgml(block.html)}</NPR>`, block) + '<BRK/>');
        lines.push('<BRK/>');

        // Close note group if next block is not a note
        if (!nextBlock || nextBlock.type !== 'note') {
          lines.push('<AST/><BRK/></NTE>');
          lines.push('<BRK/>');
          noteGroupOpen = false;
        }
        continue;
      }

      // Text blocks
      if (block.type === 'txt') {
        closeNoteGroup();
        adjustDepthForContent(block);
        lines.push(revWrap(`<TXT>${htmlToSgml(block.html)}</TXT>`, block) + '<BRK/>');
        lines.push('<BRK/>');
        continue;
      }

      // Ordered list items
      if (block.type === 'oli') {
        closeNoteGroup();
        adjustDepthForContent(block);
        // Check if this is the first OLI in a sequence - wrap in OLG
        const prevBlock = partBlockList[i - 1];
        const isFirstOli = !prevBlock || prevBlock.type !== 'oli';
        if (isFirstOli) {
          lines.push('<OLG>');
        }
        const levelAttr = block.level && block.level > 1 ? ` LEVEL="${block.level}"` : '';
        const itemPath = oliItems[block.id];
        const itemAttr = itemPath ? ` ITEM="${itemPath}"` : '';
        // UFS 1-300-02 Figure A-1: LEVEL precedes ITEM when both present
        const openTag = `<OLI${levelAttr}${itemAttr}>`;
        lines.push(revWrap(`${openTag}${htmlToSgml(block.html)}</OLI>`, block) + '<BRK/>');
        // Close OLG if next block is not an OLI
        if (!nextBlock || nextBlock.type !== 'oli') {
          lines.push('</OLG>');
        }
        lines.push('<BRK/>');
        continue;
      }

      // List headers
      if (block.type === 'lst') {
        closeNoteGroup();
        adjustDepthForContent(block);
        lines.push(revWrap(`<LST>${htmlToSgml(block.html)}</LST>`, block) + '<BRK/>');
        lines.push('<BRK/>');
        continue;
      }

      // Items (bulleted)
      if (block.type === 'item') {
        closeNoteGroup();
        adjustDepthForContent(block);
        lines.push(revWrap(`<ITM>${htmlToSgml(block.html)}</ITM>`, block) + '<BRK/>');
        lines.push('<BRK/>');
        continue;
      }

      // Reference blocks
      if (block.type === 'ref' && block.ref) {
        closeNoteGroup();
        adjustDepthForContent(block);
        const refXml = serializeRef(block);
        if (block.revision) {
          const tag = block.revision.toUpperCase();
          lines.push(`<${tag}>${refXml}</${tag}>`);
        } else {
          lines.push(refXml);
        }
        lines.push('<BRK/>');
        continue;
      }

      // Tables
      if (block.type === 'table' && block.table) {
        closeNoteGroup();
        adjustDepthForContent(block);
        lines.push(serializeTable(block.table));
        lines.push('<BRK/>');
        continue;
      }

      // Unformatted tables (TBL)
      if (block.type === 'tbl') {
        closeNoteGroup();
        adjustDepthForContent(block);
        lines.push(revWrap(serializeTbl(block), block));
        lines.push('<BRK/>');
        continue;
      }
    }

    // Close any remaining open note group
    if (noteGroupOpen) {
      lines.push('<AST/><BRK/></NTE>');
      lines.push('<BRK/>');
    }

    // Close remaining open SPTs
    while (openSptDepth > 0) {
      lines.push('</SPT>');
      openSptDepth--;
    }

    lines.push('</PRT>');
  }

  lines.push('</SEC>');
  return lines.join('\r\n');
}
