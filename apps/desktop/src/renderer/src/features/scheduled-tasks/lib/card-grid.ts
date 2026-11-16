/**
 * The grid the template cards lay out on, both on the templates page and in
 * the sample under an empty task list. A constant rather than a copied
 * string, so the two cannot drift apart. (Tasks themselves are flat rows.)
 */

/**
 * The template cards' grid: a wider gutter, because these cards carry their
 * own padding and a 6px seam between two roomy cards reads as one block.
 *
 * And `1fr` as the upper bound, not a length. `auto-fill` counts repetitions
 * against a track's *max* sizing function whenever that is definite, so a max
 * of 34rem means a second column needs 2x544 + the gap -- 1100px -- before it
 * appears. The templates column is 1100px at its widest and rather less once
 * the sidebar has taken its share, so in practice the list was one 544px
 * column with 400px of empty space beside it, which reads as a page that
 * forgot to centre itself. With an indefinite max the count follows the
 * minimum instead, which is what the minimum was written for.
 */
export const TEMPLATE_GRID =
  'grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(26rem,100%),1fr))]';
