// Same observer in both benchmark builds. No simulated replies or sleeps in the
// startup path. All UI actions use the actual renderer and application bridge.
(async function measure(scenario, port) {
  let step = 'renderer';
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const find = async (name, condition) => {
    step = name;
    const until = performance.now() + 8500;
    do {
      const result = condition();
      if (result) return result;
      await frame();
    } while (performance.now() < until);
    const errors = [...document.querySelectorAll('.notice.error')].map(el => el.textContent);
    throw Error(errors.join(' / ') || document.body.innerText.slice(-320));
  };
  const visible = el => el.getClientRects().length && !el.disabled;
  const button = (name, scope = document) => find(name, () => [...scope.querySelectorAll('button')].find(el =>
    visible(el) && (el.getAttribute('aria-label') === name || el.textContent.trim() === name)));
  try {
    await find('workspace', () => window.desktop && document.querySelector('nav[aria-label="工具切换"]'));
    await window.desktop.list();
    await find('list', () => document.querySelector('footer')?.textContent.includes('已连接 0 个数据库'));
    await frame(); await frame();
    if (scenario === 'idle') return { stage: 'ready' };
    if (scenario !== 'postgres') throw Error('unexpected scenario');
    (await button('新建连接')).click();
    await find('connection form', () => document.querySelector('form.form'));
    for (const [name,value] of [['连接名称','PG benchmark'],['主机','127.0.0.1'],['端口',String(port)],['用户名','workbench']]) {
      const input = [...document.querySelectorAll('label.field')].find(el => el.firstChild.textContent === name).querySelector('input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);
      input.dispatchEvent(new Event('input',{ bubbles:true }));
    }
    (await button('测试连接')).click();
    await find('connection test', () => document.querySelector('.notice.success'));
    document.querySelector('form.form button[type="submit"]').click();
    const list = await find('databases', () => document.querySelector('[aria-label="数据库列表"]'));
    (await button('workbench_bench',list)).click();
    const editor = await find('SQL editor', () => [...document.querySelectorAll('.cm-content')].find(visible));
    editor.focus();
    document.execCommand('selectAll', false);
    document.execCommand('insertText', false,
      'SELECT id, label, amount, created_at, note FROM public.bench_orders ORDER BY id LIMIT 100');
    (await button('运行 SQL')).click();
    await find('ordered 100-row result', () => {
      const rows = document.querySelectorAll('.query-results tbody tr');
      return rows.length === 100 && rows[0].textContent.includes('订单 1') && rows[99].textContent.includes('订单 100');
    });
    await frame(); await frame();
    return {stage:'ready',rows:100};
  } catch (e) {
    return {stage:'error',error:step+' / '+e.message};
  }
})
