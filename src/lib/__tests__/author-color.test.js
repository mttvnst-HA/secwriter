// src/lib/__tests__/author-color.test.js
//
// Revision author colors come from collaborators and are written into
// `style="--author-color:<value>"`. Only a plain color may reach that style:
// a `;` would add declarations (e.g. position:fixed overlays) in every
// viewer's editor.
import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { parseHTML } from 'linkedom';
import { safeCssColor } from '../css-color.js';
import { yTextToHtml } from '../ytext-html.js';
import { pmFragmentToHtml } from '../pmdoc-html.js';
import { schema } from '../pm-schema.js';
import { annotateDomWithDiff } from '../text-diff.js';

const EVIL = 'red;position:fixed;inset:0;background:url(https://example.invalid/x)';

// text-diff builds nodes on the global document; same setup as
// text-diff.test.js (linkedom document plus a splitText polyfill).
const { document: linkedomDoc } = parseHTML('<!DOCTYPE html><html><body></body></html>');
if (typeof globalThis.document === 'undefined') globalThis.document = linkedomDoc;
{
  const TextProto = Object.getPrototypeOf(linkedomDoc.createTextNode('x'));
  if (typeof TextProto.splitText !== 'function') {
    TextProto.splitText = function splitText(offset) {
      const after = this.textContent.slice(offset);
      this.textContent = this.textContent.slice(0, offset);
      const newNode = linkedomDoc.createTextNode(after);
      if (this.nextSibling) this.parentNode.insertBefore(newNode, this.nextSibling);
      else this.parentNode.appendChild(newNode);
      return newNode;
    };
  }
}

describe('revision author color', () => {
  it('safeCssColor accepts plain colors and rejects anything else', () => {
    for (const ok of ['#abc', '#AABBCC', '#aabbccdd', 'hsl(120, 70%, 45%)', 'hsla(120 70% 45% / 0.5)',
      'rgb(1,2,3)', 'rgba(1, 2, 3, 0.5)', 'hsl(120deg, 70%, 45%)', 'red', ' teal ']) {
      expect(safeCssColor(ok)).toBe(ok.trim());
    }
    for (const bad of [EVIL, 'red;', 'url(x)', 'var(--x)', 'expression(alert(1))', 'red }',
      'rgb(1,2,3);x:y', '#ggg', '', '   ', null, undefined, 5, {}, 'a'.repeat(65)]) {
      expect(safeCssColor(bad)).toBeNull();
    }
  });

  it('keeps a peer color out of every style attribute it reaches', () => {
    // Y.Text path (legacy slots, table cells).
    const doc = new Y.Doc();
    const yText = doc.getText('t');
    yText.insert(0, 'a', { revision: 'add', revisionAuthor: 'u1', revisionAuthorColor: EVIL });
    yText.insert(1, 'b', { revision: 'add', revisionAuthor: 'u2', revisionAuthorColor: 'hsl(10, 70%, 45%)' });
    const ytHtml = yTextToHtml(yText);
    expect(ytHtml).not.toContain('position');
    expect(ytHtml).toContain('style="--author-color:hsl(10, 70%, 45%)"');

    // PM schema (live editor DOM) and pmdoc-html (Y.XmlFragment -> html).
    const evilMark = schema.marks.revisionAdd.create({ authorId: 'u1', authorColor: EVIL });
    const okMark = schema.marks.revisionAdd.create({ authorId: 'u2', authorColor: '#7a3' });
    expect(schema.marks.revisionAdd.spec.toDOM(evilMark)[1].style).toBeUndefined();
    expect(schema.marks.revisionAdd.spec.toDOM(okMark)[1].style).toBe('--author-color:#7a3');
    const pmDoc = schema.node('doc', null, [schema.node('paragraph', null, [
      schema.text('a', [evilMark]), schema.text('b', [okMark]),
    ])]);
    const pmHtml = pmFragmentToHtml(pmDoc);
    expect(pmHtml).not.toContain('position');
    expect(pmHtml).toContain('style="--author-color:#7a3"');

    // text-diff annotation (TitleBlock blur diff).
    const container = linkedomDoc.createElement('div');
    container.innerHTML = '<span>the fox</span>';
    annotateDomWithDiff(container, 'the quick fox', { id: 'u1', name: 'A', color: EVIL });
    const del = container.querySelector('del.mark-del');
    expect(del).toBeTruthy();
    expect(del.getAttribute('style') || '').not.toContain('position');
    expect(del.getAttribute('data-author-color')).toBeNull();
  });
});
