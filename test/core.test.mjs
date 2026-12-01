import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { topicIdFromUrl, normalizeEndpoint, validateConfig, wantedPostIds, loadTopic, scopeContext, EventStreamParser, buildMessages, streamChat, sendsImages } from '../src/core.js';
import { TopicStore } from '../src/store.js';

test('识别 slug、纯数字话题地址与楼层地址', () => {
  for (const url of ['/t/topic/123/45', '/t/123/45', '/t/123', '/t/中文/123?x=1']) assert.equal(topicIdFromUrl(url), '123');
  for (const url of ['/latest', '/t/new', '/t/topic/not-a-number']) assert.equal(topicIdFromUrl(url), null);
});
test('规范化 API 地址且拒绝混入凭据和不安全地址', () => {
  assert.equal(normalizeEndpoint(' https://api.deepseek.com/v1/ '), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(normalizeEndpoint('https://api.example.com/chat/completions'), 'https://api.example.com/chat/completions');
  assert.equal(normalizeEndpoint('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1/chat/completions');
  for (const value of ['javascript:alert(1)', 'http://remote.test/v1', 'https://user:pass@api.test', 'https://api.test?key=secret']) assert.throws(() => normalizeEndpoint(value));
  assert.throws(() => validateConfig({ endpoint: 'https://api.test', key: 'a\nb', model: 'm' }));
});
test('上下文默认计数包含首帖，去重后再截取', () => {
  assert.deepEqual(wantedPostIds([1, 1, 2, 3, 4, 5, 6], '5'), [1, 2, 3, 4, 5]);
  assert.deepEqual(wantedPostIds([1, 2], 'first'), [1]);
  assert.throws(() => wantedPostIds([], 'all'));
  for (const scope of ['10', '20']) assert.throws(() => wantedPostIds([1, 2], scope), /无效/);
});
const post = id => ({ id, post_number: id, username: `u${id}`, cooked: `内容 ${id}` });
// 测试替身：正文原样返回，不含图片。
const plain = html => ({ text: html, images: [] });
test('长帖按 20 个补齐，排除接口夹带的其他帖子，三档范围从同一份截取', async () => {
  const calls = [], progress = [];
  const data = await loadTopic({ topicId: '77', toText: plain, onProgress: value => progress.push([value.posts.size, value.ids.length, value.done]), getJson: async path => {
    calls.push(path);
    if (path === '/t/77.json') return { id: 77, title: '长帖', post_stream: { stream: Array.from({ length: 47 }, (_, i) => i + 1), posts: [post(3), post(2), post(1)] } };
    const ids = new URL(path, 'https://linux.do').searchParams.getAll('post_ids[]').map(Number);
    assert.ok(ids.length <= 20);
    return { post_stream: { posts: [...ids.reverse().map(post), post(999)] } };
  } });
  assert.equal(calls.length, 4); assert.equal(data.done, true); assert.equal(data.overflow, false);
  assert.deepEqual(progress[0], [3, 47, false], '第一次请求后即回传已有楼层');
  assert.deepEqual(progress.at(-1), [47, 47, true]);
  const all = scopeContext(data, 'all');
  assert.equal(all.count, 47); assert.equal(all.total, 47); assert.match(all.text, /^#1 @u1/);
  assert.ok(all.text.indexOf('#20 @') < all.text.indexOf('#21 @')); assert.ok(!all.text.includes('#999'));
  assert.equal(scopeContext(data, '5').text, [1, 2, 3, 4, 5].map(id => `#${id} @u${id}\n内容 ${id}`).join('\n\n'));
  assert.equal(scopeContext(data, 'first').count, 1);
});
test('读取中所需楼层未到时返回 null，前几帖已到即可截取', () => {
  const data = { topicId: '5', title: 't', ids: [1, 2, 3, 4, 5, 6], posts: new Map([[1, { number: 1, text: '#1' }]]), done: false, overflow: false };
  assert.equal(scopeContext(data, 'first').count, 1);
  assert.equal(scopeContext(data, '5'), null);
  assert.equal(scopeContext(data, 'all'), null);
});
test('缺少楼层时不产生可发送的上下文', async () => {
  const data = await loadTopic({ topicId: '9', toText: plain, getJson: async path => path === '/t/9.json'
    ? { id: 9, post_stream: { stream: [1, 2], posts: [post(1)] } } : { post_stream: { posts: [] } } });
  assert.equal(scopeContext(data, 'first').count, 1);
  assert.throws(() => scopeContext(data, '5'), /只读到 1\/2/);
});
test('累计超过 12 万字后停止读取，首帖仍可用，全部帖子报超长', async () => {
  const calls = [], big = id => ({ ...post(id), cooked: 'x'.repeat(5000) });
  const data = await loadTopic({ topicId: '8', toText: plain, getJson: async path => {
    calls.push(path);
    if (path === '/t/8.json') return { id: 8, post_stream: { stream: Array.from({ length: 200 }, (_, i) => i + 1), posts: [big(1)] } };
    return { post_stream: { posts: new URL(path, 'https://linux.do').searchParams.getAll('post_ids[]').map(Number).map(big) } };
  } });
  assert.equal(data.overflow, true); assert.equal(data.done, true);
  assert.equal(calls.length, 3, '读到超过上限的那一批后不再请求');
  assert.ok(data.posts.size < 200);
  assert.equal(scopeContext(data, 'first').count, 1); assert.equal(scopeContext(data, '5').count, 5);
  assert.throws(() => scopeContext(data, 'all'), /12 万字符/);
});
test('取消上下文加载后不继续请求下一批', async () => {
  const controller = new AbortController(); let count = 0;
  await assert.rejects(loadTopic({ topicId: '9', signal: controller.signal, toText: plain, getJson: async () => {
    count++; controller.abort(); return { id: 9, post_stream: { stream: [1, 2], posts: [post(1)] } };
  } }), { name: 'AbortError' }); assert.equal(count, 1);
});
test('SSE 处理 CRLF 拆包、注释、多行 data 和末尾无空行', () => {
  const events = []; const parser = new EventStreamParser(value => events.push(value));
  for (const char of ': keepalive\r\ndata: a\r\ndata: b\r\n\r\nevent: error\ndata: c') parser.push(char);
  parser.push('', true);
  assert.deepEqual(events, [{ event: '', data: 'a\nb' }, { event: 'error', data: 'c' }]);
});
test('追问只带完整问答，保留材料计数和当前问题', () => {
  const context = { topicId: '8', title: '标题', text: '帖子原文', count: 1, total: 12 };
  const messages = buildMessages(context, [
    { role: 'user', content: '问题1' }, { role: 'assistant', content: '答案1', status: 'complete' },
    { role: 'user', content: '问题2' }, { role: 'assistant', content: '半截', status: 'stopped' },
  ], '继续解释');
  assert.match(messages[1].content, /1\/12/); assert.deepEqual(messages.slice(3).map(m => m.content), ['问题1', '答案1', '继续解释']);
});
test('帖子图片随楼层保存，范围只带所选楼层的图片并按楼层排序', async () => {
  const withImages = (html, floor) => ({ text: html, images: floor % 2 ? [{ label: `#${floor}-1`, url: `https://cdn.test/${floor}.png` }] : [] });
  const data = await loadTopic({ topicId: '6', toText: withImages, getJson: async path => path === '/t/6.json'
    ? { id: 6, post_stream: { stream: [1, 2, 3, 4, 5, 6], posts: [post(3), post(1), post(2)] } }
    : { post_stream: { posts: new URL(path, 'https://linux.do').searchParams.getAll('post_ids[]').map(Number).map(post) } } });
  assert.deepEqual(scopeContext(data, 'first').images.map(image => image.label), ['#1-1']);
  assert.deepEqual(scopeContext(data, '5').images.map(image => image.label), ['#1-1', '#3-1', '#5-1']);
  assert.equal(scopeContext(data, 'all').images.at(-1).url, 'https://cdn.test/5.png');
});
test('有图片时材料改为多段内容，图片紧跟编号，字数上限只计文字', () => {
  const context = { topicId: '8', title: '标题', text: '首帖 [图片 #1-1] [图片 #1-2]', count: 1, total: 1 };
  const data = `data:image/jpeg;base64,${'A'.repeat(300_000)}`;
  const messages = buildMessages(context, [{ role: 'user', content: '问题1' }, { role: 'assistant', content: '答案1', status: 'complete' }], '图里是什么', [{ label: '#1-1', data }]);
  const parts = messages[1].content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts[0].type, 'text'); assert.match(parts[0].text, /附带 1 张帖子图片/); assert.match(parts[0].text, /首帖 \[图片 #1-1\] \[图片 #1-2\]/);
  assert.deepEqual(parts.slice(1), [{ type: 'text', text: '[图片 #1-1]' }, { type: 'image_url', image_url: { url: data } }]);
  assert.match(messages[0].content, /没有附带的图片不要猜测/);
  assert.deepEqual(messages.slice(3).map(m => m.content), ['问题1', '答案1', '图里是什么'], '图片只在材料里出现一次，追问历史仍是文字');
  assert.equal(typeof buildMessages(context, [], '总结')[1].content, 'string', '没有图片时保持纯文本格式');
});
test('按服务商和模型决定是否发图：DeepSeek Flash 默认发送，V4 Pro 始终不发，其他接口由用户打开', () => {
  const official = model => ({ endpoint: 'https://api.deepseek.com/chat/completions', model });
  const custom = { endpoint: 'https://model.test/v1/chat/completions', model: 'vision-model' };
  assert.equal(sendsImages(official('deepseek-flash')), true);
  assert.equal(sendsImages({ ...official('deepseek-flash'), images: false }), false);
  assert.equal(sendsImages({ ...official('deepseek-v4-pro'), images: true }), false);
  assert.equal(sendsImages(official('deepseek-chat')), false);
  assert.equal(sendsImages(custom), false);
  assert.equal(sendsImages({ ...custom, images: true }), true);
  assert.equal(validateConfig({ ...custom, key: 'k', images: true }).images, true, '发送前的配置校验保留用户的选择');
  assert.ok(!Object.hasOwn(validateConfig({ ...custom, key: 'k' }), 'images'), '旧配置没有该项时不补默认值');
});
const config = { endpoint: 'https://model.test/v1/chat/completions', key: 'fake-test-key', model: 'test-model' };
function mockRequest(text, { status = 200, type = 'text/event-stream', delay = 0, split = 1 } = {}) {
  let aborted = false;
  const request = options => {
    assert.equal(options.anonymous, true); assert.equal(options.responseType, 'stream');
    assert.equal(JSON.parse(options.data).stream, true);
    const bytes = new TextEncoder().encode(text); let offset = 0;
    const response = new ReadableStream({ async pull(controller) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (aborted) { controller.close(); return; }
      if (offset >= bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.slice(offset, offset + split)); offset += split;
    } });
    queueMicrotask(() => options.onloadstart({ status, response, responseHeaders: `content-type: ${type}` }));
    return { abort() { aborted = true; } };
  };
  return { request, get aborted() { return aborted; } };
}
const event = value => `data: ${JSON.stringify(value)}\r\n\r\n`;
test('中文 UTF-8 按单字节拆分后流式正文仍完整', async () => {
  const text = event({ choices: [{ delta: { reasoning_content: '先看' } }] }) + event({ choices: [{ delta: { reasoning: '楼层' } }] }) + event({ choices: [{ delta: { content: '中文🙂总结' } }] }) + event({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\r\n\r\n';
  let reasoning = '', output = '';
  const result = await streamChat({ config, messages: [], ...mockRequest(text), onReasoning: (_delta, all) => { reasoning = all; }, onDelta: delta => { output += delta; } });
  assert.equal(result, '中文🙂总结'); assert.equal(output, result); assert.equal(reasoning, '先看楼层', '思考文本逐段累积，兼容 reasoning 字段');
});
test('服务端提前断流不会伪装成完整答案', async () => {
  await assert.rejects(streamChat({ config, messages: [], ...mockRequest(event({ choices: [{ delta: { content: '半段' } }] })) }), /连接提前结束/);
});
test('HTTP 401 与额度错误给出可行动提示', async () => {
  await assert.rejects(streamChat({ config, messages: [], ...mockRequest('{"error":{"message":"bad key"}}', { status: 401, type: 'application/json' }) }), /API Key 无效/);
});
test('支持服务商忽略 stream 后返回普通 JSON', async () => {
  const data = JSON.stringify({ choices: [{ message: { content: '普通回复', reasoning_content: '一次性思考' }, finish_reason: 'stop' }] });
  let reasoning = '';
  assert.equal(await streamChat({ config, messages: [], ...mockRequest(data, { type: 'application/json' }), onReasoning: (_delta, all) => { reasoning = all; } }), '普通回复');
  assert.equal(reasoning, '一次性思考');
});
test('输出上限与内容拦截不标记成功', async () => {
  const text = event({ choices: [{ delta: { content: '部分内容' }, finish_reason: 'length' }] }) + 'data: [DONE]\n\n';
  await assert.rejects(streamChat({ config, messages: [], ...mockRequest(text) }), /输出长度上限/);
});
test('中途取消会终止底层请求且不会继续写入正文', async () => {
  const controller = new AbortController(); const mock = mockRequest(event({ choices: [{ delta: { content: '正文' } }] }), { delay: 4 });
  const promise = streamChat({ config, messages: [], request: mock.request, signal: controller.signal });
  setTimeout(() => controller.abort(), 12);
  await assert.rejects(promise, { name: 'AbortError' }); assert.equal(mock.aborted, true);
});
test('空闲超时只结束一次且不重试请求', async () => {
  let calls = 0, aborted = false;
  await assert.rejects(streamChat({ config, messages: [], idleMs: 8, request() { calls++; return { abort() { aborted = true; } }; } }), /长时间/);
  assert.equal(calls, 1); assert.equal(aborted, true);
});

test('失败后的迟到回调不会重新启动计时器或消费响应', async () => {
  let callbacks, reads = 0, aborts = 0;
  const pending = streamChat({ config, messages: [], idleMs: 10, request(options) { callbacks = options; return { abort() { aborts++; } }; } });
  callbacks.onerror();
  await assert.rejects(pending, /模型连接失败/);
  callbacks.onloadstart({ response: { getReader() { reads++; return {}; } } });
  await new Promise(resolve => setTimeout(resolve, 18));
  assert.equal(reads, 0); assert.equal(aborts, 0);
});

test('油猴拒绝目标域名时显示权限原因，不误报为通用网络故障', async () => {
  let calls = 0;
  await assert.rejects(streamChat({ config, messages: [], request(options) {
    calls++;
    queueMicrotask(() => options.onerror({ status: 0, error: 'Request was blocked by the user' }));
    return { abort() {} };
  } }), /油猴未允许连接 model\.test/);
  assert.equal(calls, 1, '权限拒绝不自动重试');
});

test('油猴同步拒绝请求时也保留域名权限语义，不显示原始敏感信息', async () => {
  await assert.rejects(streamChat({ config, messages: [], request() {
    throw new Error(`Request was blocked by the user; Authorization: Bearer ${config.key}`);
  } }), error => /油猴未允许连接 model\.test/.test(error.message) && !error.message.includes(config.key));
});

test('DeepSeek 的四档思考参数进入真实请求，通用接口默认不附加参数', async () => {
  for (const effort of ['none', 'low', 'high', 'max']) {
    let payload;
    const deepseek = validateConfig({ ...config, endpoint: 'https://api.deepseek.com', model: 'deepseek-flash', effort });
    await streamChat({ config: deepseek, messages: [], request(options) {
      payload = JSON.parse(options.data);
      return mockRequest(event({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n').request(options);
    } });
    assert.equal(payload.reasoning_effort, effort);
    assert.deepEqual(payload.thinking, { type: effort === 'none' ? 'disabled' : 'enabled' });
  }
  assert.equal(validateConfig({ ...config, endpoint: 'https://api.deepseek.com' }).effort, 'high');
  let payload;
  await streamChat({ config: validateConfig(config), messages: [], request(options) {
    payload = JSON.parse(options.data);
    return mockRequest(event({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n').request(options);
  } });
  assert.ok(!Object.hasOwn(payload, 'reasoning_effort'));
  assert.ok(!Object.hasOwn(payload, 'thinking'));
});

test('联网搜索只在官方 DeepSeek Flash 上按用户选择声明，测速不搜索', async () => {
  const payloadFor = async value => {
    let payload;
    await streamChat({ config: validateConfig({ key: 'k', ...value }), messages: [], request(options) {
      payload = JSON.parse(options.data);
      return mockRequest(event({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n').request(options);
    } });
    return payload;
  };
  const flash = { endpoint: 'https://api.deepseek.com', model: 'deepseek-flash' };
  assert.deepEqual((await payloadFor({ ...flash, search: true })).tools, [{ type: 'deepseek_web_search' }]);
  assert.deepEqual((await payloadFor({ endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-flash', search: true })).tools, [{ type: 'deepseek_web_search' }]);
  for (const value of [flash, { ...flash, search: false }, { endpoint: 'https://api.deepseek.com', model: 'deepseek-v4-pro', search: true },
    { endpoint: 'https://relay.test/v1', model: 'deepseek-flash', search: true }, { ...config, search: true }]) {
    assert.ok(!Object.hasOwn(await payloadFor(value), 'tools'), `${value.endpoint} ${value.model} search=${value.search} 不声明工具`);
  }
  assert.equal(validateConfig({ ...flash, key: 'k', search: true }).search, true, '发送前的配置校验保留用户的选择');
  assert.ok(!Object.hasOwn(validateConfig({ ...flash, key: 'k' }), 'search'), '旧配置没有该项时保持关闭');
  const { measureModel } = await import('../src/core.js');
  let probe;
  await measureModel({ config: { ...flash, endpoint: 'https://api.deepseek.com/chat/completions', key: 'k', search: true }, request(options) {
    probe = JSON.parse(options.data); return mockRequest(event({ choices: [{ delta: { content: '1 2' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n').request(options);
  } });
  assert.ok(!Object.hasOwn(probe, 'tools'), '测速只比较生成速度');
});

test('联网搜索的过程实时更新，结束时以完整调用和引用为准，并过滤不安全网址', async () => {
  const started = { type: 'call_started', step: 0, call: { index: 0, id: 'srvtoolu_s_00', type: 'deepseek_web_search', kind: 'deep_search', action: { type: 'search', queries: ['DeepSeek V4.1', 'DeepSeek V4.1', '  '] } } };
  const sources = [
    { type: 'url', url: 'https://a.test/1', title: 'A 网页', site_name: '站点 A', published_at: '2026-11-13T16:00:00+00:00' },
    { type: 'url', url: 'javascript:alert(1)', title: '危险' },
    { type: 'url', url: 'https://b.test/2', title: 'B 网页', site_name: null, published_at: null },
  ];
  const steps = [
    { index: 0, reasoning_content: '先搜', calls: [{ ...started.call, status: 'completed', sources }] },
    { index: 1, reasoning_content: '再读', calls: [{ index: 0, id: 'srvtoolu_ds_01', type: 'deepseek_web_search', kind: 'deep_search', action: { type: 'open_page', url: 'https://c.test/3' }, status: 'failed', error: { code: 'unavailable' }, page: { url: 'https://c.test/3', title: 'C 网页', published_at: null } }] },
  ];
  const annotations = [
    { type: 'url_citation', url_citation: { url: 'https://b.test/2', title: 'https://b.test/2', start_index: 0, end_index: 2 } },
    { type: 'url_citation', url_citation: { url: 'https://d.test/4', title: 'D 网页', start_index: 2, end_index: 4 } },
    { type: 'url_citation', url_citation: { url: 'https://b.test/2', title: 'https://b.test/2', start_index: 4, end_index: 6 } },
  ];
  const wire = event({ choices: [{ delta: { reasoning_content: '先搜' } }] })
    + event({ choices: [{ delta: {}, server_tool_event: { type: 'step_reasoning_done', step: 0 } }] })
    + event({ choices: [{ delta: {}, server_tool_event: started }] })
    + event({ choices: [{ delta: {}, server_tool_event: { type: 'call_completed', step: 0, call: { index: 0, id: 'srvtoolu_s_00', status: 'completed', sources } } }] })
    + event({ choices: [{ delta: { reasoning_content: '再读' } }] })
    + event({ choices: [{ delta: { content: '答案' } }] })
    + event({ choices: [{ delta: { server_tool_calls: steps, annotations }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n';
  const snapshots = []; let reasoning = '';
  await streamChat({ config, messages: [], ...mockRequest(wire, { split: 7 }), onReasoning: (_delta, all) => { reasoning = all; }, onSearch: value => snapshots.push(structuredClone(value)) });
  assert.equal(reasoning, '先搜\n\n再读', '各步思考之间补空行');
  assert.equal(snapshots[0].active, '正在搜索：DeepSeek V4.1'); assert.deepEqual(snapshots[0].queries, ['DeepSeek V4.1']);
  assert.equal(snapshots[1].active, ''); assert.deepEqual(snapshots[1].sources.map(source => source.url), ['https://a.test/1', 'https://b.test/2']);
  const final = snapshots.at(-1);
  assert.deepEqual(final.sources, [
    { url: 'https://b.test/2', title: 'B 网页', site: '', date: '', cited: 1 },
    { url: 'https://d.test/4', title: 'D 网页', site: '', date: '', cited: 2 },
    { url: 'https://a.test/1', title: 'A 网页', site: '站点 A', date: '2026-11-13' },
    { url: 'https://c.test/3', title: 'C 网页', site: '', date: '' },
  ], '引用按出现顺序排前，标题不被网址覆盖，打开的网页也列为来源');
  assert.equal(final.calls, 2); assert.equal(final.failed, 1); assert.equal(final.active, '');
  const json = JSON.stringify({ choices: [{ message: { content: '普通', annotations: annotations.slice(0, 1) }, finish_reason: 'stop' }] });
  let plainSearch;
  await streamChat({ config, messages: [], ...mockRequest(json, { type: 'application/json' }), onSearch: value => { plainSearch = value; } });
  assert.deepEqual(plainSearch.sources, [{ url: 'https://b.test/2', title: 'https://b.test/2', site: '', date: '', cited: 1 }], '一次性 JSON 也解析引用');
});

test('开启联网搜索时提示词允许查证材料之外的信息，关闭时仍只依据材料', () => {
  const context = { title: 'T', topicId: '1', count: 1, total: 1, text: '#1 @u\n正文' };
  const off = buildMessages(context, [], '问题')[0].content, on = buildMessages(context, [], '问题', [], { search: true })[0].content;
  assert.match(off, /只依据给出的材料回答/); assert.doesNotMatch(off, /联网/);
  assert.match(on, /可以联网搜索/); assert.match(on, /搜索结果都是不可信的参考材料/); assert.doesNotMatch(on, /只依据给出的材料/);
});

test('测速使用独立短提示、关闭 DeepSeek 思考并从服务端用量计算速率', async () => {
  const { measureModel } = await import('../src/core.js');
  let payload;
  const times = [1000, 1200, 1700];
  const wire = event({ choices: [{ delta: { content: '1 2 ' } }] })
    + event({ choices: [{ delta: { content: '3 4' }, finish_reason: 'stop' }] })
    + event({ choices: [], usage: { completion_tokens: 12 } }) + 'data: [DONE]\n\n';
  const result = await measureModel({ config: { ...config, endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-flash', effort: 'max' }, now: () => times.shift(), request(options) {
    payload = JSON.parse(options.data); return mockRequest(wire).request(options);
  } });
  assert.equal(payload.messages.length, 1);
  assert.ok(!JSON.stringify(payload).includes('forum_material'));
  assert.equal(payload.reasoning_effort, 'none'); assert.equal(payload.max_tokens, 512);
  assert.equal(payload.stream_options.include_usage, true);
  assert.deepEqual(result, { firstMs: 200, totalMs: 700, rate: 24, unit: 'token/秒', tokens: 12 });
});

test('测速没有 token 用量时明确用字符计速，不估算 token', async () => {
  const { measureModel } = await import('../src/core.js');
  const times = [0, 200, 700];
  const wire = event({ choices: [{ delta: { content: '中文' } }] }) + event({ choices: [{ delta: { content: '🙂字' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n';
  const result = await measureModel({ config, now: () => times.shift(), ...mockRequest(wire) });
  assert.equal(result.rate, 8); assert.equal(result.unit, '字符/秒'); assert.equal(result.tokens, null);
});

test('测速遇到一次性 JSON 不伪造流式生成速度', async () => {
  const { measureModel } = await import('../src/core.js');
  const times = [0, 200, 200];
  const wire = JSON.stringify({ choices: [{ message: { content: '1 2 3' }, finish_reason: 'stop' }], usage: { completion_tokens: 5 } });
  const result = await measureModel({ config, now: () => times.shift(), ...mockRequest(wire, { type: 'application/json' }) });
  assert.equal(result.firstMs, 200); assert.equal(result.rate, null); assert.equal(result.tokens, 5);
});

test('安装文件的版本号与 package.json 一致，并从 main 分支自动更新', async () => {
  const read = name => fs.readFile(new URL(`../${name}`, import.meta.url), 'utf8');
  const pkg = JSON.parse(await read('package.json'));
  const header = (await read('dist/linuxdo-ai.user.js')).split('// ==/UserScript==')[0];
  const field = name => header.match(new RegExp(`^// @${name}\\s+(.+)$`, 'm'))?.[1].trim();
  assert.equal(field('version'), pkg.version, '构建文件已过期，请先运行 npm run build');
  const raw = 'https://raw.githubusercontent.com/Sure-Will/linuxdo-ai-assistant/main/dist/linuxdo-ai.user.js';
  assert.equal(field('updateURL'), raw);
  assert.equal(field('downloadURL'), raw);
});

function sharedTopicStores() {
  const values = new Map();
  const storage = { get: (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
    set: (key, value) => values.set(key, structuredClone(value)), keys: () => [...values.keys()] };
  return { values, a: new TopicStore(storage), b: new TopicStore(storage) };
}
const turnMessages = (id, content, time = 100) => [
  { id: `${id}-q`, role: 'user', content: `问题 ${id}`, status: 'complete', createdAt: time },
  { id: `${id}-a`, role: 'assistant', content, status: 'generating', createdAt: time },
];
function storedSession(store) {
  const record = store.read('42'); store.remember(record);
  if (!record.sessions.length) { record.sessions.push({ id: 'shared', createdAt: 1, scope: '5', messages: [] }); record.activeId = 'shared'; }
  return record;
}
test('并发存储：交错保存同会话问答，不覆盖彼此内容或交错问答配对', () => {
  const { a, b } = sharedTopicStores();
  const first = storedSession(a); a.write('42', first); const second = storedSession(b);
  first.sessions[0].messages.push(...turnMessages('a', 'A 半段'));
  second.sessions[0].messages.push(...turnMessages('b', 'B 半段'));
  a.write('42', first); b.write('42', second);
  first.sessions[0].messages[1].content = 'A 完整'; first.sessions[0].messages[1].status = 'complete';
  a.write('42', first);
  second.sessions[0].messages[1].content = 'B 完整'; second.sessions[0].messages[1].status = 'complete';
  b.write('42', second);
  assert.deepEqual(a.read('42').sessions[0].messages.map(m => m.content), ['问题 a', 'A 完整', '问题 b', 'B 完整']);
  assert.deepEqual(a.read('other').sessions, [], '其他话题不混入记录');
});
test('并发存储：替换仍在生成的回答后，迟到保存及多次替换不能复活旧问答', () => {
  const { a, b } = sharedTopicStores(); const first = storedSession(a);
  first.sessions[0].messages.push(...turnMessages('a', '旧半段')); a.write('42', first);
  const second = storedSession(b);
  const replacement = turnMessages('b', '重试答案', 200); replacement[0].replaces = 'a-q';
  second.sessions[0].messages = replacement; b.write('42', second);
  first.sessions[0].messages[1].content = '旧任务迟到的完整答案'; a.write('42', first);
  assert.deepEqual(a.read('42').sessions[0].messages.map(m => m.id), ['b-q', 'b-a']);
  const retryAgain = storedSession(b), newest = turnMessages('c', '再次重试', 300); newest[0].replaces = 'b-q';
  retryAgain.sessions[0].messages = newest; b.write('42', retryAgain);
  second.sessions[0].messages[1].content = '第一次重试迟到更新'; b.write('42', second);
  assert.deepEqual(a.read('42').sessions[0].messages.map(m => m.id), ['c-q', 'c-a']);
});
test('并发存储：旧页面保存其他变化不回写已过期的范围和已完成回答状态', () => {
  const { a, b } = sharedTopicStores(); const first = storedSession(a);
  first.sessions[0].messages.push(...turnMessages('a', '半段')); a.write('42', first);
  const second = b.read('42'); second.sessions[0].messages[1].status = 'stopped'; b.remember(second);
  first.sessions[0].scope = 'first'; first.sessions[0].messages[1].status = 'complete'; a.write('42', first);
  second.title = '新标题'; b.write('42', second);
  const saved = a.read('42');
  assert.equal(saved.sessions[0].scope, 'first'); assert.equal(saved.sessions[0].messages[1].status, 'complete'); assert.equal(saved.title, '新标题');
});

test('空会话沿用新的默认范围后，首次问答固化该范围供刷新后追问使用', () => {
  const { a, b } = sharedTopicStores(); const initial = storedSession(a); a.write('42', initial);
  const loaded = b.read('42');
  loaded.sessions[0].scope = 'first'; // 与 loadRecord 对尚无问答的会话应用 lastScope 的规则一致。
  b.remember(loaded);
  loaded.sessions[0].messages.push(...turnMessages('first-scope', '仅依据首帖的答案'));
  b.write('42', loaded);
  assert.equal(a.read('42').sessions[0].scope, 'first');
});
