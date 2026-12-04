const STARTUP_RETRY_DELAY_MS = 10_000;
const MAX_STARTUP_RETRIES = 8;
let startupRetryCount = 0;
let startupRetryTimer = null;

// Prefer the saved admin token, falling back to the current input field.
async function getToken() {
  const stored = localStorage.getItem('adminToken');
  return stored || document.getElementById('token').value.trim();
}

function setToken(v) {
  localStorage.setItem('adminToken', v);
  document.getElementById('token').value = v;
}

// Keep API timestamps readable while leaving malformed values visible for diagnosis.
function formatDate(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleString(); } catch (e) { return String(iso); }
}

async function fetchSubs() {
  const token = await getToken();
  const res = await fetch('/api/v1/admin/eventsubs', { headers: { 'x-admin-token': token } });
  if (!res.ok) throw new Error('Failed to fetch subscriptions: ' + res.statusText);
  return res.json();
}

// Build table cells with textContent so API values are rendered as plain text.
function renderItems(items) {
  const tbody = document.querySelector('#items tbody');
  tbody.innerHTML = '';
  for (const it of items) {
    const tr = document.createElement('tr');
    const idTd = document.createElement('td'); idTd.textContent = it.subscriptionId; tr.appendChild(idTd);
    const userTd = document.createElement('td'); userTd.textContent = it.authUserId; tr.appendChild(userTd);
    const presentTd = document.createElement('td'); presentTd.textContent = it.present ? 'yes' : 'no'; presentTd.className = it.present ? 'status-up' : 'status-down'; tr.appendChild(presentTd);
    const retryTd = document.createElement('td'); retryTd.textContent = it.retryStatus || 'none'; tr.appendChild(retryTd);
    const attemptsTd = document.createElement('td'); attemptsTd.textContent = String(it.attempts || 0); tr.appendChild(attemptsTd);
    const lastTd = document.createElement('td'); lastTd.textContent = it.lastError || ''; tr.appendChild(lastTd);
    const nextTd = document.createElement('td'); nextTd.textContent = formatDate(it.nextRetryAt); tr.appendChild(nextTd);
    tbody.appendChild(tr);
  }
}

// Poll briefly after startup because EventSub subscriptions may be created after the page loads.
function scheduleStartupRetry() {
  if (startupRetryTimer || startupRetryCount >= MAX_STARTUP_RETRIES) return false;
  startupRetryTimer = setTimeout(() => {
    startupRetryTimer = null;
    startupRetryCount += 1;
    refresh();
  }, STARTUP_RETRY_DELAY_MS);
  return true;
}

async function refresh() {
  try {
    const data = await fetchSubs();
    const items = data.items || [];
    const total = Number(data.total) || 0;
    document.getElementById('summary').textContent = `Total: ${total}`;
    renderItems(items);
    if (total > 0) {
      if (startupRetryTimer) clearTimeout(startupRetryTimer);
      startupRetryTimer = null;
      startupRetryCount = 0;
    } else if (scheduleStartupRetry()) {
      document.getElementById('summary').textContent = 'Total: 0 — checking again for startup subscriptions…';
    } else {
      document.getElementById('summary').textContent = 'Total: 0 — no subscriptions found yet. Use Refresh to check again.';
    }
  } catch (e) {
    document.getElementById('summary').textContent = 'Error: ' + e.message;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const saved = localStorage.getItem('adminToken');
  if (saved) document.getElementById('token').value = saved;
  document.getElementById('saveToken').addEventListener('click', () => setToken(document.getElementById('token').value.trim()));
  document.getElementById('refresh').addEventListener('click', () => refresh());
  refresh();
});