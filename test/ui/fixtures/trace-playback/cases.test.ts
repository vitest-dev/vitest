import { test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { setup } from './setup'

// Each test marks a step first: playback starts after the selected step, so
// the first action would never be animated. The mark stays in the test file,
// since selecting a step from another file opens it in the external editor.

const button = (id: string, style: string) =>
  `<button id="${id}" style="position: absolute; width: 80px; height: 30px; ${style}">${id}</button>`

// Matches: the cursor lands where the real pointer did.
test('pointer actions', async () => {
  await setup(button('a', 'left: 20px; top: 20px') + button('b', 'left: 280px; top: 220px'))
  await page.mark('setup')
  await page.getByRole('button', { name: 'a' }).click()
  await page.getByRole('button', { name: 'b' }).dblClick()
  await page.getByRole('button', { name: 'a' }).hover()
})

// The real click scrolls the page first. The cursor goes to the target in the
// unscrolled start snapshot, below the viewport, and is never visible.
test('offscreen target', async () => {
  await setup(`<div style="height: 1200px"></div>${button('far', 'left: 150px; top: 1000px')}`)
  await page.mark('setup')
  await page.getByRole('button', { name: 'far' }).click()
})

// The start snapshot has no match, so there is no cursor.
test('element appears late', async () => {
  await setup('')
  await page.mark('setup')
  setTimeout(() => {
    document.body.insertAdjacentHTML('beforeend', button('late', 'left: 150px; top: 120px'))
  }, 500)
  await page.getByRole('button', { name: 'late' }).click()
})

// The real click is at the top left. The cursor goes to the center.
test('click position', async () => {
  await setup(button('wide', 'left: 20px; top: 20px; width: 360px; height: 200px'))
  await page.mark('setup')
  await page.getByRole('button', { name: 'wide' }).click({ position: { x: 10, y: 10 } })
})

// None of these press the pointer, but each one is drawn as a click.
test('non-pointer actions', async () => {
  await setup(`
<input id="text" style="position: absolute; left: 20px; top: 20px">
<select id="select" style="position: absolute; left: 20px; top: 60px"><option>one</option><option>two</option></select>
<input id="file" type="file" style="position: absolute; left: 20px; top: 100px">
<div id="box" style="position: absolute; left: 250px; top: 20px; width: 100px; height: 100px; background: #ccf">box</div>`)
  await page.mark('setup')
  const text = page.getByRole('textbox')
  await text.fill('hello')
  await text.clear()
  await userEvent.type(text, 'abc')
  await page.getByRole('combobox').selectOptions('two')
  await page.elementLocator(document.getElementById('file')!).upload(new File(['x'], 'x.txt'))
  await page.elementLocator(document.getElementById('box')!).wheel({ delta: { y: 50 } })
})

// The cursor clicks the source once. The drop on the target is not shown.
test('drag and drop', async () => {
  await setup(`
<div id="src" draggable="true" style="position: absolute; left: 20px; top: 20px; width: 80px; height: 80px; background: #fcc">src</div>
<div id="dst" style="position: absolute; left: 280px; top: 180px; width: 100px; height: 100px; background: #cfc">dst</div>`)
  await page.mark('setup')
  document.getElementById('dst')!.addEventListener('dragover', (e) => e.preventDefault())
  await page.elementLocator(document.getElementById('src')!).dropTo(
    page.elementLocator(document.getElementById('dst')!),
  )
})

// Keyboard and pointer API steps have no element, so the cursor stays on the
// textbox while the real pointer presses `c`.
test('keyboard and pointer API', async () => {
  await setup(`<input id="text" style="position: absolute; left: 20px; top: 20px">${button('c', 'left: 280px; top: 220px')}`)
  await page.mark('setup')
  await page.getByRole('textbox').click()
  await userEvent.keyboard('xyz')
  await userEvent.pointer({ keys: '[MouseLeft]', target: page.getByRole('button', { name: 'c' }) })
})
