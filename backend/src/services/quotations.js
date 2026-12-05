function roundedRate(amount, basisPoints) {
  return Number((BigInt(amount) * BigInt(basisPoints) + 5000n) / 10000n)
}

export function calculateQuote({ lines, discountMode = 'percentage', discountBps = 0, discountMinor, targetTotalMinor, taxBps = 0 }) {
  const subtotal = lines.reduce((total, line) => total + line.unitPriceMinor * line.quantity, 0)
  let discount = roundedRate(subtotal, discountBps)
  if (discountMode === 'fixed') {
    if (!Number.isSafeInteger(discountMinor) || discountMinor < 0 || discountMinor > subtotal) {
      throw new RangeError('Fixed discount must be between zero and the subtotal')
    }
    discount = discountMinor
  }
  if (discountMode === 'target') {
    const totalFor = base => base + roundedRate(base, taxBps)
    if (!Number.isSafeInteger(targetTotalMinor) || targetTotalMinor < 0 || targetTotalMinor > totalFor(subtotal)) {
      throw new RangeError('Target total must be between zero and the undiscounted total')
    }
    let low = 0
    let high = subtotal
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (totalFor(middle) < targetTotalMinor) low = middle + 1
      else high = middle
    }
    if (totalFor(low) !== targetTotalMinor) throw new RangeError('This exact total is unavailable with the configured tax rounding. Choose an adjacent amount.')
    discount = subtotal - low
  }
  const taxable = subtotal - discount
  const tax = roundedRate(taxable, taxBps)
  return { subtotal, discount, tax, total: taxable + tax }
}
