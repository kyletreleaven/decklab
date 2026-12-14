import { useEffect, useState } from "react";
import type { Bucket } from "../lib/assets";
import { printingLabel } from "../lib/printings";
import * as scryfall from "../lib/scryfall";
import type { Card } from "../lib/types";

/**
 * The card's print run, to say which printing a bucket is: the detail's
 * own (`scryfall.printings`, memoised), so this sends no request the
 * selection did not already send.
 */
export function usePrintRun(oracleId: string): Card[] {
  const [runs, setRuns] = useState<Card[]>([]);
  useEffect(() => {
    let live = true;
    setRuns([]);
    scryfall.storedPrintings(oracleId).then((r) => live && r.length && setRuns(r));
    scryfall
      .printings(oracleId)
      .then((r) => live && r.length && setRuns(r))
      .catch(() => {}); // the detail's carousel says so
    return () => {
      live = false;
    };
  }, [oracleId]);
  return runs;
}

/** A bucket as a row says it: printing, finish, attributes; `unknown` for no printing. */
export function labeller(runs: Card[], unknown: string): (b: Bucket) => string {
  const byId = new Map(runs.map((c) => [c.id, c]));
  return (b) => {
    const c = b.printingId ? byId.get(b.printingId) : undefined;
    const s = b.shownId ? byId.get(b.shownId) : undefined;
    const printing = b.printingId
      ? c ? printingLabel(c) : b.printingId
      : b.shownId
        ? `${unknown}, suggested ${s ? printingLabel(s) : b.shownId}`
        : unknown;
    const attrs = Object.entries(b.attrs ?? {}).map(([k, v]) =>
      v === true ? k : v === false ? `not ${k}` : `${k} ${String(v)}`,
    );
    return [printing, b.finish, ...attrs].filter(Boolean).join(" · ");
  };
}

