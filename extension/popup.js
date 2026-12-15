const $ = (id) => document.getElementById(id);

const SAMPLE_ALLOWLIST = ['http://localhost/*'];

function renderStatus(status) {
  const dot = $('dot');
  const text = $('statusText');
  dot.classList.toggle('on', Boolean(status?.connected));
  if (status?.connected) {
    text.textContent = 'Connected to relay';
  } else {
    text.textContent = status?.lastError ? `Disconnected: ${status.lastError}` : 'Disconnected';
  }
}

function joinLines(list) {
  return Array.isArray(list) ? list.join('\n') : '';
}

function splitLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function init() {
  const status = await chrome.runtime.sendMessage({ type: 'getStatus' }).catch(() => null);
  renderStatus(status);
  $('relayUrl').value = status?.relayUrl || '';
  $('allowlist').value = joinLines(status?.allowlist?.length ? status.allowlist : SAMPLE_ALLOWLIST);
  $('token').placeholder = status?.tokenSet ? 'token saved (leave blank to keep)' : 'paste the relay token';
  const hint = $('tokenHint');
  if (hint) hint.textContent = 'The token is stored in session storage and disappears when Chrome closes.';
}

$('save').addEventListener('click', async () => {
  const button = $('save');
  const msg = $('msg');
  button.disabled = true;
  msg.textContent = 'Saving…';
  msg.classList.remove('err');

  const token = $('token').value.trim();
  const config = {
    relayUrl: $('relayUrl').value.trim(),
    allowlist: splitLines($('allowlist').value),
  };

  if (token) config.token = token;

  const result = await chrome.runtime.sendMessage({ type: 'saveConfig', config });
  button.disabled = false;

  if (!result?.ok) {
    msg.textContent = result?.error || 'Could not save the settings';
    msg.classList.add('err');
    return;
  }
  $('token').value = '';
  $('token').placeholder = 'token saved (leave blank to keep)';
  msg.classList.remove('err');
  msg.textContent = config.allowlist.length === 0 ? 'Saved. The allowlist is empty, so every command is blocked.' : 'Saved.';

  setTimeout(async () => {
    const status = await chrome.runtime.sendMessage({ type: 'getStatus' }).catch(() => null);
    renderStatus(status);
  }, 600);
});

init();
