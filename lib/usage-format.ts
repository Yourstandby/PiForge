/** 4.96B / 61M / 9.40M / 579K：三位以内留两位小数，再大就取整。 */
export function compactCount(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1e9) return (value / 1e9).toFixed(2) + "B";
  if (abs >= 1e7) return (value / 1e6).toFixed(0) + "M";
  if (abs >= 1e6) return (value / 1e6).toFixed(2) + "M";
  if (abs >= 1e4) return (value / 1e3).toFixed(0) + "K";
  if (abs >= 1e3) return (value / 1e3).toFixed(2) + "K";
  return String(Math.round(value));
}
