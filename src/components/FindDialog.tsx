import { useEffect, useState } from "react";
import { bucketKey, whereIs, type AssetNode, type Bucket } from "../lib/assets";
import { select, execute } from "../lib/db";
import { isA } from "../lib/ontology";
import { labeller, usePrintRun } from "./bucketLabels";

type Found = Awaited<ReturnType<typeof whereIs>>;

/** What an asset's counts say of the card: held, asked for, or listed. */
const ROLES = [
  { key: "held", heading: "Held in", test: (n: AssetNode) => isA(n.type, "place") },
  { key: "asked", heading: "Asked for by", test: (n: AssetNode) => isA(n.type, "checklist") },
  { key: "listed", heading: "Listed in", test: (n: AssetNode) => n.type === "list pool" },
] as const;

/**
 * *Find this card in…* (docs/inventory/buckets.md): every asset with a count
 * of the card — places holding it, checklists asking for it, pools listing
 * it — and, given a place to move into, *move one here* from any place
 * holding it, its count kept. Where copies move **between** places: the
 * carousel's editor only corrects the record of copies that stay put. Read
 * from the lab, so no requests: the print run is the card panel's own.
 */
export function FindDialog({
  oracleId,
  name,
  assets,
  into,
  version,
  onTake,
  onClose,
}: {
  oracleId: string;
  name: string;
  assets: Map<string, AssetNode>;
  /** The place to move copies into; absent, the dialog only finds. */
  into?: { id: string; name: string } | null;
  /** Bumped by any edit, to read it again. */
  version: number;
  /** One copy of `bucket` from the place `fromId` into `into`. Throws, to say why. */
  onTake: (fromId: string, bucket: Bucket) => Promise<void>;
  onClose: () => void;
}) {
  const [found, setFound] = useState<Found | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runs = usePrintRun(oracleId);

  useEffect(() => {
    let live = true;
    whereIs({ select, execute }, oracleId).then(
      (f) => live && setFound(f),
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [oracleId, version]);

  // Grouped by asset, in path order, under what its counts say of the card.
  const byAsset = new Map<string, Found>();
  for (const f of found ?? []) byAsset.set(f.assetId, [...(byAsset.get(f.assetId) ?? []), f]);
  const groups = ROLES.map((role) => ({
    ...role,
    assets: [...byAsset]
      .map(([id, rows]) => ({ node: assets.get(id), rows }))
      .filter((a): a is { node: AssetNode; rows: Found } => !!a.node && role.test(a.node))
      .sort((a, b) => a.node.path.join("/").localeCompare(b.node.path.join("/"))),
  })).filter((g) => g.assets.length);

  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog wide find-dialog" onClick={(e) => e.stopPropagation()}>
        <h3>Find {name}</h3>
        {into ? (
          <div className="hint">← moves one copy into {into.name}, as it is.</div>
        ) : (
          <div className="hint">Open a place, or a deck's zone, to move copies into it.</div>
        )}
        {error && <div className="status error">{error}</div>}
        {found && !groups.length && <div className="hint">In nothing yet.</div>}
        {groups.map((g) => (
          <section key={g.key} className="find-group">
            <h4>{g.heading}</h4>
            {g.assets.map(({ node, rows }) => {
              const label = labeller(runs, g.key === "held" ? "printing not recorded" : "any printing");
              const here = node.id === into?.id;
              return (
                <div key={node.id} className="find-asset">
                  <div className="find-path">
                    {node.path.join("/")}
                    {here && <span className="hint"> · here</span>}
                  </div>
                  {rows.map((r) => (
                    <div key={bucketKey(r.bucket)} className="bucket-line">
                      {r.qty !== null && <span className="bucket-qty">{r.qty}×</span>}
                      <span className="bucket-label">{label(r.bucket)}</span>
                      {g.key === "held" && into && !here && (
                        <span className="bucket-buttons">
                          <button
                            title={`Move one from ${node.path.join("/")} into ${into.name}`}
                            onClick={async () => {
                              setError(null);
                              try {
                                await onTake(node.id, r.bucket);
                              } catch (e) {
                                setError(e instanceof Error ? e.message : String(e));
                              }
                            }}
                          >
                            ←
                          </button>
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              );
            })}
          </section>
        ))}
        <div className="actions">
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
