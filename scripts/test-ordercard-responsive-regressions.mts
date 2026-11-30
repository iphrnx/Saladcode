/** Run the real Orders UI at seven widths rather than matching retired utility classes. */
process.argv.push('--responsive')
await import('./test-orders-redesign-browser.mts')
