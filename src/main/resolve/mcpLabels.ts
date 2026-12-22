export function safeName(name: string): string | null {
  return typeof name === 'string' && /^[\p{L}\p{M}\p{N}\p{So} ._()+|·-]{1,128}$/u.test(name)
    ? name
    : null
}

export function counts(values: string[]) {
  const totals = new Map<string, number>()
  for (const value of values) if (value) totals.set(value, (totals.get(value) ?? 0) + 1)
  return [...totals].sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, count }))
}
