// Nodes deleted in this tab, by an action or an undo. The note tree is a live query, so it still holds a node for a
// moment after the node is deleted. The redirects to "the last page of a section" and "the last section" skip these;
// otherwise they lead straight back to the deleted node and to "page not found".
const gone = new Set<string>()

export const isGone = (id: string) => gone.has(id)

export function markGone(ids: Iterable<string>) {
  for (const id of ids) gone.add(id)
}

/** Back again (undo of a delete). */
export function unmarkGone(ids: Iterable<string>) {
  for (const id of ids) gone.delete(id)
}
