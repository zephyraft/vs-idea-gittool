import assert from 'node:assert/strict';

export const settings = { 'ideagittool.dialogs.openInNewWindow': true };

async function findInWebview(page, selector, sleep) {
  for (let attempt = 0; attempt < 40; attempt++) {
    for (const frame of page.frames()) {
      const element = frame.locator(selector);
      if (await element.isVisible().catch(() => false)) return element;
    }
    await sleep(250);
  }
  throw new Error(`Webview element missing: ${selector}`);
}

export async function run({ app, window, sleep }) {
  const version = await app.evaluate(({ app }) => app.getVersion());
  const [major, minor] = version.split('.').map(Number);
  const supportsPopOut = major > 1 || minor >= 88;
  const before = app.windows().length;
  const newBranch = await findInWebview(window, '.branches-toolbar button[aria-label="New Branch"]', sleep);
  const dialogWindow = supportsPopOut ? app.waitForEvent('window', { timeout: 10000 }) : Promise.resolve(window);
  const [page] = await Promise.all([dialogWindow, newBranch.click()]);
  const dialog = await findInWebview(page, '.dialog[aria-label="Create New Branch"]', sleep);
  assert.equal(app.windows().length, before + Number(supportsPopOut));
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  if (supportsPopOut && !page.isClosed()) await page.waitForEvent('close', { timeout: 10000 });
  await window.locator('.tab').filter({ hasText: 'Create New Branch' }).waitFor({ state: 'hidden' });
  assert.equal(app.windows().length, before);
  console.log(`VS Code ${version}: dialog opened and closed in ${supportsPopOut ? 'a separate window' : 'an editor tab'}`);
}
