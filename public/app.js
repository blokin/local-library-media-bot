const $ = (selector, root = document) => root.querySelector(selector);

async function call(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body && JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/login') location.reload();
  if (!response.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}

function show(element, text, bad = false) {
  element.textContent = text;
  element.classList.toggle('bad', bad);
}

/** Runs an action with its button off and its result shown beside it. */
async function run(button, result, action) {
  button.disabled = true;
  show(result, 'Working...');
  try {
    show(result, await action());
  } catch (error) {
    show(result, error.message, true);
  } finally {
    button.disabled = false;
  }
}

const settingsForm = $('#settings-form');

function readForm() {
  const settings = {};
  for (const input of settingsForm.querySelectorAll('input[name], select[name]')) {
    const [group, key] = input.name.split('.');
    if (key) (settings[group] ??= {})[key] = input.value;
    else settings[group] = input.type === 'number' ? Number(input.value) : input.value;
  }
  return settings;
}

function fillForm(settings) {
  for (const input of settingsForm.querySelectorAll('input[name], select[name]')) {
    const [group, key] = input.name.split('.');
    const value = key ? settings[group][key] : settings[group];
    if (typeof value === 'boolean') {
      input.value = '';
      input.placeholder = value ? 'Saved' : '';
    } else input.value = value;
  }
}

async function refreshStatus() {
  const answer = await call('GET', '/api/status').catch(() => undefined);
  const box = $('#bot-status');
  if (!answer) return show(box, 'The app is not answering.', true);
  const { bot: status, music } = answer;
  if (music?.problem) show($('#music-status'), `${music.problem}.`, true);
  else show($('#music-status'), music ? `Songs found: ${music.songs}${music.scanning ? ' (scanning)' : ''}` : '');
  if (status.state === 'off') return show(box, 'Add a Discord bot token to start.');
  if (status.state === 'starting') return show(box, 'Signing in to Discord...');
  if (status.state === 'failed') return show(box, `${status.problem}.`, true);
  show(box, `Online as ${status.name} in ${status.servers} server${status.servers === 1 ? '' : 's'}. `);
  const link = document.createElement('a');
  link.href = status.invite;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.textContent = 'Invite it to a server';
  box.append(link);
}

async function start() {
  const { needsPassword, signedIn } = await call('GET', '/api/state');
  if (signedIn) {
    fillForm(await call('GET', '/api/settings'));
    $('#settings').hidden = false;
    await refreshStatus();
    setInterval(refreshStatus, 5000);
    return;
  }
  const form = $('#password-form');
  $('#password-intro').textContent = needsPassword
    ? 'Choose a password for this page. It needs at least 8 characters.'
    : 'Enter the password for this page.';
  form.elements.password.autocomplete = needsPassword ? 'new-password' : 'current-password';
  form.hidden = false;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run($('button', form), $('.result', form), async () => {
      await call('POST', needsPassword ? '/api/setup' : '/api/login', { password: form.elements.password.value });
      location.reload();
      return '';
    });
  });
}

for (const button of document.querySelectorAll('.test')) {
  const section = button.closest('[data-service]');
  button.addEventListener('click', () =>
    run(button, $('.result', section), async () => {
      return (await call('POST', `/api/test/${section.dataset.service}`, readForm())).message;
    }),
  );
}

settingsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void run($('#settings-form > button'), $('#save-result'), async () => {
    fillForm(await call('PUT', '/api/settings', readForm()));
    void refreshStatus();
    return 'Saved';
  });
});

$('#scan').addEventListener('click', () =>
  run($('#scan'), $('[data-service=folders] .result'), async () => {
    await call('POST', '/api/scan', {});
    void refreshStatus();
    return 'Scan started';
  }),
);

$('#logout').addEventListener('click', async () => {
  await call('POST', '/api/logout', {}).catch(() => undefined);
  location.reload();
});

void start();
