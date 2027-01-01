window.Management = {
  props: { page: String, isCommand: Boolean, confirmAction: Function, notify: Function },
  setup(props) {
    const { ref, computed, onMounted } = Vue;
    const api = window.adminApi;
    const endpoint = '/api/v1/admin/control-room';
    const config = ref(null), builtins = ref([]), stats = ref([]), sessions = ref([]);
    const busy = ref(false), error = ref(''), query = ref(''), selected = ref(''), draft = ref(null);
    const aliases = ref(''), blocked = ref(''), notice = ref('');
    const backups = ref(null), schedule = ref(null);
    const latest = computed(() => backups.value?.rows.find(row => row.valid));
    async function refreshBackups(resetDraft) {
      const result = await api.roomFiles('status');
      backups.value = result;
      if (resetDraft) schedule.value = { ...result.settings };
    }
    const editing = ['Built-in Commands', 'Custom Commands'].includes(props.page);
    const economy = ref(null), periodDays = ref(7);
    const activity = computed(() => economy.value?.periods.find(p => p.days === periodDays.value));
    const categoryNames = { deposit: 'Deposits', withdraw: 'Withdrawals', transfer: 'Transfers', purchase: 'Purchases', reward: 'Rewards', other: 'Other' };
    const readOnly = ['Economy Analytics', 'Connection Health', 'Session Analytics', 'Usage Statistics', 'Backup and Restore'].includes(props.page);
    const health = ref(null);
    const services = computed(() => {
      if (!health.value) return [];
      const { chat, events, database, discord } = health.value;
      const sockets = events.total && events.connected === events.total;
      const last = discord.last;
      return [
        ['Twitch IRC', !chat.enabled ? 'Disabled' : chat.connected ? 'Connected' : 'Disconnected',
          chat.drops + ' disconnects', chat.enabled ? chat.connected : null],
        ['EventSub', !events.enabled ? 'Disabled' : sockets ? 'Connected' : events.connected ? 'Partial' : 'No connection',
          events.connected + ' of ' + events.total + ' sockets · ' + events.drops + ' disconnects', events.enabled ? !!sockets : null],
        ['Discord activity', discord.paused ? 'Paused' : !discord.configured ? 'Not configured' :
          !last ? 'No attempts' : last.success ? 'Last send succeeded' : 'Last send failed',
          last ? date(last.at) + ' · ' + discord.failures + ' consecutive failures' : 'No delivery recorded this session',
          discord.paused || !discord.configured || !last ? null : last.success],
        ['SQLite', database.readable ? 'Readable' : 'Read failed', 'Local account metadata', database.readable],
      ];
    });
    const openLogs = () => window.logsApi.openWindow();
    const custom = props.page === 'Custom Commands';
    const templates = ref([]);
    const events = { follow: 'Follow', subscription: 'Subscription', resub: 'Resubscription', gift: 'Gift subscriptions', raid: 'Incoming raid', bits: 'Bits' };
    const tokens = { subscription: '{tier}', resub: '{months}', gift: '{amount}', raid: '{viewers}', bits: '{bits}' };
    const labels = { reward: 'Chatter reward per cycle', minBet: 'Minimum wager', maxBet: 'Maximum wager (0 for unlimited)', winPercent: 'Win chance (%)', multiplier: 'Gross payout multiplier' };
    const bonuses = { subscriberMultiplier: 'Subscriber', vipMultiplier: 'VIP', moderatorMultiplier: 'Moderator' };
    function payout(factor) {
      return Math.floor(config.value.economy.reward * Math.round(factor * 10) / 10).toLocaleString();
    }
    let revision = 0, defaults;
    const all = computed(() => {
      const rules = config.value?.rules || [];
      return builtins.value.map(b => ({ ...b, ...rules.find(r => r.id === b.id) }))
        .concat(rules.filter(r => r.id.startsWith('custom:'))).sort((a,b) => a.name.localeCompare(b.name));
    });
    const category = ref(''), state = ref(''), audience = ref(''), previews = ref([]);
    const collection = computed(() => all.value.filter(r => custom === r.id.startsWith('custom:')));
    const categories = computed(() => [...new Set(collection.value.map(r => r.category || 'Uncategorized'))].sort());
    const list = computed(() => collection.value.filter(r =>
      (!category.value || (r.category || 'Uncategorized') === category.value) &&
      (!state.value || (state.value === 'live' ? r.liveOnly : r.enabled === (state.value === 'on'))) &&
      (!audience.value || r.permission === audience.value) &&
      [r.name, ...r.aliases, r.description || '', r.response, ...(r.alternatives || [])]
        .some(n => n.toLowerCase().includes(query.value.trim().toLowerCase().replace(/^!/, '')))));
    function clearFilters() {
      query.value = state.value = category.value = audience.value = '';
    }
    Vue.watch(draft, () => { previews.value = []; }, { deep: true });
    const base = computed(() => builtins.value.find(b => b.id === selected.value));
    const usage = computed(() => all.value.map(rule => ({ ...rule, ...stats.value.find(s => s.id === rule.id) }))
      .sort((a,b) => (b.uses || 0) - (a.uses || 0)));
    function edit(rule) {
      error.value = '';
      selected.value = rule.id;
      draft.value = JSON.parse(JSON.stringify(rule));
      if (custom) draft.value.alternatives ||= [];
      aliases.value = rule.aliases.join(', ');
    }
    function add() {
      edit({ id: 'custom:' + crypto.randomUUID(), name: '', aliases: [], response: '', enabled: true, liveOnly: false,
        userSeconds: 0, globalSeconds: 0, permission: 'everyone' });
    }
    function duplicate() {
      const source = draft.value;
      const taken = new Set(all.value.flatMap(r => [r.name, ...r.aliases]));
      let n = 1, name;
      do {
        const suffix = n === 1 ? '-copy' : '-copy-' + n;
        name = source.name.slice(0, 40 - suffix.length) + suffix;
        n++;
      } while (taken.has(name));
      edit({ ...source, name, id: 'custom:' + crypto.randomUUID(), aliases: [] });
    }
    function commandAction(action) {
      return task(async () => {
        if (action === 'preview') {
          previews.value = await api.command(action, [draft.value.response, ...draft.value.alternatives]);
        } else if (action === 'import') {
          const rule = await api.command(action);
          if (rule) {
            edit(rule);
            props.notify('Imported as a draft. Review before saving.');
          }
        } else if (await api.command(action, selected.value)) props.notify('Saved command exported');
      });
    }
    function useTemplate(event) {
      const template = templates.value.find(t => t.name === event.target.value);
      event.target.value = '';
      if (!template) return;
      add();
      draft.value.name = template.name;
      draft.value.response = template.response;
      draft.value.userSeconds = template.userSeconds;
      aliases.value = template.aliases.join(', ');
    }
    async function task(fn) {
      if (busy.value) return;
      busy.value = true;
      error.value = '';
      try { await fn(); }
      catch (e) { error.value = e.message || String(e); }
      finally { busy.value = false; }
    }
    function accept(data) {
      if (!data?.config) throw Error(data?.error || 'Could not load settings.');
      revision = data.revision;
      config.value = data.config;
      blocked.value = data.config.moderation.blocked.join('\n');
    }
    function load() {
      return task(async () => {
        if (!api) throw Error('Open this page in the desktop app.');
        if (props.page === 'Connection Health') {
          health.value = await api.roomFiles('health');
          return;
        }
        if (props.page === 'Economy Analytics') {
          economy.value = await api.fetch(endpoint + '/economy-analytics');
          return;
        }
        if (props.page === 'Session Analytics') {
          sessions.value = await api.roomFiles('sessions');
          return;
        }
        if (props.page === 'Backup and Restore') return refreshBackups(true);
        const result = await api.fetch(endpoint);
        accept(result);
        builtins.value = result.builtins;
        templates.value = result.templates || [];
        defaults = result.defaults;
        stats.value = result.usage;
        if (editing) {
          clearFilters();
          if (list.value.length) edit(list.value[0]);
          else add();
        }
      });
    }
    const split = (s, separator) => s.split(separator).map(v => v.trim()).filter(Boolean);
    function save(mode = 'save') {
      return task(async () => {
        const next = JSON.parse(JSON.stringify(config.value));
        if (editing) {
          next.rules = next.rules.filter(r => r.id !== selected.value);
          if (mode === 'save') next.rules.push({ ...draft.value, name: draft.value.name.trim().toLowerCase().replace(/^!/, ''),
            aliases: split(aliases.value.toLowerCase(), ',').map(a => a.replace(/^!/, '')) });
        }
        if (props.page === 'Moderation') next.moderation.blocked = split(blocked.value, '\n');
        const result = await api.fetch(endpoint, { method: 'PUT', body: JSON.stringify({ revision, config: next }) });
        accept(result);
        props.notify('Saved ' + props.page);
        if (editing) {
          clearFilters();
          const current = all.value.find(r => r.id === selected.value) || list.value[0];
          if (current) edit(current); else add();
        }
      });
    }
    async function remove() {
      if (await props.confirmAction(base.value ? 'Restore this command’s built-in defaults?' : 'Delete this custom command?')) await save('remove');
    }
    function files(action, name) {
      return task(async () => {
        notice.value = '';
        const result = await api.roomFiles(action, action === 'configure' ? { ...schedule.value } : name);
        if (result) {
          notice.value = result;
          if (action === 'configure' || action === 'delete') await refreshBackups(action === 'configure');
          if (action === 'restore' || action === 'restoreAuto') {
            await props.confirmAction(result + ' Reload the dashboard to refresh restored settings?') && location.reload();
          }
        }
      });
    }
    function reset() {
      const key = { 'Event Responses': 'events', Moderation: 'moderation', 'Economy Rules': 'economy' }[props.page];
      if (key) config.value[key] = JSON.parse(JSON.stringify(defaults[key]));
      if (key === 'moderation') blocked.value = '';
    }
    const date = v => new Date(v).toLocaleString();
    const chart = s => s.series.map((v,i) => (i * 400 / Math.max(1, s.series.length - 1)) + ',' + (72 - 68 * v / Math.max(1,s.peak))).join(' ');
    let refresh;
    onMounted(() => {
      load();
      if (props.page === 'Connection Health') refresh = setInterval(() => {
        if (!document.hidden) load();
      }, 10000);
    });
    Vue.onUnmounted(() => clearInterval(refresh));
    return { economy, periodDays, activity, categoryNames, health, services, openLogs, backups, schedule, latest, config, editing, readOnly, custom, list, base, selected, draft, aliases, blocked, busy, error, query,
      usage, sessions, events, tokens, labels, notice, load, edit, add, templates, useTemplate, save, remove, files, reset, date, chart,
      collection, categories, category, state, audience, clearFilters, duplicate, commandAction, previews, bonuses, payout };
  },
  template: `
    <main class="room">
      <div class="room-row room-heading">
        <div><div class="room-kicker">{{ isCommand ? 'Commands' : 'Settings' }}</div><h2>{{page}}</h2></div>
        <button class="btn btn-ghost" :disabled="busy" @click="load">Reload</button>
        <button v-if="custom" class="btn btn-ghost" :disabled="busy" @click="commandAction('import')">Import command</button>
        <button v-if="custom" class="btn btn-primary" :disabled="busy" @click="add">+ New command</button>
      </div>
      <p v-if="error" role="alert">{{error}}</p>
      <p v-if="busy && !health" role="status">Working…</p>
      <template v-if="page === 'Connection Health' && health">
        <p>Last reading {{date(health.at)}} · Refreshes every 10 seconds while visible</p>
        <div class="room-grid service-health">
          <section class="panel room-card" v-for="[name,state,detail,ok] in services" :key="name">
            <small>{{name}}</small>
            <strong><i class="status-dot" :class="{up:ok === true, down:ok === false}"></i>{{state}}</strong>
            <small>{{detail}}</small>
          </section>
        </div>
        <section class="panel room-card">
          <h3>Desktop resources</h3>
          <div class="room-metrics">
            <div><small>Running time</small><strong>{{Math.floor(health.resources.uptime/3600)}}h {{Math.floor(health.resources.uptime/60)%60}}m</strong></div>
            <div><small>Desktop CPU</small><strong>{{health.resources.cpu}}%</strong></div>
            <div><small>Desktop memory</small><strong>{{health.resources.desktopMiB}} MiB</strong></div>
            <div><small>Main process heap</small><strong>{{health.resources.heapMiB}} MiB</strong></div>
          </div>
          <h3>Twitch authorization</h3>
          <p>Expiry estimates use saved token times. This page does not validate or refresh tokens.</p>
          <p v-if="!health.database.readable">Account data unavailable.</p>
          <p v-else-if="!health.database.accounts.length">No linked accounts. Open Settings → Twitch Accounts to connect.</p>
          <table v-else><thead><tr><th>Account</th><th>Role</th><th>Estimated expiry</th><th>Time status</th></tr></thead>
            <tbody><tr v-for="(a,i) in health.database.accounts" :key="i"><td>{{a.login}}</td><td>{{a.role}}</td><td>{{a.expires ? date(a.expires) : '—'}}</td><td>{{a.state}}</td></tr></tbody>
          </table>
        </section>
        <section class="panel room-card">
          <div class="room-row"><h3>Recent warnings and errors</h3><button class="btn btn-ghost" @click="openLogs">Open logs</button></div>
          <p v-if="!health.issues.length">No warnings or errors in recent logs.</p>
          <div v-for="(issue,i) in health.issues" :key="i" class="room-row health-issue">
            <strong>{{issue.source}}</strong><span>{{issue.level === 'warn' ? 'Warning' : 'Error'}}</span><small>{{date(issue.timestamp)}}</small>
          </div>
        </section>
      </template>
      <section v-if="page === 'Backup and Restore'" class="panel room-card">
        <p v-if="notice" role="status">{{notice}}</p>
        <template v-if="backups && schedule">
          <div class="room-row">
            <h3>Automatic backups</h3>
            <button class="btn btn-ghost" :disabled="busy" @click="files('folder')">Open backup folder</button>
          </div>
          <p v-if="backups.warning" role="alert">{{backups.warning}}</p>
          <p>Latest verified backup · {{ latest ? date(latest.created) : 'None' }}</p>
          <p>Next scheduled backup · {{ backups.next ? date(backups.next) : 'Off' }}</p>
          <form @submit.prevent="files('configure')">
            <div class="room-grid">
              <label><input type="checkbox" v-model="schedule.enabled"> Enable automatic backups</label>
              <label><input type="checkbox" v-model="schedule.startup" :disabled="!schedule.enabled"> On startup</label>
              <label><input type="checkbox" v-model="schedule.shutdown" :disabled="!schedule.enabled"> On shutdown</label>
              <label>Interval in hours<input type="number" min="1" max="168" required v-model.number="schedule.hours"></label>
              <label>Backups to keep<input type="number" min="1" max="100" required v-model.number="schedule.keep"></label>
            </div>
            <button class="btn btn-primary" :disabled="busy">Save schedule</button>
          </form>
          <hr><h3>Automatic backup history</h3>
          <p>Reload for the latest files. Restore only while offline with no active games. A recovery copy is saved first.</p>
          <p v-if="!backups.rows.length">No automatic backups yet.</p>
          <div class="room-row backup-entry" v-for="row in backups.rows" :key="row.name">
            <div><strong>{{date(row.created)}} · {{row.trigger}}</strong>
              <div v-if="row.valid">{{row.size.toLocaleString()}} bytes · {{row.viewers}} viewers · {{row.rules}} command rules</div>
              <div v-else role="alert">Cannot verify this file. Restore disabled.</div>
            </div>
            <button class="btn btn-ghost" :disabled="busy || !row.valid" @click="files('restoreAuto', row.name)">Restore</button>
            <button class="btn btn-ghost" :disabled="busy" @click="files('delete', row.name)">Delete</button>
          </div>
          <hr>
        </template>
        <h3>Local backup</h3>
        <p>Save your commands, settings, timers, follow messages, event replies, economy rules, viewer profiles, inventory, wallets and bank balances as JSON.</p>
        <p>Keep this file private. It contains viewer data and message templates. Connected account tokens, webhook credentials, logs and usage counts are excluded.</p>
        <button class="btn btn-primary" :disabled="busy" @click="files('export')">Save backup</button>
        <hr><h3>Restore from a file</h3>
        <p>Only restore trusted files while offline with no games in progress. Review the profile and account counts before replacing current data. A recovery copy is saved automatically.</p>
        <button class="btn btn-ghost" :disabled="busy" @click="files('restore')">Choose backup…</button>
      </section>
      <template v-else-if="page === 'Economy Analytics' && economy">
        <section class="panel room-card economy-summary">
          <div class="room-row"><h3>Currency in circulation</h3><small>As of {{date(economy.at)}}</small></div>
          <div class="economy-total">{{economy.total.toLocaleString()}} {{economy.currency}}</div>
          <div v-if="economy.total > 0" class="economy-split" aria-hidden="true"><div :style="{width: 100 * economy.wallet / economy.total + '%'}"></div></div>
          <div class="room-metrics">
            <div>In wallets<strong>{{economy.wallet.toLocaleString()}}</strong></div>
            <div>In banks<strong>{{economy.bank.toLocaleString()}}</strong></div>
            <div>Funded accounts<strong>{{economy.funded.toLocaleString()}} / {{economy.accounts.toLocaleString()}}</strong></div>
          </div>
        </section>
        <section class="panel room-card">
          <div class="room-row">
            <h3>Transaction log</h3>
            <select aria-label="Transaction period" v-model.number="periodDays">
              <option value="1">Last 24 hours</option><option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option><option value="0">All time</option>
            </select>
          </div>
          <p v-if="!activity.entries">No transactions logged in this period.</p>
          <template v-else>
            <p>{{activity.entries.toLocaleString()}} log entries · Amounts in {{economy.currency}}</p>
            <table class="economy-table">
              <thead><tr><th>Type</th><th>Entries</th><th>Total amount</th><th>Average</th></tr></thead>
              <tbody><tr v-for="group in activity.groups" :key="group.type">
                <th scope="row">{{categoryNames[group.type]}}</th>
                <td>{{group.count.toLocaleString()}}</td><td>{{group.amount.toLocaleString()}}</td>
                <td>{{(group.amount / group.count).toLocaleString(undefined, { maximumFractionDigits: 2 })}}</td>
              </tr></tbody>
            </table>
          </template>
          <p>Transfers also create deposit and withdrawal entries. Some wallet changes have no log entry. Circulation uses current balances and stays the same when you change the period.</p>
        </section>
      </template>
      <template v-else-if="page === 'Session Analytics'">
        <p>Latest 20 desktop sessions · sampled once per minute. Memory totals can include shared pages.</p>
        <p v-if="!busy && !sessions.length">No session readings available yet.</p>
        <section class="panel room-card" v-for="s in sessions" :key="s.start">
          <div class="room-row"><h3>{{date(s.start)}}</h3><span class="room-badge">{{s.last.event === 'shutdown' ? 'Closed' : 'No shutdown recorded'}}</span></div>
          <div class="room-metrics">
            <div v-for="(v,k) in {Minutes:Math.floor(s.last.elapsedSeconds/60),'Peak desktop MiB':s.peak,'Peak heap MiB':s.last.peakHeapMiB,Warnings:s.last.warnings,Errors:s.last.errors,'Chat drops':s.last.state?.chatDisconnects,'EventSub drops':s.last.state?.eventSubDisconnects}" :key="k"><small>{{k}}</small><strong>{{v ?? '—'}}</strong></div>
          </div>
          <svg v-if="s.series.length > 1" viewBox="0 0 400 76" preserveAspectRatio="none" role="img" aria-label="Desktop memory over time"><polyline :points="chart(s)" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
          <small>Last reading {{date(s.last.timestamp)}} · {{s.last.desktopMiB}} MiB desktop · {{s.last.samples}} samples · {{s.last.writeFailures}} write failures</small>
        </section>
      </template>
      <section v-else-if="config && page === 'Usage Statistics'" class="panel room-card">
        <p>Command invocations since tracking began. Aliases share their command’s count.</p>
        <table><thead><tr><th>Command</th><th>Uses</th><th>Last used</th></tr></thead>
        <tbody><tr v-for="r in usage" :key="r.id"><td>!{{r.name}}</td><td>{{r.uses || 0}}</td><td>{{r.last_used ? date(r.last_used) : '—'}}</td></tr></tbody></table>
      </section>
      <div v-else-if="config && editing" class="room-columns">
        <aside class="panel room-card">
          <label v-if="custom && templates.length" style="display:block;margin-bottom:16px">New from template
            <select :disabled="busy" @change="useTemplate">
              <option value="">Choose a game message…</option>
              <option v-for="t in templates" :key="t.name" :value="t.name">{{t.label}}</option>
            </select>
          </label>
          <input v-model="query" type="search" placeholder="Search commands and text" aria-label="Find command or alias">
          <select v-model="category" aria-label="Filter by category">
            <option value="">All categories</option><option v-for="c in categories" :key="c">{{c}}</option>
          </select>
          <select v-model="state" aria-label="Filter by status">
            <option value="">All statuses</option><option value="on">Enabled</option><option value="off">Disabled</option><option value="live">Live only</option>
          </select>
          <select v-model="audience" aria-label="Filter by audience">
            <option value="">All audiences</option><option value="everyone">Everyone</option><option value="staff">Staff and editors</option><option value="broadcaster">Broadcaster only</option>
          </select>
          <div class="room-row command-count"><small>{{list.length}} of {{collection.length}} commands</small>
            <button v-if="query || category || state || audience" class="btn btn-ghost" @click="clearFilters">Clear filters</button>
          </div>
          <div class="room-list">
            <button v-for="r in list" :key="r.id" :disabled="busy" :class="{chosen:r.id===selected}" @click="edit(r)">
              <strong>!{{r.name}}</strong><small v-if="!r.enabled">Off</small>
              <small v-if="r.aliases.length">{{r.aliases.join(', ')}}</small>
            </button>
            <p v-if="!list.length">{{collection.length ? 'No matches' : 'No saved commands'}}</p>
          </div>
        </aside>
        <fieldset v-if="draft" :disabled="busy" class="panel room-card">
          <div class="room-row"><h3>{{draft.name ? '!' + draft.name : 'New command'}}</h3><label><input type="checkbox" v-model="draft.enabled"> Enabled</label></div>
          <p v-if="base">{{base.category}} · {{base.description}} <strong v-if="base.devOnly">Developer restrictions apply.</strong></p>
          <div class="room-grid">
            <label>Command name<input v-model="draft.name" maxlength="40" placeholder="welcome"></label>
            <label>Aliases, comma separated<input v-model="aliases" placeholder="hello, hi"></label>
            <label v-if="custom">Category<input v-model="draft.category" maxlength="32" list="room-categories" placeholder="Uncategorized"></label>
            <datalist id="room-categories"><option v-for="c in categories" :key="c" :value="c"></option></datalist>
          </div>
          <template v-if="!base">
            <label>Chat response<textarea v-model="draft.response" rows="3" placeholder="Welcome {user} to {broadcaster}’s channel!"></textarea></label>
            <small>{user} · {broadcaster} · {target} · {game} · {uptime} · {count} · {randomViewer}</small>
            <div v-for="(_,i) in draft.alternatives" :key="i" class="command-alternative">
              <label>Response {{i+2}}<textarea v-model="draft.alternatives[i]" rows="2"></textarea></label>
              <button class="btn btn-ghost" @click="draft.alternatives.splice(i,1)">Remove response {{i+2}}</button>
            </div>
            <p>One reply is picked at random per use. Each reply must fit on one line within 450 UTF-8 bytes.</p>
            <div class="room-row">
              <button class="btn btn-ghost" :disabled="draft.alternatives.length>=4" @click="draft.alternatives.push('')">+ Add response</button>
              <button class="btn btn-ghost" :disabled="!draft.response" @click="commandAction('preview')">Preview replies</button>
            </div>
            <div v-if="previews.length" class="command-preview" role="status">
              <strong>Local preview · Sample data only</strong>
              <ol><li v-for="(reply,i) in previews" :key="i">{{reply || 'Empty response'}}</li></ol>
            </div>
          </template>
          <div class="room-grid">
            <label>Who can use it<select v-model="draft.permission"><option v-if="base?.permission !== 'staff'" value="everyone">Everyone</option><option value="staff">Staff and editors</option><option value="broadcaster">Broadcaster only</option></select></label>
            <label><input type="checkbox" v-model="draft.liveOnly"> Live only</label>
            <label>User cooldown (seconds)<input type="number" step="0.001" min="0" v-model.number="draft.userSeconds"></label>
            <label>Global cooldown (seconds)<input type="number" step="0.001" min="0" v-model.number="draft.globalSeconds"></label>
          </div>
          <small>Zero disables a cooldown. Built-in permission checks still apply.</small>
          <div class="room-row room-actions">
            <button class="btn btn-primary" @click="save()">Save command</button>
            <button v-if="custom && draft.name" class="btn btn-ghost" @click="duplicate">Duplicate</button>
            <button v-if="custom && config.rules.some(r=>r.id===selected)" class="btn btn-ghost" @click="commandAction('export')">Export saved version</button>
            <button v-if="base || config.rules.some(r=>r.id===selected)" class="btn btn-ghost" @click="remove">{{base ? 'Reset to defaults' : 'Delete command'}}</button>
          </div>
        </fieldset>
      </div>
      <fieldset v-else-if="config && !readOnly" class="panel room-card" :disabled="busy">
        <template v-if="page === 'Timers'">
          <label><input type="checkbox" v-model="config.social"> Keep the existing live social reminders every 10 minutes</label>
          <p>Scheduled messages go to the configured broadcaster. Use {broadcaster} for their login.</p>
          <div class="room-timer" v-for="(timer,i) in config.timers" :key="i">
            <label>Message<input v-model="timer.message"></label>
            <label>Minutes<input type="number" min="1" max="1440" v-model.number="timer.minutes"></label>
            <label><input type="checkbox" v-model="timer.liveOnly"> Live only</label>
            <label><input type="checkbox" v-model="timer.enabled"> On</label>
            <button class="btn btn-ghost" @click="config.timers.splice(i,1)">Remove</button>
          </div>
          <button class="btn btn-ghost" @click="config.timers.push({message:'',minutes:15,liveOnly:true,enabled:true})">+ Add timer</button>
        </template>
        <template v-if="page === 'Event Responses'">
          <p>Customize Twitch chat replies. Leave a message blank for the original response. Discord delivery is independent. The existing 50-bit minimum still applies.</p>
          <div v-for="(label,key) in events" :key="key" class="room-event">
            <label><input type="checkbox" v-model="config.events[key].enabled"> {{label}}</label>
            <input :aria-label="label + ' reply'" v-model="config.events[key].message" placeholder="Default response">
            <small>{user} {broadcaster} {{tokens[key]}}</small>
          </div>
        </template>
        <template v-if="page === 'Moderation'">
          <p>These rules apply to incoming chat in addition to existing moderation. Broadcasters and moderators are always exempt.</p>
          <label>Blocked phrases, one per line<textarea rows="5" v-model="blocked"></textarea></label>
          <div class="room-grid">
            <label>Repeated identical messages within 10 seconds (0 off)<input type="number" min="0" max="20" v-model.number="config.moderation.repeatLimit"></label>
            <label>Action<select v-model="config.moderation.action"><option value="ignore">Ignore message</option><option value="delete">Delete message</option></select></label>
            <label><input type="checkbox" v-model="config.moderation.exemptSubscribers"> Exempt subscribers</label>
            <label><input type="checkbox" v-model="config.moderation.exemptVips"> Exempt VIPs</label>
          </div>
        </template>
        <template v-if="page === 'Economy Rules'">
          <p>Set live chatter and Check In rewards and !gamble rules. Manage general command cooldowns under Commands. A multiplier of 2 returns twice the stake on a win.</p>
          <div class="room-grid"><label v-for="(label,k) in labels" :key="k">{{label}}<input type="number" min="0" v-model.number="config.economy[k]"></label></div>
          <hr><h3>Check In rewards</h3>
          <div class="room-grid">
            <label>Base reward<input type="number" min="1" max="1000000" v-model.number="config.economy.checkIn"></label>
            <label>Bonus per extra day<input type="number" min="0" max="1000000" v-model.number="config.economy.checkInBonus"></label>
            <label>Day bonus stops growing<input type="number" min="2" max="365" v-model.number="config.economy.checkInCapDays"></label>
          </div>
          <p>Each Twitch Check In pays the base reward. The first redemption each UTC day adds a bonus for consecutive days. Missing a day resets the streak. Set the bonus to 0 to disable it.</p>
          <p v-if="config.economy.checkInBonus > 0">Maximum first redemption of the day: {{config.economy.checkIn + config.economy.checkInBonus * (config.economy.checkInCapDays - 1)}}</p>
          <hr><h3>!beg rewards</h3>
          <div class="room-grid">
            <label>Hours between attempts<input type="number" min="1" max="168" v-model.number="config.economy.begHours"></label>
            <label>Win chance (%)<input type="number" min="0" max="100" v-model.number="config.economy.begChance"></label>
            <label>Minimum payout<input type="number" min="1" max="1000000" v-model.number="config.economy.begMin"></label>
            <label>Maximum payout<input type="number" min="1" max="1000000" v-model.number="config.economy.begMax"></label>
          </div>
          <p>Every attempt starts this cooldown, win or lose. Set both payouts to the same value for a fixed reward.</p>
          <hr><h3>Live chatter rewards</h3>
          <div class="room-grid">
            <label>Interval in seconds<input type="number" min="30" max="3600" step="30" v-model.number="config.economy.rewardSeconds"></label>
            <label v-for="(name,key) in bonuses" :key="key">{{name}} multiplier
              <input type="number" min="1" max="10" step="0.1" v-model.number="config.economy[key]">
              <small>{{payout(config.economy[key])}} per cycle</small>
            </label>
          </div>
          <p>Choose 30–3600 seconds in 30-second steps. Multipliers range from 1× to 10×. Only the highest eligible bonus applies. Fractional rewards round down.</p>
          <p>Set a role to 1× to skip its Twitch lookup. If Twitch cannot verify a role, the viewer still receives the base reward or another verified bonus.</p>
        </template>
        <div class="room-row room-actions"><button class="btn btn-primary" @click="save()">Save changes</button>
        <button v-if="page !== 'Timers'" class="btn btn-ghost" @click="reset">Load defaults</button></div>
      </fieldset>
    </main>`
};
