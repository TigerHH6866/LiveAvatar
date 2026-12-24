(() => {
  const el = (id) => document.getElementById(id);
  const overlay = el('settings-overlay');
  const msg = el('settings-msg');
  const avatarSelect = el('set-avatar');
  let currentAvatar = '';

  const fields = {
    coze: {
      token: el('set-coze-token'),
      bot_id: el('set-coze-bot'),
    },
    speech: {
      api_key: el('set-speech-key'),
      workspace_id: el('set-speech-workspace'),
      voice: el('set-speech-voice'),
    },
  };

  function setMsg(text, ok = true) {
    msg.textContent = text || '';
    msg.style.color = ok ? '#6fd39a' : '#ff7c88';
  }

  async function loadAvatarOptions(selected) {
    const response = await fetch('/api/avatars');
    if (!response.ok) throw new Error('读取数字人列表失败');
    const data = await response.json();
    const avatars = data.avatars || [];
    avatarSelect.innerHTML = '';
    for (const item of avatars) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name || item.id;
      avatarSelect.appendChild(option);
    }
    const active = selected || data.default || (avatars[0] && avatars[0].id) || '';
    if (active) avatarSelect.value = active;
    currentAvatar = data.default || active;
    if (!avatars.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '未找到数字人资源';
      avatarSelect.appendChild(option);
    }
  }

  async function openSettings() {
    setMsg('');
    try {
      const settings = await window.desktopAPI.getSettings();
      for (const section of Object.keys(fields)) {
        for (const key of Object.keys(fields[section])) {
          const input = fields[section][key];
          input.value = (settings[section] && settings[section][key]) || '';
        }
      }
      await loadAvatarOptions(settings.avatar);
    } catch (error) {
      setMsg('读取设置失败：' + error.message, false);
    }
    overlay.hidden = false;
  }

  function closeSettings() {
    overlay.hidden = true;
    showBar();
  }

  function collectSettings() {
    const out = { avatar: avatarSelect.value };
    for (const section of Object.keys(fields)) {
      out[section] = {};
      for (const key of Object.keys(fields[section])) {
        out[section][key] = fields[section][key].value.trim();
      }
    }
    return out;
  }

  el('gear').addEventListener('click', openSettings);
  el('settings-close').addEventListener('click', closeSettings);
  overlay.addEventListener('pointerdown', (event) => {
    if (event.target === overlay) closeSettings();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !overlay.hidden) closeSettings();
  });
  el('settings-save').addEventListener('click', async () => {
    try {
      const next = collectSettings();
      await window.desktopAPI.saveSettings(next);
      if (next.avatar && next.avatar !== currentAvatar) {
        setMsg('已保存，正在切换数字人…');
        setTimeout(() => location.reload(), 300);
        return;
      }
      setMsg('已保存');
      setTimeout(() => {
        if (overlay.hidden) return;
        setMsg('');
      }, 1500);
    } catch (error) {
      setMsg('保存失败：' + error.message, false);
    }
  });
  el('quit-app').addEventListener('click', () => window.desktopAPI.quit());
  const siteLink = el('site-link');
  if (siteLink) {
    siteLink.addEventListener('click', () => window.desktopAPI.openExternal());
  }

  // 底部交互栏：鼠标在窗口内时显示，移出窗口立即隐藏
  const bar = document.querySelector('.bar');

  function hideBar() {
    if (!bar || !overlay.hidden) return;
    bar.classList.add('bar-hidden');
    document.body.classList.add('bar-hidden');
  }

  function showBar() {
    if (!bar) return;
    bar.classList.remove('bar-hidden');
    document.body.classList.remove('bar-hidden');
  }

  document.addEventListener('mousemove', showBar);
  document.addEventListener('mousedown', showBar);
  document.addEventListener('keydown', showBar);
  document.documentElement.addEventListener('mouseleave', hideBar);
  window.addEventListener('mouseout', (event) => {
    if (!event.relatedTarget) hideBar();
  });
  if (bar) {
    bar.addEventListener('mouseenter', showBar);
  }

  // 双击数字人即打断（复用原打断按钮逻辑）
  const stage = el('stage');
  if (stage) {
    stage.addEventListener('dblclick', () => {
      const stop = el('stop');
      if (stop) stop.click();
    });
  }

  // 字幕区域内滚动/选中文本时不要触发窗口拖动
  const bubblesBox = el('bubbles');
  if (bubblesBox) {
    bubblesBox.addEventListener('mousedown', (event) => event.stopPropagation());
  }

  // 手动实现窗口拖动：拖数字人/空白区域移动窗口，双击仍可触发打断
  const dragArea = document.querySelector('.stage-wrap');
  let dragging = false;
  if (dragArea) {
    dragArea.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      dragging = true;
      window.desktopAPI.dragStart(event.screenX, event.screenY);
    });
  }
  window.addEventListener('mousemove', (event) => {
    if (!dragging) return;
    if (!(event.buttons & 1)) {
      dragging = false;
      window.desktopAPI.dragEnd();
      return;
    }
    window.desktopAPI.dragMove(event.screenX, event.screenY);
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    window.desktopAPI.dragEnd();
  };
  window.addEventListener('mouseup', endDrag);
  window.addEventListener('blur', endDrag);

  hideBar();
})();
