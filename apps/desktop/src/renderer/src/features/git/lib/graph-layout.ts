type CommitNode = { hash: string; parents: string[] };
export type GraphEdge = {
  from: number;
  to: number;
  color: number;
  fromNode?: boolean;
  toNode?: boolean;
};
export type GraphRow = {
  column: number;
  color: number;
  width: number;
  edges: GraphEdge[];
};

/** Carry pending parent lanes through topologically ordered commits. */
export function layoutGitGraph(commits: CommitNode[]): GraphRow[] {
  let lanes: Array<{ hash: string; color: number }> = [];
  let nextColor = 0;
  return commits.map((commit) => {
    const incoming = lanes.findIndex((lane) => lane.hash === commit.hash);
    const column = incoming < 0 ? lanes.length : incoming;
    if (incoming < 0) lanes.push({ hash: commit.hash, color: nextColor++ % 6 });
    const color = lanes[column]!.color;
    const before = [...lanes];
    const after = lanes.filter((_, index) => index !== column);
    commit.parents.forEach((hash, index) => {
      if (after.some((lane) => lane.hash === hash)) return;
      const lane = { hash, color: index === 0 ? color : nextColor++ % 6 };
      if (index === 0) after.splice(Math.min(column, after.length), 0, lane);
      else after.push(lane);
    });
    const edges: GraphEdge[] = [];
    before.forEach((lane, index) => {
      if (index === column) {
        if (incoming >= 0)
          edges.push({ from: index, to: column, color, toNode: true });
      } else {
        edges.push({
          from: index,
          to: after.findIndex((item) => item.hash === lane.hash),
          color: lane.color,
        });
      }
    });
    for (const parent of commit.parents) {
      const to = after.findIndex((lane) => lane.hash === parent);
      edges.push({ from: column, to, color: after[to]!.color, fromNode: true });
    }
    lanes = after;
    return {
      column,
      color,
      width: Math.max(before.length, after.length, 1),
      edges,
    };
  });
}
