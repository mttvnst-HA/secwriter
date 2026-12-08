import { describe, it, expect } from 'vitest';
import { computePlacement, computeLeft, computeBoundedPlacement, pickToastEdge } from '../menu-placement.js';

describe('computePlacement', () => {
  it('places below when there is room', () => {
    const r = computePlacement({
      anchorRect: { top: 100, bottom: 120 },
      viewportHeight: 800, menuHeight: 200, margin: 8,
    });
    expect(r.placement).toBe('below');
    expect(r.top).toBe(124); // bottom + ANCHOR_GAP(4)
    expect(r.maxHeight).toBeNull();
  });

  it('places above when below lacks room but above has it', () => {
    const r = computePlacement({
      anchorRect: { top: 700, bottom: 720 },
      viewportHeight: 800, menuHeight: 200, margin: 8,
    });
    expect(r.placement).toBe('above');
    expect(r.top).toBe(700 - 200 - 4);
  });

  it('clamps with maxHeight when neither side fits', () => {
    const r = computePlacement({
      anchorRect: { top: 300, bottom: 320 },
      viewportHeight: 600, menuHeight: 5000, margin: 8,
    });
    expect(['above', 'below']).toContain(r.placement);
    expect(r.maxHeight).toBeGreaterThan(0);
  });
});

describe('computeLeft', () => {
  it('returns the anchor left when it fits', () => {
    expect(computeLeft({ anchorRect: { left: 50 }, menuWidth: 280, viewportWidth: 1000, margin: 8 })).toBe(50);
  });
  it('clamps to the right viewport edge', () => {
    expect(computeLeft({ anchorRect: { left: 990 }, menuWidth: 280, viewportWidth: 1000, margin: 8 })).toBe(1000 - 280 - 8);
  });
  it('clamps to the left margin', () => {
    expect(computeLeft({ anchorRect: { left: -50 }, menuWidth: 280, viewportWidth: 1000, margin: 8 })).toBe(8);
  });
});

describe('computeBoundedPlacement', () => {
  // Editor scroll area: y 180 (below the toolbar) to 760 (above the status bar).
  const bounds = { boundsTop: 180, boundsBottom: 760, viewportHeight: 800, margin: 8 };

  it('opens below, under the anchor line, when it fits inside the bounds', () => {
    const r = computeBoundedPlacement({ ...bounds, anchorRect: { top: 300, bottom: 320 }, menuHeight: 320 });
    expect(r).toMatchObject({ placement: 'below', top: 324, bottom: null, maxHeight: 320 });
  });

  it('flips above — anchored by its bottom edge — rather than run under the status bar', () => {
    // 760 - 620 - 4 - 8 = 128px below: not enough for 320.
    const r = computeBoundedPlacement({ ...bounds, anchorRect: { top: 600, bottom: 620 }, menuHeight: 320 });
    expect(r).toMatchObject({ placement: 'above', top: null, bottom: 800 - 600 + 4, maxHeight: 320 });
  });

  it('shrinks to the larger side when neither fits, never crossing the bounds', () => {
    const r = computeBoundedPlacement({ ...bounds, anchorRect: { top: 430, bottom: 450 }, menuHeight: 320 });
    // below: 760-450-12 = 298; above: 430-180-12 = 238 → below, capped at 298.
    expect(r).toMatchObject({ placement: 'below', top: 454, maxHeight: 298 });
    expect(r.top + r.maxHeight).toBeLessThanOrEqual(760);
    const up = computeBoundedPlacement({ ...bounds, anchorRect: { top: 520, bottom: 540 }, menuHeight: 400 });
    // below: 208; above: 328 → above, capped so its top stays below the toolbar.
    expect(up).toMatchObject({ placement: 'above', maxHeight: 328 });
    expect(800 - up.bottom - up.maxHeight).toBeGreaterThanOrEqual(180);
  });

  it('never shrinks below minHeight', () => {
    const r = computeBoundedPlacement({ boundsTop: 0, boundsBottom: 200, viewportHeight: 200, margin: 8, anchorRect: { top: 90, bottom: 110 }, menuHeight: 320 });
    expect(r.maxHeight).toBe(120);
  });
});

describe('pickToastEdge', () => {
  const base = { viewportWidth: 1280, viewportHeight: 800, stackWidth: 400, stackHeight: 44, rightOffset: 24, bottomOffset: 51 };
  // Bottom slot ≈ x 848–1264, y 697–757.

  it('stays at the bottom when nothing is in the slot', () => {
    expect(pickToastEdge({ ...base, avoidRects: [] })).toBe('bottom');
    expect(pickToastEdge({ ...base, avoidRects: [{ left: 400, right: 401, top: 720, bottom: 740 }] })).toBe('bottom'); // caret left of slot
    expect(pickToastEdge({ ...base, avoidRects: [{ left: 900, right: 901, top: 300, bottom: 320 }] })).toBe('bottom'); // caret above slot
    expect(pickToastEdge({ ...base, avoidRects: [null] })).toBe('bottom');
  });

  it('moves to the top when the caret or a menu is in the slot', () => {
    expect(pickToastEdge({ ...base, avoidRects: [{ left: 900, right: 901, top: 720, bottom: 740 }] })).toBe('top');
    expect(pickToastEdge({ ...base, avoidRects: [{ left: 700, right: 980, top: 500, bottom: 710 }] })).toBe('top'); // slash menu overlapping
  });
});
