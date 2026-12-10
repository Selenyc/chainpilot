export type StepBounds = { top: number; height: number }

export function findTargetIndex(cards: readonly StepBounds[], fromIndex: number, dragCenterY: number): number {
  let toIndex = fromIndex
  for (const [index, { top, height }] of cards.entries()) {
    const midpoint = top + height / 2
    if (index < fromIndex && dragCenterY < midpoint) return index
    if (index > fromIndex && dragCenterY > midpoint) toIndex = index
  }
  return toIndex
}

export function siblingOffset(index: number, fromIndex: number, toIndex: number, stride: number): number {
  if (index > fromIndex && index <= toIndex) return -stride
  if (index >= toIndex && index < fromIndex) return stride
  return 0
}
