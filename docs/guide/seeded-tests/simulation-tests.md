---
title: Simulation Tests | Seeded Tests
outline: deep
---

# Simulation Tests {#simulation-tests}

Some bugs need bad luck: a message that arrives late, a timeout that fires at the wrong moment, 2 events in an order that nobody expected. A normal test cannot ask for bad luck, and a real network gives it only now and then, in a way that you cannot repeat.

A simulation test runs the system while the seed decides each random part of it: the data, the time, and the faults of the network or the disk. Each repeat tests another sequence of events, and each failure repeats with its seed. This is deterministic simulation testing.

The seed controls a part only if the part takes its decisions from the seed. The rules on this page make that possible. For a full example with a failure and its fix, see [A Full Simulation Setup](/guide/recipes/simulation-setup).

## Pass Each Random Part as a Dependency {#pass-each-random-part-as-a-dependency}

The code under test must not reach for the real network, disk or clock by itself. Give it each of these parts as an argument. Production code passes the real part, and the test passes a simulated one:

```ts [src/network.ts]
export interface Network {
  // calls `deliver` when the message arrives
  send: (deliver: () => void) => void
}
```

```ts [test/simulated-network.ts]
import type { RandomSource } from 'vitest'
import type { Network } from '../src/network'

export class SimulatedNetwork implements Network {
  constructor(private random: RandomSource) {}

  send(deliver: () => void): void {
    const { lost, delay } = this.random.span('message', () => ({
      lost: this.random.bool(0.1),
      delay: this.random.int(1, 100),
    }))
    if (!lost) {
      setTimeout(deliver, delay)
    }
  }
}
```

This simulated network loses 10% of the messages and delivers the others after a random delay. Each decision comes from the random source, so a run with the same seed loses the same messages.

## Give Each Part a Fork {#give-each-part-a-fork}

A simulation has several parts that read random values, and you will change them while you work on the test. Give each part a [fork](/api/random#fork) of the random source:

```ts
const network = new SimulatedNetwork(random.fork('network'))
const messages = random.fork('messages')
```

A new random call in one part then does not change the values of the other parts, so a failure that you found in the network does not go away when you change how the test makes its messages.

## Use Fake Time {#use-fake-time}

A simulated system waits a lot: for delays, for timeouts, for retries. With the [`fakeTimers`](/guide/seeded-tests/fake-time) test option, a timeout of 30 seconds takes no real time, and the timers fire in the same order on every run. The test below uses the `Server` and `Client` of [A Full Simulation Setup](/guide/recipes/simulation-setup#the-code):

```ts [test/client.test.ts]
import { expect, test } from 'vitest'
import { Client, Server } from '../src/client'
import { SimulatedNetwork } from './simulated-network'

test('the server stores each message 1 time', {
  fakeTimers: { tickMode: 'nextTimerAsync' },
}, async ({ random }) => {
  const server = new Server()
  const client = new Client(new SimulatedNetwork(random.fork('network')), server)

  await client.send('create')

  expect(server.log).toEqual(['create'])
})
```

With [`tickMode: 'nextTimerAsync'`](/guide/seeded-tests/fake-time#async-code), the clock goes to the next timer while the test waits, so the test does not move the clock by hand.

## Keep I/O in Memory {#keep-io-in-memory}

A real database, file or socket has delays and state that the seed does not control. One slow answer changes the order of events, and the failure does not repeat. Replace these parts with versions that keep their state in memory, and create them in the test or in a fixture of test scope, so that each repeat starts with new ones. For files, see [Mocking the File System](/guide/mocking/file-system).

## Set the Options with a Tag {#set-the-options-with-a-tag}

Simulation tests need the same set of options, and you will want to change them in one place, for example to raise the count of repeats in a nightly job. A [tag](/guide/test-tags) gives all of them the same options:

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    tags: [
      {
        name: 'simulation',
        repeats: 99,
        shrink: true,
        fakeRandom: true,
        fakeTimers: { tickMode: 'nextTimerAsync' },
      },
    ],
  },
})
```

```ts
test('the server stores each message 1 time', { tags: 'simulation' }, async ({ random }) => {
  // ...
})
```

| Option                                          | Effect                                                     |
| ----------------------------------------------- | ---------------------------------------------------------- |
| [`repeats`](/guide/seeded-tests/many-seeds)     | 100 runs with 100 seeds                                    |
| [`shrink`](/guide/seeded-tests/shrinking)       | A failure shows a shrunk input                             |
| [`fakeRandom`](/guide/seeded-tests/fake-random) | `Math.random()` and `crypto` in the code also use the seed |
| [`fakeTimers`](/guide/seeded-tests/fake-time)   | Each run gets a new fake clock                             |

## Check That the Faults Occur {#check-that-the-faults-occur}

A simulation that never loses a message passes, but it tests less than you think. This happens more easily than it sounds: a chance that is too low, or a condition that is never true. Mark each fault with [`expect.sometimes`](/guide/seeded-tests/many-seeds#check-that-the-seeds-reach-a-case):

```ts
expect.sometimes(lost, 'a lost message')
```

The test then fails if no repeat loses a message.

When a simulation fails, the first question is what happened in which order. See [The Order of Events in a Simulation](/guide/seeded-tests/debugging#the-order-of-events-in-a-simulation).
