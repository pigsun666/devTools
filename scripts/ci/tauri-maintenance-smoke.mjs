// Run after build:pg-ui. Browser IPC is simulated, so no installation or
// removal can affect the host. Use a fresh browser profile supplied by Playwright.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { basename, join } from 'node:path';

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const platform of ['Win32', 'MacIntel']) {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ path: 'dist/pg-ui/index.html' });
      if (pathname.startsWith('/assets/')) return route.fulfill({ path: join('dist/pg-ui/assets', basename(pathname)) });
      return route.abort();
    });
    await page.addInitScript(platform => {
      Object.defineProperty(navigator, 'platform', { value: platform });
      window.calls = [];
      let checks = 0;
      let downloads = 0;
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: { invoke: async (_, { method, args }) => {
          window.calls.push([method, ...args]);
          if (method === 'list') return [];
          if (method === 'appInfo') return { version: '0.2.16', arch: 'x86_64' };
          if (method === 'checkUpdate') {
            if (++checks === 1) return { state: 'unpublished' };
            if (checks === 2) return { state: 'current' };
            return { state: 'available', version: '0.2.17', notes: '更新说明' };
          }
          if (method === 'downloadUpdate' && ++downloads === 1) throw '校验失败';
          if (method === 'uninstallApp') return 'cancelled';
        } },
      };
    }, platform);
    await page.goto('https://workbench.test/');
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const seen = async text => page.getByText(text, { exact: true }).waitFor();
    const calls = name => page.evaluate(name => window.calls.filter(c => c[0] === name), name);
    await click('应用设置');
    assert.deepEqual(await calls('checkUpdate'), []);
    await click('检查更新');
    await seen('暂未找到测试通道的更新清单。');
    await click('检查更新');
    await seen('已是最新版本。');
    await click('检查更新');
    await seen('更新说明');
    await click('下载更新');
    await seen('校验失败');
    assert.deepEqual(await calls('installUpdate'), []);
    await click('下载更新');
    await click('安装并重启');
    assert.deepEqual(await calls('installUpdate'), [['installUpdate', '0.2.17']]);
    await click('卸载测试版…');
    if (platform === 'Win32') {
      await click('取消');
      assert.deepEqual(await calls('uninstallApp'), []);
      await click('卸载测试版…');
      await click('退出并启动卸载向导');
    }
    assert.deepEqual(await calls('uninstallApp'), [['uninstallApp']]);
    await click('关闭应用设置');
    await page.keyboard.press('Control+n');
    await page.locator('.connection-form, form').first().waitFor();
    await click('应用设置');
    await click('安装并重启');
    await page.getByRole('alert').filter({ hasText: '请先关闭连接编辑页' }).waitFor();
    assert.equal((await calls('installUpdate')).length, 1);
    assert.deepEqual(errors, []);
    console.log(platform, 'settings, updates, uninstall and unsaved form guard passed');
    await page.close();
  }
} finally {
  await browser.close();
}
