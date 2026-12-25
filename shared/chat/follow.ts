/** Whether the conversation keeps to its end after a scroll. While the AI writes, any move up lets go (even a few px) and only
 *  the end takes it back; a page that got shorter also moves up, but lands at the end. With nothing being written, near the end is enough. */
export function follow(o: { was: boolean; top: number; lastTop: number; dist: number /* from the end */; live: boolean }): boolean {
  if (!o.live) return o.dist <= 80
  return o.dist <= 4 || (o.top >= o.lastTop && o.was)
}
