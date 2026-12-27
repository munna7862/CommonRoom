// One outgoing edge per task. Validate every chain, including existing descendants of an edited task.
export const MAX_EDGES = 500;
export function validGraph(edges: Map<string, string>) {
  if (edges.size > MAX_EDGES) return false;
  for (const task of edges.keys()) {
    let id: string | undefined = task;
    for (let depth = 0; id !== undefined; depth++) {
      if (depth > 12) return false;
      id = edges.get(id);
    }
  }
  return true;
}
