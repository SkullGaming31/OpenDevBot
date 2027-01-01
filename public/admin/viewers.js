window.ViewerManager = {
  props: { confirmAction: Function, notify: Function },
  setup(props) {
    const { ref, computed } = Vue;
    const query = ref(''), result = ref(null), viewer = ref(null), busy = ref(false), error = ref('');
    const action = ref('wallet'), delta = ref(null), item = ref(''), reason = ref('');
    const counts = computed(() => {
      const entries = new Map();
      for (const name of viewer.value?.inventory || []) entries.set(name, (entries.get(name) || 0) + 1);
      return entries;
    });
    const money = computed(() => ['wallet', 'bank'].includes(action.value));
    const before = computed(() => money.value ? viewer.value?.balance?.[action.value] ?? 0 : counts.value.get(item.value.trim()) || 0);
    const after = computed(() => before.value + (money.value ? Number(delta.value) : action.value === 'add' ? 1 : -1));
    const valid = computed(() => reason.value.trim() && Number.isSafeInteger(after.value) && after.value >= 0 &&
      (money.value ? Number.isSafeInteger(delta.value) && delta.value !== 0 : item.value.trim()));
    const duration = ms => Math.floor(ms / 3600000) + 'h ' + Math.floor(ms / 60000) % 60 + 'm ' + Math.floor(ms / 1000) % 60 + 's';
    const date = time => time ? new Date(time).toLocaleString() : 'Not recorded';
    const url = key => '/' + encodeURIComponent(key);
    async function api(path, body) {
      if (!window.adminApi) throw Error('Open Viewers in the desktop app.');
      const data = await window.adminApi.fetch('/api/v1/admin/viewers' + path, body ? { method: 'POST', body: JSON.stringify(body) } : undefined);
      if (!data || data.error) throw Error(data?.error || 'Unable to load viewers');
      return data;
    }
    async function task(fn) {
      if (busy.value) return;
      busy.value = true;
      error.value = '';
      try { await fn(); } catch (e) { error.value = e.message; }
      finally { busy.value = false; }
    }
    function reset() {
      delta.value = null;
      item.value = reason.value = '';
    }
    async function select(key) {
      viewer.value = null;
      action.value = 'wallet';
      reset();
      if (key) viewer.value = await api(url(key));
    }
    function search(page = 1) {
      return task(async () => {
        result.value = await api('?q=' + encodeURIComponent(query.value) + '&page=' + page);
        await select(result.value.items[0]?._id);
      });
    }
    function adjust() {
      return task(async () => {
        if (!valid.value) return;
        const v = viewer.value;
        const body = { userId: v.id, expected: before.value, reason: reason.value.trim(), action: action.value,
          ...(money.value ? { delta: delta.value } : { item: item.value.trim() }) };
        const label = money.value ? action.value : item.value.trim();
        if (!await props.confirmAction('Change ' + v.username + '’s ' + label + ' from ' + before.value + ' to ' + after.value + '?')) return;
        viewer.value = await api(url(v._id) + '/adjust', body);
        reset();
        props.notify('Viewer updated and adjustment logged');
      });
    }
    Vue.watch(action, reset);
    Vue.onMounted(() => search());
    return { query, result, viewer, busy, error, action, delta, item, reason, counts, money, before, after, valid, duration, date, search, adjust,
      open: key => task(() => select(key)) };
  },
  template: `
    <main class="room">
      <div class="room-row room-heading"><div><div class="room-kicker">Community</div><h2>Viewers</h2></div>
        <button class="btn btn-ghost" :disabled="busy" @click="viewer ? open(viewer._id) : search()">Reload</button>
      </div>
      <p v-if="error" role="alert">{{error}}</p>
      <p v-if="busy" role="status">Working…</p>
      <div class="room-columns">
        <aside class="panel room-card">
          <form @submit.prevent="search()">
            <label>Username or Twitch ID<input type="search" v-model="query" :disabled="busy" placeholder="Find a viewer"></label>
            <div class="room-row" style="margin-top:12px"><small>{{result?.total || 0}} profiles</small><button class="btn btn-primary" :disabled="busy">Search</button></div>
          </form>
          <div class="room-list">
            <button v-for="v in result?.items" :key="v._id" :class="{chosen:v._id===viewer?._id}" :disabled="busy" @click="open(v._id)">
              <strong>{{v.username}}</strong><small>ID {{v.id}}</small>
            </button>
          </div>
          <div v-if="result && result.total>result.limit" class="room-row">
            <button class="btn btn-ghost" :disabled="busy || result.page===1" @click="search(result.page-1)">Previous</button>
            <button class="btn btn-ghost" :disabled="busy || result.page*result.limit>=result.total" @click="search(result.page+1)">Next</button>
          </div>
        </aside>
        <div v-if="viewer" style="min-width:0">
          <section class="panel room-card">
            <div class="room-row"><h3>{{viewer.username}}</h3><small>{{viewer.roles}} · Twitch ID {{viewer.id}}</small></div>
            <p>Last seen live {{date(viewer.lastSeen)}}</p>
            <div class="room-metrics">
              <div><small>Watch time</small><strong>{{duration(viewer.watchTime || 0)}}</strong></div>
              <div v-for="key in ['wallet','bank']" :key="key"><small>{{key==='wallet'?'Wallet':'Bank'}}</small><strong>{{viewer.balance?.[key]?.toLocaleString() ?? '—'}}</strong></div>
            </div>
            <h3>Inventory</h3>
            <p v-if="!counts.size">No items recorded.</p>
            <ul v-else><li v-for="[name,count] in counts" :key="name">{{name}} × {{count}}</li></ul>
          </section>
          <fieldset class="panel room-card" :disabled="busy">
            <h3>Manual adjustment</h3>
            <form @submit.prevent="adjust">
              <div class="room-grid">
                <label>Change<select v-model="action">
                  <option value="wallet">Wallet</option><option value="bank">Bank</option>
                  <option value="add">Add one item</option><option value="remove">Remove one item</option>
                </select></label>
                <label v-if="money">Amount to add or subtract<input type="number" step="1" v-model.number="delta" placeholder="100 or -100" required></label>
                <label v-else-if="action==='add'">Item name<input v-model="item" maxlength="80" required></label>
                <label v-else>Item<select v-model="item" required><option value="">Choose item</option><option v-for="[name,count] in counts" :key="name" :value="name">{{name}} × {{count}}</option></select></label>
              </div>
              <label>Reason for audit history<input v-model="reason" maxlength="200" required></label>
              <p v-if="money && !viewer.balance">No ID-linked balance yet. A credit creates an account.</p>
              <div class="room-row room-actions">
                <strong>{{before}} → {{after}}</strong><button class="btn btn-primary" :disabled="!valid">Review change</button>
              </div>
            </form>
          </fieldset>
          <section class="panel room-card">
            <h3>Transactions and audit history</h3>
            <p>Latest 50 entries for this viewer.</p>
            <p v-if="!viewer.history.length">No entries yet.</p>
            <article v-for="(entry,i) in viewer.history" :key="i" class="viewer-entry">
              <div class="room-row"><strong>{{entry.action || entry.type}}</strong><small>{{date(entry.createdAt)}}</small></div>
              <p v-if="entry.type==='adjustment'">Admin · {{entry.item || entry.action}} {{entry.before}} → {{entry.after}} · {{entry.reason}}</p>
              <p v-else>{{entry.amount}} · {{entry.from || '—'}} → {{entry.to || '—'}}</p>
            </article>
          </section>
        </div>
        <section v-else-if="!busy" class="panel room-card"><h3>No viewer selected</h3><p>Search for a saved viewer profile. Standalone bank accounts are available in Economy.</p></section>
      </div>
    </main>`
};
