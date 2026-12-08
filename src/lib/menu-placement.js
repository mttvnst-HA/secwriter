// src/lib/menu-placement.js
/**
 * menu-placement.js — viewport placement math for pointer/caret-anchored
 * popups. Extracted verbatim from SlashMenu.jsx so SlashMenu and the new
 * ContextMenu share one implementation. No logic change.
 */

const ANCHOR_GAP = 4; // px between anchor edge and menu edge

export function computePlacement({ anchorRect, viewportHeight, menuHeight, margin }) {
  const spaceBelow = viewportHeight - anchorRect.bottom - margin;
  const spaceAbove = anchorRect.top - margin;

  if (menuHeight <= spaceBelow) {
    return { placement: 'below', maxHeight: null, top: anchorRect.bottom + ANCHOR_GAP };
  }
  if (menuHeight <= spaceAbove) {
    return { placement: 'above', maxHeight: null, top: anchorRect.top - menuHeight - ANCHOR_GAP };
  }
  if (spaceBelow >= spaceAbove) {
    return { placement: 'below', maxHeight: Math.max(spaceBelow, 120), top: anchorRect.bottom + ANCHOR_GAP };
  }
  return { placement: 'above', maxHeight: Math.max(spaceAbove, 120), top: margin };
}

export function computeLeft({ anchorRect, menuWidth, viewportWidth, margin }) {
  const desired = anchorRect.left;
  return Math.max(margin, Math.min(desired, viewportWidth - menuWidth - margin));
}

/**
 * Placement for a caret-anchored menu that must stay inside a bounded region
 * (the editor's scroll area) rather than the whole viewport, so it never runs
 * over the toolbar above or under the status bar below.
 *
 * Unlike computePlacement this never needs the menu's real height to position
 * it: "above" is expressed as a CSS `bottom` offset, so a height estimate that
 * is a few px off (descriptions wrap) cannot push the menu onto the anchor
 * line. `maxHeight` is always returned — the caller applies it with
 * `overflow-y: auto` so an over-tall menu scrolls instead of spilling.
 *
 * @returns {{ placement: 'below'|'above', top: number|null, bottom: number|null, maxHeight: number }}
 */
export function computeBoundedPlacement({
  anchorRect, boundsTop, boundsBottom, viewportHeight, menuHeight, margin, minHeight = 120,
}) {
  const spaceBelow = boundsBottom - anchorRect.bottom - ANCHOR_GAP - margin;
  const spaceAbove = anchorRect.top - boundsTop - ANCHOR_GAP - margin;
  const below = (space) => ({
    placement: 'below', top: anchorRect.bottom + ANCHOR_GAP, bottom: null,
    maxHeight: Math.max(Math.min(menuHeight, space), minHeight),
  });
  const above = (space) => ({
    placement: 'above', top: null, bottom: viewportHeight - anchorRect.top + ANCHOR_GAP,
    maxHeight: Math.max(Math.min(menuHeight, space), minHeight),
  });
  if (menuHeight <= spaceBelow) return below(spaceBelow);
  if (menuHeight <= spaceAbove) return above(spaceAbove);
  return spaceBelow >= spaceAbove ? below(spaceBelow) : above(spaceAbove);
}

/**
 * Which edge a bottom-right toast stack should sit on: 'bottom' by default,
 * 'top' when the bottom slot would cover something the user is working with
 * (the caret, an open menu). Rects are viewport coordinates.
 */
export function pickToastEdge({ avoidRects, viewportWidth, viewportHeight, stackWidth, stackHeight, rightOffset, bottomOffset, pad = 8 }) {
  const slot = {
    left: viewportWidth - rightOffset - stackWidth - pad,
    right: viewportWidth - rightOffset + pad,
    top: viewportHeight - bottomOffset - stackHeight - pad,
    bottom: viewportHeight - bottomOffset + pad,
  };
  const hit = (avoidRects || []).some((r) => r
    && r.right > slot.left && r.left < slot.right
    && r.bottom > slot.top && r.top < slot.bottom);
  return hit ? 'top' : 'bottom';
}
