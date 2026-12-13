import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * A right-click menu at `x`, `y`, kept on screen — opening upward or leftward
 * where it would run off — and closed by a click elsewhere, Escape, or the
 * window losing focus. The asset tree's menu, as a component.
 */
export function ContextMenu({
  x,
  y,
  onClose,
  children,
}: {
  x: number;
  y: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const gap = 4;
    const { width, height } = el.getBoundingClientRect();
    const fitsBelow = y + height <= window.innerHeight - gap;
    const fitsRight = x + width <= window.innerWidth - gap;
    el.style.top = `${Math.max(gap, fitsBelow ? y : y - height)}px`;
    el.style.left = `${Math.max(gap, fitsRight ? x : x - width)}px`;
  }, [x, y]);

  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return (
    <div ref={ref} className="context-menu" style={{ left: x, top: y }} role="menu" onClick={(e) => e.stopPropagation()}>
      {children}
    </div>
  );
}
