import { onTestFinished } from 'vitest'
import { page } from 'vitest/browser'

// Renders `html` in the top 400x300 area, with a `#log` strip below it that
// lists the real pointer events and their coordinates. Select a step to see
// where the provider actually pointed, then compare it with the playback cursor.
export async function setup(html: string) {
  await page.viewport(400, 340)
  window.scrollTo(0, 0)
  document.body.innerHTML = `
<style>
  body { margin: 0; font: 12px sans-serif; }
  #log { position: fixed; left: 0; right: 0; bottom: 0; height: 40px; box-sizing: border-box; margin: 0; padding: 2px 4px; display: flex; flex-direction: column; justify-content: flex-end; overflow: hidden; border-top: 1px solid #999; background: #ffd; font-size: 11px; line-height: 17px; z-index: 10; pointer-events: none; }
</style>
${html}
<pre id="log"></pre>`
  const log = document.getElementById('log')!
  const controller = new AbortController()
  onTestFinished(() => controller.abort())
  const record = (event: Event) => {
    const target = event.target as Element
    const name = target.id || target.tagName?.toLowerCase()
    const coords = event instanceof MouseEvent ? ` ${event.clientX},${event.clientY}` : ''
    log.textContent += `${event.type} ${name}${coords} scroll=${window.scrollX},${window.scrollY}\n`
  }
  for (const type of ['pointerdown', 'dblclick', 'dragstart', 'drop', 'wheel']) {
    window.addEventListener(type, record, { capture: true, signal: controller.signal })
  }
}
