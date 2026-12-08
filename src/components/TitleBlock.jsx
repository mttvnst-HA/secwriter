import { useRef, useCallback, useEffect, useState } from "react";
import { sanitizePasteText } from "../lib/paste-sanitize.js";
import { NO_EXFIL_PROPS } from "../lib/no-exfil.js";

const LEVEL_HINT = "Tab/Shift+Tab to change level";
const LIMIT_HINT_MS = 2500;
// How long typing must pause before the text is committed to App state (the
// sidebar outline and status bar read it from there). Same cadence as
// PmEditableBlock's onUpdate debounce.
const INPUT_COMMIT_MS = 400;

function TitleBlock({ block, onFocus, isFocused, sectionNum, onUpdate, onPromote, onDemote, levelLimits, onEnterKey, onDelete, onFocusPrev, onFocusNext, readOnly }) {
  const ref = useRef(null);
  // Shown in place of the level hint when Tab / Shift+Tab could not move the
  // heading, so the key never fails silently.
  const [limitHint, setLimitHint] = useState(null);
  const limitTimerRef = useRef(null);
  const inputTimerRef = useRef(null);
  useEffect(() => () => {
    clearTimeout(limitTimerRef.current);
    clearTimeout(inputTimerRef.current);
  }, []);
  const flashLimit = useCallback((msg) => {
    setLimitHint(msg);
    clearTimeout(limitTimerRef.current);
    limitTimerRef.current = setTimeout(() => setLimitHint(null), LIMIT_HINT_MS);
  }, []);
  const isPart = block.html.startsWith("PART ");
  const depth = block.depth;

  // Sync block.html -> DOM whenever the external value changes and we aren't
  // the active editor (avoids stomping the caret while the user is typing).
  useEffect(() => {
    if (!ref.current || isPart) return;
    if (document.activeElement === ref.current) return;
    if (ref.current.innerHTML !== block.html) {
      ref.current.innerHTML = block.html;
    }
  }, [block.html, isPart]);

  const handleKeyDown = useCallback((e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      if (e.shiftKey) {
        if (levelLimits && !levelLimits.canPromote) flashLimit("Already at the top level");
        else { setLimitHint(null); onPromote(block.id); }
      } else {
        if (levelLimits && !levelLimits.canDemote) flashLimit("Can't go deeper than one level below the heading above");
        else { setLimitHint(null); onDemote(block.id); }
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (ref.current) onUpdate(block.id, ref.current.innerHTML);
      onEnterKey(block.id);
      return;
    }
    if (e.key === "Backspace") {
      const text = ref.current ? ref.current.textContent.trim() : "";
      if (text.length === 0) {
        e.preventDefault();
        onDelete(block.id);
        return;
      }
    }
    if (e.key === "ArrowUp") {
      const sel = window.getSelection();
      if (sel.rangeCount && sel.getRangeAt(0).collapsed) {
        const range = sel.getRangeAt(0);
        const pre = document.createRange();
        pre.setStart(ref.current, 0);
        pre.setEnd(range.startContainer, range.startOffset);
        if (pre.toString().length === 0) {
          e.preventDefault();
          if (ref.current) onUpdate(block.id, ref.current.innerHTML);
          onFocusPrev(block.id);
        }
      }
      return;
    }
    if (e.key === "ArrowDown") {
      const sel = window.getSelection();
      if (sel.rangeCount && sel.getRangeAt(0).collapsed) {
        const range = sel.getRangeAt(0);
        const post = document.createRange();
        post.setStart(range.endContainer, range.endOffset);
        post.setEnd(ref.current, ref.current.childNodes.length);
        if (post.toString().length === 0) {
          e.preventDefault();
          if (ref.current) onUpdate(block.id, ref.current.innerHTML);
          onFocusNext(block.id);
        }
      }
      return;
    }
  }, [block.id, onUpdate, onPromote, onDemote, levelLimits, flashLimit, onEnterKey, onDelete, onFocusPrev, onFocusNext]);

  // Commit while typing (debounced), not only on blur / Enter — otherwise the
  // sidebar outline shows a blank entry for a new heading until focus leaves.
  // The block.html → DOM sync effect above skips the focused element, so this
  // never moves the caret.
  const handleInput = useCallback(() => {
    clearTimeout(inputTimerRef.current);
    inputTimerRef.current = setTimeout(() => {
      const el = ref.current;
      if (el && el.innerHTML !== block.html) onUpdate(block.id, el.innerHTML);
    }, INPUT_COMMIT_MS);
  }, [block.id, block.html, onUpdate]);

  const handleBlur = useCallback(() => {
    clearTimeout(inputTimerRef.current);
    if (ref.current && !isPart) {
      onUpdate(block.id, ref.current.innerHTML);
    }
  }, [block.id, onUpdate, isPart]);

  const handlePaste = useCallback((e) => {
    e.preventDefault();
    const text = sanitizePasteText(e.clipboardData.getData('text/plain'));
    if (text) {
      document.execCommand('insertText', false, text);
    }
  }, []);

  const style = {
    fontFamily: "'Georgia', 'Cambria', serif",
    fontWeight: isPart ? 800 : depth === 1 ? 700 : 600,
    fontSize: isPart ? 18 : depth === 1 ? 15 : 14,
    textTransform: depth <= 1 ? "uppercase" : "none",
    letterSpacing: isPart ? "0.04em" : depth === 1 ? "0.02em" : 0,
    color: isPart ? "#0f172a" : depth === 1 ? "#1e293b" : "#334155",
    padding: isPart ? "20px 12px 8px" : depth === 1 ? "16px 12px 4px" : "10px 12px 2px",
    marginLeft: 0,
    borderBottom: isPart ? "2px solid #1e293b" : depth === 1 ? "1px solid #e2e8f0" : "none",
    cursor: "text",
    borderRadius: 3,
    backgroundColor: isFocused ? "#f1f5f9" : "transparent",
    display: "flex",
    alignItems: "baseline",
    gap: 8,
    outline: "none",
  };

  return (
    <div
      id={`block-${block.id}`}
      style={style}
      onClick={() => onFocus(block.id)}
      data-tag="TTL"
    >
      {sectionNum && (
        <span style={{
          color: "#6384a8",
          fontFamily: "'SF Mono', 'Consolas', monospace",
          fontSize: isPart ? 18 : depth === 1 ? 14 : 13,
          fontWeight: 700,
          flexShrink: 0,
          minWidth: depth === 1 ? 40 : depth === 2 ? 56 : depth === 3 ? 72 : 88,
          userSelect: "none",
        }}>
          {sectionNum}
        </span>
      )}
      {isPart ? (
        <span dangerouslySetInnerHTML={{ __html: block.html }} />
      ) : (
        <span
          ref={ref}
          data-block-id={block.id}
          contentEditable={!readOnly}
          {...NO_EXFIL_PROPS}
          suppressContentEditableWarning
          onKeyDown={readOnly ? undefined : handleKeyDown}
          onInput={readOnly ? undefined : handleInput}
          onPaste={readOnly ? undefined : handlePaste}
          onBlur={readOnly ? undefined : handleBlur}
          style={{ outline: "none", flex: 1, minWidth: 20, cursor: readOnly ? "not-allowed" : undefined }}
        />
      )}
      {isFocused && !isPart && (
        <span
          role={limitHint ? "status" : undefined}
          style={{
            fontSize: 10,
            fontWeight: limitHint ? 600 : 400,
            color: limitHint ? "#b45309" : "#94a3b8",
            // The heading row is uppercase / letter-spaced at level 1; the
            // hint is UI chrome, not heading text.
            textTransform: "none",
            letterSpacing: 0,
            fontFamily: "system-ui, sans-serif",
            whiteSpace: "nowrap",
            userSelect: "none",
            flexShrink: 0,
          }}
        >
          {limitHint || LEVEL_HINT}
        </span>
      )}
    </div>
  );
}

export default TitleBlock;
