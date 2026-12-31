export class Counter {
  count = 0

  increment() {
    this.count++
  }

  describe() {
    return `Count is ${this.count}`
  }
}
