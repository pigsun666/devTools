// Runs only with bench-hooks and the explicit disposable native-fixtures.py run.
(async function services(initial) {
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
  const suffix = crypto.randomUUID();
  const testKey = 'smoke:' + suffix;
  const topic = 'devtools-native-' + suffix.replace(/-/g, '');
  try {
    await connect('Redis', '56379');
    await click('新建键');
    await field('键名', testKey);
    await field('数据类型', 'hash');
    await click('保存键值');
    await click('添加成员');
    await field('字段', 'extra');
    await field('值', 'Redis smoke');
    await click('保存成员');
    await find('Redis member', () => one('.redis-grid')?.innerText.includes('Redis smoke'));
    await click('重命名');
    set(await el('[aria-label="新键名"]'), testKey + '-renamed');
    await click('确认重命名');
    await find('rename', () => one('.redis-key-heading h2')?.innerText === testKey + '-renamed');
    await click('服务状态');
    await find('Redis INFO', () => one('.redis-diagnostics')?.innerText.includes('Redis 版本'));
    await click('慢查询');
    await find('slow log', () => one('.redis-diagnostics')?.innerText.length);
    await click('键浏览器');
    set(await el('[aria-label="键名匹配模式"]'), testKey + '*');
    await click('搜索');
    await find('Redis scan', () => one('[aria-label="Redis 键"]')?.innerText.includes('1 个已加载'));
    await click('内存分析');
    await find('memory', () => one('.redis-diagnostics')?.innerText.includes(testKey + '-renamed'));
    await click('键浏览器');
    await click('批量管理');
    await click('全选已加载');
    await click('批量 TTL');
    await click('确认执行');
    await find('TTL', () => one('.notice.success')?.innerText.includes('1 / 1'));
    await click('批量管理');
    await click('全选已加载');
    await click('批量删除');
    await click('确认执行');
    await find('removed', () => one('[aria-label="Redis 键"]')?.innerText.includes('0 个已加载'));
    set(await el('[aria-label="数据库编号"]'), '1');
    await click('切换数据库');
    await find('current DB', () => one('.redis-db-label')?.innerText === 'DB 1');
    await connect('Kafka', '59092');
    await click('新建 Topic');
    await field('Topic 名称', topic);
    await field('分区数', '2');
    await click('创建 Topic');
    await click('确认创建');
    await find('created', () => one('.kafka-partition-meta')?.innerText.includes(topic));
    await click('Topic 配置');
    await find('topic properties', () => one('.kafka-native')?.innerText.includes('retention.ms'));
    await click('发送消息');
    await field('分区', '1');
    await field('Value', 'Kafka smoke ' + suffix);
    (await el('.kafka-native button[type="submit"]')).click();
    await find('sent', () => one('.kafka-native .notice.success')?.innerText.includes('分区 1'));
    await click('消息浏览');
    set(await el('.kafka-message-form select'), 'all');
    set(await el('[aria-label="搜索消息"]'), suffix);
    await click('读取消息');
    await find('cross partition', () => one('.message-list tbody')?.innerText.includes(suffix));
    await click('导出 CSV');
    await find('CSV finished', () => document.body.innerText.includes('已导出 1 条消息'));
    await click('持续刷新');
    await click('停止刷新');
    await click('消费组 Lag');
    await button('刷新消费组');
    return { stage: 'ready', redis: true, kafka: true, topic };
  } catch (e) {
    return { stage: 'error', error: step + ' / ' + e.message };
  }
})
