export interface HorizontalRectLike {
  left: number;
  width: number;
}

/**
 * Returns a new array with the item at `fromIndex` moved to `toIndex`.
 * Returns a shallow copy if indices are identical or out of bounds.
 */
export function reorderItemByIndex<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number
): T[] {
  const len = items.length;
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= len ||
    toIndex >= len ||
    fromIndex === toIndex
  ) {
    return items.slice();
  }
  const next = items.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Determines whether a dragged tab should swap with its immediate left or right
 * neighbor using asymmetric deadzone thresholds (0.55 left, 0.45 right) to avoid
 * oscillation between differently sized tabs.
 */
export function computeDragSwapTarget(
  fromIndex: number,
  ghostCenterX: number,
  leftRect: HorizontalRectLike | null,
  rightRect: HorizontalRectLike | null,
  itemCount: number
): number | null {
  if (fromIndex < 0 || fromIndex >= itemCount || itemCount < 2) {
    return null;
  }
  if (fromIndex > 0 && leftRect && ghostCenterX < leftRect.left + leftRect.width * 0.55) {
    return fromIndex - 1;
  }
  if (
    fromIndex < itemCount - 1 &&
    rightRect &&
    ghostCenterX > rightRect.left + rightRect.width * 0.45
  ) {
    return fromIndex + 1;
  }
  return null;
}
