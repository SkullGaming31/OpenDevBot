// Loaded by the offline Electron dashboard using the bundled Vue runtime.
window.QuickButtons = {
  props: { showToast: Function, showConfirmModal: Function },
  setup({ showToast, showConfirmModal }) {
    const { ref, computed, onMounted } = Vue;
    const hasBridge = !!(window.twitchApi && window.adminApi);
    const revision = ref(null);
    const sending = ref(false);
    const busy = computed(() => quickButtonsLoading.value || quickButtonSaving.value || sending.value);
    const locked = computed(() => busy.value || (hasBridge && revision.value === null));
    const quickButtons = ref([]);
    const quickButtonName = ref('');
    const quickButtonMessage = ref('');
    const encoder = new TextEncoder();
    const byteCount = text => encoder.encode(text).length;
    const messageBytes = computed(() => byteCount(quickButtonMessage.value.trim()));
    const editingQuickButtonId = ref('');
    const quickButtonTarget = ref('');
    const quickButtonsLoading = ref(false);
    const quickButtonSaving = ref(false);
    async function loadQuickButtons() {
      if (busy.value) return;
      revision.value = null;
      quickButtonsLoading.value = true;
      if (!hasBridge) {
        quickButtonTarget.value = '';
        quickButtonsLoading.value = false;
        return;
      }
      try {
        const res = await window.adminApi.fetch('/api/v1/admin/quick-buttons');
        if (res?.error) throw new Error(res.error);
        if (!Array.isArray(res.buttons) || !Number.isInteger(res.revision)) throw new Error('Invalid Quick Buttons response');
        revision.value = res.revision;
        quickButtons.value = res.buttons;
        cancelQuickButtonEdit();
        quickButtonTarget.value = res.channel || '';
      } catch (e) {
        console.error('Failed to load quick buttons', e);
        showToast(e instanceof Error ? e.message : 'Failed to load Quick Buttons');
      } finally {
        quickButtonsLoading.value = false;
      }
    }

    async function persistQuickButtons(buttons) {
      if (locked.value) return false;
      if (!hasBridge) {
        quickButtons.value = buttons;
        showToast('Preview only — changes are not saved');
        return true;
      }
      quickButtonSaving.value = true;
      try {
        const res = await window.adminApi.fetch('/api/v1/admin/quick-buttons', {
          method: 'PUT',
          body: JSON.stringify({ buttons, revision: revision.value })
        });
        if (res?.conflict) revision.value = null;
        if (res?.error) throw new Error(res.error);
        if (res?.ok !== true) throw new Error('Quick Buttons could not be saved');
        revision.value = res.revision;
        quickButtons.value = res.buttons || buttons;
        return true;
      } catch (e) {
        console.error('Failed to save quick buttons', e);
        showToast(e instanceof Error ? e.message : 'Failed to save Quick Buttons');
        return false;
      } finally {
        quickButtonSaving.value = false;
      }
    }

    async function saveQuickButton() {
      const name = quickButtonName.value.trim();
      const message = quickButtonMessage.value.trim();
      const hasLineBreak = message.split('').some(char => [10, 13, 0].includes(char.charCodeAt(0)));
      if (!name || name.length > 40 || !message || messageBytes.value > 450 || hasLineBreak) {
        showToast('Enter a name (max 40) and a one-line message (max 450 UTF-8 bytes)');
        return;
      }
      const id = editingQuickButtonId.value || (window.crypto?.randomUUID?.() || `quick-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      const next = [...quickButtons.value];
      const existingIndex = next.findIndex(item => item.id === id);
      const button = { id, name, message };
      if (existingIndex >= 0) next.splice(existingIndex, 1, button);
      else next.push(button);
      if (await persistQuickButtons(next)) {
        quickButtonName.value = '';
        quickButtonMessage.value = '';
        editingQuickButtonId.value = '';
        if (hasBridge) showToast(existingIndex >= 0 ? 'Quick Button updated' : 'Quick Button created');
      }
    }

    function editQuickButton(button) {
      editingQuickButtonId.value = button.id;
      quickButtonName.value = button.name;
      quickButtonMessage.value = button.message;
    }

    function cancelQuickButtonEdit() {
      editingQuickButtonId.value = '';
      quickButtonName.value = '';
      quickButtonMessage.value = '';
    }

    async function deleteQuickButton(button) {
      if (!await showConfirmModal(`Delete the "${button.name}" Quick Button?`)) return;
      const next = quickButtons.value.filter(item => item.id !== button.id);
      if (await persistQuickButtons(next)) {
        if (editingQuickButtonId.value === button.id) cancelQuickButtonEdit();
        if (hasBridge) showToast('Quick Button deleted');
      }
    }

    async function sendQuickButton(button) {
      if (locked.value) return;
      if (!hasBridge) { showToast('Sending messages requires the Electron shell'); return; }
      if (byteCount(button.message) > 450) {
        showToast('Edit this message before sending. The limit is 450 UTF-8 bytes.');
        return;
      }
      sending.value = true;
      try {
        const res = await window.adminApi.fetch(`/api/v1/admin/quick-buttons/${encodeURIComponent(button.id)}/send`, { method: 'POST', body: JSON.stringify({ revision: revision.value }) });
        if (res?.conflict) revision.value = null;
        if (res?.error) throw new Error(res.error);
        if (res?.ok !== true) throw new Error('Twitch did not confirm the message');
        showToast(`Sent "${button.name}" to #${res.channel}`);
      } catch (e) {
        console.error('Failed to send Quick Button message', e);
        showToast(e instanceof Error ? e.message : 'Failed to send Twitch chat message');
      } finally {
        sending.value = false;
      }
    }

    onMounted(loadQuickButtons);
    return {
      locked, busy, messageBytes, byteCount,
      // Quick Buttons
      quickButtons, quickButtonName, quickButtonMessage, editingQuickButtonId, quickButtonTarget, quickButtonsLoading, quickButtonSaving,
      loadQuickButtons, saveQuickButton, editQuickButton, cancelQuickButtonEdit, deleteQuickButton, sendQuickButton,
    };
  },
  template: `
    <main class="quick-buttons-main">
      <div class="quick-buttons-content">
        <section class="panel" style="margin-bottom:18px">
          <div class="panel-head">
            <div>
              <div class="eyebrow">Twitch · Chat tools</div>
              <h2>Quick Buttons</h2>
            </div>
            <button class="btn btn-ghost" @click="loadQuickButtons" :disabled="busy">Refresh</button>
          </div>
          <div class="panel-body">
            <p style="margin:0 0 14px;color:var(--text-dim);font-size:13px">
              Create shortcuts for messages you regularly send to chat.
              <span v-if="quickButtonTarget"> Messages will be sent to <b>#{{ quickButtonTarget }}</b>.</span>
            </p>
            <form class="quick-button-form" @submit.prevent="saveQuickButton">
              <label style="display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--text-dim)">
                Button name
                <input :disabled="locked" v-model="quickButtonName" maxlength="40" required placeholder="e.g. Discord" style="width:100%;background:var(--panel-raised);border:1px solid var(--line);color:var(--text);padding:10px;border-radius:8px;font:13px var(--sans)" />
              </label>
              <label style="display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--text-dim)">
                Twitch chat message ({{ messageBytes }}/450 UTF-8 bytes)
                <input :disabled="locked" v-model="quickButtonMessage" required placeholder="Join my Discord: https://discord.gg/..." style="width:100%;background:var(--panel-raised);border:1px solid var(--line);color:var(--text);padding:10px;border-radius:8px;font:13px var(--sans)" />
              </label>
              <div style="display:flex;gap:8px">
                <button class="btn btn-primary" type="submit" :disabled="locked || messageBytes > 450">{{ editingQuickButtonId ? 'Update' : 'Add Button' }}</button>
                <button v-if="editingQuickButtonId" class="btn btn-ghost" type="button" @click="cancelQuickButtonEdit">Cancel</button>
              </div>
            </form>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div>
              <div class="eyebrow">{{ quickButtons.length }} configured</div>
              <h2>Saved messages</h2>
            </div>
          </div>
          <div class="panel-body">
            <div v-if="quickButtonsLoading" class="empty">Loading Quick Buttons…</div>
            <div v-else-if="!quickButtons.length" class="empty">No Quick Buttons yet. Add one above to get started.</div>
            <div v-else class="quick-button-grid">
              <article v-for="button in quickButtons" :key="button.id" class="quick-button-card">
                <div style="font-weight:800;margin-bottom:10px">{{ button.name }}</div>
                <div class="quick-button-message">{{ button.message }}</div>
                <p v-if="byteCount(button.message) > 450">Edit to shorten this message to 450 UTF-8 bytes before sending.</p>
                <div style="display:flex;gap:7px;flex-wrap:wrap">
                  <button class="btn btn-primary" :disabled="locked || byteCount(button.message) > 450" @click="sendQuickButton(button)">Send to Chat</button>
                  <button class="btn btn-ghost" :disabled="locked" @click="editQuickButton(button)">Edit</button>
                  <button class="btn btn-danger" :disabled="locked" @click="deleteQuickButton(button)">Delete</button>
                </div>
              </article>
            </div>
          </div>
        </section>
      </div>
    </main>
  `
};
