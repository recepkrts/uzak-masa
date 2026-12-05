'use strict';

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'uzak-masa-oturum';
const REFRESH_MS = 5000;

// Çerez yerine sessionStorage: çerezler aynı bilgisayardaki diğer portlara da gönderilir.
let token = sessionStorage.getItem(TOKEN_KEY);
let shown = '';
let dialogAction = null;

async function api(method, path, body) {
  let response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Sunucuya ulaşılamıyor. Docker ve uzak-masa çalışıyor mu?');
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== 'login') {
    showLogin();
    throw new Error('Oturumun süresi doldu. Yeniden giriş yap.');
  }
  if (!response.ok) throw new Error(data.error ?? 'İşlem tamamlanamadı');
  return data;
}

function notify(text, isError = false) {
  $('notice').textContent = text;
  $('notice').classList.toggle('error', isError);
  $('notice').hidden = !text;
}

function showLogin() {
  token = null;
  shown = '';
  sessionStorage.removeItem(TOKEN_KEY);
  if ($('dialog').open) $('dialog').close();
  $('rejected').replaceChildren();
  $('devices').replaceChildren();
  $('panel').hidden = $('logout').hidden = true;
  $('login').hidden = false;
  $('password').focus();
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text, className, key, onClick) {
  const node = element('button', className, text);
  node.type = 'button';
  node.dataset.key = key;
  node.addEventListener('click', onClick);
  return node;
}

function row(title, id, detail, buttons) {
  const item = element('li');
  const info = element('div', 'info');
  if (title) info.append(element('strong', '', title));
  info.append(element('code', '', id), detail);
  const actions = element('div', 'actions');
  actions.append(...buttons);
  item.append(info, actions);
  return item;
}

function openDialog({ title, id, text, name, ok, danger = false, action }) {
  $('dialog-title').textContent = title;
  $('dialog-id').textContent = id;
  $('dialog-text').textContent = text;
  $('dialog-text').hidden = !text;
  $('dialog-name-row').hidden = name === undefined;
  $('dialog-name').value = name ?? '';
  $('dialog-ok').textContent = ok;
  $('dialog-ok').className = danger ? 'danger' : '';
  $('dialog-error').hidden = true;
  dialogAction = action;
  $('dialog').showModal();
  // Kaldırma gibi işlemlerde Enter yanlışlıkla onaylamasın.
  (name === undefined ? $('dialog-cancel') : $('dialog-name')).focus();
}

function render(state) {
  const next = JSON.stringify(state);
  if (next === shown) return;
  shown = next;
  const focused = document.activeElement?.dataset?.key;

  $('rejected').replaceChildren(...state.rejected.map((d) => {
    const time = new Date(d.lastAt).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'short' });
    return row('', d.id, element('small', '', `Son deneme: ${time} · ${d.count} deneme`), [
      button('İzin ver', '', `allow ${d.id}`, () => openDialog({
        title: 'Bu cihaza izin verilsin mi?', id: d.id, name: '', ok: 'İzin ver',
        text: 'Bu kod, eklemek istediğin cihazın ekranındakiyle birebir aynı olmalı.',
        action: async (name) => {
          await api('POST', 'devices', { id: d.id, name });
          notify(`${name || d.id} eklendi. Yaklaşık 30 saniye içinde bağlanır.`);
        },
      })),
    ]);
  }));
  $('rejected-empty').hidden = state.rejected.length > 0;

  $('devices').replaceChildren(...state.devices.map((d) => {
    const status = element('small', `state${d.online ? ' online' : ''}`, d.online ? 'Çevrimiçi' : 'Çevrimdışı');
    return row(d.name, d.id, status, [
      button('Adı değiştir', 'quiet', `rename ${d.id}`, () => openDialog({
        title: 'Cihazın adını değiştir', id: d.id, text: '', name: d.name, ok: 'Kaydet',
        action: async (name) => {
          await api('POST', 'devices/rename', { id: d.id, name });
          notify('Ad kaydedildi.');
        },
      })),
      button('İzni kaldır', 'quiet', `remove ${d.id}`, () => openDialog({
        title: `${d.name || 'Bu cihazın'} ${d.name ? 'için izin' : 'izni'} kaldırılsın mı?`, id: d.id,
        ok: 'İzni kaldır', danger: true,
        text: 'Cihaz artık sunucuya bağlanamaz. Açık bir ekran bağlantısı varsa kesilmez, onu uygulamadaki “Bağlantıyı kes” düğmesiyle kapat.',
        action: async () => {
          await api('POST', 'devices/remove', { id: d.id });
          notify(`${d.name || d.id} için izin kaldırıldı.`);
        },
      })),
    ]);
  }));
  $('devices-empty').hidden = state.devices.length > 0;

  if (focused) document.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}

async function refresh() {
  if (!token) return;
  const used = token;
  const state = await api('GET', 'state');
  if (token !== used) return; // bu sırada çıkış yapıldı
  render(state);
  $('login').hidden = true;
  $('panel').hidden = $('logout').hidden = false;
}

const showError = (error) => notify(error.message, true);

/** İşlem sürerken formun düğmelerini kapatır. */
function onSubmit(form, run, fail = showError) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const buttons = [...form.querySelectorAll('button')];
    for (const b of buttons) b.disabled = true;
    try { await run(); } catch (error) { fail(error); } finally {
      for (const b of buttons) b.disabled = false;
    }
  });
}

onSubmit($('login-form'), async () => {
  const result = await api('POST', 'login', { password: $('password').value });
  token = result.token;
  sessionStorage.setItem(TOKEN_KEY, token);
  $('password').value = '';
  notify('');
  await refresh();
});

onSubmit($('add-form'), async () => {
  const name = $('add-name').value.trim();
  await api('POST', 'devices', { id: $('add-id').value, name });
  $('add-form').reset();
  notify(`${name || 'Cihaz'} eklendi. Uygulaması açıksa yaklaşık 30 saniye içinde bağlanır.`);
  await refresh();
});

onSubmit($('dialog-form'), async () => {
  await dialogAction($('dialog-name').value.trim());
  $('dialog').close();
  await refresh().catch(showError);
}, (error) => {
  if (!$('dialog').open) return showError(error);
  $('dialog-error').textContent = error.message;
  $('dialog-error').hidden = false;
});

$('dialog-cancel').addEventListener('click', () => $('dialog').close());
$('logout').addEventListener('click', async () => {
  try {
    await api('POST', 'logout');
    notify('Çıkış yapıldı.');
  } catch (error) { showError(error); }
  showLogin();
});

let refreshFailed = false;
setInterval(async () => {
  if (document.hidden || !token) return;
  try {
    await refresh();
    if (refreshFailed) notify('');
    refreshFailed = false;
  } catch (error) {
    refreshFailed = Boolean(token);
    showError(error);
  }
}, REFRESH_MS);

if (token) refresh().catch(showError); else showLogin();
