import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { pickToastEdge } from '../lib/menu-placement.js';

/**
 * Lightweight toast primitive — no dependencies, no portal.
 *
 * Usage:
 *   const toasts = useToasts();
 *   toasts.push({ kind: 'info', title: 'Saved', body: 'Wrote 2.1 KB.' });
 *   <ToastStack toasts={toasts.items} onDismiss={toasts.dismiss} />
 *
 * Toasts auto-dismiss after `ttl` ms (default 4000). `kind` controls the
 * accent color: 'info' | 'success' | 'warn' | 'error'. Action buttons are
 * optional — pass `actions: [{ label, onClick }]` for "Copy link"-style
 * affordances that replace the previous alert() dialogs.
 *
 * Placement: the stack sits bottom-right, lifted clear of the status bar. If
 * that slot would cover the caret or an open slash menu, the stack moves to
 * the top-right of the editor area for as long as that is true — a toast
 * must never sit on top of the line the user is typing on.
 */

const EDGE_GAP = 12;
const RIGHT_OFFSET = 24;
const MAX_WIDTH = 400;

/** Viewport rects the stack must not cover: the caret and any open menu. */
function collectAvoidRects() {
  const rects = [];
  const active = document.activeElement;
  const editing = active && (active.isContentEditable
    || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
  if (editing) {
    const sel = window.getSelection?.();
    let r = null;
    if (sel && sel.rangeCount && active.contains(sel.anchorNode)) {
      r = sel.getRangeAt(0).getBoundingClientRect?.() ?? null;
      // A collapsed range in an empty element reports an all-zero rect.
      if (r && r.width === 0 && r.height === 0 && r.top === 0) r = null;
    }
    rects.push(r || active.getBoundingClientRect());
  }
  const menu = document.getElementById('sim-slash-listbox');
  if (menu) rects.push(menu.getBoundingClientRect());
  return rects;
}

function measureOffsets() {
  const bar = document.querySelector('[data-sim-statusbar]');
  const scroller = document.querySelector('[data-sim-editor-scroll]');
  return {
    bottom: (bar ? bar.getBoundingClientRect().height : 0) + EDGE_GAP,
    top: (scroller ? Math.max(scroller.getBoundingClientRect().top, 0) : 0) + EDGE_GAP,
  };
}


const KIND_ACCENT = {
  info: '#2563eb',
  success: '#16a34a',
  warn: '#d97706',
  error: '#dc2626',
};

let nextId = 1;

export function useToasts() {
  const [items, setItems] = useState([]);
  const timersRef = useRef(new Map());

  const dismiss = useCallback((id) => {
    setItems((prev) => prev.filter((t) => t.id !== id));
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const push = useCallback((toast) => {
    const id = nextId++;
    const ttl = toast.ttl ?? 4000;
    setItems((prev) => [...prev, { id, kind: 'info', ...toast }]);
    if (ttl > 0) {
      const timer = setTimeout(() => dismiss(id), ttl);
      timersRef.current.set(id, timer);
    }
    return id;
  }, [dismiss]);

  // Clear all timers on unmount.
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);

  // A2 — stable return object so consumers can depend on `toasts.push`
  // via a ref without re-running effects every render. `push` and
  // `dismiss` are already useCallback with stable deps; `items` is the
  // only member that changes per render.
  return useMemo(() => ({ items, push, dismiss }), [items, push, dismiss]);
}

export default function ToastStack({ toasts, onDismiss }) {
  const stackRef = useRef(null);
  const [layout, setLayout] = useState({ edge: 'bottom', top: EDGE_GAP, bottom: 24 });
  const count = toasts ? toasts.length : 0;

  // Re-evaluate the edge whenever the stack changes size and whenever the
  // caret, scroll position or viewport moves while a toast is showing.
  useLayoutEffect(() => {
    if (count === 0) return undefined;
    const update = () => {
      const el = stackRef.current;
      if (!el) return;
      const box = el.getBoundingClientRect();
      const offsets = measureOffsets();
      const edge = pickToastEdge({
        avoidRects: collectAvoidRects(),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        stackWidth: box.width || MAX_WIDTH,
        stackHeight: box.height,
        rightOffset: RIGHT_OFFSET,
        bottomOffset: offsets.bottom,
      });
      setLayout((prev) => (prev.edge === edge && prev.top === offsets.top && prev.bottom === offsets.bottom
        ? prev
        : { edge, top: offsets.top, bottom: offsets.bottom }));
    };
    update();
    document.addEventListener('selectionchange', update);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, { passive: true, capture: true });
    return () => {
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, { capture: true });
    };
  }, [count]);

  if (count === 0) return null;
  return (
    <div
      ref={stackRef}
      role="status"
      aria-live="polite"
      data-toast-edge={layout.edge}
      style={{
        position: 'fixed',
        top: layout.edge === 'top' ? layout.top : undefined,
        bottom: layout.edge === 'bottom' ? layout.bottom : undefined,
        right: RIGHT_OFFSET,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        zIndex: 10000,
        maxWidth: MAX_WIDTH,
      }}
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          style={{
            background: 'var(--sim-bg, #ffffff)',
            color: 'var(--sim-text, #1e293b)',
            border: `1px solid ${KIND_ACCENT[t.kind] || KIND_ACCENT.info}`,
            borderLeft: `4px solid ${KIND_ACCENT[t.kind] || KIND_ACCENT.info}`,
            borderRadius: 6,
            padding: '10px 12px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.12)',
            fontSize: 13,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              {t.title && (
                <div style={{ fontWeight: 600, marginBottom: t.body ? 2 : 0 }}>
                  {t.title}
                </div>
              )}
              {t.body && (
                <div style={{ wordBreak: 'break-word', opacity: 0.85 }}>
                  {t.body}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="Dismiss"
              style={{
                background: 'transparent',
                border: 'none',
                cursor: 'pointer',
                padding: 0,
                marginLeft: 4,
                fontSize: 16,
                lineHeight: 1,
                color: 'var(--sim-text, #64748b)',
                opacity: 0.6,
              }}
            >
              ×
            </button>
          </div>
          {Array.isArray(t.actions) && t.actions.length > 0 && (
            <div style={{ display: 'flex', gap: 8 }}>
              {t.actions.map((a, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => {
                    try { a.onClick?.(); } finally {
                      if (a.dismissAfter !== false) onDismiss(t.id);
                    }
                  }}
                  style={{
                    background: KIND_ACCENT[t.kind] || KIND_ACCENT.info,
                    color: '#fff',
                    border: 'none',
                    borderRadius: 4,
                    padding: '4px 10px',
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {a.label}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
