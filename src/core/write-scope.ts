/** Where one coordinated subtask may write, in a form that can be compared with another one. */
export interface WriteTarget {
  /** Canonical absolute path with `/`, folded to one spelling. */
  path: string;
  /** Physical identity of the item, then of each parent. Parts that do not exist yet extend their parent's identity. */
  ids: string[];
}
export interface WriteScope { targets: WriteTarget[] }

const nested = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/** True for equal, parent/child or aliased locations: two paths can name the same physical folder. */
export function scopesOverlap(left: WriteScope, right: WriteScope): boolean {
  return left.targets.some((a) => right.targets.some((b) =>
    nested(a.path, b.path) || nested(b.path, a.path) || b.ids.includes(a.ids[0]!) || a.ids.includes(b.ids[0]!)));
}
