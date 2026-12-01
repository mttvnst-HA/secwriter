// src/lib/__tests__/table-save-hardening.test.js
//
// Table metadata reaches the .SEC writer from collaborators (Yjs table maps)
// and from uploaded files (COLUMNCOUNT, WIDTH, HEIGHT). The server runs the
// writer on every store, so a malformed value must not throw, loop without
// bound, or be written into an attribute unescaped.
import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { serializeSEC } from '../sec-serializer.js';
import { yStructureToTable } from '../ytable-crdt.js';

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
});
