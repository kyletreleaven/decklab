# 011 — With All Magic behind, an `in:<set>` search leaves the goal's section short

**Status:** open · cause found
**Reproduced:** not yet — derived from reading code

## Symptom
A collection that `checks` a checklist, *Show goal* on, All Magic drawn
behind (*Show not in*). Searching `in:<set>` narrows the goal's section,
its `held / asked`, and the *Goal* stat to the cards of that set the card
store already has. Cards the goal lists that were printed in the set, but
whose printings there the store does not hold yet, are left out. The plain
view, without All Magic behind, gets it right.

## Repro
1. In the lab, give a place a checklist in *Checks*. The checklist should
   list a card printed in a set the store has never fetched whole (no
   `set_fetches` row for it), and the store should hold no printing of that
   card in that set.
2. Open the place, tick *Show not in <place>* and *Show goal*.
3. Search `in:<that set>`.

**Observed (expected from the code):** the card is missing from the goal's
section, and the tally leaves it out.
**Expected:** it is listed, as it is with *Show not in* unticked.

## Proof
No test yet. The goal check runs in a React effect. A test needs either
the effect pulled into a function taking a `fillInSets` stand-in, or a
component test.

## Cause
`AssetView.tsx`, the effect that computes `checked`. With All Magic behind,
it checks the goal against the panel's search (`behindQuery`), which the
panel reports through `Behind.onSearch`. It calls `checkedContents` with that
query directly, and the local `in:` term answers from whatever printings
the store holds. The plain view does not have this problem: its main effect
calls `fillInSets(query)` before anything compiles locally, and the goal is
checked after that. The panel's search goes to Scryfall, which needs no
filling, so nothing ever fills the set for the goal's local check.

## Fix
Blank until fixed. Likely: call `fillInSets(goalQuery)` in the goal effect
before `checkedContents`. It is memoised per set code, so this costs
nothing when the set is already filled, and one walk of the set otherwise.
