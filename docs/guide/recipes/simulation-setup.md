---
title: A Full Simulation Setup | Recipes
description: "Test a client and a server over a network with faults, from the config to the fix."
---

# A Full Simulation Setup {#a-full-simulation-setup}

This recipe tests a client that sends messages to a server over a network that loses messages. The seed of the test controls the network and the time, so the test runs 100 different sequences of faults in less than a second, and each failure repeats. See [Simulation Tests](/guide/seeded-tests/simulation-tests) for the rules behind it.

## The Config {#the-config}

A single [tag](/guide/test-tags) sets the options of all simulation tests:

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

## The Code {#the-code}

The client gets its network as an argument. It sends a message again if no answer arrives in 200 ms:

```ts [src/network.ts]
export interface Network {
  // calls `deliver` when the message arrives
  send: (deliver: () => void) => void
}
```

```ts [src/client.ts]
import type { Network } from './network'

export class Server {
  log: string[] = []

  receive(id: number, text: string): void {
    this.log.push(text)
  }
}

export class Client {
  private nextId = 0

  constructor(private network: Network, private server: Server) {}

  async send(text: string): Promise<void> {
    const id = this.nextId++
    for (let attempt = 0; attempt < 5; attempt++) {
      const answered = await new Promise<boolean>((resolve) => {
        this.network.send(() => {
          this.server.receive(id, text)
          this.network.send(() => resolve(true))
        })
        setTimeout(() => resolve(false), 200)
      })
      if (answered) {
        return
      }
    }
    throw new Error(`no answer for "${text}"`)
  }
}
```

## The Simulated Network {#the-simulated-network}

```ts [test/simulated-network.ts]
import type { RandomSource } from 'vitest'
import type { Network } from '../src/network'
import { expect } from 'vitest'

export class SimulatedNetwork implements Network {
  constructor(private random: RandomSource) {}

  send(deliver: () => void): void {
    const { lost, delay } = this.random.span('message', () => ({
      lost: this.random.bool(0.1),
      delay: this.random.int(1, 100),
    }))
    expect.sometimes(lost, 'a lost message')
    if (!lost) {
      setTimeout(deliver, delay)
    }
  }
}
```

## The Test {#the-test}

```ts [test/client.test.ts]
import { expect, test } from 'vitest'
import { Client, Server } from '../src/client'
import { SimulatedNetwork } from './simulated-network'

test('the server stores each message 1 time', { tags: 'simulation' }, async ({ random }) => {
  const server = new Server()
  const client = new Client(new SimulatedNetwork(random.fork('network')), server)
  const messages = ['create', 'update', 'delete']

  for (const message of messages) {
    await client.send(message)
  }

  expect(server.log).toEqual(messages)
})
```

The [`tickMode`](/guide/seeded-tests/fake-time#async-code) of the tag moves the fake clock to the next timer while the client waits for its answers.

## The Failure {#the-failure}

<<< ./snippets/simulation-failed.ansi [Output]

In 23 of the 100 runs, the server stores a message more than once. Shrinking made the input of one of these runs simpler, and the `Keep` row of the report has the result as an example:

```ts
examples: [{
  network: {
    $message: [
      { lost: false, delay: 1 },
      { lost: false, delay: 1 },
      { lost: false, delay: 1 },
      { lost: false, delay: 1 },
      { lost: false, delay: 1 },
      { lost: true, delay: 1 },
      { lost: false, delay: 1 },
      { lost: false, delay: 1 },
    ],
  },
}]
```

Each message of the client has 2 entries: the message and its answer. The sixth entry is the answer to `delete`, and it is the only one that the network loses. The client gets no answer, sends `delete` again, and the server stores it 2 times.

To see the order of these events with their times, see [The Order of Events in a Simulation](/guide/seeded-tests/debugging#the-order-of-events-in-a-simulation).

## The Fix {#the-fix}

The server must ignore a message that it already has:

```ts [src/client.ts]
export class Server {
  log: string[] = []
  private seen = new Set<number>() // [!code ++]

  receive(id: number, text: string): void {
    if (this.seen.has(id)) { // [!code ++]
      return // [!code ++]
    } // [!code ++]
    this.seen.add(id) // [!code ++]
    this.log.push(text)
  }
}
```

## Keep the Example {#keep-the-example}

Copy the `Keep` row into the options of the test:

```ts [test/client.test.ts]
test('the server stores each message 1 time', {
  tags: 'simulation',
  examples: [{ // [!code ++]
    network: { // [!code ++]
      $message: [/* the 8 entries of the `Keep` row */], // [!code ++]
    }, // [!code ++]
  }], // [!code ++]
}, async ({ random }) => {
  // ...
})
```

The lost answer then runs first on every run, before the 100 runs with new seeds. With the fix, all 101 runs pass.
