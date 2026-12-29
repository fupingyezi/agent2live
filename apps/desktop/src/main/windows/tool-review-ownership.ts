/** 主进程协调独立 renderer：每个可见窗口最多拥有一个待审项，每个待审项只有一个拥有者。 */
export class ToolReviewOwnership {
  private readonly byWindow = new Map<number, string>()

  claim(sender: number, candidates: readonly string[], visibleWindows: readonly number[]): string | null {
    for (const id of this.byWindow.keys()) {
      if (!visibleWindows.includes(id)) this.byWindow.delete(id)
    }
    if (!visibleWindows.includes(sender)) return null
    const current = this.byWindow.get(sender)
    if (current !== undefined && candidates.includes(current)) return current
    this.byWindow.delete(sender)
    const owned = new Set(this.byWindow.values())
    const next = candidates.find((id) => !owned.has(id))
    if (next === undefined) return null
    this.byWindow.set(sender, next)
    return next
  }
}
