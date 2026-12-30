// Shared renderer observer for the two builds with native Redis and Kafka views.
// These steps use only features available in the Electron comparison release.
(async function measureServices(initial) {
  if (initial.stage !== 'ready') return initial;
  let step;
  const visible = el => el && el.getClientRects().length && !el.disabled;
  const find = async (name, condition) => {
    step = name;
    const end = performance.now() + 8500;
    do {
      const result = condition();
      if (result) return result;
      await new Promise(resolve => requestAnimationFrame(resolve));
    } while (performance.now() < end);
    throw Error(document.body.innerText.slice(-550));
  };
  const one = (selector, root = document) => [...root.querySelectorAll(selector)].find(visible);
  const el = selector => find(selector, () => one(selector));
  const button = (name, root = document) => find(name, () => [...root.querySelectorAll('button')].find(b =>
    visible(b) && (b.getAttribute('aria-label') === name || b.innerText.trim() === name)));
  const click = async (name, root) => (await button(name, root)).click();
  const set = (input, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const field = async (label, value) => {
    const node = await find(label, () => [...document.querySelectorAll('label.field')].find(n =>
      visible(n) && n.firstChild.textContent === label && one('input,textarea,select', n)));
    set(one('input,textarea,select', node), value);
  };
  const connect = async (name, port) => {
    await click(name);
    await click('新建连接');
    await el('form.form');
    await field('连接名称', name + ' fixture');
    await field(name === 'Redis' ? '主机' : 'Bootstrap 主机', '127.0.0.1');
    await field('端口', port);
    await click('测试连接');
    await el('.notice.success');
    (await el('form.form button[type="submit"]')).click();
    await click('打开连接', await el('.workspace-empty'));
  };
  try {
    await connect('Redis', '56379');
    const keys = await find('100 keys', () => {
      const pane = one('[aria-label="Redis 键"]');
      return pane?.querySelectorAll('.tree button[title]').length === 100 && pane;
    });
    await click('bench-000', keys);
    await find('Redis value', () => one('textarea.value-editor')?.value === 'redis-row-000');
    await connect('Kafka', '59092');
    const list = await el('[aria-label="Kafka Topics"]');
    const topic = await find('topic', () => [...list.querySelectorAll('.tree button')].find(b =>
      visible(b) && b.textContent.startsWith('devtools-benchmark-events')));
    topic.click();
    await click('读取消息');
    await find('50 messages', () => {
      const rows = document.querySelectorAll('.message-list tbody tr');
      return rows.length === 50 && rows[0].textContent.includes('kafka-row-050') &&
        rows[49].textContent.includes('kafka-row-099');
    });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { stage: 'ready', redisKeys: 100, kafkaRows: 50 };
  } catch (e) {
    return { stage: 'error', error: step + ' / ' + e.message };
  }
})
