// src/lib/__tests__/yseq-linear-read.test.js
//
// Server-side serialization and the browser publish paths read
// client-controlled Yjs sequences (`order`, table rows, row cells, ref
// entries). A client can integrate a string-content item into any of them,
// which counts as one element per character. An indexed get(i) loop then
// re-materializes the whole string per call (O(L^2)) and blocks the event
// loop. These tests pin the single linear pass and the element-type checks.
// A regression would time out at this L.
import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import { applyBlocksToYDoc, seedYBlocks, yBlocksToArray } from '../collab.js';
import {
  applyTableCellEdits, tableToYStructure, yStructureToTable,
} from '../ytable-crdt.js';
import { applyRefEdits, refToYStructure, yStructureToRef } from '../yref-crdt.js';

const L = 200000;

/** Apply a peer update that puts one L-character string item under root `name`. */
function injectString(doc, name) {
  const attacker = new Y.Doc();
  attacker.getText(name).insert(0, 'x'.repeat(L));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(attacker));
}

/** A root Y.Array named `name` holding one string-content item of length L. */
function stringContentArray(name) {
  const doc = new Y.Doc();
  injectString(doc, name);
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

  it('applyBlocksToYDoc reconciles `order` in one pass and drops junk and repeats', () => {
    const doc = new Y.Doc();
    const yOrder = doc.getArray('order');
    const yStore = doc.getMap('store');
    const blocks = ['x', 'b1', 'b2'].map((id) => ({ id, type: 'txt', part: 1, depth: 1, html: id }));
    seedYBlocks(doc, yOrder, yStore, blocks);
    // L repeats of the real id 'x', plus a non-string id and a repeated 'b1'.
    injectString(doc, 'order');
    yOrder.push([42, 'b1']);
    expect(yOrder.length).toBe(L + 5);
    const getSpy = vi.spyOn(yOrder, 'get');

    applyBlocksToYDoc(doc, yOrder, yStore, [blocks[2], blocks[0], blocks[1]]);

    expect(getSpy).not.toHaveBeenCalled();
    expect(yOrder.toArray()).toEqual(['b2', 'x', 'b1']);
  });

  it('applyRefEdits reads entries in one pass and edits only Y.Map entries', () => {
    const doc = new Y.Doc();
    const yRef = doc.getMap('ref');
    const prev = {
      org: 'ASTM',
      entries: [{ rid: 'A1', rtl: 'one' }, { rid: 'A2', rtl: 'two' }, { rid: 'A3', rtl: 'three' }],
    };
    refToYStructure(yRef, prev);
    yRef.get('entries').insert(1, ['junk', 7]);
    const next = { org: 'ASTM', entries: [{ rid: 'A1', rtl: 'one' }, { rid: 'B2', rtl: 'two' }] };
    applyRefEdits(yRef, prev, next);
    expect(yStructureToRef(yRef)).toEqual(next);

    // String-content item ahead of the only real entry.
    const { doc: d2, arr: badEntries } = stringContentArray('entries');
    const entry = new Y.Map();
    entry.set('rid', new Y.Text('R1'));
    entry.set('rtl', new Y.Text('T1'));
    badEntries.push([entry]);
    const getSpy = vi.spyOn(badEntries, 'get');
    const fake = { doc: d2, get: (k) => (k === 'entries' ? badEntries : undefined) };
    applyRefEdits(fake, { org: '', entries: [{ rid: 'R1', rtl: 'T1' }] },
      { org: '', entries: [{ rid: 'R2', rtl: 'T1' }] });
    expect(getSpy).not.toHaveBeenCalled();
    expect(yStructureToRef(fake).entries).toEqual([{ rid: 'R2', rtl: 'T1' }]);
  });

  it('applyTableCellEdits reads rows in one pass and targets the cells yStructureToTable reports', () => {
    const doc = new Y.Doc();
    const yMap = doc.getMap('table');
    tableToYStructure(yMap, {
      columns: 2,
      rows: [
        [{ text: 'A1', colspan: 1 }, { text: 'B1', colspan: 1 }],
        [{ text: 'A2', colspan: 1 }, { text: 'B2', colspan: 1 }],
      ],
    });
    const yRows = yMap.get('rows');
    yRows.insert(0, ['junk-row']);
    yRows.get(2).insert(0, [null]);
    applyTableCellEdits(yMap, [{ row: 1, cell: 0, html: 'X' }]);
    expect(yStructureToTable(yMap).rows.map((r) => r.map((c) => c.text)))
      .toEqual([['A1', 'B1'], ['X', 'B2']]);

    // String-content item ahead of the only real row.
    const { arr: badRows } = stringContentArray('rows');
    const cell = new Y.Map();
    cell.set('text', new Y.Text('old'));
    const row = new Y.Array();
    row.push([cell]);
    badRows.push([row]);
    const getSpy = vi.spyOn(badRows, 'get');
    const fake = { get: (k) => (k === 'rows' ? badRows : undefined) };
    applyTableCellEdits(fake, [{ row: 0, cell: 0, html: 'new' }]);
    expect(getSpy).not.toHaveBeenCalled();
    expect(yStructureToTable(fake).rows.map((r) => r.map((c) => c.text))).toEqual([['new']]);
  });
});
