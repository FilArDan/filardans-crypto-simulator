/* ===== Профиль: имя, аватарка, режим интерфейса, тема ===== */
// ── ПРОФИЛЬ (отображаемое имя, аватарка, режим интерфейса) ───────────────────
function initials(name) {
  return String(name || '').trim().slice(0, 2).toUpperCase() || '?';
}

function renderAvatarInto(imgEl, fallbackEl, avatarUrl, name) {
  if (!imgEl || !fallbackEl) return;
  if (avatarUrl) {
    imgEl.src = avatarUrl;
    imgEl.hidden = false;
    fallbackEl.hidden = true;
  } else {
    imgEl.hidden = true;
    fallbackEl.hidden = false;
    fallbackEl.textContent = initials(name);
  }
}

function renderProfileChip() {
  const nameEl = document.getElementById('playerName');
  if (nameEl) nameEl.textContent = myProfile.displayName;
  renderAvatarInto(
    document.getElementById('profileAvatar'),
    document.getElementById('profileAvatarFallback'),
    myProfile.avatarUrl, myProfile.displayName
  );
}

function renderProfileView() {
  const nameInput = document.getElementById('displayNameInput');
  if (nameInput) nameInput.value = myProfile.displayName;
  renderAvatarInto(
    document.getElementById('profileViewAvatar'),
    document.getElementById('profileViewAvatarFallback'),
    myProfile.avatarUrl, myProfile.displayName
  );
  document.getElementById('profileViewName').textContent  = myProfile.displayName;
  document.getElementById('profileViewLogin').textContent = `Логин: ${myUsername}`;
  document.querySelectorAll('.ui-mode-btn').forEach(b =>
    b.classList.toggle('on', b.dataset.mode === myProfile.uiMode));
}

function openProfile() {
  renderProfileView();
  document.getElementById('profileNameDone').textContent = '';
  showView('profileView');
}

document.getElementById('profileBtn')?.addEventListener('click', () => navigate('#/profile'));
document.getElementById('profileBackBtn')?.addEventListener('click', () =>
  navigate(routeBeforeProfile || tabRoute(currentTab)));

document.getElementById('profileNameForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('profileNameError');
  const done = document.getElementById('profileNameDone');
  err.textContent = done.textContent = '';
  const displayName = document.getElementById('displayNameInput').value.trim();
  const res = await api('POST', '/api/profile', { displayName });
  if (res.error) { err.textContent = res.error; return; }
  myProfile.displayName = res.displayName;
  done.textContent = 'Имя сохранено';
  renderProfileChip();
  renderProfileView();
});

document.getElementById('avatarInput')?.addEventListener('change', async e => {
  const err = document.getElementById('avatarError');
  err.textContent = '';
  const file = e.target.files[0];
  if (!file) return;
  const form = new FormData();
  form.append('avatar', file);
  const r = await fetch('/api/profile/avatar', { method: 'POST', body: form });
  const res = await r.json();
  e.target.value = '';
  if (res.error) { err.textContent = res.error; return; }
  myProfile.avatarUrl = res.avatarUrl;
  renderProfileChip();
  renderProfileView();
});

document.querySelectorAll('.ui-mode-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode;
    if (mode === myProfile.uiMode) return;
    const res = await api('POST', '/api/profile', { uiMode: mode });
    if (res.error) return;
    myProfile.uiMode = res.uiMode;
    renderProfileView(); // меняется только раздел «Рынок», из профиля не уходим
  });
});

// ── ТЕМА: кнопка в меню и переключатель в профиле ────────────────────────────
// Сохранённую тему до отрисовки ставит theme.js
function setTheme(theme) {
  setPageTheme(theme);
  try { localStorage.setItem('theme', theme); } catch (_) {}
  syncTheme();
  if (currentAsset) createChartInstance(); // цвета графиков берутся из темы
  dropDexChart();
  if (isShown('ammView')) loadDexChart();
}
function syncTheme() {
  const theme = pageTheme();
  document.getElementById('themeBtn').textContent = theme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
  document.querySelectorAll('[data-set-theme]').forEach(b => b.classList.toggle('on', b.dataset.setTheme === theme));
}
syncTheme();
document.getElementById('themeBtn').addEventListener('click', () =>
  setTheme(pageTheme() === 'dark' ? 'light' : 'dark'));
document.querySelectorAll('[data-set-theme]').forEach(b => b.addEventListener('click', () => setTheme(b.dataset.setTheme)));
