import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from './server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const packageVersion = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const resultsDir = path.join('test-results', packageVersion);
let browser, server, url;
before(async () => {
  ({ server, url } = await startServer());
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });
  await fs.mkdir(resultsDir, { recursive: true });
});
after(async () => { await browser?.close(); await new Promise(resolve => server ? server.close(resolve) : resolve()); });

async function setup(t, viewport = { width: 1440, height: 960 }, { settings = true, motion = false } = {}) {
  // 默认关闭动效，让时序断言稳定；动效另有专门测试。
  const context = await browser.newContext({ viewport, timezoneId: 'Asia/Shanghai', reducedMotion: motion ? 'no-preference' : 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], '页面没有未捕获异常'));
  await page.goto(url);
  await page.locator('#linuxdo-ai-topic-button').waitFor({ state: 'attached' });
  if (await page.locator('#linuxdo-ai-topic-button').isVisible()) await page.locator('#linuxdo-ai-topic-button').click();
  else await page.locator('#linuxdo-ai-root .launcher').click();
  // 点 AI 按钮会预读全部帖子；等读完再清空记录，各用例只统计自己触发的论坛请求。
  await readAll(page);
  await page.evaluate(() => { fixture.calls.length = 0; });
  if (settings) await openSettings(page);
  return page;
}
async function readAll(page) { await page.locator('#linuxdo-ai-root .context-count[data-state="ready"]').waitFor({ state: 'attached' }); }
async function openSettings(page) {
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('button', { name: '模型设置', exact: true }).click();
}
async function chooseScope(page, value) {
  await page.getByRole('button', { name: '选择阅读范围', exact: true }).click();
  await page.getByRole('menuitemradio', { name: { first: '仅首帖', '5': '前 5 帖', all: '全部帖子' }[value], exact: true }).click();
}
async function refreshContext(page) {
  await page.getByRole('button', { name: '选择阅读范围', exact: true }).click();
  await page.getByRole('button', { name: '更新帖子上下文', exact: true }).click();
}
async function configure(page) {
  await page.getByLabel('供应商', { exact: true }).selectOption('custom');
  await page.getByLabel('API 地址', { exact: false }).fill('https://model.test/v1');
  await page.getByLabel('API Key', { exact: false }).fill('fixture-only-key');
  await page.getByLabel('模型名', { exact: false }).fill('测试模型');
  await page.getByRole('button', { name: '保存', exact: true }).click();
}
async function done(page) { await page.locator('#linuxdo-ai-root .panel[aria-busy="false"] .message.assistant[data-status="complete"]').last().waitFor(); }
// 记录分享卡片序列化后的 HTML，用来检查画进图里的标题、楼层和截断提示。
async function captureShare(page) {
  await page.evaluate(() => {
    const serialize = XMLSerializer.prototype.serializeToString;
    window.shareMarkup = [];
    XMLSerializer.prototype.serializeToString = function (node) { const markup = serialize.call(this, node); if (node.classList?.contains('share-card')) window.shareMarkup.push(markup); return markup; };
  });
}
const lastShare = page => page.evaluate(() => {
  const card = new DOMParser().parseFromString(window.shareMarkup.at(-1), 'text/html').body.firstElementChild;
  const text = selector => card.querySelector(selector)?.textContent.trim() ?? null;
  return { title: text('.share-title'), titleEmoji: card.querySelector('.share-title img.share-emoji')?.getAttribute('src')?.slice(0, 15) ?? null,
    floor: text('.share-floor'), foot: text('.share-foot'), clip: card.querySelector('.share-clip')?.style.height ?? null, more: text('.share-more') };
});
const summary = page => page.getByRole('button', { name: '总结这个话题', exact: true });
const input = page => page.getByRole('textbox', { name: '向 AI 提问', exact: true });

test('点 AI 按钮预读全部帖子但不调用模型，重开不重复读取，从导出图片打开不读取', async t => {
  const page = await setup(t, { width: 1440, height: 756 }, { settings: false });
  assert.equal(await page.getByLabel('供应商', { exact: true }).isVisible(), false);
  await openSettings(page); await configure(page);
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('main .linuxdo-ai-post-export').first().click();
  await page.locator('#linuxdo-ai-root .export-preview[aria-busy="false"] canvas').waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.calls), ['/posts/1.json'], '从导出图片打开面板只读这一楼');
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.evaluate(() => { fixture.calls.length = 0; });
  await page.locator('#linuxdo-ai-topic-button').click(); await readAll(page);
  const calls = await page.evaluate(() => fixture.calls);
  assert.equal(calls.length, 4); assert.ok(calls.every(path => path.startsWith('/t/1002')), '读取当前话题的全部帖子');
  assert.equal(await page.getByRole('status').isVisible(), false, '后台读取不显示状态横幅');
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.locator('#linuxdo-ai-topic-button').click();
  assert.equal(await page.evaluate(() => fixture.calls.length), 4, '重开面板不重复读取');
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click(); await readAll(page);
  assert.equal(await page.evaluate(() => fixture.calls.length), 4);
  assert.equal(await page.evaluate(() => fixture.requests.length), 0, '读取帖子不调用模型');
  await summary(page).click(); await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.length), 1);
  assert.equal(await page.evaluate(() => fixture.calls.length), 4, '发送直接使用预读结果');
  assert.equal(await page.getByRole('status').isVisible(), false, '完成后不保留状态横幅');
  const reading = await page.locator('#linuxdo-ai-root .conversation').boundingBox();
  const frame = await page.locator('#linuxdo-ai-root .panel').boundingBox();
  const room = await page.evaluate(() => innerHeight - 24);
  assert.ok(Math.abs(frame.height - room * 2 / 3) <= 2, `面板约为可用高度的三分之二，实际 ${frame.height}/${room}px`);
  assert.ok(reading.height > frame.height * 0.6, `对话区占面板大部分空间，实际 ${reading.height}/${frame.height}px`);
  const sections = await page.locator('#linuxdo-ai-root .panel, #linuxdo-ai-root .head, #linuxdo-ai-root .conversation, #linuxdo-ai-root .composer').evaluateAll(els => els.map(el => ({ class: el.className, rect: el.getBoundingClientRect().toJSON() })));
  await fs.writeFile(path.join(resultsDir, 'panel-geometry.json'), JSON.stringify({ viewport: page.viewportSize(), sections }, null, 2));
  await page.screenshot({ path: path.join(resultsDir, 'compact-conversation-light.png') });
  await page.getByRole('button', { name: '切换明暗', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'compact-conversation-dark.png') });
});

test('更多菜单与范围浮层可用，Esc 和点击外部只关闭浮层', async t => {
  const page = await setup(t, { width: 1440, height: 756 }, { settings: false });
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '新对话', exact: true }).isVisible(), true);
  await page.getByRole('button', { name: '历史', exact: true }).click();
  assert.equal(await page.getByLabel('选择历史对话', { exact: true }).isVisible(), true);
  await page.getByLabel('选择历史对话', { exact: true }).press('Escape');
  assert.equal(await page.locator('#linuxdo-ai-root .more-popover').isVisible(), false);
  assert.equal(await input(page).isVisible(), true);
  await page.getByRole('button', { name: '选择阅读范围', exact: true }).click();
  assert.equal(await page.getByRole('menuitemradio', { name: '仅首帖', exact: true }).isVisible(), true);
  assert.equal(await page.getByLabel('上下文范围', { exact: true }).count(), 0, '范围点击后直接列出选项');
  assert.deepEqual(await page.getByRole('menu', { name: '阅读范围', exact: true }).getByRole('menuitemradio').allInnerTexts(), ['仅首帖', '前 5 帖', '全部帖子']);
  assert.equal(await page.locator('#linuxdo-ai-root .context-count').innerText(), '已读 47/47 帖');
  const edges = await page.locator('#linuxdo-ai-root .scope-popover').evaluate(menu => {
    const box = selector => menu.querySelector(selector).getBoundingClientRect();
    return { option: box('.option-item span').left, meta: box('.context-count').left, check: box('.option-item[aria-checked="true"] .ui-icon').right, refresh: box('.refresh-action span').right };
  });
  assert.ok(Math.abs(edges.option - edges.meta) <= 1 && Math.abs(edges.check - edges.refresh) <= 1, `底栏与选项左右对齐：${JSON.stringify(edges)}`);
  await page.screenshot({ path: path.join(resultsDir, 'scope-popover.png') });
  await input(page).click();
  assert.equal(await page.locator('#linuxdo-ai-root .scope-popover').isVisible(), false);
  await chooseScope(page, 'all');
  assert.equal(await page.locator('#linuxdo-ai-root .scope-button').innerText(), '全部帖子');
  assert.equal(await page.evaluate(() => fixture.requests.length + fixture.calls.length), 0);
  // 已有问答的旧对话保留自己的范围，旧版的“前 20 帖”回到前 5 帖。
  await page.evaluate(() => GM_setValue('linuxdo-ai:v1:topic:1002', { version: 1, title: '旧对话', activeId: 'old', sessions: [{ id: 'old', createdAt: 1, scope: '20', messages: [
    { id: 'old-question', role: 'user', content: '旧问题', status: 'complete' }, { id: 'old-answer', role: 'assistant', content: '旧回答', status: 'complete', model: '测试模型' }] }] }));
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('#linuxdo-ai-root .scope-button', { hasText: '前 5 帖' }).waitFor();
});

test('右侧 AI 入口与阅读器同尺寸，并与下方两列对齐', async t => {
  const page = await setup(t);
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  const geometry = async () => {
    const boxes = await page.locator('.reader-mode-toggle, #linuxdo-ai-topic-button, .reply-to-post, .topic-notifications-tracking').evaluateAll(els => els.map(el => ({ ...el.getBoundingClientRect().toJSON(), id: el.id })));
    const [reader, ai, reply, bell] = boxes;
    assert.equal(ai.id, 'linuxdo-ai-topic-button');
    for (const [a, b] of [[ai.width, reader.width], [ai.height, reader.height], [ai.y, reader.y], [reader.x, reply.x], [ai.x, bell.x]]) assert.ok(Math.abs(a - b) < 0.5, `${a} 与 ${b} 对齐`);
    assert.equal(Math.round(ai.x - reader.right), 8);
    return boxes;
  };
  const light = await geometry();
  assert.equal(await page.locator('#topic-title button').count(), 0);
  await page.screenshot({ path: path.join(resultsDir, 'toolbar-light.png') });
  await page.getByRole('button', { name: '切换明暗', exact: true }).click();
  await geometry();
  await page.screenshot({ path: path.join(resultsDir, 'toolbar-dark.png') });
  const colors = await page.locator('.reader-mode-toggle, #linuxdo-ai-topic-button').evaluateAll(els => els.map(el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]));
  assert.deepEqual(colors[0], colors[1]);
  await page.evaluate(() => { const row = document.querySelector('.timeline-controls'); const replacement = row.cloneNode(true); replacement.querySelector('#linuxdo-ai-topic-button').remove(); row.replaceWith(replacement); });
  await page.locator('#linuxdo-ai-topic-button').waitFor();
  assert.equal(await page.locator('#linuxdo-ai-topic-button').count(), 1);
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('#linuxdo-ai-topic-button').click();
  assert.match(await page.locator('#linuxdo-ai-root .brand strong').getAttribute('title'), /第二个测试话题/);
  await fs.writeFile(path.join(resultsDir, 'toolbar-geometry.json'), JSON.stringify({ viewport: page.viewportSize(), boxes: light }, null, 2));
});

test('DeepSeek 官方预置可直接保存和调用，首次设置没有说明横幅', async t => {
  const page = await setup(t);
  assert.equal(await page.getByLabel('供应商', { exact: true }).inputValue(), 'deepseek');
  assert.equal(await page.getByLabel('模型', { exact: true }).inputValue(), 'deepseek-flash');
  assert.equal(await page.getByLabel('API 地址', { exact: true }).isVisible(), false);
  assert.equal(await page.getByRole('status').isVisible(), false);
  assert.equal(await page.locator('#linuxdo-ai-root .settings p, #linuxdo-ai-root .settings small').count(), 0);
  await page.screenshot({ path: path.join(resultsDir, 'deepseek-settings-light.png') });
  await page.getByRole('button', { name: '切换明暗', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'deepseek-settings-dark.png') });
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await summary(page).click(); await done(page);
  const request = await page.evaluate(() => fixture.requests[0]);
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(request.payload.model, 'deepseek-flash');
  const bundle = await fs.readFile(new URL('../dist/linuxdo-ai.user.js', import.meta.url), 'utf8');
  const domains = [...bundle.matchAll(/^\/\/ @connect\s+(\S+)/gm)].map(match => match[1]);
  const host = new URL(request.url).hostname;
  assert.ok(domains.some(domain => domain !== '*' && (domain === host || host.endsWith(`.${domain}`))), '内置供应商的实际请求域名必须显式声明，不能依赖 @connect * 的额外确认');
  await openSettings(page);
  await page.getByLabel('供应商', { exact: true }).selectOption('custom');
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '', '切换供应商不携带原服务商密钥');
  await configure(page); await summary(page).click(); await done(page);
  const custom = await page.evaluate(() => fixture.requests.at(-1).payload);
  assert.ok(!Object.hasOwn(custom, 'reasoning_effort') && !Object.hasOwn(custom, 'thinking'), '切换通用供应商不沿用 DeepSeek 思考参数');
});

test('联网搜索默认关闭，仅 DeepSeek Flash 可开启，搜索过程与引用来源可回看', async t => {
  const page = await setup(t);
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const toggle = page.getByRole('button', { name: '联网搜索', exact: true });
  assert.equal(await toggle.isVisible(), true);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false', '默认关闭');
  await summary(page).click(); await done(page);
  assert.ok(!Object.hasOwn(await page.evaluate(() => fixture.requests.at(-1).payload), 'tools'), '关闭时不声明联网工具');
  assert.equal(await page.locator('#linuxdo-ai-root .search-trace').isHidden(), true);

  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => GM_getValue('linuxdo-ai:v1:config').search), true, '选择保存在模型配置里');
  await page.evaluate(() => fixture.setMode('search-slow'));
  await input(page).fill('分批读取有官方说明吗？'); await input(page).press('Enter');
  const trace = page.locator('#linuxdo-ai-root .message.assistant').last().locator('.search-trace');
  await trace.locator('summary', { hasText: '正在搜索：长帖 分批读取、Discourse posts.json' }).waitFor();
  assert.equal(await page.locator('#linuxdo-ai-root .message.assistant').last().getAttribute('data-searching'), '');
  assert.equal(await toggle.isDisabled(), true, '生成中不能切换');
  await done(page);
  const payload = await page.evaluate(() => fixture.requests.at(-1).payload);
  assert.deepEqual(payload.tools, [{ type: 'deepseek_web_search' }]);
  assert.match(payload.messages[0].content, /可以联网搜索/);
  assert.equal(await trace.locator('summary').innerText(), '已联网搜索 · 引用 1 个网页');
  assert.equal(await trace.getAttribute('open'), null, '默认收起');
  await trace.locator('summary').click();
  assert.equal(await trace.locator('.search-queries').innerText(), '搜索词：长帖 分批读取、Discourse posts.json');
  const links = await trace.locator('a').evaluateAll(nodes => nodes.map(node => [node.textContent, node.getAttribute('href'), node.target, node.rel, node.nextElementSibling.textContent]));
  assert.deepEqual(links, [
    ['分批读取指南', 'https://example.test/guide', '_blank', 'noopener noreferrer', '示例文档 · 2026-11-20'],
    ['Discourse API 说明', 'https://other.example.test/api', '_blank', 'noopener noreferrer', 'other.example.test'],
  ], '引用排前，不安全网址不显示，没有站点名时显示域名');
  assert.equal(await trace.locator('ol li').count(), 1);
  await page.screenshot({ path: path.join(resultsDir, 'search-sources.png') });

  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  assert.equal(await page.locator('#linuxdo-ai-root .message.assistant').last().locator('.search-trace summary').innerText(), '已联网搜索 · 引用 1 个网页', '刷新后仍可回看来源');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true', '刷新后保持开启');
  await readAll(page);

  await openSettings(page);
  await page.getByLabel('模型', { exact: true }).selectOption('deepseek-v4-pro');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  assert.equal(await toggle.isHidden(), true, 'V4 Pro 不支持联网工具');
  await input(page).fill('换模型追问'); await input(page).press('Enter'); await done(page);
  assert.ok(!Object.hasOwn(await page.evaluate(() => fixture.requests.at(-1).payload), 'tools'));
  await openSettings(page);
  await page.getByLabel('模型', { exact: true }).selectOption('deepseek-flash');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true', '换回 Flash 沿用原选择');
  await openSettings(page); await configure(page);
  assert.equal(await toggle.isHidden(), true, '自定义接口不显示');

  // 最窄面板里输入框下方三个按钮和发送按钮不溢出。
  await openSettings(page);
  await page.getByLabel('供应商', { exact: true }).selectOption('deepseek');
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.setViewportSize({ width: 360, height: 700 });
  await toggle.waitFor();
  const overflow = await page.locator('#linuxdo-ai-root .composer-actions').evaluate(node => node.scrollWidth - node.clientWidth);
  assert.ok(overflow <= 0, `输入框工具栏溢出 ${overflow}px`);
  await page.screenshot({ path: path.join(resultsDir, 'search-toggle-narrow.png') });
});

test('工具栏隐藏时保留窄屏图标入口，短窗口设置仍可保存', async t => {
  const page = await setup(t);
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.getByRole('button', { name: '切换明暗', exact: true }).click();
  await page.setViewportSize({ width: 900, height: 600 });
  const launcher = page.locator('#linuxdo-ai-root .launcher');
  await launcher.waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 390, height: 500 });
  await launcher.click();
  await openSettings(page);
  assert.equal(await page.getByLabel('供应商', { exact: true }).isVisible(), true);
  await page.screenshot({ path: path.join(resultsDir, 'deepseek-settings-narrow.png') });
  const panel = await page.locator('#linuxdo-ai-root .panel').boundingBox();
  assert.equal(panel.x, 0); assert.equal(panel.width, 390);
  assert.equal(await page.locator('#linuxdo-ai-root .panel').evaluate(el => el.scrollWidth > el.clientWidth), false);
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  assert.equal(await input(page).isVisible(), true);
});

test('设置、默认总结、追问与刷新恢复形成完整闭环', async t => {
  const page = await setup(t);
  assert.equal(await page.getByLabel('API Key', { exact: false }).getAttribute('type'), 'password');
  assert.equal(await page.evaluate(() => fixture.requests.length), 0);
  await configure(page); await summary(page).click(); await done(page);
  const first = await page.evaluate(() => fixture.requests[0].payload);
  assert.match(first.messages[1].content, /5\/47/);
  assert.ok(!first.messages[1].content.includes('测试楼层 6。'));
  assert.equal(first.stream, true);
  await input(page).fill('补充其中的风险'); await input(page).press('Control+Enter'); await done(page);
  const second = await page.evaluate(() => fixture.requests.at(-1).payload);
  assert.equal(second.messages.at(-1).content, '补充其中的风险');
  assert.equal(second.messages.filter(m => m.role === 'assistant').length, 2);
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 4);
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 4);
  assert.equal(await page.evaluate(() => fixture.requests.length), 0, '恢复历史不自动再次调用模型');
  assert.equal(await page.getByLabel('API Key', { exact: false }).inputValue(), '', '离开设置后不保留 DOM 中的 Key');
  await openSettings(page);
  assert.equal(await page.getByLabel('供应商', { exact: true }).inputValue(), 'custom');
  assert.equal(await page.getByLabel('API 地址', { exact: true }).inputValue(), 'https://model.test/v1/chat/completions');
  assert.equal(await page.getByLabel('模型名', { exact: true }).inputValue(), '测试模型');
});

test('全部范围分批读齐，三档发送都不再读取论坛，缺楼层时不发送模型请求', async t => {
  const page = await setup(t); await configure(page);
  for (const scope of ['first', '5', 'all']) { await chooseScope(page, scope); await summary(page).click(); await done(page); }
  const materials = await page.evaluate(() => fixture.requests.map(request => request.payload.messages[1].content));
  assert.match(materials[0], /1\/47/); assert.match(materials[1], /5\/47/); assert.match(materials[2], /47\/47/); assert.match(materials[2], /测试楼层 47/);
  assert.equal(await page.evaluate(() => fixture.calls.length), 0, '切换范围后发送直接使用预读结果');
  await page.evaluate(() => fixture.setMode('missing'));
  await refreshContext(page);
  await page.locator('#linuxdo-ai-root .context-count[data-state="ready"]', { hasText: '已读 44/47 帖' }).waitFor();
  assert.equal(await page.locator('#linuxdo-ai-root .scope-popover').isVisible(), true, '更新原文后浮层保持打开，底栏显示结果');
  const calls = await page.evaluate(() => fixture.calls);
  assert.equal(calls.length, 4);
  assert.equal(new URL(calls[1], 'https://linux.do').searchParams.getAll('post_ids[]').length, 20);
  await summary(page).click(); await page.getByRole('status').filter({ hasText: '只读到 44/47' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.requests.length), 3);
  assert.equal(await page.evaluate(() => fixture.calls.length), 4, '缺楼层时发送不自动重读');
  await chooseScope(page, 'first'); await summary(page).click(); await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.length), 4, '缺的楼层不影响首帖');
});

test('预读中发送不重复读取：首帖先发，全部等读完；切换话题取消预读', async t => {
  const page = await setup(t); await configure(page);
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.evaluate(() => fixture.setMode('slow-forum'));
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('#linuxdo-ai-topic-button').click();
  await chooseScope(page, 'first'); await summary(page).click();
  await page.waitForFunction(() => fixture.requests.length === 1);
  assert.ok(await page.evaluate(() => fixture.calls.length) < 4, '首帖在第一次请求后即可发送');
  await done(page);
  await chooseScope(page, 'all'); await summary(page).click(); await done(page);
  assert.match(await page.evaluate(() => fixture.requests[1].payload.messages[1].content), /47\/47/);
  assert.equal(await page.evaluate(() => fixture.calls.length), 4, '发送等的是同一次读取，没有重复请求');
  await page.getByRole('button', { name: '话题一', exact: true }).click();
  await page.waitForFunction(() => fixture.calls.includes('/t/1001.json'));
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.waitForFunction(() => fixture.calls.filter(path => path.startsWith('/t/1002')).length === 8);
  await readAll(page);
  assert.ok(await page.evaluate(() => fixture.calls.filter(path => path.startsWith('/t/1001')).length) < 4, '切走后不再读旧话题');
});

test('生成中切换话题会取消旧请求，历史和上下文不串帖', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('slow'));
  await summary(page).click(); await page.locator('#linuxdo-ai-root .assistant .body').filter({ hasText: '主要内容' }).waitFor();
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('#linuxdo-ai-root .brand strong[title*="第二个测试话题"]').waitFor();
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 0);
  assert.equal(await page.evaluate(() => fixture.requests[0].aborted), true);
  await page.evaluate(() => fixture.setMode('normal'));
  await summary(page).click(); await done(page);
  const messages = await page.evaluate(() => fixture.requests.at(-1).payload.messages);
  assert.match(messages[1].content, /话题 1002/); assert.ok(!JSON.stringify(messages).includes('话题 1001'));
  await page.getByRole('button', { name: '话题一', exact: true }).click();
  await page.locator('#linuxdo-ai-root .brand strong[title*="长帖阅读验收"]').waitFor();
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 2);
  assert.match(await page.locator('#linuxdo-ai-root .message-note').allTextContents().then(v => v.join('')), /停止/);
});

test('生成中关闭面板不会中断，重新打开可看到完整回答', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('slow'));
  await summary(page).click(); await page.locator('#linuxdo-ai-root .assistant .body').filter({ hasText: '主要内容' }).waitFor();
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.locator('#linuxdo-ai-root .panel').waitFor({ state: 'hidden' });
  await page.locator('#linuxdo-ai-root .panel[aria-busy="false"]').waitFor({ state: 'attached' });
  assert.equal(await page.evaluate(() => fixture.requests[0].aborted), false);
  await page.locator('#linuxdo-ai-topic-button').click(); await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.length), 1);
  assert.doesNotMatch(await page.locator('#linuxdo-ai-root .message-note').allTextContents().then(v => v.join('')), /停止/);
});

test('生成中可以写下一条问题，Enter 不发送，完成后再发；读取期间写的草稿不被清掉', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('slow'));
  await summary(page).click(); await page.locator('#linuxdo-ai-root .assistant .body').filter({ hasText: '主要内容' }).waitFor();
  assert.equal(await input(page).isEditable(), true, '生成中输入框可写');
  await input(page).fill('下一个问题'); await input(page).press('Enter');
  assert.equal(await input(page).inputValue(), '下一个问题', '生成中 Enter 不发送也不清空');
  await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.length), 1);
  assert.equal(await input(page).inputValue(), '下一个问题', '生成结束后草稿还在');
  await page.evaluate(() => fixture.setMode('normal'));
  await input(page).press('Enter'); await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.at(-1).payload.messages.at(-1).content), '下一个问题');
  assert.equal(await input(page).inputValue(), '');

  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.evaluate(() => fixture.setMode('slow-forum'));
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('#linuxdo-ai-topic-button').click();
  await chooseScope(page, 'all');
  await input(page).fill('问题一'); await input(page).press('Enter');
  await page.locator('#linuxdo-ai-root .panel[aria-busy="true"]').waitFor({ state: 'attached' });
  await input(page).fill('读取中写的草稿');
  await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.at(-1).payload.messages.at(-1).content), '问题一');
  assert.equal(await input(page).inputValue(), '读取中写的草稿');
});

test('停止、重试、新对话和历史切换不会重复问题', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('slow'));
  await summary(page).click(); await page.locator('#linuxdo-ai-root .assistant .body').filter({ hasText: '主要内容' }).waitFor();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await page.locator('#linuxdo-ai-root .message-note').filter({ hasText: '已停止' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.requests[0].aborted), true);
  await page.evaluate(() => fixture.setMode('normal'));
  await page.getByRole('button', { name: '重新生成', exact: true }).click(); await done(page);
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 2);
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 0);
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('button', { name: '历史', exact: true }).click();
  await page.getByLabel('选择历史对话', { exact: true }).selectOption({ index: 1 });
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 2);
});

test('思考过程流式展开，正文开始后收起，可回看且不发回模型', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('thinking'));
  const thinking = page.locator('#linuxdo-ai-root .assistant .thinking');
  await summary(page).click();
  await thinking.locator('.thinking-text').filter({ hasText: '首帖' }).waitFor();
  assert.equal(await thinking.evaluate(node => node.open), true, '思考阶段自动展开');
  assert.equal(await thinking.locator('summary').innerText(), '正在思考…');
  assert.equal(await page.locator('#linuxdo-ai-root .assistant .typing').isVisible(), false, '有思考内容时不再显示等待圆点');
  assert.equal(await page.locator('#linuxdo-ai-root .status').isVisible(), false);
  await done(page);
  assert.equal(await thinking.evaluate(node => node.open), false, '正文开始后自动收起');
  assert.match(await thinking.locator('summary').innerText(), /^已思考 \d+ 秒$/);
  await thinking.locator('summary').click();
  assert.match(await thinking.locator('.thinking-text').innerText(), /首帖[\s\S]*已确认的事实/);
  await page.screenshot({ path: path.join(resultsDir, 'thinking-expanded.png') });
  await page.evaluate(() => fixture.setMode('normal'));
  await input(page).fill('谁更谨慎？');
  await page.getByRole('button', { name: '发送问题', exact: true }).click(); await done(page);
  assert.ok(!JSON.stringify(await page.evaluate(() => fixture.requests.at(-1).payload.messages)).includes('首帖把版本号'), '思考过程不进入后续请求');
  assert.equal(await thinking.count(), 2);
  assert.equal(await thinking.nth(1).isVisible(), false, '未开启思考的回答不显示思考块');
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  assert.match(await thinking.first().locator('summary').innerText(), /^已思考 \d+ 秒$/, '刷新后仍可回看思考过程');
});

test('导出图片入口在三个点右侧，生成浅色和深色 PNG，可复制和保存', async t => {
  const page = await setup(t); await configure(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const exportButton = page.getByRole('button', { name: '导出图片', exact: true });
  assert.deepEqual(await page.locator('#linuxdo-ai-root .head .actions > button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))), ['更多操作', '导出图片', '关闭 AI 面板']);
  assert.equal(await exportButton.isDisabled(), true, '没有完整回答时不能导出');
  await summary(page).click(); await done(page);
  await input(page).fill('谁更谨慎？');
  await page.getByRole('button', { name: '发送问题', exact: true }).click(); await done(page);
  const before = await page.evaluate(() => fixture.requests.length);
  await exportButton.click();
  assert.equal(await page.locator('#linuxdo-ai-root .brand strong').innerText(), '导出图片');
  const canvas = page.locator('#linuxdo-ai-root .export-preview canvas');
  for (const [label, rgb, file] of [['浅色', [255, 255, 255], 'export-light.png'], ['深色', [30, 30, 30], 'export-dark.png']]) {
    await page.getByRole('button', { name: label, exact: true }).click();
    await page.locator(`#linuxdo-ai-root .export-preview[aria-busy="false"] canvas[aria-label*="${label}"]`).waitFor();
    assert.equal(await canvas.evaluate(node => node.width), 1500, '375px 卡片按 4 倍像素输出，高分屏上铺满或放大都清晰');
    assert.deepEqual(await canvas.evaluate(node => [...node.getContext('2d').getImageData(4, 4, 1, 1).data.slice(0, 3)]), rgb, '画布未被污染且背景正确');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '保存图片', exact: true }).click()]);
    assert.match(download.suggestedFilename(), /^linuxdo-1001-\d{8}-\d{4}\.png$/);
    await download.saveAs(path.join(resultsDir, file));
  }
  await page.getByRole('button', { name: '复制图片', exact: true }).click();
  await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(async () => (await navigator.clipboard.read()).flatMap(item => item.types)), ['image/png']);
  assert.equal(await page.evaluate(() => fixture.requests.length), before, '导出不请求模型');
  await page.screenshot({ path: path.join(resultsDir, 'export-view.png') });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#linuxdo-ai-root .brand strong').innerText(), '话题总结');
  await openSettings(page);
  assert.equal(await exportButton.isVisible(), false, '设置页不显示导出入口');
});

// 把捕获到的分享卡片挂进页面读取计算样式；checks 为 { 名称: [选择器, 样式属性] }。
const shareStyle = (page, checks) => page.evaluate(checks => {
  const host = document.createElement('div'); document.body.append(host);
  const root = host.attachShadow({ mode: 'open' }); root.innerHTML = window.shareMarkup.at(-1);
  try {
    return Object.fromEntries(Object.entries(checks).map(([name, [selector, property]]) => {
      const node = root.querySelector(selector); return [name, node ? getComputedStyle(node)[property] ?? null : null];
    }));
  } finally { host.remove(); }
}, checks);
const opaqueBottom = canvas => canvas.evaluate(node => [...node.getContext('2d').getImageData(0, node.height - 1, node.width, 1).data].every((value, i) => i % 4 !== 3 || value === 255));

test('分享图按 4 倍输出并取 2 倍原图，字体不变细，提问与回答主次分明，横线在作者下、正文带底色，底边没有透明条', async t => {
  const page = await setup(t); await configure(page); await captureShare(page);
  await summary(page).click(); await done(page);
  await input(page).fill('谁更谨慎？'); await input(page).press('Enter'); await done(page);
  await page.getByRole('button', { name: '导出图片', exact: true }).click();
  const canvas = page.locator('#linuxdo-ai-root .export-preview[aria-busy="false"] canvas');
  await canvas.waitFor();
  assert.equal(await canvas.evaluate(node => node.width), 1500);
  const chat = await shareStyle(page, {
    smoothing: ['.share-card', 'webkitFontSmoothing'],
    ask: ['.share-ask', 'backgroundColor'], askBar: ['.share-ask', 'borderLeftWidth'], answer: ['.share-answer .share-body', 'backgroundColor'],
    text: ['.share-body p', 'fontSize'], cell: ['.share-body td', 'borderLeftWidth'], headRule: ['.share-body th', 'borderBottomWidth'],
    foot: ['.share-foot', 'fontSize'], link: ['.share-link', 'fontSize'], wrap: ['.share-body li', 'textWrap'], wrapStyle: ['.share-body li', 'textWrapStyle'],
  });
  assert.equal(chat.ask, 'rgba(0, 0, 0, 0)', '提问不加底色'); assert.equal(chat.askBar, '3px', '提问用细线引出');
  assert.equal(chat.answer, 'rgb(245, 245, 245)', '回答放在卡片里');
  assert.equal(chat.text, '15px');
  assert.equal(chat.smoothing, 'auto', '不用 antialiased，避免 macOS 上笔画变细发灰');
  assert.equal(chat.cell, '0px', '表格不画竖线'); assert.equal(chat.headRule, '1px', '表头下保留一条横线');
  assert.equal(chat.foot, '12px'); assert.equal(chat.link, '12px', '页脚链接不小于 12px');
  assert.match(`${chat.wrap} ${chat.wrapStyle}`, /pretty/, '中文换行避免单字成行');
  assert.ok(await opaqueBottom(canvas), '对话图底边不透明');

  await page.evaluate(() => { fixture.setMode('hd-post'); fixture.imageRequests.length = 0; window.shareMarkup.length = 0; });
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.locator('main .linuxdo-ai-post-export').nth(1).click();
  await page.waitForFunction(() => window.shareMarkup.some(markup => markup.includes('share-post')));
  await canvas.waitFor();
  const hd = await page.evaluate(() => fixture.imageRequests.filter(url => url.includes('/hd/')).map(url => new URL(url, location.href).pathname));
  assert.deepEqual(hd, ['/fixture-image/hd/1380.png'], '正文图取 srcset 里 2 倍的版本');
  const post = await page.evaluate(() => {
    const card = new DOMParser().parseFromString(window.shareMarkup.at(-1), 'text/html').body.firstElementChild;
    return { image: card.querySelector('.share-image')?.getAttribute('width'), avatar: card.querySelector('.share-avatar')?.getAttribute('width'),
      order: [...card.children].map(node => node.className).filter(Boolean) };
  });
  assert.equal(post.image, '1212', '正文图按 303px 显示宽度的 4 倍缩放');
  assert.equal(post.avatar, '40');
  assert.deepEqual(post.order, ['share-head', 'share-title', 'share-author', 'share-rule', 'share-post', 'share-rule share-foot-rule', 'share-foot'], '横线在作者和时间下面');
  assert.equal((await shareStyle(page, { body: ['.share-post .share-body', 'backgroundColor'] })).body, 'rgb(245, 245, 245)', '帖子正文保留底色卡片');
  assert.ok(await opaqueBottom(canvas), '帖子图底边不透明');
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '保存图片', exact: true }).click()]);
  await file.saveAs(path.join(resultsDir, 'post-hd-light.png'));
});

test('帖子操作栏常驻点赞、回复、收藏、图片、Boost、更多，原生状态与新楼层保持正常', async t => {
  const page = await setup(t, undefined, { settings: false });
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  const menus = page.locator('main nav.post-controls .actions');
  await page.locator('main .linuxdo-ai-post-more').nth(2).waitFor();
  const visibleOrder = menu => menu.locator('button:visible').evaluateAll(buttons => buttons.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left).map(button => button.getAttribute('aria-label')));
  assert.deepEqual(await visibleOrder(menus.first()), ['点赞', '回复', '收藏', '把这一楼导出为图片', 'Boost', '更多帖子操作']);
  assert.equal(await menus.first().locator('.post-action-menu__reply .d-button-label').isVisible(), false, '回复只保留图标');
  assert.equal(await menus.first().locator('.post-action-menu__reply svg').isVisible(), true);
  await menus.first().getByRole('button', { name: '点赞', exact: true }).click();
  await menus.first().getByRole('button', { name: '收藏', exact: true }).click();
  await menus.first().getByRole('button', { name: 'Boost', exact: true }).click();
  assert.equal(await menus.first().getByRole('button', { name: '点赞', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await menus.first().getByRole('button', { name: '收藏', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => fixture.rerenderMenu(0));
  await menus.first().locator('.linuxdo-ai-post-more').waitFor();
  assert.deepEqual(await visibleOrder(menus.first()), ['点赞', '回复', '收藏', '把这一楼导出为图片', 'Boost', '更多帖子操作']);
  assert.equal(await menus.first().getByRole('button', { name: '收藏', exact: true }).getAttribute('aria-pressed'), 'true', '重绘保持原生收藏状态');
  await menus.first().getByRole('button', { name: '回复', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => fixture.actionClicks), ['like', 'bookmark', 'boost', 'reply'], '点击只调用一次原生操作');
  await page.evaluate(() => fixture.addPost());
  await page.locator('main .linuxdo-ai-post-more').nth(3).waitFor();
  assert.deepEqual(await visibleOrder(menus.nth(3)), ['点赞', '回复', '收藏', '把这一楼导出为图片', 'Boost', '更多帖子操作']);
  assert.equal(await page.locator('main [data-ai-post-expanded]').count(), 0, '新楼层不自动展开');
  assert.equal(await page.evaluate(() => fixture.menuClicks), 4, '每楼仅初始化一次原生控件');
  assert.equal(await page.evaluate(() => fixture.calls.length + fixture.requests.length), 0, '整理操作栏不读取帖子也不请求模型');
  await page.screenshot({ path: path.join(resultsDir, 'post-actions-light.png') });
  await page.getByRole('button', { name: '切换明暗', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'post-actions-dark.png') });
  await page.evaluate(() => { document.body.classList.add('archetype-private_message'); fixture.addPost(); });
  await menus.nth(4).locator('.linuxdo-ai-post-export').waitFor();
  assert.equal(await menus.nth(4).locator('.show-more-actions').isVisible(), true, '私信保留原生折叠入口');
  assert.equal(await menus.nth(4).locator('.linuxdo-ai-post-more').count(), 0);
  assert.equal(await page.evaluate(() => fixture.menuClicks), 4, '私信不自动读取已读名单');
});

test('帖子更多在原位横向展开原生图标，保持展开且不影响其他楼层', async t => {
  const page = await setup(t, undefined, { settings: false });
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  const actions = page.locator('main nav.post-controls .actions'), more = page.locator('main .linuxdo-ai-post-more');
  await more.nth(2).waitFor();
  await actions.first().getByRole('button', { name: '点赞', exact: true }).focus();
  for (const label of ['回复', '收藏', '把这一楼导出为图片', 'Boost', '更多帖子操作']) {
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), label);
  }
  await page.keyboard.press('Enter');
  const copy = actions.first().locator('.post-action-menu__copy-link');
  await copy.waitFor();
  const baseline = await actions.first().locator('.post-action-menu__reply').boundingBox();
  const copyBox = await copy.boundingBox();
  assert.ok(Math.abs(copyBox.y + copyBox.height / 2 - baseline.y - baseline.height / 2) < 1, '更多应在操作栏原位置横向展开，不弹出下拉浮层');
  assert.equal(await more.first().isVisible(), false, '按原站行为，展开后省去更多按钮');
  assert.equal(await page.locator('.linuxdo-ai-post-menu-surface').count(), 0);
  const rowLabels = await actions.first().locator('button:visible').evaluateAll(nodes => nodes.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left).map(n => n.getAttribute('aria-label')));
  assert.deepEqual(rowLabels, ['点赞', '回复', '收藏', '把这一楼导出为图片', 'Boost', '复制链接', '举报', '编辑', '删除']);
  await page.locator('#topic-title').click();
  assert.equal(await copy.isVisible(), true, '点击外部保持展开');
  await copy.click();
  assert.deepEqual(await page.evaluate(() => fixture.actionClicks), ['copy-link']);
  assert.equal(await copy.isVisible(), true, '使用原生操作后保持展开');
  await page.screenshot({ path: path.join(resultsDir, 'post-expanded-light.png') });
  await page.getByRole('button', { name: '切换明暗', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'post-expanded-dark.png') });
  await actions.first().getByRole('button', { name: '点赞', exact: true }).focus();
  for (const label of rowLabels.slice(1)) {
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), label);
  }
  await page.keyboard.press('Tab');
  assert.equal(await actions.first().evaluate(n => n.contains(document.activeElement)), false, '展开后 Tab 能离开当前操作栏');
  await page.evaluate(() => fixture.rerenderMenu(0));
  await actions.first().locator('.post-action-menu__flag').waitFor();
  assert.equal(await more.first().isVisible(), false, '重绘不重新收起');
  await more.nth(1).click();
  assert.equal(await actions.first().locator('.post-action-menu__flag').isVisible(), true, '另一楼展开不影响本楼');
  assert.equal(await actions.nth(1).locator('.post-action-menu__flag').isVisible(), true);
  await page.evaluate(() => fixture.addPost());
  await more.nth(3).waitFor();
  assert.equal(await actions.nth(3).locator('.post-action-menu__flag').isVisible(), false, '新楼层仍默认收起');
  assert.equal(await page.evaluate(() => fixture.calls.length + fixture.requests.length), 0);
});

test('回复图标与原生纯图标按钮同宽居中，图文按钮保留文字间距作为对照', async t => {
  const page = await setup(t, undefined, { settings: false });
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  const actions = page.locator('main nav.post-controls .actions').first();
  await actions.locator('.linuxdo-ai-post-more').waitFor();
  const measured = await actions.evaluate(row => {
    const measure = node => {
      const r = node.getBoundingClientRect(), i = node.querySelector('svg').getBoundingClientRect();
      return { width: r.width, offset: i.x + i.width / 2 - r.x - r.width / 2 };
    };
    return { reply: measure(row.querySelector('.post-action-menu__reply')), bookmark: measure(row.querySelector('.post-action-menu__bookmark')) };
  });
  assert.ok(Math.abs(measured.reply.width - measured.bookmark.width) < 1, `回复与收藏按钮应同宽，实际 ${JSON.stringify(measured)}`);
  assert.ok(Math.abs(measured.reply.offset) < 0.5, '隐藏文字后回复图标应居中');
  assert.equal(await actions.locator('.post-action-menu__reply .d-button-label').isVisible(), false);
  const controlMargin = await page.evaluate(() => {
    const control = document.querySelector('.post-action-menu__reply').cloneNode(true);
    control.removeAttribute('data-ai-post-kind'); document.body.append(control);
    const margin = parseFloat(getComputedStyle(control.querySelector('svg')).marginRight); control.remove(); return margin;
  });
  assert.ok(controlMargin > 0, '对照样式确实包含图文按钮间距，回归测试能检出它');
  await fs.writeFile(path.join(resultsDir, 'reply-icon-geometry.json'), JSON.stringify(measured, null, 2));
});

test('帖子操作栏在窄屏原位换行，无权限的按钮不补造', async t => {
  const page = await setup(t, { width: 320, height: 600 }, { settings: false });
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  const actions = page.locator('main nav.post-controls .actions').first();
  await actions.locator('.linuxdo-ai-post-export').waitFor();
  await actions.locator('.post-action-menu__boost').waitFor();
  await actions.evaluate(node => node.scrollIntoView({ block: 'center' }));
  const collapsedBoxes = await actions.locator('button:visible').evaluateAll(buttons => buttons.map(b => b.getBoundingClientRect().toJSON()));
  assert.ok(collapsedBoxes.every(r => r.x >= 0 && r.right <= 320), '六个常驻按钮完整位于窄屏内');
  await page.screenshot({ path: path.join(resultsDir, 'post-actions-narrow.png') });
  await actions.locator('.linuxdo-ai-post-more').click();
  await actions.locator('.post-action-menu__flag').waitFor();
  const boxes = await actions.locator('button:visible').evaluateAll(buttons => buttons.map(b => b.getBoundingClientRect().toJSON()));
  assert.ok(boxes.every(r => r.x >= 0 && r.right <= 320), '展开后的原生按钮完整位于窄屏内');
  await page.screenshot({ path: path.join(resultsDir, 'post-expanded-narrow.png') });
  await actions.locator('.post-action-menu__bookmark').evaluate(node => node.remove());
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await actions.locator('.post-action-menu__bookmark').count(), 0, '原生不允许收藏时不创建替代按钮');
  await actions.locator('.post-action-menu__boost').evaluate(node => node.remove());
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await actions.locator('.post-action-menu__boost').count(), 0, '原站不显示 Boost 时不创建替代按钮');
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await actions.locator('.linuxdo-ai-post-more').waitFor();
  assert.equal(await actions.locator('.post-action-menu__flag').isVisible(), false, '切换话题默认收起');
});

test('每楼常驻图片按钮可直接导出，重绘后补回，导出时图片转进图里且不执行帖子脚本', async t => {
  const page = await setup(t, undefined, { settings: false });
  await captureShare(page);
  const exports = page.locator('main .post-action-menu__copy-link + .linuxdo-ai-post-export');
  await exports.nth(2).waitFor();
  assert.equal(await page.locator('main .linuxdo-ai-post-export').count(), 3, '每楼一个且不重复');
  await page.evaluate(() => fixture.rerenderMenu(1));
  await exports.nth(2).waitFor();
  assert.equal(await page.locator('main .linuxdo-ai-post-export').count(), 3, '重绘后补回');
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await exports.nth(1).click();
  assert.equal(await page.locator('main .post-action-menu__copy-link').nth(1).isVisible(), false, '常驻图片按钮直接导出，其余操作保持收起');
  assert.equal(await page.locator('main .linuxdo-ai-post-more').nth(1).isVisible(), true);
  assert.equal(await page.locator('#linuxdo-ai-root .brand strong').innerText(), '导出图片');
  const canvas = page.locator('#linuxdo-ai-root .export-preview[aria-busy="false"] canvas');
  await canvas.waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.calls.filter(path => path.startsWith('/posts/'))), ['/posts/2.json'], '只读取被点击的这一楼');
  const images = await page.evaluate(() => fixture.imageRequests);
  assert.ok(images.some(url => url.includes('/fixture-image/emoji/')) && images.some(url => url.includes('/fixture-image/avatar/288.png')), '同站 emoji 与头像直接读取，头像按 4 倍取 288 尺寸');
  assert.ok(images.filter(url => url === 'https://cdn.example.test/optimized/table.png').length >= 2, '跨域图片在 CORS 失败后改用油猴请求');
  assert.equal(images.filter(url => url.includes('/original/')).length, 0, '只取正文中显示的优化图');
  assert.equal(await page.evaluate(() => window.fixturePostXss), undefined, '帖子里的脚本与事件不执行');
  assert.equal(await page.locator('#linuxdo-ai-root .status').isVisible(), false, '单张图片失败不阻止导出');
  const height = await canvas.evaluate(node => node.height);
  assert.ok(height > 1400, `图片与正文已排入卡片（高 ${height}px）`);
  const card = await lastShare(page);
  assert.equal(card.title, '长帖阅读验收：47 篇帖子，分批补齐', '单帖接口不带标题时使用页面标题');
  assert.equal(card.titleEmoji, 'data:image/png;', '标题里的 emoji 画进图里');
  assert.ok((await page.evaluate(() => fixture.imageRequests)).some(url => url.includes('/fixture-image/emoji/fire.png')));
  assert.equal(card.floor, '#2', '楼层号在作者行');
  assert.equal(card.foot, 'https://linux.do/t/topic/1001/2', '底部只保留链接');
  assert.equal(card.clip, null, '普通长度的帖子完整导出');
  assert.equal(await page.locator('#linuxdo-ai-root .export-note').isVisible(), false);
  for (const [label, file] of [['浅色', 'post-export-light.png'], ['深色', 'post-export-dark.png']]) {
    await page.getByRole('button', { name: label, exact: true }).click();
    await page.locator(`#linuxdo-ai-root .export-preview[aria-busy="false"] canvas[aria-label*="${label}"]`).waitFor();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '保存图片', exact: true }).click()]);
    assert.match(download.suggestedFilename(), /^linuxdo-1001-post-\d{8}-\d{4}\.png$/);
    await download.saveAs(path.join(resultsDir, file));
  }
  assert.equal(await page.evaluate(() => fixture.calls.filter(path => path.startsWith('/posts/')).length), 1, '切换背景不重新读取帖子');
  await page.evaluate(() => fixture.setMode('forum-error'));
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await exports.nth(2).click();
  await page.locator('#linuxdo-ai-root .status.error').filter({ hasText: '重新登录或验证' }).waitFor();
  assert.equal(await page.locator('#linuxdo-ai-root .export-preview canvas').count(), 0);
  assert.equal(await page.evaluate(() => fixture.requests.length), 0, '导出帖子不请求模型');
});

test('长帖分享图默认只保留开头，可切换完整长图，超出单张上限时退回开头', async t => {
  const page = await setup(t, undefined, { settings: false });
  await captureShare(page);
  await page.evaluate(() => fixture.setMode('long-post'));
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.locator('main .linuxdo-ai-post-export').first().click();
  const canvas = page.locator('#linuxdo-ai-root .export-preview[aria-busy="false"] canvas');
  const note = page.locator('#linuxdo-ai-root .export-note');
  await canvas.waitFor();
  assert.equal(await note.locator('span').innerText(), '帖子较长，图片只保留开头。');
  const brief = await lastShare(page);
  assert.match(brief.more, /^仅展示开头 · 全文约 [\d,]+ 字、1 张图$/);
  const cut = parseInt(brief.clip, 10);
  assert.ok(Math.abs(cut - 1200) <= 240, `截断在约 1200px 处（实际 ${cut}px）`);
  const briefHeight = await canvas.evaluate(node => node.height);
  assert.ok(briefHeight < 4 * 1700, `只保留开头的图片高度适中（${briefHeight}px）`);
  const [briefFile] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '保存图片', exact: true }).click()]);
  await briefFile.saveAs(path.join(resultsDir, 'post-long-brief.png'));
  await page.getByRole('button', { name: '导出完整长图', exact: true }).click();
  await page.waitForFunction(min => {
    const node = document.querySelector('#linuxdo-ai-root').shadowRoot.querySelector('.export-preview[aria-busy="false"] canvas');
    return node && node.height > min;
  }, briefHeight * 2);
  assert.equal((await lastShare(page)).clip, null, '完整长图不截断');
  assert.equal(await note.locator('span').innerText(), '完整长图很长，部分应用会压缩显示。');
  await page.getByRole('button', { name: '只保留开头', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.filter(path => path.startsWith('/posts/')).length), 1, '切换长度不重新读取帖子');
  await page.evaluate(() => fixture.setMode('huge-post'));
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.locator('main .linuxdo-ai-post-export').nth(1).click();
  await note.filter({ hasText: '图片只保留开头' }).waitFor();
  await page.getByRole('button', { name: '导出完整长图', exact: true }).click();
  await note.filter({ hasText: '超出单张图片的长度上限' }).waitFor();
  await canvas.waitFor();
  assert.ok((await lastShare(page)).clip, '画不下完整长图时退回开头');
  assert.equal(await note.locator('button').isVisible(), false, '不再提供完整长图');
  assert.equal(await page.locator('#linuxdo-ai-root .status').isVisible(), false, '退回开头不显示错误');
});

test('关闭再打开面板、从设置或导出页返回时停在原来的阅读位置', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('long'));
  await summary(page).click(); await done(page);
  const scroll = page.locator('#linuxdo-ai-root .conversation');
  const top = () => scroll.evaluate(el => el.scrollTop);
  await scroll.evaluate(el => { el.scrollTop = 300; el.dispatchEvent(new Event('scroll')); });
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.locator('#linuxdo-ai-topic-button').click();
  assert.equal(await top(), 300, '重新打开停在关闭前的位置');
  assert.equal(await page.getByRole('button', { name: '回到最新', exact: true }).isVisible(), true);
  await page.getByRole('button', { name: '导出图片', exact: true }).click();
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  assert.equal(await top(), 300, '从导出页返回停在原位置');
  await openSettings(page); await page.keyboard.press('Escape');
  assert.equal(await top(), 300, '从设置返回停在原位置');
  await page.keyboard.press('Escape');
  await page.locator('#linuxdo-ai-topic-button').click();
  assert.equal(await top(), 300, 'Esc 关闭后重新打开也停在原位置');
  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  const latest = await top();
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.getByRole('button', { name: '话题一', exact: true }).click();
  await page.locator('#linuxdo-ai-topic-button').click();
  assert.ok(Math.abs(await top() - latest) <= 1, '切换话题后从最新开始');
});

test('新话题沿用上次的范围、思考强度和图片背景，刷新后仍保留，已有问答的对话保留原范围', async t => {
  const page = await setup(t, undefined, { settings: false });
  const scope = page.locator('#linuxdo-ai-root .scope-button'), effort = page.locator('#linuxdo-ai-root .effort-button');
  const pressed = () => page.locator('#linuxdo-ai-root .theme-option[aria-pressed="true"]').innerText();
  const exportFirst = async () => {
    await page.locator('main .linuxdo-ai-post-export').first().click();
    await page.locator('#linuxdo-ai-root .export-preview[aria-busy="false"] canvas').waitFor();
  };
  assert.equal(await scope.innerText(), '前 5 帖');
  await chooseScope(page, 'all');
  await page.getByRole('button', { name: '选择思考强度', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '低', exact: true }).click();
  await exportFirst();
  assert.equal(await pressed(), '浅色', '没选过时跟随论坛的浅色主题');
  await page.getByRole('button', { name: '深色', exact: true }).click();
  await page.locator('#linuxdo-ai-root .export-preview[aria-busy="false"] canvas[aria-label*="深色"]').waitFor();
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('#linuxdo-ai-root .brand strong[title*="第二个测试话题"]').waitFor({ state: 'attached' });
  assert.equal(await scope.innerText(), '全部帖子', '新话题沿用上次的范围');
  assert.equal(await effort.innerText(), '思考 · 低');
  await page.evaluate(() => GM_setValue('linuxdo-ai:v1:topic:1002', { version: 1, title: '有问答', activeId: 'kept', sessions: [{ id: 'kept', createdAt: 1, scope: 'first', messages: [
    { id: 'kept-question', role: 'user', content: '旧问题', status: 'complete' }, { id: 'kept-answer', role: 'assistant', content: '旧回答', status: 'complete', model: '测试模型' }] }] }));
  await page.getByRole('button', { name: '话题一', exact: true }).click();
  await page.reload();
  await page.locator('#linuxdo-ai-topic-button').click();
  await scope.filter({ hasText: '全部帖子' }).waitFor();
  assert.equal(await effort.innerText(), '思考 · 低', '刷新后仍保留');
  await exportFirst();
  assert.equal(await pressed(), '深色', '导出图片沿用上次的深色背景');
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await scope.filter({ hasText: '仅首帖' }).waitFor();
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  assert.equal(await scope.innerText(), '全部帖子', '新对话沿用上次的范围');
});

test('论坛验证和模型网络错误不会触发自动重试', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('forum-error'));
  await refreshContext(page);
  await page.locator('#linuxdo-ai-root .context-count[data-state="error"]', { hasText: '读取失败' }).waitFor();
  assert.match(await page.locator('#linuxdo-ai-root .context-count').getAttribute('title'), /重新登录或验证/);
  assert.equal(await page.evaluate(() => fixture.calls.length), 1);
  await summary(page).click(); await page.getByRole('status').filter({ hasText: '重新登录或验证' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.requests.length), 0);
  assert.equal(await page.evaluate(() => fixture.calls.length), 2, '读取失败后由发送重读一次，不自动重试');
  await page.evaluate(() => fixture.setMode('api-error'));
  await summary(page).click(); await page.locator('#linuxdo-ai-root .message-note').filter({ hasText: '模型连接失败' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.requests.length), 1);
});

test('Markdown 中的 HTML、事件、危险链接不会运行，图片不会自动加载', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('xss'));
  await summary(page).click(); await done(page);
  assert.equal(await page.evaluate(() => window.fixtureXss), undefined);
  assert.equal(await page.locator('#linuxdo-ai-root .body script, #linuxdo-ai-root .body img, #linuxdo-ai-root .body iframe').count(), 0);
  const links = await page.locator('#linuxdo-ai-root .body a').evaluateAll(nodes => nodes.map(node => node.href));
  assert.ok(links.every(href => /^https?:/.test(href)));
  assert.equal(await page.locator('#linuxdo-ai-root .body strong').last().textContent(), '正常文字');
});

test('明暗色与窄窗口布局可用，长文本不会挤出面板', async t => {
  const page = await setup(t); await configure(page);
  await chooseScope(page, 'all');
  await summary(page).click(); await done(page);
  await page.screenshot({ path: path.join(resultsDir, 'light-desktop.png') });
  await page.getByRole('button', { name: '切换明暗', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'dark-desktop.png') });
  const bg = await page.locator('#linuxdo-ai-root .panel').evaluate(el => getComputedStyle(el).backgroundColor);
  assert.equal(bg, 'rgb(34, 34, 34)');
  await page.setViewportSize({ width: 390, height: 720 });
  await page.screenshot({ path: path.join(resultsDir, 'dark-narrow.png') });
  const box = await page.locator('#linuxdo-ai-root .panel').boundingBox();
  assert.equal(box.x, 0); assert.equal(box.width, 390);
  const overflow = await page.locator('#linuxdo-ai-root .panel').evaluate(el => el.scrollWidth > el.clientWidth);
  assert.equal(overflow, false);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 568 });
    assert.equal(await page.locator('#linuxdo-ai-root .panel').evaluate(el => el.scrollWidth > el.clientWidth), false);
    await page.screenshot({ path: path.join(resultsDir, `chat-${width}.png`) });
  }
  await openSettings(page);
  await page.screenshot({ path: path.join(resultsDir, 'settings-narrow.png') });
  await page.getByLabel('模型名', { exact: false }).press('Escape');
  assert.equal(await input(page).isVisible(), true);
});

test('Enter 发送，Shift + Enter 换行，中文选词不提交', async t => {
  const page = await setup(t); await configure(page);
  await input(page).fill('第一行'); await input(page).press('Shift+Enter');
  await input(page).pressSequentially('第二行');
  assert.equal(await input(page).inputValue(), '第一行\n第二行');
  assert.equal(await page.evaluate(() => fixture.requests.length), 0);
  await input(page).evaluate(el => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
  });
  assert.equal(await page.evaluate(() => fixture.requests.length), 0);
  await input(page).press('Enter'); await done(page);
  assert.equal(await page.evaluate(() => fixture.requests[0].payload.messages.at(-1).content), '第一行\n第二行');
});

test('窗口变宽后输入框按新宽度恢复高度', async t => {
  const page = await setup(t, { width: 140, height: 700 }, { settings: false });
  const height = () => input(page).evaluate(el => el.getBoundingClientRect().height);
  assert.ok(await height() > 60, '极窄面板中占位文字换行撑高输入框');
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.waitForFunction(() => document.querySelector('#linuxdo-ai-root').shadowRoot.querySelector('textarea').getBoundingClientRect().height < 50);
  assert.equal(Math.round(await height()), 40);
  const overflow = () => input(page).evaluate(el => getComputedStyle(el).overflowY);
  assert.equal(await overflow(), 'hidden', '未撑到上限时不显示滚动条');
  await input(page).fill(Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行`).join('\n'));
  assert.equal(Math.round(await height()), 160);
  assert.equal(await overflow(), 'auto', '超过上限后才可滚动');
});

test('生成中不自动滚动，阅读位置不被拉动，回到最新只跳一次', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('long'));
  await summary(page).click();
  await page.waitForFunction(() => {
    const scroll = document.querySelector('#linuxdo-ai-root').shadowRoot.querySelector('.conversation');
    return scroll.scrollHeight > scroll.clientHeight + 500;
  });
  const scroll = page.locator('#linuxdo-ai-root .conversation');
  const top = () => scroll.evaluate(el => el.scrollTop);
  assert.ok(await top() < 30, '回答在问题下方原地生成，不跟随到底部');
  await page.getByRole('button', { name: '回到最新', exact: true }).waitFor();
  await scroll.evaluate(el => { el.scrollTop = 120; el.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(250);
  assert.equal(await top(), 120, '停在用户滚到的位置');
  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  const jumped = await top();
  assert.ok(jumped > 200);
  await page.waitForTimeout(250);
  assert.equal(await top(), jumped, '跳到最新后不进入跟随');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await page.locator('#linuxdo-ai-root .message-note').filter({ hasText: '已停止' }).waitFor();
});

test('追问时新问题置顶，生成全程视图不动', async t => {
  const page = await setup(t); await configure(page);
  await summary(page).click(); await done(page);
  await page.evaluate(() => fixture.setMode('slow'));
  await input(page).fill('继续说说'); await input(page).press('Enter');
  await page.locator('#linuxdo-ai-root .assistant[data-status="generating"] .body').filter({ hasText: '主要内容' }).waitFor();
  const scroll = page.locator('#linuxdo-ai-root .conversation');
  const snapshot = () => scroll.evaluate(el => {
    const questions = el.querySelectorAll('.message.user');
    return { top: el.scrollTop, question: Math.round(questions[questions.length - 1].getBoundingClientRect().top - el.getBoundingClientRect().top) };
  });
  const first = await snapshot();
  assert.ok(first.top > 0, '已有对话时向下滚动到新问题');
  assert.ok(Math.abs(first.question - 10) <= 1, `新问题贴近对话区顶部（实际 ${first.question}px）`);
  await page.waitForTimeout(500);
  assert.deepEqual(await snapshot(), first);
  await done(page);
  assert.deepEqual(await snapshot(), first, '生成结束后位置不变');
});

test('生成中选中文字时暂停重绘，取消选择后补上内容', async t => {
  const page = await setup(t); await configure(page); await page.evaluate(() => fixture.setMode('slow'));
  await summary(page).click();
  const body = page.locator('#linuxdo-ai-root .assistant[data-status="generating"] .body');
  await body.filter({ hasText: '主要内容' }).waitFor();
  const select = () => page.evaluate(() => {
    const root = document.querySelector('#linuxdo-ai-root').shadowRoot;
    const range = document.createRange(); range.selectNodeContents(root.querySelector('.assistant .body').firstElementChild);
    const selection = root.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    return selection.toString();
  });
  const chosen = await select();
  assert.ok(chosen.length > 0);
  const length = (await body.textContent()).length;
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => document.querySelector('#linuxdo-ai-root').shadowRoot.getSelection().toString()), chosen);
  assert.equal((await body.textContent()).length, length, '选中期间不替换回答节点');
  await page.evaluate(() => document.querySelector('#linuxdo-ai-root').shadowRoot.getSelection().removeAllRanges());
  await done(page);
  assert.ok((await page.locator('#linuxdo-ai-root .assistant .body').textContent()).length > length);
});

test('动效开启时浮层为毛玻璃，点击关闭先淡出，Esc 立即关闭，淡出中可重新打开', async t => {
  const page = await setup(t, undefined, { settings: false, motion: true });
  const panel = page.locator('#linuxdo-ai-root .panel');
  const hidden = () => panel.evaluate(el => el.hidden);
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('button', { name: '新对话', exact: true }).waitFor();
  assert.match(await page.locator('#linuxdo-ai-root .more-popover').evaluate(el => getComputedStyle(el).backdropFilter), /blur/);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  assert.equal(await hidden(), false, '点击关闭时先淡出');
  await page.locator('#linuxdo-ai-topic-button').click();
  await page.waitForTimeout(250);
  assert.equal(await hidden(), false, '淡出中重新打开不会被延迟隐藏');
  assert.equal(await panel.evaluate(el => el.hasAttribute('data-closing')), false);
  await page.getByRole('button', { name: '关闭 AI 面板', exact: true }).click();
  await panel.waitFor({ state: 'hidden' });
  await page.locator('#linuxdo-ai-topic-button').click(); await panel.waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await hidden(), true, 'Esc 关闭不播放动画');
});

test('拖动顶边调高度、左边调宽度，有上下限，可双击恢复、键盘调整并在刷新后保留', async t => {
  const page = await setup(t, { width: 1280, height: 900 }, { settings: false });
  const panel = page.locator('#linuxdo-ai-root .panel');
  const box = () => panel.boundingBox();
  const drag = async (selector, dx, dy) => {
    const handle = await page.locator(`#linuxdo-ai-root ${selector}`).boundingBox();
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + dx / 2, y + dy / 2); await page.mouse.move(x + dx, y + dy); await page.mouse.up();
  };
  const start = await box();
  assert.ok(Math.abs(start.height - 876 * 2 / 3) <= 2);
  await drag('.resize-top', 0, -150);
  assert.ok(Math.abs((await box()).height - (start.height + 150)) <= 2, '向上拖动增加高度');
  assert.ok(Math.abs((await box()).y + (await box()).height - (start.y + start.height)) <= 1, '底边保持不动');
  await drag('.resize-top', 0, -2000);
  assert.ok(Math.abs((await box()).height - 876) <= 2, '高度不超过可用高度');
  await drag('.resize-top', 0, 2000);
  assert.ok(Math.abs((await box()).height - 320) <= 2, '高度不低于 320px');
  await drag('.resize-left', -120, 0);
  assert.ok(Math.abs((await box()).width - 560) <= 2, '向左拖动增加宽度');
  await drag('.resize-left', 2000, 0);
  assert.ok(Math.abs((await box()).width - 360) <= 2, '宽度不低于 360px');
  await drag('.resize-corner', -100, -100);
  assert.deepEqual([Math.round((await box()).width), Math.round((await box()).height)], [460, 420]);
  const heightHandle = page.getByRole('separator', { name: '调整面板高度', exact: true });
  await heightHandle.focus(); await heightHandle.press('ArrowUp');
  assert.equal(await heightHandle.getAttribute('aria-valuenow'), '444');
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  assert.deepEqual([Math.round((await box()).width), Math.round((await box()).height)], [460, 444], '刷新后保留大小');
  await page.locator('#linuxdo-ai-root .resize-top').dblclick();
  await page.locator('#linuxdo-ai-root .resize-left').dblclick();
  assert.deepEqual([Math.round((await box()).width), Math.round((await box()).height)], [440, Math.round(start.height)], '双击恢复默认');
  await page.setViewportSize({ width: 500, height: 900 });
  assert.equal(await page.locator('#linuxdo-ai-root .resize-top').isVisible(), false, '窄屏全屏时不提供拖动');
});

test('交互预览覆盖五种状态、菜单、主题和窄屏，所有资源均在本地', async t => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (new URL(request.url()).origin !== new URL(url).origin) external.push(request.url()); });
  await page.goto(new URL('/preview', url).href);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('heading', { name: '讨论要点', exact: true }).waitFor();
  await page.screenshot({ path: path.join(resultsDir, 'preview-conversation.png') });
  await frame.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'preview-more-menu.png') });
  await frame.getByRole('button', { name: '新对话', exact: true }).press('Escape');
  await frame.getByRole('button', { name: '选择阅读范围', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'preview-scope.png') });
  await page.getByRole('button', { name: '空白', exact: true }).click();
  await frame.locator('#linuxdo-ai-root .message').first().waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '生成中', exact: true }).click();
  await frame.getByRole('button', { name: '停止', exact: true }).waitFor();
  await page.screenshot({ path: path.join(resultsDir, 'preview-loading.png') });
  await frame.getByRole('button', { name: '停止', exact: true }).click();
  await page.getByRole('button', { name: '错误', exact: true }).click();
  await frame.getByText('模型暂时无法连接，请稍后重试。', { exact: true }).waitFor();
  await page.screenshot({ path: path.join(resultsDir, 'preview-error.png') });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await frame.getByLabel('供应商', { exact: true }).waitFor();
  await page.getByRole('button', { name: '窄屏', exact: true }).click();
  await page.screenshot({ path: path.join(resultsDir, 'preview-settings-narrow.png') });
  await page.getByRole('button', { name: '切换主题', exact: true }).click();
  await frame.getByLabel('供应商', { exact: true }).waitFor();
  await page.screenshot({ path: path.join(resultsDir, 'preview-settings-light.png') });
  await page.setViewportSize({ width: 320, height: 720 });
  assert.equal(await page.locator('.compact-note').isVisible(), true, '窄侧栏仍明确标注模拟数据');
  await frame.getByLabel('模型', { exact: true }).selectOption('custom');
  await frame.getByRole('button', { name: '模型测速', exact: true }).click();
  await frame.locator('.test-result[data-state="complete"]').waitFor();
  await page.screenshot({ path: path.join(resultsDir, 'preview-speed-320.png') });
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
});

test('统一发送根据输入总结或追问，四档思考可直接选择且回复保留对应模型名', async t => {
  const page = await setup(t);
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByLabel('模型', { exact: true }).selectOption('custom');
  await page.getByLabel('模型名', { exact: true }).fill('deepseek-custom-model');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  assert.equal(await page.locator('#linuxdo-ai-root .brand strong').innerText(), '话题总结');
  assert.equal(await summary(page).isEnabled(), true);
  assert.equal(await page.locator('#linuxdo-ai-root .composer button[type="submit"]').count(), 1);
  for (const [effort, label] of [['none', '关闭'], ['low', '低'], ['high', '高'], ['max', '最高']]) {
    const before = await page.evaluate(() => fixture.requests.length);
    await page.getByRole('button', { name: '选择思考强度', exact: true }).click();
    assert.equal(await page.getByRole('menuitemradio', { name: label, exact: true }).isVisible(), true);
    await page.getByRole('menuitemradio', { name: label, exact: true }).click();
    assert.equal(await page.evaluate(() => fixture.requests.length), before, '改变思考档位不会请求模型');
    await summary(page).click(); await done(page);
    const body = await page.evaluate(() => fixture.requests.at(-1).payload);
    assert.equal(body.reasoning_effort, effort);
    assert.equal(body.thinking.type, effort === 'none' ? 'disabled' : 'enabled');
    assert.equal(body.model, 'deepseek-custom-model');
  }
  await input(page).fill('讲讲其中的区别');
  assert.equal(await summary(page).count(), 0);
  await page.getByRole('button', { name: '发送问题', exact: true }).click(); await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.at(-1).payload.messages.at(-1).content), '讲讲其中的区别');
  await openSettings(page);
  assert.equal(await page.getByLabel('供应商', { exact: true }).inputValue(), 'deepseek');
  assert.equal(await page.getByLabel('模型', { exact: true }).inputValue(), 'custom');
  assert.equal(await page.getByLabel('模型名', { exact: true }).inputValue(), 'deepseek-custom-model');
  await page.getByLabel('模型', { exact: true }).selectOption('deepseek-v4-pro');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  assert.deepEqual(await page.locator('#linuxdo-ai-root .assistant .message-head > span').allTextContents(), Array(5).fill('deepseek-custom-model'));
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  assert.equal(await page.locator('#linuxdo-ai-root .effort-button').innerText(), '思考 · 最高');
  assert.equal(await page.evaluate(() => fixture.requests.length), 0);
});

test('模型测速使用未保存草稿，不读取帖子，并支持停止、关闭及失败后重试', async t => {
  const page = await setup(t, { width: 390, height: 660 });
  await page.getByLabel('API Key', { exact: true }).fill('fixture-only-probe-key');
  await page.getByLabel('模型', { exact: true }).selectOption('custom');
  const modelName = 'deepseek-custom-model-for-speed-test';
  await page.getByLabel('模型名', { exact: true }).fill(modelName);
  await page.getByRole('button', { name: '模型测速', exact: true }).click();
  await page.locator('#linuxdo-ai-root .test-result[data-state="complete"]').waitFor();
  const request = await page.evaluate(() => fixture.requests.at(-1));
  assert.equal(request.payload.model, modelName); assert.equal(request.payload.messages.length, 1);
  assert.equal(request.payload.reasoning_effort, 'none');
  assert.equal(await page.evaluate(() => fixture.calls.length), 0);
  assert.equal(await page.evaluate(() => GM_getValue('linuxdo-ai:v1:config', null)), null, '测速不会保存 API Key 或草稿');
  assert.equal(await page.locator('#linuxdo-ai-root .message').count(), 0);
  assert.match(await page.locator('#linuxdo-ai-root .test-result').innerText(), /token\/秒/);
  await page.screenshot({ path: path.join(resultsDir, 'model-speed-narrow.png') });
  await page.getByLabel('模型名', { exact: true }).fill('deepseek-next');
  assert.equal(await page.locator('#linuxdo-ai-root .test-result').isVisible(), false, '换配置后不显示旧速度');
  await page.evaluate(() => fixture.setMode('slow'));
  await page.getByRole('button', { name: '模型测速', exact: true }).click();
  await page.getByRole('button', { name: '停止测速', exact: true }).click();
  await page.locator('#linuxdo-ai-root .test-result[data-state="stopped"]').waitFor();
  assert.equal(await page.evaluate(() => fixture.requests.at(-1).aborted), true);
  await page.getByRole('button', { name: '模型测速', exact: true }).click();
  await page.getByRole('button', { name: '返回对话', exact: true }).click();
  assert.equal(await page.evaluate(() => fixture.requests.at(-1).aborted), true);
  await openSettings(page);
  await page.getByLabel('API Key', { exact: true }).fill('fixture-only-probe-key');
  await page.evaluate(() => fixture.setMode('api-error'));
  await page.getByRole('button', { name: '模型测速', exact: true }).click();
  await page.locator('#linuxdo-ai-root .test-result[data-state="error"]').waitFor();
  assert.equal(await page.getByRole('button', { name: '模型测速', exact: true }).isEnabled(), true);
  assert.ok(!(await page.locator('#linuxdo-ai-root .test-result').innerText()).includes('fixture-only-probe-key'));
});

test('范围和思考菜单支持键盘选择，在最窄短窗口中保持可见', async t => {
  const page = await setup(t, { width: 320, height: 500 }, { settings: false });
  await page.getByRole('button', { name: '选择阅读范围', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '前 5 帖', exact: true }).press('Home');
  await page.getByRole('menuitemradio', { name: '仅首帖', exact: true }).press('Enter');
  assert.equal(await page.locator('#linuxdo-ai-root .scope-button').innerText(), '仅首帖');
  await input(page).fill(Array(8).fill('长问题输入换行').join('\n'));
  for (const [label, selector] of [['选择阅读范围', '.scope-popover'], ['选择思考强度', '.effort-popover']]) {
    await page.getByRole('button', { name: label, exact: true }).click();
    const menu = await page.locator(`#linuxdo-ai-root ${selector}`).boundingBox();
    const textbox = await input(page).boundingBox();
    assert.ok(menu.y >= 0 && menu.x >= 0 && menu.x + menu.width <= 320);
    assert.ok(menu.y + menu.height <= textbox.y, '菜单不遮挡输入框');
    await page.screenshot({ path: path.join(resultsDir, selector === '.scope-popover' ? 'scope-menu-320.png' : 'effort-menu-320.png') });
    await page.getByRole('menu', { name: label === '选择阅读范围' ? '阅读范围' : '思考强度', exact: true }).press('Escape');
  }
  assert.equal(await page.locator('#linuxdo-ai-root .panel').evaluate(el => el.scrollWidth > el.clientWidth), false);
  assert.equal(await page.evaluate(() => fixture.calls.length + fixture.requests.length), 0);
});

test('回归：隔离世界中的凭据不暴露给页面脚本，设置页也不回填保存的 Key', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
  await page.goto('https://fixture.invalid/t/topic/1001');
  const cdp = await page.context().newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'private-userscript' });
  const bundle = await fs.readFile(new URL('../dist/linuxdo-ai.user.js', import.meta.url), 'utf8');
  const injected = await cdp.send('Runtime.evaluate', { contextId: executionContextId, expression: `
    const storedConfig = { endpoint: 'https://model.test/v1/chat/completions', key: 'private-regression-key', model: 'model' };
    window.GM_getValue = (key, fallback) => key === 'linuxdo-ai:v1:config' ? structuredClone(storedConfig) : fallback;
    window.GM_setValue = () => {}; window.GM_listValues = () => [];
    window.GM_registerMenuCommand = (_name, callback) => { window.openTestSettings = callback; };
    window.GM_addValueChangeListener = () => {};
    window.GM_xmlhttpRequest = window.fetch = () => { throw Error('Unexpected network'); };
    const originalAttach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) { const root = originalAttach.call(this, options); if (this.id === 'linuxdo-ai-root') window.testRoot = root; return root; };
    ${bundle}
  ` });
  assert.equal(injected.exceptionDetails, undefined);
  const exposed = await page.evaluate(() => {
    const root = document.querySelector('#linuxdo-ai-root').shadowRoot;
    root?.querySelector('[aria-label="模型设置"]').click();
    return { gm: typeof GM_getValue, root: Boolean(root), key: root?.querySelector('input[type=password]').value || '' };
  });
  assert.equal(exposed.gm, 'undefined', '页面确实不能直接调用私有 GM API');
  assert.deepEqual(exposed, { gm: 'undefined', root: false, key: '' });
  const settings = await cdp.send('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression: `
    openTestSettings();
    ({ stored: GM_getValue('linuxdo-ai:v1:config').key, input: testRoot.querySelector('input[type=password]').value, shown: !testRoot.querySelector('.settings').hidden })
  ` });
  assert.deepEqual(settings.result.value, { stored: 'private-regression-key', input: '', shown: true }, '正例确认有已存 Key 且设置已打开，输入框仍为空');
  // 用真实指针检验 closed 根中的冒泡/外部点击逻辑；普通 UI 夹具的 open 根不能覆盖这个边界。
  const pointerClick = async selector => {
    const position = await cdp.send('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression: `
      (() => { const box = testRoot.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width }; })()
    ` });
    assert.ok(position.result.value.width > 0);
    await page.mouse.click(position.result.value.x, position.result.value.y);
  };
  await pointerClick('[aria-label="返回对话"]');
  await pointerClick('[aria-label="选择阅读范围"]');
  await pointerClick('.scope-popover [data-value="first"]');
  const scope = await cdp.send('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression: 'testRoot.querySelector(".scope-button").textContent' });
  assert.equal(scope.result.value, '仅首帖');
  await pointerClick('[aria-label="更多操作"]');
  await pointerClick('[aria-label="模型设置"]');
  const visible = await cdp.send('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression: '!testRoot.querySelector(".settings").hidden' });
  assert.equal(visible.result.value, true);
  await page.screenshot({ path: path.join(resultsDir, 'closed-shadow-settings.png') });
});

test('回归：保存和测速可留空沿用同地址的 Key，换地址或供应商必须重新填写', async t => {
  const page = await setup(t); await configure(page); await openSettings(page);
  const key = page.getByLabel('API Key', { exact: true });
  assert.equal(await key.inputValue(), '');
  await page.getByLabel('模型名', { exact: true }).fill('changed-model');
  await page.getByRole('button', { name: '模型测速', exact: true }).click();
  await page.locator('.test-result[data-state="complete"]').waitFor();
  assert.equal(await page.evaluate(() => fixture.requests.at(-1).headers.Authorization), 'Bearer fixture-only-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  assert.equal(await page.evaluate(() => GM_getValue('linuxdo-ai:v1:config').model), 'changed-model');
  await openSettings(page);
  await page.getByLabel('API 地址', { exact: true }).fill('https://other-model.test/v1');
  await page.getByRole('button', { name: '模型测速', exact: true }).click();
  assert.equal(await page.evaluate(() => fixture.requests.length), 1, '不能把已有 Key 发到新地址');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  assert.equal(await page.evaluate(() => GM_getValue('linuxdo-ai:v1:config').endpoint), 'https://model.test/v1/chat/completions');
  await key.fill('new-address-key'); await page.getByRole('button', { name: '保存', exact: true }).click();
  await summary(page).click(); await done(page);
  assert.equal(await page.evaluate(() => fixture.requests.at(-1).headers.Authorization), 'Bearer new-address-key');
  await openSettings(page); await page.getByLabel('供应商', { exact: true }).selectOption('deepseek');
  await page.getByRole('button', { name: '模型测速', exact: true }).click();
  assert.equal(await page.evaluate(() => fixture.requests.length), 2, '换供应商也不能沿用其他地址的 Key');
});

async function secondTab(page) {
  const other = await page.context().newPage(); await other.goto(url);
  await other.locator('#linuxdo-ai-topic-button').click(); await readAll(other);
  return other;
}
async function ask(page, question) { await input(page).fill(question); await input(page).press('Enter'); await done(page); }
async function allHistoryQuestions(page) {
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  const ids = await page.getByLabel('选择历史对话', { exact: true }).locator('option').evaluateAll(options => options.map(option => option.value));
  const questions = [];
  for (const id of ids) {
    await page.getByRole('button', { name: '更多操作', exact: true }).click();
    await page.getByRole('button', { name: '历史', exact: true }).click();
    await page.getByLabel('选择历史对话', { exact: true }).selectOption(id);
    questions.push(...await page.locator('.message.user .body').allTextContents());
    // 选择当前项时不会发 change，显式关闭仍展开的菜单。
    await page.keyboard.press('Escape');
    if (!(await input(page).isVisible())) await page.locator('#linuxdo-ai-topic-button').click();
  }
  return questions;
}

test('回归：旧标签页保存范围和发送问题不覆盖另一页新增的会话', async t => {
  const a = await setup(t); await configure(a); const b = await secondTab(a);
  await ask(a, 'A 独立会话');
  await chooseScope(b, 'first'); await ask(b, 'B 独立会话');
  assert.deepEqual((await allHistoryQuestions(a)).sort(), ['A 独立会话', 'B 独立会话']);
});

test('回归：同会话并发生成保留完整问答配对，刷新与重新生成不复活已替换的回答', async t => {
  const a = await setup(t); await configure(a); await ask(a, '共同的第一问');
  const b = await secondTab(a);
  await Promise.all([a.evaluate(() => fixture.setMode('slow')), b.evaluate(() => fixture.setMode('slow'))]);
  await Promise.all([ask(a, 'A 并发问题'), ask(b, 'B 并发问题')]);
  const questions = await allHistoryQuestions(a);
  assert.equal(questions[0], '共同的第一问');
  assert.deepEqual(questions.slice(1).sort(), ['A 并发问题', 'B 并发问题']);
  const roles = await a.locator('.message').evaluateAll(items => items.map(item => item.classList.contains('user') ? 'user' : 'assistant'));
  assert.deepEqual(roles, ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  const oldAnswer = await a.locator('.message.assistant').last().getAttribute('data-message-id');
  await a.getByRole('button', { name: '重新生成', exact: true }).last().click(); await done(a);
  await chooseScope(b, 'first');
  assert.equal((await allHistoryQuestions(a)).length, 3);
  assert.equal(await a.locator(`[data-message-id="${oldAnswer}"]`).count(), 0, '旧标签页不能复活已替换的回答');
});

test('回归：旧格式历史原样保留，追加问答和重新生成后仍能恢复', async t => {
  const page = await setup(t); await configure(page);
  const legacy = { version: 1, title: '旧记录', activeId: 'legacy', sessions: [{ id: 'legacy', scope: '5', createdAt: 100,
    messages: [{ id: 'old-q', role: 'user', content: '旧问题', status: 'complete', createdAt: 101 }, { id: 'old-a', role: 'assistant', content: '旧答案', status: 'complete', createdAt: 102 }] }] };
  await page.evaluate(value => GM_setValue('linuxdo-ai:v1:topic:1001', value), legacy);
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  assert.deepEqual(await page.locator('.message .body').allTextContents(), ['旧问题', '旧答案']);
  await page.getByRole('button', { name: '重新生成', exact: true }).click(); await done(page);
  await ask(page, '新问题');
  assert.deepEqual(await allHistoryQuestions(page), ['旧问题', '新问题']);
  assert.deepEqual(await page.evaluate(() => GM_getValue('linuxdo-ai:v1:topic:1001')), legacy, '旧记录作为只读底本，不破坏旧历史');
  await page.evaluate(() => {
    GM_setValue('linuxdo-ai:v1:prefs', { scope: 'first' });
    GM_setValue('linuxdo-ai:v1:topic:1002', { sessions: [{ id: 'empty-legacy', createdAt: 100, scope: '5', messages: [] }], activeId: 'empty-legacy' });
  });
  await page.getByRole('button', { name: '话题二', exact: true }).click();
  await page.locator('.scope-button').filter({ hasText: '仅首帖' }).waitFor();
  await ask(page, '空会话的第一问');
  await page.reload(); await page.locator('#linuxdo-ai-topic-button').click();
  assert.equal(await page.locator('.scope-button').innerText(), '仅首帖', '首次问答固定实际阅读范围，刷新后不退回旧空会话的范围');
});

test('回归：关闭生成中的标签页保存已收到的内容，不覆盖另一页已完成问答', async t => {
  const a = await setup(t); await configure(a); await ask(a, '先完成的问题'); const b = await secondTab(a);
  await a.evaluate(() => fixture.setMode('slow')); await input(a).fill('关闭时的问题'); await input(a).press('Enter');
  await a.locator('.assistant[data-status="generating"] .body').filter({ hasText: '主要内容' }).waitFor();
  await ask(b, '另一页完成的问题'); await a.close();
  assert.deepEqual((await allHistoryQuestions(b)).sort(), ['先完成的问题', '关闭时的问题', '另一页完成的问题'].sort());
  const stopped = b.locator('.assistant[data-status="stopped"]');
  assert.equal(await stopped.count(), 1); assert.match(await stopped.locator('.body').innerText(), /主要内容/);
});

for (const operation of ['生成', '测速']) test(`回归：${operation}期间收到远端配置后，下一次请求和思考设置使用最新地址、Key、模型`, async t => {
  const a = await setup(t); await configure(a); const b = await secondTab(a);
  await a.evaluate(() => fixture.setMode('slow'));
  if (operation === '生成') { await input(a).fill('使用旧配置的当前问题'); await input(a).press('Enter'); }
  else { await openSettings(a); await a.getByRole('button', { name: '模型测速', exact: true }).click(); }
  await a.waitForFunction(() => fixture.requests.length === 1);
  await openSettings(b);
  await b.getByLabel('API 地址', { exact: true }).fill('https://new-model.test/v1');
  await b.getByLabel('API Key', { exact: true }).fill('rotated-fixture-key');
  await b.getByLabel('模型名', { exact: true }).fill('new-model');
  await b.getByRole('button', { name: '保存', exact: true }).click();
  await a.waitForFunction(() => fixture.remoteChanges.includes('linuxdo-ai:v1:config'));
  if (operation === '生成') await done(a);
  else { await a.locator('.test-result[data-state="complete"]').waitFor(); await a.getByRole('button', { name: '返回对话', exact: true }).click(); }
  assert.equal(await a.evaluate(() => fixture.requests[0].payload.model), '测试模型', '进行中的请求仍使用开始时的快照');
  await a.evaluate(() => fixture.setMode('normal')); await ask(a, '使用最新配置的下一问');
  const request = await a.evaluate(() => fixture.requests.at(-1));
  assert.equal(request.payload.model, 'new-model');
  assert.equal(request.url, 'https://new-model.test/v1/chat/completions');
  assert.equal(request.headers.Authorization, 'Bearer rotated-fixture-key');
  await a.getByRole('button', { name: '选择思考强度', exact: true }).click();
  await a.getByRole('menuitemradio', { name: '低', exact: true }).click();
  const config = await a.evaluate(() => GM_getValue('linuxdo-ai:v1:config'));
  assert.equal(config.model, 'new-model'); assert.equal(config.key, 'rotated-fixture-key'); assert.equal(config.effort, 'low');
});

// 切到带图片的夹具模式并重新读取原文；记录状态栏出现过的文字，生成开始后状态栏会清空。
async function readImages(page, mode) {
  await page.evaluate(value => fixture.setMode(value), mode);
  await refreshContext(page);
  await page.locator('#linuxdo-ai-root .context-count[data-state="ready"]').waitFor({ state: 'attached' });
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    fixture.imageRequests.length = 0;
    const status = document.querySelector('#linuxdo-ai-root').shadowRoot.querySelector('.status');
    window.statusLog = [];
    new MutationObserver(() => window.statusLog.push(status.textContent)).observe(status, { childList: true, characterData: true, subtree: true });
  });
}
const material = page => page.evaluate(() => fixture.requests.at(-1).payload.messages[1].content);

test('DeepSeek Flash 默认发送帖子图片：正文只留编号，图片紧跟编号，失败的图不阻止发送，追问不重复下载', async t => {
  const page = await setup(t);
  assert.equal(await page.getByLabel('发送帖子图片').isChecked(), true, 'DeepSeek Flash 默认打开');
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await readImages(page, 'images');
  await summary(page).click(); await done(page);
  const parts = await material(page);
  assert.ok(Array.isArray(parts), '有图片时材料为多段内容');
  const text = parts[0].text;
  assert.match(text, /\[图片 #2-1\]/); assert.match(text, /\[图片 #2-2\]/); assert.match(text, /附带 1 张帖子图片/);
  for (const noise of ['table.png', '800×450', 'cdn.example.test', '[图片：']) assert.ok(!text.includes(noise), `正文不含 ${noise}`);
  assert.deepEqual(parts.slice(1).map(part => part.type === 'text' ? part.text : part.image_url.url.slice(0, 23)), ['[图片 #2-1]', 'data:image/jpeg;base64,'],
    '读取失败的 #2-2 只留正文占位，不附带也不报错');
  const downloads = await page.evaluate(() => fixture.imageRequests);
  assert.ok(downloads.some(url => url.includes('optimized/table.png')), '跨域图片经油猴请求下载');
  assert.ok(downloads.every(url => !/emoji|avatar/.test(url)), '不下载 emoji 和引用头像');
  assert.ok((await page.evaluate(() => window.statusLog)).includes('已读取 5/47 帖、1 张图（1 张读取失败），正在生成…'));
  await input(page).fill('图里写了什么'); await input(page).press('Enter'); await done(page);
  assert.equal((await page.evaluate(() => fixture.imageRequests)).length, downloads.length, '追问复用已下载和已失败的结果，不重新请求');
  const messages = await page.evaluate(() => fixture.requests.at(-1).payload.messages);
  assert.equal(messages[1].content.filter(part => part.type === 'image_url').length, 1);
  assert.equal(messages.at(-1).content, '图里写了什么');
  assert.equal(await page.evaluate(() => window.fixturePostXss), undefined, '解析正文不执行帖子里的脚本');
});

test('V4 Pro 不发图片且开关不可用；自定义接口默认不发，手动打开后发送并在设置中保留', async t => {
  const page = await setup(t);
  const toggle = page.getByLabel('发送帖子图片');
  await page.getByLabel('模型', { exact: true }).selectOption('deepseek-v4-pro');
  assert.equal(await toggle.isChecked(), false); assert.equal(await toggle.isDisabled(), true);
  assert.equal(await page.getByText('该模型不支持图片', { exact: true }).isVisible(), true);
  await page.screenshot({ path: path.join(resultsDir, 'settings-images-unsupported.png') });
  await page.getByLabel('模型', { exact: true }).selectOption('deepseek-flash');
  assert.equal(await toggle.isChecked(), true); assert.equal(await toggle.isDisabled(), false);
  await page.getByLabel('模型', { exact: true }).selectOption('deepseek-v4-pro');
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await readImages(page, 'images');
  await summary(page).click(); await done(page);
  const text = await material(page);
  assert.equal(typeof text, 'string', '不支持图片的模型仍发纯文本'); assert.match(text, /\[图片 #2-1\]/);
  assert.equal((await page.evaluate(() => fixture.imageRequests)).length, 0, '不下载图片');
  await openSettings(page);
  await page.getByLabel('供应商', { exact: true }).selectOption('custom');
  await page.getByLabel('API 地址', { exact: false }).fill('https://model.test/v1');
  await page.getByLabel('API Key', { exact: false }).fill('fixture-only-key');
  await page.getByLabel('模型名', { exact: false }).fill('测试模型');
  assert.equal(await toggle.isChecked(), false, '自定义接口默认不发'); assert.equal(await toggle.isDisabled(), false);
  await toggle.check();
  await page.screenshot({ path: path.join(resultsDir, 'settings-images-custom.png') });
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await openSettings(page);
  assert.equal(await toggle.isChecked(), true, '重新打开设置显示保存的选择');
  await page.keyboard.press('Escape');
  await summary(page).click(); await done(page);
  const parts = await material(page);
  assert.ok(Array.isArray(parts)); assert.equal(parts.filter(part => part.type === 'image_url').length, 1);
});

test('图片超过上限时按楼层顺序只发送前 20 张', async t => {
  const page = await setup(t);
  await page.getByLabel('API Key', { exact: true }).fill('fixture-deepseek-key');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await readImages(page, 'many-images');
  await summary(page).click(); await done(page);
  const parts = await material(page);
  const labels = parts.slice(1).filter(part => part.type === 'text').map(part => part.text);
  assert.equal(parts.filter(part => part.type === 'image_url').length, 20);
  assert.deepEqual([labels[0], labels[1], labels.at(-1)], ['[图片 #2-1]', '[图片 #2-2]', '[图片 #2-20]']);
  assert.match(parts[0].text, /\[图片 #2-25\]/, '超出的图片仍在正文中保留编号');
  assert.ok((await page.evaluate(() => window.statusLog)).includes('已读取 5/47 帖、20 张图（另有 5 张超出 20 张上限未发送），正在生成…'));
  assert.equal((await page.evaluate(() => fixture.imageRequests)).length, 20, '超出上限的图片不下载');
});
