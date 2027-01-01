import type { Addon } from '../../../packages/pool-node-instances/src/protocol.ts'
import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { constants } from 'node:os'
import { promisify } from 'node:util'
import { isStringOneByteRepresentation } from 'node:v8'
import { Worker } from 'node:worker_threads'
import { expect, test } from 'vitest'
import { detect } from '../../../packages/pool-node-instances/src/support.ts'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)

const support = detect()
if ('reason' in support) {
  throw new Error(support.reason)
}
const addonPath = support.addon
const addon = require(addonPath) as Addon
const FLAGS = (1 << 1) | (1 << 4) | (1 << 9)

async function runAddonScript(code: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const bootstrap = `
    const addon = require(${JSON.stringify(addonPath)});
    const FLAGS = ${FLAGS};
    function create(source = '') {
      const id = addon.create(FLAGS, [process.execPath, __filename], []);
      addon.load(id, "globalThis.guestStat = require('node:fs').stat; " + source);
      return { id, guestStat: addon.global(id).guestStat };
    }
    ${code}
  `
  await execFileAsync(process.execPath, ['-e', bootstrap], {
    env: { ...process.env, UV_THREADPOOL_SIZE: '1', ...env },
    timeout: 15_000,
  })
}

test('free() from a thread pool callback when Environment callback is in the same batch', async () => {
  await runAddonScript(`
    const { stat } = require('node:fs');
    process.exitCode = 1;
    const { id, guestStat } = create();
    stat(process.execPath, () => addon.free(id, () => process.exit(0)));
    guestStat(process.execPath, () => {});
    const end = performance.now() + 100;
    while (performance.now() < end) {
      // Wait so both UV_THREADPOOL_SIZE=1 requests finish in one event-loop batch.
    }
  `)
})

test('normal exit after free() while retaining context handle', async () => {
  await runAddonScript(`
    process.exitCode = 1;
    const guest = create();
    globalThis.guest = guest;
    addon.free(guest.id, () => {
      process.exitCode = 0;
    });
  `)
})

test('free() closes tracked file descriptors and keeps inherited stdio and IPC fds', async () => {
  const script = `
    const { closeSync, fstatSync, mkdtempSync, openSync, rmSync, writeFileSync } = require('node:fs');
    const { tmpdir } = require('node:os');
    const { join } = require('node:path');
    const addon = require(${JSON.stringify(addonPath)});
    const FLAGS = ${FLAGS};

    const dir = mkdtempSync(join(tmpdir(), 'node-instances-addon-fds-'));
    writeFileSync(join(dir, 'read.txt'), 'hello world\\n');
    let hostFd = openSync(join(dir, 'host.txt'), 'w');
    const fail = () => {
      if (hostFd !== -1) closeSync(hostFd);
      rmSync(dir, { recursive: true, force: true });
      process.exit(1);
    };

    const id = addon.create(FLAGS, [process.execPath, __filename], []);
    addon.load(id, \`
      const fs = require('node:fs');
      const { once } = require('node:events');
      const { join } = require('node:path');
      const dir = \${JSON.stringify(dir)};
      globalThis.opened = (async () => {
        const syncFd = fs.openSync(join(dir, 'sync.txt'), 'w');
        const asyncFd = await new Promise((res, rej) =>
          fs.open(join(dir, 'async.txt'), 'w', (err, fd) => (err ? rej(err) : res(fd)))
        );
        const readStream = fs.createReadStream(join(dir, 'read.txt'), { highWaterMark: 4 });
        await once(readStream, 'readable');
        readStream.read();
        const writeStream = fs.createWriteStream(join(dir, 'write.txt'));
        await once(writeStream, 'open');
        await new Promise((res, rej) => writeStream.write('hello', (err) => (err ? rej(err) : res())));
        globalThis.streams = [readStream, writeStream];
        return [syncFd, asyncFd, readStream.fd, writeStream.fd];
      })();
    \`);

    addon.global(id).opened.then((fds) => {
      for (const fd of fds) fstatSync(fd);
      addon.free(id, () => {
        try {
          for (const fd of fds) {
            let code;
            try { fstatSync(fd); } catch (e) { code = e.code; }
            if (code !== 'EBADF') fail();
          }
          for (const fd of [0, 1, 2, hostFd]) fstatSync(fd);
          closeSync(hostFd);
          hostFd = -1;
          rmSync(dir, { recursive: true });
          process.send('ok', (err) => process.exit(err ? 1 : 0));
        } catch {
          fail();
        }
      });
    }).catch(fail);
  `

  const child = fork('-e', [script], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  let gotOk = false
  child.on('message', (msg) => {
    if (msg === 'ok') {
      gotOk = true
    }
  })
  const [code, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null]
  expect({ code, signal, gotOk }).toEqual({ code: 0, signal: null, gotOk: true })
})

test('externalString() decodes UTF-8 like TextDecoder, externalizes strings, and prevents SAB TOCTOU races', async () => {
  const decoder = new TextDecoder()
  const checkBuffer = (buf: Uint8Array) => {
    expect(addon.externalString(buf)).toBe(decoder.decode(buf))
  }

  let allLatin1 = ''
  for (let cp = 0; cp <= 0xff; cp++) {
    allLatin1 += String.fromCharCode(cp)
  }

  const cases = [
    Buffer.alloc(0),
    Buffer.from('export const value = 1234567890\n'),
    Buffer.from('Latin-1: café © £ ÿ \u0080 \u00BF \u00C0 \u00FF \u00A0'),
    Buffer.from(allLatin1, 'utf8'),
    Buffer.from('BMP: \u0100 \u07FF \u0800 日本語 — ✓ ☃ \uD7FF \uE000 \uFFFD \uFFFF'),
    Buffer.from('Astral: 😀 🚀🎉 𝕏 𐍈 \u{10000} \u{3FFFF} \u{40000} \u{100000} \u{10FFFF}'),
    Buffer.from('Latin-1 then BMP/astral: café © — 日本語 😀'),
    Buffer.from('\uFEFF'),
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('\uFEFF#!/usr/bin/env node\nexport const value = 1\n'),
    Buffer.from('\uFEFFLatin-1 after BOM: café © \u00FF'),
    Buffer.from('\uFEFF日本語 — 🚀\n'),
    Buffer.from('\uFEFF\uFEFFexport const value = 1\n'),
    Buffer.from('middle \uFEFF BOM stays'),
    Buffer.from([0xef]),
    Buffer.from([0xef, 0xbb]),
    Buffer.from([0xef, 0xbb, 0x41]),
    Buffer.from([0x80]),
    Buffer.from([0xbf]),
    Buffer.from([0xc0, 0x80]),
    Buffer.from([0xc0, 0xaf]),
    Buffer.from([0xc1, 0xbf]),
    Buffer.from([0xc2]),
    Buffer.from([0xc2, 0x41]),
    Buffer.from([0xe0, 0x80, 0x80]),
    Buffer.from([0xe0, 0x9f, 0xbf]),
    Buffer.from([0xed, 0xa0, 0x80]),
    Buffer.from([0xed, 0xaf, 0xbf]),
    Buffer.from([0xed, 0xb0, 0x80]),
    Buffer.from([0xed, 0xbf, 0xbf]),
    Buffer.from([0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80]),
    Buffer.from([0xf0, 0x80, 0x80, 0x80]),
    Buffer.from([0xf0, 0x8f, 0xbf, 0xbf]),
    Buffer.from([0xf4, 0x90, 0x80, 0x80]),
    Buffer.from([0xf5, 0x80, 0x80, 0x80]),
    Buffer.from([0xf8, 0x88, 0x80, 0x80, 0x80]),
    Buffer.from([0xfe]),
    Buffer.from([0xff]),
    Buffer.from([0xe2, 0x82]),
    Buffer.from([0xe2, 0x82, 0x41]),
    Buffer.from([0xe2, 0x82, 0xc3, 0xa9]),
    Buffer.from([0xf0, 0x9f, 0x9a]),
    Buffer.from([0xf0, 0x9f, 0x98, 0x41]),
    Buffer.from([0xf0, 0x9f, 0x41]),
    Buffer.concat([
      Buffer.from('café © '),
      Buffer.from([0xed, 0xa0, 0x80, 0xc0, 0xaf, 0xf0, 0x9f, 0x41]),
    ]),
  ]
  for (const buf of cases) {
    checkBuffer(buf)
  }

  const sample = Buffer.from('\uFEFF0123456789abcdef©é\u00FF—日本語😀end')
  for (let pad = 0; pad < 16; pad++) {
    const aligned = Buffer.alloc(pad + sample.length + 8, 0x78)
    sample.copy(aligned, pad)
    checkBuffer(aligned.subarray(pad, pad + sample.length))
  }
  for (let len = 0; len <= 65; len++) {
    checkBuffer(Buffer.alloc(len, 0x61))
  }

  const one = new Uint8Array(1)
  for (let a = 0; a < 256; a++) {
    one[0] = a
    checkBuffer(one)
  }
  const two = new Uint8Array(2)
  for (let a = 0; a < 256; a++) {
    two[0] = a
    for (let b = 0; b < 256; b++) {
      two[1] = b
      checkBuffer(two)
    }
  }

  const padded = Buffer.from('xx🚀caféxx')
  const slice = padded.subarray(2, padded.length - 2)
  const view = new DataView(padded.buffer, padded.byteOffset + 2, padded.length - 4)
  expect(addon.externalString(slice)).toBe('🚀café')
  expect(addon.externalString(view)).toBe('🚀café')

  const bomPadded = Buffer.from('xx\uFEFF#!/usr/bin/env node\nxx')
  const bomSlice = bomPadded.subarray(2, bomPadded.length - 2)
  const bomView = new DataView(bomPadded.buffer, bomPadded.byteOffset + 2, bomPadded.length - 4)
  expect(addon.externalString(bomSlice)).toBe(decoder.decode(bomSlice))
  expect(addon.externalString(bomView)).toBe(decoder.decode(bomView))

  expect(addon.externalString(new Uint8Array([0x61, 0x62, 0x63]).buffer)).toBe('abc')
  expect(addon.externalString(new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63]).buffer)).toBe(
    'abc',
  )

  for (const text of ['ok', '\uFEFFok', 'café © \u00FF', '— 😀 日本語']) {
    const encoded = Buffer.from(text)
    const sab = new SharedArrayBuffer(encoded.length + 4)
    new Uint8Array(sab, 2, encoded.length).set(encoded)
    expect(addon.externalString(new Uint8Array(sab, 2, encoded.length))).toBe(
      decoder.decode(encoded),
    )
    const exactSab = new SharedArrayBuffer(encoded.length)
    new Uint8Array(exactSab).set(encoded)
    expect(addon.externalString(exactSab)).toBe(decoder.decode(encoded))
  }

  const detached = new ArrayBuffer(4)
  const detachedView = new Uint8Array(detached)
  structuredClone(detached, { transfer: [detached] })
  expect(addon.externalString(detached)).toBe('')
  expect(addon.externalString(detachedView)).toBe('')

  const stringCases: [string, boolean][] = [
    ['', true],
    ['kept', true],
    ['café © \u00FF', true],
    ['— 日本語 😀', false],
    ['\uFEFFkept', false],
    ['lone surrogates: \uD800 \uDBFF \uDC00 \uDFFF', false],
    [`${'ascii-prefix-'.repeat(40)}café-\u00FF`, true],
    [`${'two-byte-'.repeat(40)}—-😀`, false],
    [`xxxx${'café-©-'.repeat(50)}yyyy`.slice(4, -4), true],
    [`xxxx${'日本語-😀-'.repeat(50)}yyyy`.slice(4, -4), false],
    [`—${'café-©-\u00FF-'.repeat(50)}`.slice(1), true],
  ]
  for (const [s, oneByte] of stringCases) {
    const ext = addon.externalString(s)!
    expect(ext).toBe(s)
    expect(isStringOneByteRepresentation(ext)).toBe(oneByte)
    expect(addon.externalString(ext)).toBe(s)
  }

  expect(addon.externalString(null)).toBeUndefined()
  expect(addon.externalString(undefined)).toBeUndefined()
  expect(addon.externalString(42)).toBeUndefined()
  expect(addon.externalString({})).toBeUndefined()

  let seed = 0x9e3779b9
  const nextRand = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return seed >>> 0
  }
  const fragments = [
    [0xef, 0xbb, 0xbf],
    [0x65, 0x78, 0x70, 0x6f, 0x72, 0x74, 0x20, 0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20],
    [0xc2, 0xa9],
    [0xc3, 0xa9],
    [0xc3, 0xbf],
    [0xc4, 0x80],
    [0xe2, 0x80, 0x94],
    [0xe6, 0x97, 0xa5],
    [0xf0, 0x9f, 0x98, 0x80],
    [0xed, 0xa0, 0x80],
    [0xc0, 0xaf],
    [0xe0, 0x80, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xe2, 0x82],
    [0xf0, 0x9f, 0x98],
  ]
  for (let i = 0; i < 3000; i++) {
    const out: number[] = []
    const parts = nextRand() % 18
    for (let p = 0; p < parts; p++) {
      const pick = nextRand() % (fragments.length + 4)
      if (pick < fragments.length) {
        out.push(...fragments[pick]!)
      } else {
        out.push(nextRand() & 0xff)
      }
    }
    checkBuffer(Uint8Array.from(out))
  }

  const raceSab = new SharedArrayBuffer(256)
  new Uint8Array(raceSab).fill(0x61)
  const ticksSab = new SharedArrayBuffer(4)
  const ticks = new Int32Array(ticksSab)
  const mutator = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads')
     const arr = new Uint8Array(workerData.raceSab)
     const ticks = new Int32Array(workerData.ticksSab)
     arr.fill(0xff)
     Atomics.add(ticks, 0, 1)
     parentPort.postMessage('ready')
     for (;;) {
       arr.fill(0x61)
       arr.fill(0xff)
       Atomics.add(ticks, 0, 1)
     }`,
    { eval: true, workerData: { raceSab, ticksSab } },
  )
  try {
    const raceView = new Uint8Array(raceSab, 3, 250)
    await once(mutator, 'message')
    const startTicks = Atomics.load(ticks, 0)
    for (let i = 0; i < 2000 || Atomics.load(ticks, 0) === startTicks; i++) {
      const s1 = addon.externalString(raceSab)!
      const s2 = addon.externalString(raceView)!
      expect(s1.length).toBe(256)
      expect(s1).toMatch(/^[a\uFFFD]*$/)
      expect(s2.length).toBe(250)
      expect(s2).toMatch(/^[a\uFFFD]*$/)
    }
  } finally {
    await mutator.terminate()
  }
})

test('externalString() keeps buffers and strings outside the V8 heap', async () => {
  await runAddonScript(`
    const assert = require('node:assert/strict');
    const { getHeapStatistics, isStringOneByteRepresentation, setFlagsFromString } = require('node:v8');
    const { runInNewContext } = require('node:vm');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    setFlagsFromString('--no-expose-gc');
    const count = 2 * 1024 * 1024;
    const asciiBuf = Buffer.alloc(count, 0x61);
    const bomAsciiBuf = Buffer.alloc(count + 3, 0x61);
    bomAsciiBuf[0] = 0xef;
    bomAsciiBuf[1] = 0xbb;
    bomAsciiBuf[2] = 0xbf;
    const latin1Buf = Buffer.alloc(count * 2, 'é', 'utf8');
    const twoByteBuf = Buffer.alloc(count * 3, '—', 'utf8');
    const oneByteStr = 'a'.repeat(count - 1) + 'é';
    const slicedLatin1FromTwoByteStr = ('—' + 'a'.repeat(count - 1) + 'é').slice(1);
    const twoByteStr = 'a'.repeat(count - 1) + '—';
    const inputs = [
      [asciiBuf, 'a', 'a', true],
      [bomAsciiBuf, 'a', 'a', true],
      [latin1Buf, 'é', 'é', true],
      [twoByteBuf, '—', '—', false],
      [oneByteStr, 'a', 'é', true],
      [slicedLatin1FromTwoByteStr, 'a', 'é', true],
      [twoByteStr, 'a', '—', false],
    ];
    globalThis.keptInputs = inputs;
    globalThis.keptOutputs = [];
    gc();
    gc();
    for (const [input, firstChar, lastChar, oneByte] of inputs) {
      const before = getHeapStatistics();
      const ext = addon.externalString(input);
      const after = getHeapStatistics();
      globalThis.keptOutputs.push(ext);
      assert.equal(ext.length, count);
      assert.equal(ext[0], firstChar);
      assert.equal(ext.at(-1), lastChar);
      assert.equal(isStringOneByteRepresentation(ext), oneByte);
      assert(after.used_heap_size - before.used_heap_size <= 64 * 1024);
      assert(after.external_memory - before.external_memory >= count);
      const beforeAgain = getHeapStatistics().external_memory;
      assert.equal(addon.externalString(ext), ext);
      assert.equal(getHeapStatistics().external_memory - beforeAgain, 0);
    }
  `)
})

test.skipIf(process.platform === 'win32')(
  'free() reports whether a spawned child process still runs',
  async () => {
    await runAddonScript(`
    process.exitCode = 1;
    const { id } = create("globalThis.child = require('node:child_process').spawn('sleep', ['5'], { stdio: 'ignore' })");
    const { pid } = addon.global(id).child;
    addon.free(id, (running) => {
      process.kill(pid);
      if (running === true) process.exit(0);
    });
  `)

    await runAddonScript(`
    process.exitCode = 1;
    const { id } = create("globalThis.exited = require('node:events').once(require('node:child_process').spawn('true'), 'exit')");
    addon.global(id).exited.then(() =>
      addon.free(id, (running) => {
        if (running === false) process.exit(0);
      }),
    );
  `)
  },
)

test.runIf(process.platform === 'linux')(
  'keepSigchldHandler() keeps SIGCHLD caught only when called',
  async () => {
    const sigchld = constants.signals.SIGCHLD
    const helper = (keep: boolean) => `
    const { spawn } = require('node:child_process');
    const { readFileSync } = require('node:fs');
    process.exitCode = 1;
    if (${keep}) addon.keepSigchldHandler();
    const catches = () => {
      const m = /^SigCgt:\\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'));
      return m !== null && ((BigInt('0x' + m[1]) >> BigInt(${sigchld - 1})) & 1n) === 1n;
    };
    spawn('true').on('exit', () => setImmediate(() => {
      if (catches() === ${keep}) process.exit(0);
    }));
  `
    await runAddonScript(helper(true))
    await runAddonScript(helper(false))
  },
)
