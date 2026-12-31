window.Management = {
  props: { page: String, isCommand: Boolean, confirmAction: Function, notify: Function },
  setup(props) {
    const { ref, computed, onMounted } = Vue;
    const api = window.adminApi;
    const endpoint = '/api/v1/admin/control-room';
    const config = ref(null), builtins = ref([]), stats = ref([]), sessions = ref([]);
    const busy = ref(false), error = ref(''), query = ref(''), selected = ref(''), draft = ref(null);
    const aliases = ref(''), blocked = ref(''), notice = ref('');
    const editing = ['Built-in Commands', 'Custom Commands'].includes(props.page);
    const readOnly = ['Session Analytics', 'Usage Statistics', 'Backup and Restore'].includes(props.page);
    const custom = props.page === 'Custom Commands';
    const templates = ref([]);
    const events = { follow: 'Follow', subscription: 'Subscription', resub: 'Resubscription', gift: 'Gift subscriptions', raid: 'Incoming raid', bits: 'Bits' };
    const tokens = { subscription: '{tier}', resub: '{months}', gift: '{amount}', raid: '{viewers}', bits: '{bits}' };
    const labels = { reward: 'Chatter reward per cycle', checkIn: 'Check In redemption reward', minBet: 'Minimum wager', maxBet: 'Maximum wager (0 for unlimited)', winPercent: 'Win chance (%)', multiplier: 'Gross payout multiplier' };
    let revision = 0, defaults;
    const all = computed(() => {
      const rules = config.value?.rules || [];
      return builtins.value.map(b => rules.find(r => r.id === b.id) || b)
        .concat(rules.filter(r => r.id.startsWith('custom:'))).sort((a,b) => a.name.localeCompare(b.name));
    });
    const list = computed(() => all.value.filter(r =>
      custom === r.id.startsWith('custom:') &&
      [r.name, ...r.aliases].some(n => n.includes(query.value.toLowerCase().replace(/^!/, '')))));
    const base = computed(() => builtins.value.find(b => b.id === selected.value));
    const usage = computed(() => all.value.map(rule => ({ ...rule, ...stats.value.find(s => s.id === rule.id) }))
      .sort((a,b) => (b.uses || 0) - (a.uses || 0)));
    function edit(rule) {
      error.value = '';
      selected.value = rule.id;
      draft.value = JSON.parse(JSON.stringify(rule));
      aliases.value = rule.aliases.join(', ');
    }
    function add() {
      edit({ id: 'custom:' + crypto.randomUUID(), name: '', aliases: [], response: '', enabled: true, liveOnly: false,
        userSeconds: 0, globalSeconds: 0, permission: 'everyone' });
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
        if (props.page === 'Session Analytics') {
          sessions.value = await api.roomFiles('sessions');
          return;
        }
        if (props.page === 'Backup and Restore') return;
        const result = await api.fetch(endpoint);
        accept(result);
        builtins.value = result.builtins;
        templates.value = result.templates || [];
        defaults = result.defaults;
        stats.value = result.usage;
        if (editing) {
          query.value = '';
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
          query.value = '';
          const current = all.value.find(r => r.id === selected.value) || list.value[0];
          if (current) edit(current); else add();
        }
      });
    }
    async function remove() {
      if (await props.confirmAction(base.value ? 'Restore this command’s built-in defaults?' : 'Delete this custom command?')) await save('remove');
    }
    function files(action) {
      return task(async () => {
        const result = await api.roomFiles(action);
        if (result) {
          notice.value = result;
          if (action === 'restore') {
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
    onMounted(load);
    return { config, editing, readOnly, custom, list, base, selected, draft, aliases, blocked, busy, error, query,
      usage, sessions, events, tokens, labels, notice, load, edit, add, templates, useTemplate, save, remove, files, reset, date, chart };
  },
  template: `
    <main class="room">
      <div class="room-row room-heading">
        <div><div class="room-kicker">{{ isCommand ? 'Commands' : 'Settings' }}</div><h2>{{page}}</h2></div>
        <button class="btn btn-ghost" :disabled="busy" @click="load">Reload</button>
        <button v-if="custom" class="btn btn-primary" :disabled="busy" @click="add">+ New command</button>
      </div>
      <p v-if="error" role="alert">{{error}}</p>
      <p v-if="busy" role="status">Working…</p>
      <section v-if="page === 'Backup and Restore'" class="panel room-card">
        <h3>Local backup</h3>
        <p>Save your commands, settings, timers, follow messages, event replies, economy rules, viewer profiles, inventory, wallets and bank balances as JSON.</p>
        <p>Keep this file private. It contains viewer data and message templates. Connected account tokens, webhook credentials, logs and usage counts are excluded.</p>
        <button class="btn btn-primary" :disabled="busy" @click="files('export')">Save backup</button>
        <hr><h3>Restore from a file</h3>
        <p>Only restore trusted files while offline with no games in progress. Review the profile and account counts before replacing current data. A recovery copy is saved automatically.</p>
        <button class="btn btn-ghost" :disabled="busy" @click="files('restore')">Choose backup…</button>
        <p role="status">{{notice}}</p>
      </section>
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
          <input v-model="query" type="search" placeholder="Find command or alias" aria-label="Find command or alias">
          <div class="room-list">
            <button v-for="r in list" :key="r.id" :disabled="busy" :class="{chosen:r.id===selected}" @click="edit(r)">
              <strong>!{{r.name}}</strong><small v-if="!r.enabled">Off</small>
              <small v-if="r.aliases.length">{{r.aliases.join(', ')}}</small>
            </button>
            <p v-if="!list.length">{{query ? 'No matches' : 'No saved commands'}}</p>
          </div>
        </aside>
        <fieldset v-if="draft" :disabled="busy" class="panel room-card">
          <div class="room-row"><h3>{{draft.name ? '!' + draft.name : 'New command'}}</h3><label><input type="checkbox" v-model="draft.enabled"> Enabled</label></div>
          <p v-if="base">{{base.description}} <strong v-if="base.devOnly">Developer restrictions apply.</strong></p>
          <div class="room-grid">
            <label>Command name<input v-model="draft.name" maxlength="40" placeholder="welcome"></label>
            <label>Aliases, comma separated<input v-model="aliases" placeholder="hello, hi"></label>
          </div>
          <template v-if="!base">
            <label>Chat response<textarea v-model="draft.response" rows="3" placeholder="Welcome {user} to {broadcaster}’s channel!"></textarea></label>
            <small>{user} · {broadcaster} · {target} · {game} · {uptime} · {count} · {randomViewer}</small>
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
          <p>Set live chatter and Check In rewards and !gamble rules. Manage cooldowns under Commands. A multiplier of 2 returns twice the stake on a win.</p>
          <div class="room-grid"><label v-for="(label,k) in labels" :key="k">{{label}}<input type="number" min="0" v-model.number="config.economy[k]"></label></div>
        </template>
        <div class="room-row room-actions"><button class="btn btn-primary" @click="save()">Save changes</button>
        <button v-if="page !== 'Timers'" class="btn btn-ghost" @click="reset">Load defaults</button></div>
      </fieldset>
    </main>`
};
