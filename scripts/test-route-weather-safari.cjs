const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { mkdir, mkdtemp, writeFile } = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const devices = [
  { name: 'iPhone 16', type: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16' },
  { name: 'iPad (A16)', type: 'com.apple.CoreSimulator.SimDeviceType.iPad-A16' },
];

async function simctl(args, timeout) {
  try {
    return (await exec('xcrun', ['simctl', ...args], { timeout, maxBuffer: 8 * 1024 * 1024 })).stdout;
  } catch (error) {
    const detail = [error.stderr, error.stdout].filter(Boolean).join('\n').trim();
    const status = error.killed ? `timed out after ${timeout / 1000}s` : `exited with ${error.code || error.signal}`;
    throw new Error(`simctl ${args.join(' ')} ${status}${detail ? `\n${detail}` : ''}`, { cause: error });
  }
}

async function waitFor(description, probe, timeout = 12000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

async function request(endpoint, method, pathname, body, timeout = 10000) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const operation = pathname.replace(/^\/session\/[^/]+/, '/session/{id}').replace(/\/element\/[^/]+/, '/element/{id}');
  const { statusCode, data } = await new Promise((resolve, reject) => {
    const headers = payload === undefined ? {} : {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
    };
    const command = http.request(endpoint + pathname, { method, headers, agent: false, signal: AbortSignal.timeout(timeout) }, async (response) => {
      try {
        response.setEncoding('utf8');
        let data = '';
        for await (const chunk of response) data += chunk;
        resolve({ statusCode: response.statusCode, data });
      } catch (error) {
        reject(error);
      }
    });
    command.on('error', reject);
    command.end(payload);
  }).catch((error) => {
    throw new Error(`WebDriver ${method} ${operation}: ${error.message}`, { cause: error });
  });
  let result;
  try {
    result = JSON.parse(data);
  } catch (error) {
    throw new Error(`WebDriver returned invalid JSON for ${method} ${pathname} (HTTP ${statusCode})`, { cause: error });
  }
  if (statusCode >= 400) {
    const detail = result.value || result;
    const error = new Error(detail?.message || `WebDriver ${method} ${operation} returned HTTP ${statusCode}`);
    error.code = detail?.error;
    throw error;
  }
  return result.value;
}

function sessionCommands(endpoint, sessionId, usePageInteractions) {
  const base = `/session/${encodeURIComponent(sessionId)}`;
  const send = (method, pathname, body, timeout) => request(endpoint, method, base + pathname, body, timeout);
  const evaluate = (script, ...args) => send('POST', '/execute/sync', { script, args });
  const find = async (using, value) => {
    try {
      const result = await send('POST', '/element', { using, value });
      return result[elementKey];
    } catch (error) {
      if (error.code === 'no such element') return null;
      throw error;
    }
  };
  const element = (selector, using = 'css selector') => waitFor(selector, () => find(using, selector));
  const click = async (selector, using) => {
    const id = await element(selector, using);
    const target = { [elementKey]: id };
    const canClick = await evaluate(`
      const el = arguments[0];
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || !el.contains(hit)) return false;
      if (arguments[1]) el.click();
      return true;
    `, target, usePageInteractions);
    assert.ok(canClick, `Control is obscured: ${selector}`);
    if (!usePageInteractions) await send('POST', `/element/${id}/click`, {});
  };
  const input = (kind) => `[data-place-input="${kind}"]`;
  const inputValue = (kind) => evaluate('return document.querySelector(arguments[0]).value', input(kind));
  const enterText = async (kind, text) => {
    const selector = input(kind);
    if (usePageInteractions) {
      await evaluate(`
        const input = document.querySelector(arguments[0]);
        input.scrollIntoView({ block: 'center' });
        input.value = arguments[1];
        input.dispatchEvent(new Event('input', { bubbles: true }));
      `, selector, text);
    } else {
      const id = await element(selector);
      await send('POST', `/element/${id}/value`, { text });
    }
    assert.equal(await inputValue(kind), text, `Entering text should update the ${kind} field`);
  };
  return { send, evaluate, element, click, input, inputValue, enterText };
}

async function pickPlace(driver, kind, query, place) {
  await driver.enterText(kind, query);
  const results = `[data-place-results="${kind}"]`;
  const selector = `//*[@data-place-results='${kind}']/button[normalize-space(.)='${place}']`;
  try {
    await waitFor(`the suggestions for ${place}`, () => driver.evaluate(
      'const list = document.querySelector(arguments[0]); return !list.hidden && Array.from(list.children).some(option => option.textContent.trim() === arguments[1]);',
      results,
      place,
    ));
  } catch (error) {
    const state = await driver.evaluate(
      'const list = document.querySelector(arguments[0]); const input = document.querySelector(arguments[1]); return { value: input.value, focused: document.activeElement === input, hidden: list.hidden, options: Array.from(list.children).map(option => option.textContent.trim()) };',
      results,
      driver.input(kind),
    ).catch(() => null);
    throw new Error(`${error.message}: ${JSON.stringify(state)}`, { cause: error });
  }
  await driver.click(selector, 'xpath');
  assert.equal(await driver.inputValue(kind), place, `Selecting ${place} should update the ${kind} field`);
}

async function checkRouteWeather(endpoint, sessionId, url, { usePageInteractions = false } = {}) {
  const driver = sessionCommands(endpoint, sessionId, usePageInteractions);
  await driver.send('POST', '/timeouts', { implicit: 0, pageLoad: 45000, script: 10000 });
  await driver.send('POST', '/url', { url }, 50000);
  await driver.element('[data-route-planner-map] .route-map-toolbox');
  await pickPlace(driver, 'start', 'Bat', 'Батуми');
  await pickPlace(driver, 'end', 'Khu', 'Хуло');
  await driver.click('[data-route-add-waypoint]');
  await pickPlace(driver, 'waypoint-1', 'Ked', 'Кеда');
  await driver.click('[data-route-planner-form] button[type="submit"]');

  const message = () => driver.evaluate('return document.querySelector("[data-route-planner-message]").textContent.trim()');
  try {
    await waitFor('the route summary', () => driver.evaluate('return !document.querySelector("[data-route-summary]").hidden'), 30000);
  } catch (error) {
    throw new Error(`Route result missing. Planner message: ${await message()}`, { cause: error });
  }
  assert.equal(await message(), 'Батуми → Кеда → Хуло');
  const distance = await driver.evaluate('return document.querySelector("[data-route-distance]").textContent.trim()');
  assert.match(distance, /\d.*км/);
  assert.ok(await driver.evaluate('return document.documentElement.scrollWidth <= document.documentElement.clientWidth'), 'Horizontal page overflow');

  await driver.click('[data-route-jump]');
  await driver.click('.route-planner-marker[aria-label*="· Хуло ·"]');
  const weather = await waitFor('the weather popup content', () => driver.evaluate('return document.querySelector(".leaflet-popup-content")?.textContent'));
  assert.match(weather, /Хуло.*\d+\s*°C/);
  await driver.click('.leaflet-popup-close-button');
  await waitFor('the weather popup to close', () => driver.evaluate('return !document.querySelector(".leaflet-popup-close-button")'));

  await driver.click('[data-route-swap]');
  assert.equal(await driver.inputValue('start'), 'Хуло');
  assert.equal(await driver.inputValue('end'), 'Батуми');
  assert.equal(await driver.inputValue('waypoint-1'), 'Кеда');
}

async function choosePort() {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function selectSimulators(simctlOutput, targets = devices) {
  const runtimes = Object.entries(simctlOutput.devices)
    .filter(([runtime]) => runtime.includes('.iOS-'))
    .sort(([a], [b]) => b.localeCompare(a, 'en', { numeric: true }));
  return targets.map((target) => {
    for (const [runtime, simulators] of runtimes) {
      const simulator = simulators.find((entry) => entry.isAvailable && (entry.deviceTypeIdentifier === target.type || entry.name === target.name));
      if (simulator) return { ...simulator, runtime };
    }
    throw new Error(`Xcode Simulator is missing an available ${target.name}`);
  });
}

async function runSimulator(endpoint, simulator, simulatorApp, url, outputDir, gestures = false) {
  let startedSimulator = false;
  let session;

  try {
    console.log(`Preparing ${simulator.name}, ${simulator.runtime}`);
    startedSimulator = simulator.state === 'Shutdown';
    await simctl(['bootstatus', simulator.udid, '-b'], 300000);
    await exec('/usr/bin/open', ['-a', simulatorApp, '--args', '-CurrentDeviceUDID', simulator.udid], { timeout: 30000 });
    console.log(`Booted ${simulator.name}`);
    await simctl(['launch', simulator.udid, 'com.apple.mobilesafari'], 90000);
    console.log(`Opened Mobile Safari on ${simulator.name}`);

    const caps = { capabilities: { firstMatch: [{}], alwaysMatch: {
      browserName: 'safari',
      platformName: 'iOS',
      'safari:useSimulator': true,
      'safari:deviceUDID': simulator.udid,
    } } };
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        session = await request(endpoint, 'POST', '/session', caps, 90000);
        break;
      } catch (error) {
        if (attempt === 3 || !/host application never became ready|timed out while connecting to a Safari instance/.test(error.message)) throw error;
        console.log(`Retrying Safari WebDriver session on ${simulator.name}: ${error.message}`);
        await delay(5000);
      }
    }
    assert.equal(session.capabilities.browserName.toLowerCase(), 'safari');
    assert.equal(session.capabilities['safari:useSimulator'], true);
    assert.equal(session.capabilities['safari:deviceUDID']?.toUpperCase(), simulator.udid.toUpperCase());
    console.log(`Connected to Safari ${session.capabilities.browserVersion} on ${simulator.name}`);

    if (gestures) {
      await checkIphoneGestures(endpoint, session.sessionId, url, { useAppium: false });
    } else {
      console.log('Checking page interactions and hit targets. Native keyboard and touch gestures are outside this smoke test.');
      await checkRouteWeather(endpoint, session.sessionId, url, { usePageInteractions: true });
    }
    console.log(`PASS Safari ${session.capabilities.browserVersion}, ${simulator.name}, ${simulator.runtime}`);
  } catch (error) {
    console.error(`FAIL ${simulator.name} — ${error.message}`);
    process.exitCode = 1;
    if (session?.sessionId) {
      try {
        const screenshot = await request(endpoint, 'GET', `/session/${session.sessionId}/screenshot`);
        await mkdir(outputDir, { recursive: true });
        const filename = `${simulator.name.replace(/[^a-z0-9-]/gi, '-')}.png`;
        await writeFile(path.join(outputDir, filename), Buffer.from(screenshot, 'base64'));
        console.error(`Screenshot: ${path.join(outputDir, filename)}`);
      } catch (screenshotError) {
        console.error(`Screenshot unavailable — ${screenshotError.message}`);
      }
    }
  } finally {
    if (session?.sessionId) await request(endpoint, 'DELETE', `/session/${session.sessionId}`).catch(() => {});
    if (startedSimulator) {
      await simctl(['shutdown', simulator.udid], 60000).catch((error) => {
        console.error(`Could not stop ${simulator.name} — ${error.message}`);
        process.exitCode = 1;
      });
    }
  }
}

async function checkIphoneGestures(endpoint, sessionId, url, { useAppium = true } = {}) {
  const driver = sessionCommands(endpoint, sessionId, true);
  if (!useAppium) {
    await driver.send('POST', '/timeouts', { pageLoad: 45000 });
    await driver.send('POST', '/url', { url }, 50000);
  }
  const currentUrl = await driver.evaluate('return window.location.href');
  assert.equal(new URL(currentUrl).origin, new URL(url).origin, 'Safari must open the route weather site');
  assert.match(new URL(currentUrl).pathname, /^\/route-planner\/?$/, 'The route planner must be loaded');
  await driver.element('[data-route-planner-map] .route-map-toolbox');
  const webContext = useAppium ? await driver.send('GET', '/context') : null;
  if (useAppium) assert.match(webContext, /^WEBVIEW/, 'Safari page context is required');

  async function touchActions(from, to) {
    const move = ([x, y], duration) => ({ type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration });
    await driver.send('POST', '/actions', { actions: [{
      type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' },
      actions: [move(from, 0), { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 70 }, move(to, 350), { type: 'pointerUp', button: 0 }],
    }] }, 30000);
  }

  async function nativeAppiumDrag(geometry) {
    await driver.send('POST', '/context', { name: 'NATIVE_APP' }, 25000);
    try {
      const view = await driver.element('**/XCUIElementTypeWebView', '-ios class chain');
      const rect = await driver.send('GET', `/element/${view}/rect`);
      assert.ok(rect.width > 0 && rect.height > 0, 'Safari web view must be visible');
      const toNative = ([x, y]) => [
        Math.round(rect.x + (x - geometry.bounds.x) * rect.width / geometry.bounds.width),
        Math.round(rect.y + (y - geometry.bounds.y) * rect.height / geometry.bounds.height),
      ];
      const from = toNative(geometry.from);
      const to = toNative(geometry.to);
      console.log(`XCTest touch path ${from.join(', ')} → ${to.join(', ')}`);
      await touchActions(from, to);
    } finally {
      await driver.send('POST', '/context', { name: webContext }, 25000);
    }
  }

  async function drag(direction) {
    const geometry = await driver.evaluate(`
      const direction = arguments[0];
      const viewport = window.visualViewport;
      const bounds = { x: viewport.offsetLeft, y: viewport.offsetTop, width: viewport.width, height: viewport.height };
      const map = document.querySelector('[data-route-planner-map]');
      const mapDrag = direction === 'left';
      let from, to;
      if (mapDrag) {
        const rect = map.getBoundingClientRect();
        const left = Math.max(rect.left, bounds.x);
        const right = Math.min(rect.right, bounds.x + bounds.width);
        const top = Math.max(rect.top, bounds.y);
        const bottom = Math.min(rect.bottom, bounds.y + bounds.height);
        const y = (top + bottom) / 2;
        from = [left + (right - left) * .72, y];
        to = [left + (right - left) * .28, y];
        if (right - left < 100 || bottom - top < 100 || !map.contains(document.elementFromPoint(...from))) return null;
      } else {
        const startRows = direction === 'up' ? [.72, .64, .79] : [.32, .25, .4];
        for (const row of startRows) {
          for (const column of [.32, .5, .7]) {
            const x = bounds.x + bounds.width * column;
            const y = bounds.y + bounds.height * row;
            const hit = document.elementFromPoint(x, y);
            if (!hit || hit.closest('[data-route-planner-map], button, a, input, textarea, select, nav')) continue;
            from = [x, y];
            to = [x, y + bounds.height * (direction === 'up' ? -.29 : .29)];
            break;
          }
          if (from) break;
        }
        if (!from) return null;
      }
      window.__motolifeGestureProbe?.abort();
      window.__motolifeGestureProbe = new AbortController();
      window.__motolifeGestureTouch = null;
      const options = { capture: true, passive: true, signal: window.__motolifeGestureProbe.signal };
      const onTouch = (event) => {
        if (event.isTrusted && (event.type === 'touchstart' || event.pointerType === 'touch')) {
          window.__motolifeGestureTouch = { onMap: map.contains(event.target) };
        }
      };
      addEventListener('touchstart', onTouch, options);
      addEventListener('pointerdown', onTouch, options);
      return { bounds, from, to };
    `, direction);
    assert.ok(geometry, `Could not find a visible starting point for the ${direction} swipe`);

    if (useAppium) {
      await nativeAppiumDrag(geometry);
    } else {
      await touchActions(geometry.from, geometry.to);
    }
    const touch = await driver.evaluate('return window.__motolifeGestureTouch');
    const currentScroll = await driver.evaluate('return Math.round(window.scrollY)');
    assert.equal(touch?.onMap, direction === 'left', `The ${direction} swipe must deliver a trusted touch to its page area; scroll position ${currentScroll}`);
  }

  const scrollY = () => driver.evaluate('return Math.round(window.scrollY)');
  await driver.evaluate('window.scrollTo({ top: 0, behavior: "instant" });');
  const initialScroll = await scrollY();
  await drag('up');
  const down = await waitFor('the page to scroll down', async () => {
    const position = await scrollY();
    return position >= initialScroll + 60 && { position };
  });
  console.log(`PASS iPhone swipe up scrolled the page down (${initialScroll} → ${down.position} CSS px)`);

  await drag('down');
  const up = await waitFor('the page to scroll up', async () => {
    const position = await scrollY();
    return position <= down.position - 60 && { position };
  });
  console.log(`PASS iPhone swipe down scrolled the page up (${down.position} → ${up.position} CSS px)`);

  await driver.evaluate('document.querySelector("[data-route-planner-map]").scrollIntoView({ block: "center", behavior: "instant" });');
  const mapX = () => driver.evaluate(`
    const map = document.querySelector('[data-route-planner-map]');
    return Math.round(map.querySelector('.leaflet-map-pane').getBoundingClientRect().left - map.getBoundingClientRect().left);
  `);
  const initialX = await mapX();
  await drag('left');
  const left = await waitFor('the map to pan left', async () => {
    const position = await mapX();
    return position <= initialX - 35 && { position };
  });
  console.log(`PASS iPhone swipe left panned the map (${initialX} → ${left.position} CSS px)`);
}

async function runAppiumGestures(appiumBinary, wdaApp) {
  if (!appiumBinary || !wdaApp) throw new Error('The Appium executable and prebuilt simulator agent are required');
  const stdout = await simctl(['list', 'devices', 'available', '-j'], 120000);
  const [simulator] = selectSimulators(JSON.parse(stdout), [{
    name: 'iPhone 17',
    type: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
  }]);
  const port = await choosePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const driver = spawn(appiumBinary, ['--address', '127.0.0.1', '--port', String(port), '--log-level', 'info'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let launchError;
  let session;
  driver.on('error', (error) => { launchError = error; });
  try {
    await waitFor('Appium HTTP status', async () => {
      if (launchError) throw launchError;
      if (driver.exitCode !== null) throw new Error(`Appium exited with code ${driver.exitCode}`);
      const status = await request(endpoint, 'GET', '/status', undefined, 3000).catch(() => null);
      return status?.ready;
    }, 45000);
    console.log(`Starting Safari via Appium XCUITest on ${simulator.name}, ${simulator.runtime}`);
    const url = new URL('/route-planner/?site_lang=ru', process.env.MOTOLIFE_TEST_URL || 'https://motolife.ge').href;
    session = await request(endpoint, 'POST', '/session', { capabilities: { alwaysMatch: {
      platformName: 'iOS',
      'appium:automationName': 'XCUITest',
      'appium:bundleId': 'com.apple.mobilesafari',
      'appium:udid': simulator.udid,
      'appium:deviceName': simulator.name,
      'appium:isHeadless': false,
      'appium:simulatorStartupTimeout': 300000,
      'appium:usePreinstalledWDA': true,
      'appium:prebuiltWDAPath': wdaApp,
      'appium:wdaLaunchTimeout': 90000,
      'appium:wdaStartupRetries': 1,
      'appium:webviewConnectTimeout': 30000,
    } } }, 510000);
    const udid = session.capabilities.udid ?? session.capabilities['appium:udid'];
    if (udid) assert.equal(udid.toUpperCase(), simulator.udid.toUpperCase());
    const commands = sessionCommands(endpoint, session.sessionId, true);
    const app = await commands.evaluate('mobile: activeAppInfo');
    assert.equal(app.bundleId, 'com.apple.mobilesafari', 'The native session must target Mobile Safari');
    await simctl(['openurl', simulator.udid, url], 45000);
    const context = await waitFor('the open Safari page to become inspectable', async () => {
      const contexts = await commands.send('GET', '/contexts', undefined, 40000);
      return contexts.find((entry) => /^WEBVIEW/.test(entry));
    }, 65000);
    await commands.send('POST', '/context', { name: context }, 40000);
    console.log(`Connected to Safari via Appium on ${simulator.name}`);
    try {
      await checkIphoneGestures(endpoint, session.sessionId, url);
    } catch (error) {
      await logSimulatorScreen(simulator.udid);
      throw error;
    }
  } finally {
    if (session?.sessionId) await request(endpoint, 'DELETE', `/session/${session.sessionId}`).catch(() => {});
    driver.kill();
  }
}

function reportIdbGestures() {
  let touch = 0;
  let onMap = false;
  let mapCentered = false;
  function recordTouch(event) {
    if (!event.isTrusted || (event.type === 'pointerdown' && event.pointerType !== 'touch')) return;
    touch += 1;
    onMap = Boolean(event.target.closest?.('[data-route-planner-map]'));
  }
  addEventListener('touchstart', recordTouch, { capture: true, passive: true });
  addEventListener('pointerdown', recordTouch, { capture: true, passive: true });
  async function sample() {
    const map = document.querySelector('[data-route-planner-map]');
    const pane = map?.querySelector('.leaflet-map-pane');
    try {
      const response = await fetch(`${location.origin}/__gesture_probe`, {
        method: 'POST',
        body: JSON.stringify({
          userAgent: navigator.userAgent,
          width: screen.width,
          height: screen.height,
          scroll: Math.round(window.scrollY),
          mapX: pane ? Math.round(pane.getBoundingClientRect().left - map.getBoundingClientRect().left) : null,
          mapCentered,
          touch,
          onMap,
        }),
      });
      if ((await response.json()).centerMap && pane && !mapCentered) {
        map.scrollIntoView({ block: 'center', behavior: 'instant' });
        mapCentered = true;
      }
    } finally {
      setTimeout(sample, 180);
    }
  }
  addEventListener('DOMContentLoaded', sample, { once: true });
}

async function runIdbGestures() {
  const source = 'https://motolife.ge/route-planner/?site_lang=ru';
  const response = await fetch(source, { signal: AbortSignal.timeout(30000) });
  assert.ok(response.ok, `Route planner returned HTTP ${response.status}`);
  const html = await response.text();
  assert.match(html, /<head\b[^>]*>/i);
  const instrumented = html.replace(/<head\b[^>]*>/i, (head) => `${head}<base href="${source}"><script>(${reportIdbGestures.toString()})();</script>`);
  let state;
  let centerMap = false;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/__gesture_probe') {
      try {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) throw new Error('Oversized gesture sample');
        }
        state = JSON.parse(body);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ centerMap }));
      } catch {
        res.writeHead(400).end();
      }
    } else if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(instrumented);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let phone;
  try {
    const simulators = JSON.parse(await simctl(['list', 'devices', 'available', '-j'], 120000));
    [phone] = selectSimulators(simulators, [{ name: 'iPhone 17', type: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17' }]);
    console.log(`Starting native IDB gesture test on ${phone.name}, ${phone.runtime}`);
    const { stdout: developerPath } = await exec('/usr/bin/xcode-select', ['--print-path'], { timeout: 10000 });
    const simulatorApp = path.join(developerPath.trim(), 'Applications', 'Simulator.app');
    await simctl(['bootstatus', phone.udid, '-b'], 300000);
    await exec('/usr/bin/open', ['-a', simulatorApp, '--args', '-CurrentDeviceUDID', phone.udid], { timeout: 30000 });
    await simctl(['launch', phone.udid, 'com.apple.mobilesafari'], 60000);
    await simctl(['openurl', phone.udid, `http://127.0.0.1:${server.address().port}/`], 45000);
    const initial = await waitFor('Safari to load the instrumented route planner', () => state?.mapX != null && state, 60000);
    assert.match(initial.userAgent, /iPhone.*Safari\//);

    let inputScale = 1;
    async function swipe(from, to, onMap, moved) {
      const before = state;
      const scales = before.touch === 0 && inputScale === 1 ? [1, 1.5] : [inputScale];
      for (const scale of scales) {
        const coordinates = [from, to].flatMap(([x, y]) => [Math.round(x * before.width * scale), Math.round(y * before.height * scale)]);
        await exec('idb', ['ui', 'swipe', '--udid', phone.udid, ...coordinates.map(String), '--duration', '0.4'], { timeout: 35000 });
        try {
          const result = await waitFor(`native swipe at ${coordinates.join(', ')}`, () => (
            state.touch > before.touch && state.onMap === onMap && moved(before, state) && state
          ), 5000);
          inputScale = scale;
          return result;
        } catch (error) {
          if (scale === scales.at(-1) || state.touch !== before.touch || state.scroll !== before.scroll || state.mapX !== before.mapX) {
            throw new Error(`${error.message}; before ${JSON.stringify(before)}; after ${JSON.stringify(state)}`, { cause: error });
          }
          console.log('No touch or motion at point coordinates; trying the reported IDB scaling for a Retina simulator');
        }
      }
    }

    const down = await swipe([.35, .69], [.35, .40], false, (before, after) => after.scroll - before.scroll >= 60);
    console.log(`PASS iPhone swipe up scrolled the page down (${initial.scroll} → ${down.scroll} CSS px; IDB)`);
    const up = await swipe([.35, .32], [.35, .61], false, (before, after) => before.scroll - after.scroll >= 60);
    console.log(`PASS iPhone swipe down scrolled the page up (${down.scroll} → ${up.scroll} CSS px; IDB)`);

    centerMap = true;
    const centered = await waitFor('the map to be centered for the horizontal gesture', () => state.mapCentered && state);
    const left = await swipe([.72, .5], [.28, .5], true, (before, after) => before.mapX - after.mapX >= 35);
    console.log(`PASS iPhone swipe left panned the map (${centered.mapX} → ${left.mapX} CSS px; IDB)`);
  } catch (error) {
    if (phone) await logSimulatorScreen(phone.udid);
    throw error;
  } finally {
    server.close();
  }
}

async function logSimulatorScreen(udid) {
  try {
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'motolife-gesture-'));
    const screenshot = path.join(temporary, 'screen.png');
    await simctl(['io', udid, 'screenshot', screenshot], 15000);
    const swift = `
      import Foundation
      import Vision
      let request = VNRecognizeTextRequest()
      request.recognitionLanguages = ["en-US", "ru-RU"]
      try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1])).perform([request])
      for result in request.results ?? [] {
        if let text = result.topCandidates(1).first { print(text.string) }
      }
    `;
    const { stdout } = await exec('xcrun', ['swift', '-e', swift, screenshot], { timeout: 45000 });
    console.log(`iPhone screenshot text:\n${stdout.trim()}`);
  } catch (error) {
    console.log(`iPhone screenshot diagnostics unavailable: ${error.message}`);
  }
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('Apple Safari Simulator requires macOS with Xcode.');
  const deviceName = process.argv[2];
  if (deviceName === '--iphone-gestures') return runAppiumGestures(process.argv[3], process.argv[4]);
  if (deviceName === '--iphone-gestures-idb') return runIdbGestures();
  const safari18Gestures = deviceName === '--iphone-gestures-safari-18';
  const targetName = safari18Gestures ? 'iPhone 16' : deviceName;
  const targets = targetName ? devices.filter(({ name }) => name === targetName) : devices;
  if (!targets.length) throw new Error(`Unknown test simulator: ${deviceName}`);
  const { stdout: developerPath } = await exec('/usr/bin/xcode-select', ['--print-path'], { timeout: 10000 });
  const simulatorApp = path.join(developerPath.trim(), 'Applications', 'Simulator.app');
  const port = await choosePort();
  const endpoint = `http://localhost:${port}`;
  const driver = spawn('/usr/bin/safaridriver', ['-p', String(port)], { stdio: ['ignore', 'inherit', 'inherit'] });
  let launchError;
  let statusError;
  driver.on('error', (error) => { launchError = error; });
  try {
    try {
      await waitFor('safaridriver HTTP status', async () => {
        if (launchError) throw launchError;
        if (driver.exitCode !== null) throw new Error(`safaridriver exited with code ${driver.exitCode}`);
        try {
          const status = await request(endpoint, 'GET', '/status', undefined, 3000);
          return status && typeof status === 'object';
        } catch (error) {
          statusError = error;
          return false;
        }
      }, 60000);
    } catch (error) {
      throw new Error([error.message, statusError?.message].filter(Boolean).join(': '), { cause: error });
    }
    console.log('Safari WebDriver is responding');
    console.log('Discovering available iPhone and iPad simulators');
    const stdout = await simctl(['list', 'devices', 'available', '-j'], 180000);
    const catalog = JSON.parse(stdout);
    if (safari18Gestures) {
      const runtime = 'com.apple.CoreSimulator.SimRuntime.iOS-18-5';
      assert.ok(catalog.devices[runtime], 'The installed iOS 18.5 simulator is required');
      catalog.devices = { [runtime]: catalog.devices[runtime] };
    }
    const simulators = selectSimulators(catalog, targets);
    const url = new URL('/route-planner/?site_lang=ru', process.env.MOTOLIFE_TEST_URL || 'https://motolife.ge').href;
    const outputDir = path.resolve(__dirname, '../outputs/route-weather-safari', new Date().toISOString().replace(/[:.]/g, '-'));
    for (const simulator of simulators) await runSimulator(endpoint, simulator, simulatorApp, url, outputDir, safari18Gestures);
  } finally {
    driver.kill();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { checkRouteWeather, selectSimulators };
