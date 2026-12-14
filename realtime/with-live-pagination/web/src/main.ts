import './style.css';
import { subscribeTasks, pageSize } from './pagination';
import type { TodoFilter } from '../../src/schema';
import { api } from './transport';
import { element, renderTasks, showError, clearError, attachMutations } from './ui';

const previous = element('#previous', HTMLButtonElement);
const next = element('#next', HTMLButtonElement);
const loading = element('#loading', HTMLElement);
let filter: TodoFilter = 'all';
let subscription = subscribeTasks(filter);
let page = 0;
let navigating = false;
let revision = 0;
let synchronizationError: string | undefined;

function render() {
  const state = subscription.getSnapshot();
  const busy = navigating || state.isLoadingNextPage;
  if (!busy) page = Math.min(page, Math.max(0, Math.ceil(state.data.length / pageSize) - 1));
  renderTasks(state.data.slice(page * pageSize, (page + 1) * pageSize));
  element('#empty', HTMLElement).hidden =
    state.data.length > 0 ||
    state.status !== 'live' ||
    busy ||
    !!state.nextPageError ||
    !!state.error;
  const status = element('#status', HTMLElement);
  status.dataset.state = state.status;
  status.textContent = state.error ? 'Offline' : state.status === 'live' ? 'Live' : 'Connecting…';
  next.textContent = state.nextPageError ? 'Try again' : 'Next →';
  previous.disabled = busy || page === 0;
  next.disabled =
    busy ||
    state.status !== 'live' ||
    (state.hasNextPage === false && state.data.length <= (page + 1) * pageSize);
  element('#page-label', HTMLElement).textContent = state.data.length ? `Page ${page + 1}` : '';
  loading.textContent = busy ? 'Loading todos…' : '';
  if (state.nextPageError || state.error) {
    showError(state.nextPageError ?? state.error);
    synchronizationError = element('#error', HTMLElement).textContent ?? undefined;
  } else {
    if (synchronizationError === element('#error', HTMLElement).textContent) clearError();
    synchronizationError = undefined;
  }
  // Re-admission clears the live range; load its first page again.
  if (state.status === 'live' && state.hasNextPage === undefined && !busy && !state.nextPageError) {
    page = 0;
    const current = subscription;
    void current.loadNextPage().catch((reason) => {
      if (current === subscription) showError(reason);
    });
  }
}
let stop = subscription.onChange(render);
function changeFilter(value: TodoFilter) {
  revision++;
  stop();
  subscription.unsubscribe();
  filter = value;
  page = 0;
  navigating = false;
  clearError();
  for (const button of document.querySelectorAll('[data-filter]')) {
    button.setAttribute('aria-pressed', String(button.getAttribute('data-filter') === filter));
  }
  subscription = subscribeTasks(filter);
  stop = subscription.onChange(render);
  render();
}
for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    const value = button.getAttribute('data-filter');
    if (value === 'all' || value === 'open' || value === 'done') changeFilter(value);
  });
}
function restoreNavigationFocus(wasFocused: boolean, control: HTMLButtonElement) {
  if (!wasFocused) return;
  requestAnimationFrame(() => {
    if (document.activeElement !== document.body && document.activeElement !== control) return;
    const other = control === next ? previous : next;
    if (!control.disabled) control.focus();
    else if (!other.disabled) other.focus();
    else element('#title', HTMLInputElement).focus();
  });
}

previous.addEventListener('click', () => {
  const wasFocused = document.activeElement === previous;
  page--;
  clearError();
  render();
  restoreNavigationFocus(wasFocused, previous);
});
next.addEventListener('click', async () => {
  const wasFocused = document.activeElement === next;
  const current = subscription;
  const mine = revision;
  const target = current.getSnapshot().data.length === 0 ? 0 : page + 1;
  clearError();
  navigating = true;
  render();
  try {
    // Previous pages stay in the subscription; only fetch when the next page is missing.
    while (
      current.getSnapshot().data.length < (target + 1) * pageSize &&
      current.getSnapshot().hasNextPage !== false
    ) {
      await current.loadNextPage();
      if (mine !== revision) return;
    }
    if (current.getSnapshot().data.length > target * pageSize) page = target;
  } catch (reason) {
    if (mine === revision) showError(reason);
  } finally {
    if (mine === revision) {
      navigating = false;
      render();
      restoreNavigationFocus(wasFocused, next);
    }
  }
});
async function confirmSave(current: ReturnType<typeof subscribeTasks>, txid: string) {
  try {
    await current.awaitTxId(txid);
  } catch (reason) {
    // Switching filters disposes the old subscription, but the HTTP write still succeeded.
    if (current === subscription) throw reason;
  }
}

attachMutations(async (id, action) => {
  const current = subscription;
  const response =
    action === 'delete'
      ? await api.api.tasks[':id'].$delete({ param: { id: String(id) } })
      : await api.api.tasks[':id'].$patch({
          param: { id: String(id) },
          json: { action: 'toggle' },
        });
  const result = await response.json();
  if (!response.ok || !('txid' in result))
    throw new Error('Could not save your change. Please try again.');
  await confirmSave(current, result.txid);
});
element('#add', HTMLFormElement).addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = element('#title', HTMLInputElement);
  const submit = element('#add button', HTMLButtonElement);
  const title = input.value.trim();
  if (!title || submit.disabled) return;
  clearError();
  submit.disabled = true;
  const current = subscription;
  try {
    const response = await api.api.tasks.$post({ json: { title } });
    const result = await response.json();
    if (!response.ok || !('txid' in result))
      throw new Error('Could not add your todo. Please try again.');
    await confirmSave(current, result.txid);
    if (input.value.trim() === title) input.value = '';
    if (current === subscription) {
      if (filter === 'done') changeFilter('all');
      else {
        page = 0;
        render();
      }
      input.focus();
    }
  } catch (reason) {
    showError(reason);
  } finally {
    submit.disabled = false;
  }
});
window.addEventListener('pagehide', () => {
  stop();
  subscription.unsubscribe();
});
render();
