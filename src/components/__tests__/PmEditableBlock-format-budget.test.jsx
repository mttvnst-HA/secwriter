// @vitest-environment jsdom
//
// A peer can write a Y.XmlText holding thousands of format keys the schema
// does not know. y-prosemirror's binding calls toDelta() on it, which copies
// every active key into every run, so binding it could freeze the tab.
// PmEditableBlock must check the fragment's formatting budget before it
// binds, and again when a remote update lands (before y-prosemirror's own
// observer runs), and show a non-editing placeholder instead.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import * as Y from 'yjs';
import { prosemirrorToYXmlFragment } from 'y-prosemirror';

import PmEditableBlock from '../PmEditableBlock.jsx';
import { htmlToPmFragment } from '../../lib/pmdoc-html.js';
import * as linting from '../../lib/linting.js';

function props(yStore, id) {
  return {
    block: { id, type: 'txt', html: '<p>hello</p>' },
    yStore,
    onUpdate: vi.fn(),
    onEnterKey: vi.fn(),
    isFocused: false,
    onFocus: vi.fn(),
    oliLabel: null,
    onDelete: vi.fn(),
    onFocusPrev: vi.fn(),
    onFocusNext: vi.fn(),
    onConvertBlock: vi.fn(),
    onChangeOliLevel: vi.fn(),
    resolveHtml: (html) => html,
    tailorKey: null,
    trackChanges: false,
    identity: { name: 'tester' },
    onAcceptRevision: vi.fn(),
    onRejectRevision: vi.fn(),
    onRevisionAction: vi.fn(),
    commentsState: null,
    onCommentClick: vi.fn(),
    onInlineFix: vi.fn(),
    lintingState: linting.createInitial({ enabled: false }),
    lintingDispatch: vi.fn(),
    showTags: false,
    readOnly: false,
  };
}

function seed(ydoc, id) {
  const yStore = ydoc.getMap('store');
  ydoc.transact(() => {
    const yMap = new Y.Map();
    yMap.set('type', 'txt');
    const yXml = new Y.XmlFragment();
    yMap.set('html', yXml);
    yStore.set(id, yMap);
    prosemirrorToYXmlFragment(htmlToPmFragment('<p>hello world</p>'), yXml);
  }, 'local-apply');
  return yStore;
}

// The first XmlText node in the block's fragment.
function textNode(yStore, id) {
  for (const el of yStore.get(id).get('html').toArray()) {
    if (el.length > 0) return el.get(0);
  }
  return null;
}

// 2000 unknown keys, key i active from char i to the end.
function bomb(xt) {
  xt.insert(0, 'x'.repeat(2000));
  for (let i = 0; i < 2000; i++) xt.format(i, 2000 - i, { [`k${i}`]: true });
}

describe('PmEditableBlock formatting budget', () => {
  let ydoc;
  beforeEach(() => { ydoc = new Y.Doc(); });
  afterEach(() => { ydoc?.destroy?.(); });

  it('does not bind an over-budget fragment and shows the placeholder', async () => {
    const yStore = seed(ydoc, 'b1');
    const xt = textNode(yStore, 'b1');
    bomb(xt);
    xt.toDelta = () => { throw new Error('unbounded toDelta() called'); };
    let container;
    await act(async () => {
      ({ container } = render(<PmEditableBlock {...props(yStore, 'b1')} />));
    });
    expect(container.querySelector('[data-pm-editor="true"]')).toBeNull();
    expect(container.querySelector('.migration-partial-banner').textContent).toContain('more formatting');
  });

  it('unbinds before y-prosemirror reads a remote over-budget update', async () => {
    const yStore = seed(ydoc, 'b2');
    let container;
    await act(async () => {
      ({ container } = render(<PmEditableBlock {...props(yStore, 'b2')} />));
    });
    expect(container.querySelector('[data-pm-editor="true"]')).not.toBeNull();

    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    const before = Y.encodeStateVector(peer);
    bomb(textNode(peer.getMap('store'), 'b2'));
    textNode(yStore, 'b2').toDelta = () => { throw new Error('unbounded toDelta() called'); };
    await act(async () => {
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, before), 'remote');
    });
    expect(container.querySelector('[data-pm-editor="true"]')).toBeNull();
    expect(container.querySelector('.migration-partial-banner')).not.toBeNull();
    peer.destroy();
  });
});
