export function compact(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '–'
  const a = Math.abs(n)
  if (a >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (a >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (a >= 1e4) return `${(n / 1e3).toFixed(1)}K`
  if (a >= 100 || Number.isInteger(n)) return Math.round(n).toLocaleString('en-US')
  return n.toFixed(a >= 1 ? 1 : 2)
}

export function metricText(n: number, unit: string): string {
  return unit ? `${compact(n)} ${unit}` : compact(n)
}
