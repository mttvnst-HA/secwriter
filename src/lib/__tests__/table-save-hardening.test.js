// src/lib/__tests__/table-save-hardening.test.js
//
// Table and reference values reach the .SEC writer and the editor from
// collaborators (Yjs maps, including legacy JSON-string slots) and from
// .SEC files (COLUMNCOUNT, WIDTH, HEIGHT). The server runs the writer on
// every store, so a malformed value must not throw, loop without bound, or
// be written into an attribute unescaped.
import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { serializeSEC } from '../sec-serializer.js';
import { parseSEC } from '../sec-parser.js';
import { yBlocksToArray } from '../collab.js';
import { yStructureToTable } from '../ytable-crdt.js';
import { normalizeHtml, seedYTextFromHtml, yTextToHtml } from '../ytext-html.js';
import { stripTags } from '../html-text.js';

const META = { sectionNumber: '31 00 00', sectionTitle: 'TEST', date: '01/24' };

function tableXml(table) {
  return serializeSEC([{ id: 't', type: 'table', part: 1, depth: 1, table }], META);
}

describe('table save hardening', () => {
  it('serializeTable bounds and checks peer-controlled table values', () => {
    // Huge column count: bounded loop, bounded COLUMNCOUNT.
    const huge = tableXml({ columns: 1e9, rows: [[{ text: 'A', colspan: 1 }]] });
    expect(huge).toContain('COLUMNCOUNT="256"');
    expect(huge.match(/<COL /g)).toHaveLength(256);

    // Non-numeric values never reach an attribute; bad shapes do not throw.
    const xml = tableXml({
      columns: '2"><EVIL/>',
      colWidths: ['1" X="', NaN],
      rowHeights: ['a', 5],
      rows: [
        [{ text: 'A', colspan: '2"><EVIL/>' }, null],
        'not-a-row',
        [{ text: 7, colspan: 3 }],
      ],
    });
    expect(xml).not.toContain('EVIL');
    expect(xml).not.toContain('X="');
    expect(xml).toContain('COLUMNCOUNT="2" ROWCOUNT="3"');
    expect(xml.match(/<COL STYLEID="s50" AUTOWIDTH="0" WIDTH="225"\/>/g)).toHaveLength(2);
    expect(xml).toContain('<DTA TYPE="STRING">A</DTA>');
    expect(xml).toContain('<ROW AUTOHEIGHT="0" HEIGHT="5.00">');
    expect(xml).toContain('<CEL MERGEACROSS="2" STYLEID="s50"/>');

    // Valid tables are unchanged.
    const ok = tableXml({
      columns: 2,
      colWidths: [100, 200],
      rowHeights: [12.5],
      rows: [[{ text: 'A', colspan: 2 }]],
    });
    expect(ok).toContain('COLUMNCOUNT="2" ROWCOUNT="1"');
    expect(ok).toContain('WIDTH="100"');
    expect(ok).toContain('WIDTH="200"');
    expect(ok).toContain('<ROW AUTOHEIGHT="0" HEIGHT="12.50">');
    expect(ok).toContain('<CEL MERGEACROSS="1" STYLEID="s50">');
  });

  it('yStructureToTable drops malformed metadata instead of throwing', () => {
    const doc = new Y.Doc();
    const yMap = doc.getMap('table');
    yMap.set('columns', 'x');
    yMap.set('colWidths', '{');
    yMap.set('rowHeights', '{"a":1}');
    yMap.set('styles', '[1]');
    yMap.set('rows', new Y.Array());

    expect(yStructureToTable(yMap)).toEqual({ columns: 0, rows: [] });

    yMap.set('columns', 3);
    yMap.set('colWidths', '[10,20,30]');
    yMap.set('rowHeights', '[null,4]');
    yMap.set('styles', '{"s1":{"backgroundColor":"#fff"}}');
    expect(yStructureToTable(yMap)).toEqual({
      columns: 3,
      rows: [],
      colWidths: [10, 20, 30],
      rowHeights: [null, 4],
      styles: { s1: { backgroundColor: '#fff' } },
    });
  });

  it('caps the column count at every source the editor renders from', () => {
    // Yjs table map.
    const doc = new Y.Doc();
    const yTable = doc.getMap('table');
    yTable.set('columns', 1e9);
    yTable.set('rows', new Y.Array());
    expect(yStructureToTable(yTable).columns).toBe(256);

    // Legacy JSON-string table slot.
    expect(blocksFrom({ table: '{"columns":1e9,"rows":[[{"text":"A","colspan":1}]]}' })[0].table.columns)
      .toBe(256);
    expect(blocksFrom({ table: '{"columns":"1e9","rows":[]}' })[0].table.columns).toBe(0);
    expect(blocksFrom({ table: '5' })[0].table).toBeUndefined();

    // .SEC file.
    const parsed = parseSEC(`<SEC><PRT><TAB><WBK><TDA COLUMNCOUNT="1000000000" ROWCOUNT="1">
      <ROW><CEL><DTA TYPE="STRING">A</DTA></CEL></ROW></TDA></WBK></TAB></PRT></SEC>`);
    expect(parsed.find((b) => b.type === 'table').table.columns).toBe(256);
  });

  it('normalizes a legacy JSON-string ref slot so it can be saved', () => {
    const [bad, mixed] = blocksFrom(
      { ref: '{"org":7,"entries":5}' },
      { ref: '{"org":"ASTM","entries":[null,{"rid":"R1","rtl":3},"x",{"rid":"R2","rtl":"T2"}]}' },
    );
    expect(bad.ref).toEqual({ org: '', entries: [] });
    expect(mixed.ref).toEqual({
      org: 'ASTM',
      entries: [{ rid: 'R1', rtl: '' }, { rid: 'R2', rtl: 'T2' }],
    });
    const xml = serializeSEC([bad, mixed], META);
    expect(xml).toContain('<RID>R1</RID>');
    expect(xml).toContain('<RTL>T2</RTL>');
  });

  it('normalizes the shape of a legacy JSON-string table slot', () => {
    const raw = '<b>bold</b> A&amp;B';
    const [block] = blocksFrom({
      table: JSON.stringify({
        columns: 2,
        rows: [
          [{ text: raw, colspan: 1 }, { text: 7, colspan: 2 }],
          5,
          [null, 'x', { text: 'c', colspan: '2', styleId: 's1' }],
        ],
        colWidths: 'x',
        rowHeights: [1, 2],
        styles: [1],
      }),
    });
    expect(block.table).toEqual({
      columns: 2,
      rows: [
        [{ text: raw, colspan: 1 }, { text: '', colspan: 2 }],
        [],
        [{ text: 'c', colspan: 1, styleId: 's1' }],
      ],
      rowHeights: [1, 2],
    });
    expect(blocksFrom({ table: '{"rows":{}}' })[0].table.rows).toEqual([]);
  });

  it('normalizeHtml keeps known formatting, drops other markup and matches the Y.Text path', () => {
    const out = normalizeHtml('<img src=x onerror=alert(1)>A&amp;B <b>bold</b><script>x()</script>');
    expect(out).not.toMatch(/<img|<script/);
    expect(out).toContain('A&amp;B');
    expect(out).toContain('bold</b>');

    // Same visible text a Y.Text cell shows, and a re-render is stable.
    for (const html of [
      '<img src=x onerror=alert(1)>A&amp;B <b>bold</b>',
      '<span class="mark-rid">ASTM</span> <i>it</i><br>next',
      'a < b & c',
    ]) {
      const doc = new Y.Doc();
      const yText = new Y.Text();
      doc.getMap('m').set('t', yText);
      seedYTextFromHtml(yText, html);
      expect(stripTags(normalizeHtml(html))).toBe(stripTags(yTextToHtml(yText)));
      expect(normalizeHtml(normalizeHtml(html))).toBe(normalizeHtml(html));
    }
  });
});

/** Blocks read back from a Y.Doc whose store holds the given raw slot values. */
function blocksFrom(...slots) {
  const doc = new Y.Doc();
  const yOrder = doc.getArray('order');
  const yStore = doc.getMap('store');
  slots.forEach((slot, i) => {
    const id = `b${i}`;
    const yMap = new Y.Map();
    yStore.set(id, yMap);
    yMap.set('id', id);
    yMap.set('type', slot.table ? 'table' : 'ref');
    yMap.set('part', 1);
    yMap.set('depth', 1);
    for (const [k, v] of Object.entries(slot)) yMap.set(k, v);
    yOrder.push([id]);
  });
  return yBlocksToArray(yOrder, yStore);
}
