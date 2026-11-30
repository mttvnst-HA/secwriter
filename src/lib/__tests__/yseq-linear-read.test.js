// src/lib/__tests__/yseq-linear-read.test.js
//
// Server-side serialization reads client-controlled Yjs sequences (`order`,
// table rows, row cells). A client can integrate a string-content item into
// any of them, which counts as one element per character. An indexed
// get(i) loop then re-materializes the whole string per call (O(L^2)) and
// blocks the event loop. These tests pin the single linear pass and the
// element-type checks. A regression would time out at this L.
import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import { yBlocksToArray } from '../collab.js';
import { tableToYStructure, yStructureToTable } from '../ytable-crdt.js';

const L = 200000;

/** A root Y.Array named `name` holding one string-content item of length L. */
function stringContentArray(name) {
  const attacker = new Y.Doc();
  attacker.getText(name).insert(0, 'x'.repeat(L));
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(attacker));
  const arr = doc.getArray(name);
  expect(arr.length).toBe(L);
  return { doc, arr };
}

describe('linear reads of client-controlled Yjs sequences', () => {
  it('yBlocksToArray reads `order` in one pass and keeps only string ids', () => {
    const { doc, arr: yOrder } = stringContentArray('order');
    const yStore = doc.getMap('store');
    doc.transact(() => {
      const sub = new Y.Map();
      yStore.set('b1', sub);
      sub.set('id', 'b1');
      sub.set('type', 'txt');
      sub.set('html', new Y.Text('Hello'));
    });
    yOrder.push([42, null, 'b1', 'b1']);
    const getSpy = vi.spyOn(yOrder, 'get');

    const out = yBlocksToArray(yOrder, yStore);

    expect(getSpy).not.toHaveBeenCalled();
    expect(out.map((b) => b.id)).toEqual(['b1']);
  });

  it('yStructureToTable reads rows and cells in one pass and skips wrong types', () => {
    const doc = new Y.Doc();
    const yMap = doc.getMap('table');
    tableToYStructure(yMap, {
      columns: 2,
      rows: [[{ text: 'A1', colspan: 1 }, { text: 'B1', colspan: 1 }]],
    });
    const yRows = yMap.get('rows');
    yRows.get(0).push([42, null, 'junk']);
    yRows.push(['not-a-row', 7]);
    expect(yStructureToTable(yMap).rows.map((r) => r.map((c) => c.text)))
      .toEqual([['A1', 'B1']]);

    // String-content item as the rows sequence: every element is skipped.
    const { arr: badRows } = stringContentArray('rows');
    const rowsGet = vi.spyOn(badRows, 'get');
    const asRows = yStructureToTable({ get: (k) => (k === 'rows' ? badRows : undefined) });
    expect(rowsGet).not.toHaveBeenCalled();
    expect(asRows.rows).toEqual([]);

    // String-content item as a row: no cells are produced.
    const { arr: badRow } = stringContentArray('row');
    const cellGet = vi.spyOn(badRow, 'get');
    const asRow = yStructureToTable({
      get: (k) => (k === 'rows' ? { toArray: () => [badRow] } : undefined),
    });
    expect(cellGet).not.toHaveBeenCalled();
    expect(asRow.rows).toEqual([[]]);
  });
});
