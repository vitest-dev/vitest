function count(xs) {
  let n = 0;
  for (const x of xs) {
    if (x === 10) { n += 2; }
    if (x === 11) { n += 2; }
    if (x === 12) { n += 2; }
    if (x === 13) { n += 2; }
    if (x === 14) { n += 2; }
    if (x === 15) { n += 2; }
    if (x === 16) { n += 2; }
    if (x === 17) { n += 2; }
    if (x === 18) { n += 2; }
    if (x === 19) { n += 2; }
    if (x === 20) { n += 2; }
    if (x > 0) {
      n++;
    }
  }
  return n;
}
module.exports = { count };
