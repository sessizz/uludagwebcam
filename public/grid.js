/**
 * Computes the multi-view grid dimensions based on the number of active cameras:
 * - 4 or fewer: 2x2
 * - 9 or fewer: 3x3
 * - More than 9 (up to 16): 4x4
 * - More than 16: 4 columns with scrollable rows
 *
 * @param {number} count
 * @returns {{ cols: number, rows: number, label: string, scrollable: boolean }}
 */
export function computeGridDimensions(count) {
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;

  if (safeCount <= 4) {
    return { cols: 2, rows: 2, label: '2×2', scrollable: false };
  }
  if (safeCount <= 9) {
    return { cols: 3, rows: 3, label: '3×3', scrollable: false };
  }
  if (safeCount <= 16) {
    return { cols: 4, rows: 4, label: '4×4', scrollable: false };
  }

  return {
    cols: 4,
    rows: Math.ceil(safeCount / 4),
    label: '4×4',
    scrollable: true,
  };
}
