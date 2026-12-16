import { CONDITIONS } from "../lib/assets";
import type { CountFields, Flag } from "../lib/countEdit";

/** Finishes to offer when the printing is not known. */
export const ANY_FINISHES = ["nonfoil", "foil", "etched"];

/**
 * The selected count's finish and attributes, under the carousel: staged,
 * like its printing, until Set (docs/inventory/buckets.md → *The carousel as
 * the count's editor*).
 */
export function CountFieldsRow({
  fields,
  finishes,
  onChange,
}: {
  fields: CountFields;
  /** What the staged printing comes in; a finish it does not is kept, and flagged. */
  finishes: string[];
  onChange: (f: CountFields) => void;
}) {
  const set = <K extends keyof CountFields>(k: K, v: CountFields[K]) => onChange({ ...fields, [k]: v });
  const flag = (name: string, k: "signed" | "altered") => (
    <label>
      {name}
      <select value={fields[k]} onChange={(e) => set(k, e.target.value as Flag)}>
        <option value="">—</option>
        <option value="yes">yes</option>
        <option value="no">no</option>
      </select>
    </label>
  );
  return (
    <div className="count-fields">
      <label>
        Finish
        <select value={fields.finish} onChange={(e) => set("finish", e.target.value)}>
          <option value="">—</option>
          {[...new Set([...finishes, ...(fields.finish ? [fields.finish] : [])])].map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </label>
      <label>
        Condition
        <select value={fields.condition} onChange={(e) => set("condition", e.target.value)}>
          <option value="">—</option>
          {CONDITIONS.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      {flag("Signed", "signed")}
      {flag("Altered", "altered")}
      <label className="count-note">
        Note
        <input value={fields.note} onChange={(e) => set("note", e.target.value)} />
      </label>
    </div>
  );
}

/**
 * Over the carousel's art while something is staged: the slider — the
 * source left, the target right, `⇤ ← → ⇥` moving copies between them —
 * with peek and swap beside the source's number, then Set, which commits
 * it, and Reset, which drops it all. From ∞ the source is `∞`, and *all
 * right* is not offered.
 */
export function CountOverlay({
  transfer,
  onCross,
  onPeek,
  onSwap,
  onDrop,
  set,
  onSet,
  staged,
  onReset,
}: {
  /** Absent: nothing to split — the target is the source, or one copy and none held. */
  transfer?: { left: number; right: number; crossing: number };
  /** The number crossing, as the arrows leave it; ±Infinity for all. */
  onCross: (n: number) => void;
  /** The source drawn while hovered. Absent from ∞, which cannot be drawn. */
  onPeek?: (on: boolean) => void;
  /** Source and target exchanged. Absent where it cannot be: from ∞, or no move to scope. */
  onSwap?: () => void;
  /** The source dropped, ∞ instead, the target kept. Absent from ∞. */
  onDrop?: () => void;
  /** Set's state: disabled, and why, or what it will do. */
  set: { disabled: boolean; title: string };
  onSet: () => void;
  /** Anything staged, for Reset to drop. */
  staged: boolean;
  onReset: () => void;
}) {
  const endless = !!transfer && !Number.isFinite(transfer.left);
  return (
    <div className="art-preview">
      {/* The move on one row, the source's controls on the next. */}
      <div className="art-preview-row">
      {transfer && (
        <span className="count-transfer">
          <button title="All stay as they are" disabled={transfer.right === 0} onClick={() => onCross(-Infinity)}>
            ⇤
          </button>
          <button title="One fewer changes" disabled={transfer.right === 0} onClick={() => onCross(transfer.crossing - 1)}>
            ←
          </button>
          <span className="count-split" title={endless ? "From ∞ │ the target" : "The source │ the target"}>
            {endless ? "∞" : transfer.left} │ {transfer.right}
          </span>
          <button title="One more changes" disabled={transfer.left === 0} onClick={() => onCross(transfer.crossing + 1)}>
            →
          </button>
          {!endless && (
            <button title="All change" disabled={transfer.left === 0} onClick={() => onCross(Infinity)}>
              ⇥
            </button>
          )}
        </span>
      )}
      <span className={set.disabled ? "hint-wrap" : undefined} title={set.title}>
        <button disabled={set.disabled} onClick={onSet}>
          Set
        </button>
      </span>
      <button title={staged ? "Drop everything staged: back to the tile's own" : "Nothing staged"} disabled={!staged} onClick={onReset}>
        Reset
      </button>
      </div>
      {(onPeek || onSwap || onDrop) && (
        <div className="art-preview-row count-source">
          <button
            title={onPeek ? "Peek: the source, while hovered" : "From ∞: nothing to draw"}
            disabled={!onPeek}
            onMouseEnter={() => onPeek?.(true)}
            onMouseLeave={() => onPeek?.(false)}
          >
            🔍
          </button>
          <button title={onSwap ? "Swap source and target" : "Nothing to swap"} disabled={!onSwap} onClick={onSwap}>
            ⇄
          </button>
          <button title={onDrop ? "Drop the source: add from ∞ instead" : "From ∞ already"} disabled={!onDrop} onClick={onDrop}>
            ∞
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * A pool's carousel: the target a member, in or out — the pool tile's own
 * `+` / `×`, at once, since staging one yes or no for Set would be ceremony.
 */
export function MemberToggle({ held, why, onToggle }: { held: boolean; why: string | null; onToggle: () => void }) {
  return (
    <div className="art-preview">
      <span className={why ? "hint-wrap" : undefined} title={why ?? (held ? "Remove from the pool" : "Add to the pool")}>
        <button disabled={!!why} onClick={onToggle}>
          {held ? "×" : "+"}
        </button>
      </span>
    </div>
  );
}
