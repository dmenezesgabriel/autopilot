/** Two commits by hash, full or abbreviated: what `to` has that `from` does not is what an iteration shipped. */
export type CommitRange = { from: string; to: string };

/** Each commit's parents as positions in one list where every commit comes before its parents. */
type CommitGraph = { positions: Map<string, number>; parents: number[][] };

/**
 * Counts the non-merge commits of each range from one `git rev-list --topo-order --parents` listing, as
 * `git rev-list --count --no-merges from..to` would; null for a range that names a commit the listing lacks.
 *
 * @example
 * countCommitsIn("c b\nb a\na\n", [{ from: "a", to: "c" }]); // [2]
 */
export function countCommitsIn(listing: string, ranges: readonly CommitRange[]): Array<number | null> {
  const graph = graphOf(listing);
  return ranges.map(({ from, to }) => {
    if (from === to) return 0;
    const [start, end] = [positionIn(graph, from), positionIn(graph, to)];
    return start === undefined || end === undefined ? null : countBetween(graph.parents, start, end);
  });
}

/** An abbreviated hash names the one commit it begins, as it does for git: a journal line of 2026-11-13 holds one. */
function positionIn({ positions }: CommitGraph, commit: string): number | undefined {
  const exact = positions.get(commit);
  if (exact !== undefined) return exact;
  const matches = [...positions.keys()].filter((candidate) => candidate.startsWith(commit));
  return matches.length === 1 ? positions.get(matches[0] ?? "") : undefined;
}

function graphOf(listing: string): CommitGraph {
  const lines = listing.split("\n").filter((line) => line !== "").map((line) => line.split(" "));
  const positions = new Map(lines.map(([commit = ""], position) => [commit, position]));
  const positionOf = (commit: string): number => {
    const position = positions.get(commit);
    if (position === undefined) throw new Error(`git rev-list --parents: expected parent ${JSON.stringify(commit)} to be listed`);
    return position;
  };
  return { positions, parents: lines.map(([, ...parents]) => parents.map(positionOf)) };
}

/**
 * Walks from both ends towards the root and stops once nothing is left that only `to` reaches. Children come
 * first in the list, so whether `from` reaches a commit is settled by the time the walk gets to it.
 */
function countBetween(parents: number[][], from: number, to: number): number {
  const excluded = new Set([from]);
  const wanted = new Set([to]);
  let count = 0;
  for (let at = Math.min(from, to); wanted.size > 0; at += 1) {
    const isExcluded = excluded.delete(at);
    const isWanted = wanted.delete(at);
    if (!isExcluded && !isWanted) continue;
    const own = parents[at] ?? [];
    const reached = isExcluded ? excluded : wanted;
    for (const parent of own) reached.add(parent);
    if (!isExcluded && own.length < 2) count += 1;
  }
  return count;
}
