'use strict';

const form = document.querySelector('form');
const button = document.querySelector('button');
const status = document.querySelector('[role="status"]');
const password = document.querySelector('#password');
const repeat = document.querySelector('#repeat');

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (button.disabled) return;
  const length = new TextEncoder().encode(password.value).length;
  if (length < 12 || length > 256) {
    status.textContent = '迁移口令须为 12 至 256 个 UTF-8 字节。';
    return;
  }
  if (password.value !== repeat.value) {
    status.textContent = '两次输入的口令不一致。';
    return;
  }
  button.disabled = true;
  status.textContent = '正在导出，请按系统提示授权读取旧版凭据。';
  try {
    const result = await window.migration.save(password.value);
    if (result.error) status.textContent = result.error;
    else if (result.canceled) status.textContent = '已取消导出。';
    else {
      form.reset();
      status.textContent = '已导出 ' + result.profiles + ' 个连接、' + result.queries + ' 条收藏 SQL、' +
        result.storage + ' 项本地记录。请到新版「应用设置」导入。';
    }
  } catch {
    status.textContent = '无法导出。请退出旧版，再打开迁移助手。';
  } finally {
    button.disabled = false;
  }
});
