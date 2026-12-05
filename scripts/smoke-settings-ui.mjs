import assert from 'node:assert/strict'
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// An isolated browser uses shipped host controls and an in-memory settings document.
// It neither authenticates to the running GUI nor writes the operator's profile.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const host = resolve(process.argv[2] ?? process.env.DSH_INSTALL_DIR ?? '')
assert.ok(process.argv[2] || process.env.DSH_INSTALL_DIR, 'pass the installed DSH directory')
const output = resolve(process.argv[3] ?? resolve(root, 'docs/local/settings-ui-smoke'))
const pluginFile = resolve(process.argv[4] ?? resolve(root, 'lib/client.js'))
const requireHost = createRequire(resolve(host, 'package.json'))
const { chromium } = requireHost('playwright')
const web = dirname(requireHost.resolve('@deepseek-ai/dsh-web-frontend/package.json'))
const primitives = dirname(requireHost.resolve('@deepseek-ai/dsh-client-ui-primitives/package.json'))
const theme = dirname(requireHost.resolve('@deepseek-ai/dsh-client-ui-theme/package.json'))
const assets = resolve(web, 'dist/assets')
const files = await readdir(assets)
const webFile = files.find(name => /^index-.*\.js$/.test(name))
const cssFile = files.find(name => /^index-.*\.css$/.test(name))
assert.ok(webFile && cssFile, 'shipped Web assets are required')
let platform = await readFile(resolve(assets, webFile), 'utf8')
const table = platform.match(/function (\w+)\(\)\{return Object\.values\(\{react:/)?.[1]
const boot = platform.indexOf('const xl=globalThis.dshDesktopBoot')
assert.ok(table && boot > 0, 'unrecognized host platform/boot boundary; do not guess')
platform = platform.slice(0, boot) + `\nwindow.__testPlatform = ${table}();`
const hostCss = await readFile(resolve(assets, cssFile), 'utf8')
const primitivesCode = await readFile(resolve(primitives, 'lib/client.js'), 'utf8')
const themeCode = await readFile(resolve(theme, 'lib/client.js'), 'utf8')
const pluginCode = await readFile(pluginFile, 'utf8')
const settings = {
  ipPool: {
    enabled: true, localFallback: false, localIpFamily: 'auto', manual: ['http://127.0.0.1:7897'],
    subscription: { urls: [], refreshMs: 1800000, userAgent: 'clash-verge/v2.4.2' },
    singbox: { path: 'sing-box' }, pinnedExitId: '', pinnedStrict: false, probeModels: [],
    probeContents: [], maxConcurrentProbes: 3, poolSize: 10, usageScope: 'total', proxyHosts: [],
  },
  requestHeaders: {}, modelContextWindows: {},
}
const totals = { requests: 42, inputTokens: 80000, outputTokens: 12000, cacheReadTokens: 4000, cacheWriteTokens: 0, totalTokens: 96000 }
const status = {
  enabled: true, settingsEnabled: true, runtimeReady: true, deferredReason: '', total: 1,
  bySource: { manual: 1, subscription: 0, goproxy: 0 }, availableTotal: 1, poolSize: 10,
  pinned: null, proxyHosts: [], exits: [{
    id: 'http://127.0.0.1:7897', source: 'manual', protocol: 'http', pinned: false,
    exitIP: '192.0.2.10', exitLocation: 'Example region', latencyMs: 86, quality: 'fast',
    state: 'ok', cooling: false, cooldownUntil: 0, consecutiveLimited: 0, bannedModels: [],
    passive: { ok: 42, limited: 0, refused: 0, dead: 0, transport: 0 }, requests: 42,
    lastUsedAt: 1, inFlight: 0, tokens: totals,
  }], prober: { queued: 0, inFlight: 0, enqueued: 0, completed: 0 },
  subscription: null, direct: { requests: 0, tokens: totals }, zenUserAgent: 'opencode/latest/2.3.0/cli', at: 1,
  usage: { scope: 'total', retentionDays: 90, runSince: 1, total: totals, scoped: totals, days: [], sessions: [], projects: [], stored: { days: 0, sessions: 0, exits: 0 } },
}
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ headless: true })
const context = await browser.newContext({ viewport: { width: 1024, height: 1000 }, colorScheme: 'light' })
const page = await context.newPage()
const errors = []
const requests = []
page.on('pageerror', error => errors.push(error.message))
page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()) })
await page.route('**/*', async route => {
  const url = new URL(route.request().url())
  if (url.pathname.startsWith('/api/oc2dsh/ip-pool/')) {
    requests.push({ path: url.pathname, method: route.request().method() })
    const value = url.pathname.endsWith('/models') ? { models: [] } : status
    return route.fulfill({ json: { ok: true, value } })
  }
  if (url.origin === 'http://oc2dsh-ui.test' && url.pathname === '/') {
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Settings UI smoke</title></head><body><main id="test-root"></main></body></html>' })
  }
  return route.abort()
})
try {
  await page.goto('http://oc2dsh-ui.test/')
  await page.addStyleTag({ content: hostCss + '\nbody{margin:0;padding:24px;background:var(--dsw-alias-bg-base);font-family:system-ui,sans-serif}main{max-width:800px;margin:auto} @media(max-width:540px){body{padding:12px}}' })
  await page.addScriptTag({ content: platform, type: 'module' })
  await page.waitForFunction(() => window.__testPlatform !== undefined)
  await page.addScriptTag({ content: [
    'window.__testModules = new Map(window.__testPlatform.map(row => [row.id, row]));',
    'window.__testCache = new Map();',
    'window.__testRequire = function load(id, owner) {',
    '  const key = id.startsWith("./") ? owner + "/" + id.slice(2) : id;',
    '  if (window.__testCache.has(key)) return window.__testCache.get(key);',
    '  const row = window.__testModules.get(key); if (!row) throw new Error("Missing module " + key);',
    '  const result = row.factory(child => load(child, row.id)); window.__testCache.set(key, result); return result;',
    '};',
    'window.__ModuleLoader__ = { load(row) {',
    '  window.__testModules.set(row.chunk ? row.id + "/" + row.chunk : row.id, row);',
    '  for (const sheet of Object.values(row.meta?.().stylesheets ?? {})) { const style = document.createElement("style"); style.textContent = sheet.text({ asset: path => new URL(path, location.href).href }); document.head.append(style); }',
    '} };',
  ].join('\n') })
  await page.addScriptTag({ content: primitivesCode })
  await page.addScriptTag({ content: themeCode })
  await page.addScriptTag({ content: pluginCode })
  await page.addScriptTag({ content: [
    `const initial = ${JSON.stringify(settings)};`,
    'const listeners = new Set(); const contributions = []; const mutations = [];',
    'let snapshot = { status: "ready", value: initial, base: initial, revision: 1, writable: true };',
    'const controller = {',
    '  getSnapshot: () => snapshot, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },',
    '  async mutate(ops, revision) {',
    '    if (revision !== snapshot.revision || !snapshot.writable) return false;',
    '    mutations.push(ops); const value = structuredClone(snapshot.value);',
    '    for (const op of ops) { let at = value; for (const key of op.path.slice(0, -1)) at = at[key] ??= {}; const key = op.path.at(-1); const inherited = op.path.reduce((at, key) => at?.[key], snapshot.base); if (op.op === "unset") at[key] = structuredClone(inherited); else at[key] = op.value; }',
    '    snapshot = { ...snapshot, value, revision: snapshot.revision + 1 }; for (const fn of listeners) fn(); return true;',
    '  },',
    '};',
    'let dict; const t = (key, args) => (dict[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, name) => args?.[name] ?? "{" + name + "}");',
    'const ctx = {',
    '  locale: { bind: () => t, register(_ns, dictionaries) { dict = dictionaries.zh; return () => {}; } },',
    '  slots: { spec: () => ({}), inject(_name, fn) { return fn(); }, register(options, component) { contributions.push({ options, component }); return () => {}; } },',
    '  effect(fn) { fn(); }, inject(_names, fn) { fn(ctx); },',
    '  configForms: { get: () => controller, whileServed(_names, fn) { return fn(); } },',
    '};',
    'window.__testRequire("dsh-opencode2free-provider").apply(ctx);',
    'const React = window.__testRequire("react"); const dom = window.__testRequire("react-dom/client");',
    'const glyphs = window.__testRequire("@deepseek-ai/dsh-client-ui-primitives").ICON_SYMBOLS;',
    'const sprite = document.createElementNS("http://www.w3.org/2000/svg", "svg"); sprite.style.cssText = "position:absolute;width:0;height:0;overflow:hidden"; sprite.setAttribute("aria-hidden", "true");',
    'for (const [id, text] of Object.entries(glyphs)) { const svg = new DOMParser().parseFromString(text, "image/svg+xml").documentElement; const symbol = document.createElementNS(svg.namespaceURI, "symbol"); symbol.id = id; for (const attr of svg.attributes) if (!["width", "height", "xmlns", "class", "aria-hidden"].includes(attr.name)) symbol.setAttribute(attr.name, attr.value); symbol.append(...Array.from(svg.childNodes).map(node => document.importNode(node, true))); sprite.append(symbol); } document.body.prepend(sprite);',
    'const entry = contributions.find(row => row.options.name === "settings.section") ?? contributions.find(row => row.options.name === "plugins.bundle.config");',
    'const app = dom.createRoot(document.getElementById("test-root"));',
    'let renderKey = 0; const render = () => app.render(React.createElement(entry.component, { key: renderKey, t, view: "page", close() {} })); render();',
    'window.__test = { contributions, mutations, controller, read: () => snapshot, update(patch) { snapshot = { ...snapshot, ...patch }; for (const fn of listeners) fn(); }, remount() { renderKey++; render(); }, render, app };',
  ].join('\n') })
  assert.deepEqual(errors, [], 'module loading and mount must be clean')
  await page.getByTestId('field-enabled').waitFor({ timeout: 5000 })
  const tabs = page.getByRole('tab')
  const modern = await tabs.count() === 3
  assert.ok(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--dsw-alias-brand-primary').trim()), 'host theme tokens must be installed')
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 1000 })
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      if (modern) await tabs.nth(0).click()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${theme} ${width} overflow`)
      await page.screenshot({ path: resolve(output, `${theme}-${width}.png`), fullPage: true })
    }
  }
  if (modern) {
    await page.setViewportSize({ width: 1024, height: 1000 })
    await tabs.nth(0).focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true')
    await page.keyboard.press('End')
    assert.equal(await tabs.nth(2).getAttribute('aria-selected'), 'true')
    const headersGroup = page.locator('[data-group="headers"] button').first()
    if (await headersGroup.getAttribute('aria-expanded') === 'false') await headersGroup.click()
    await page.getByTestId('field-requestHeaders').fill('X-Example: settings-smoke')
    await tabs.nth(0).click()
    await tabs.nth(2).click()
    assert.equal(await page.getByTestId('field-requestHeaders').inputValue(), 'X-Example: settings-smoke')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByText('已保存，立即生效', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.__test.read().value.requestHeaders['x-example']), 'settings-smoke')
    await page.getByTestId('field-requestHeaders').fill('Authorization: forbidden')
    await page.getByRole('alert').waitFor()
    assert.equal(await tabs.nth(2).getAttribute('aria-selected'), 'true')
    assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
    await page.getByTestId('field-requestHeaders').fill('X-Example: settings-smoke')
    const modelGroup = page.locator('[data-group="models"] button').first()
    if (await modelGroup.getAttribute('aria-expanded') === 'false') await modelGroup.click()
    await page.evaluate(() => {
      const state = window.__test.read()
      window.__test.update({ value: { ...state.value, modelContextWindows: { 'big-pickle': 131072 } }, revision: state.revision + 1 })
    })
    await page.waitForFunction(() => document.querySelector('[data-testid="field-modelContextWindows"]').value === 'big-pickle = 131072')
    await page.getByTestId('field-modelContextWindows').fill('big-pickle = 262144')
    await tabs.nth(0).click()
    await page.evaluate(() => {
      const state = window.__test.read()
      window.__test.update({ value: { ...state.value, modelContextWindows: { 'big-pickle': 1048576 } }, revision: state.revision + 1 })
    })
    await page.getByRole('alert').waitFor()
    assert.equal(await tabs.nth(2).getAttribute('aria-selected'), 'true', 'external context conflict reveals advanced')
    assert.equal(await page.getByTestId('field-modelContextWindows').inputValue(), 'big-pickle = 262144', 'conflicting draft is retained')
    assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
    await page.evaluate(() => window.__test.remount())
    await tabs.nth(2).click()
    await page.waitForFunction(() => document.querySelector('[data-testid="field-modelContextWindows"]').value === 'big-pickle = 1048576')
    assert.equal(await page.getByRole('alert').count(), 0, 'reopening discards conflict and follows accepted values')
    assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isDisabled(), true, 'reopened form is pristine')
    const darkEditor = await page.getByTestId('field-modelContextWindows').evaluate(el => getComputedStyle(el).backgroundColor)
    assert.notEqual(darkEditor, 'rgb(255, 255, 255)', 'code editor inherits the dark surface')
    await page.screenshot({ path: resolve(output, 'advanced-dark.png'), fullPage: true })
    const a11y = await page.locator('#test-root').ariaSnapshot()
    await writeFile(resolve(output, 'accessibility.txt'), a11y)
    await page.evaluate(() => window.__test.update({ writable: false }))
    await page.getByText('当前配置为只读，无法保存修改。', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('field-requestHeaders').isDisabled(), true)
  }
  assert.deepEqual(errors, [], 'browser console must be clean')
  assert.ok(requests.every(row => row.method === 'POST'), 'bridge uses POST')
  console.log(JSON.stringify({ modern, viewports: 8, errors, requests: requests.length, output }, null, 2))
} catch (error) {
  const overflow = await page.evaluate(() => Array.from(document.querySelectorAll('body *')).filter(el => {
    const box = el.getBoundingClientRect(); return box.width > 0 && (box.right > innerWidth || box.left < 0)
  }).slice(0, 12).map(el => ({ tag: el.tagName, className: el.getAttribute('class'), width: el.getBoundingClientRect().width })))
  const scrolls = await page.evaluate(() => Array.from(document.querySelectorAll('html,body,main,div,input')).filter(el => el.scrollWidth > el.clientWidth).slice(0, 20).map(el => ({ tag: el.tagName, className: el.getAttribute('class'), scroll: el.scrollWidth, client: el.clientWidth, overflow: getComputedStyle(el).overflowX, position: getComputedStyle(el).position })))
  const pageBounds = await page.evaluate(() => [document.documentElement, document.body, ...document.body.children].map(el => ({ tag: el.tagName, width: el.getBoundingClientRect().width, scroll: el.scrollWidth, client: el.clientWidth, styles: el.getAttribute('style'), overflow: getComputedStyle(el).overflowX })))
  await page.screenshot({ path: resolve(output, 'failure.png'), fullPage: true })
  console.error(JSON.stringify({ errors, overflow, scrolls, pageBounds, body: await page.locator('body').innerText() }, null, 2))
  throw error
} finally {
  await context.close()
  await browser.close()
}
