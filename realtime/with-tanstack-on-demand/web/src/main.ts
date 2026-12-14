import './style.css';
import { api } from './transport';
import type { TodoFilter } from '../../src/schema';
import { element, renderTasks, showError, clearError, attachMutations } from './ui';

async function start() {
  const { tasks, taskView } = await import('./collection');
  const loading = element('#loading', HTMLElement);
  const retry = element('#retry', HTMLButtonElement);
  const pageSize = 20;
  let filter: TodoFilter = 'all';
  let limit = pageSize;
  let current: ReturnType<typeof taskView> | undefined;
  let listener: { unsubscribe(): void } | undefined;
  let stopQueryHealth: (() => void) | undefined;
  let revision = 0;
  let busy = true;
  let loadFailed = false;
  let streamError: string | undefined;

  function render() {
    if (!current) return;
    renderTasks(current.toArray);
    const problem =
      tasks.health.error ??
      current.health.error ??
      tasks.health.failureReason ??
      current.health.failureReason;
    if (problem) showError(problem.message);
    else if (streamError === element('#error', HTMLElement).textContent) clearError();
    streamError = problem?.message;
    const ready = tasks.status === 'ready' && current.status === 'ready';
    const status = element('#status', HTMLElement);
    status.textContent = problem ? 'Reconnecting…' : ready ? 'Live' : 'Connecting…';
    status.dataset.state = ready && !problem ? 'live' : 'connecting';
    element('#empty', HTMLElement).hidden = busy || !ready || current.size > 0;
    loading.textContent = busy
      ? 'Loading todos…'
      : loadFailed
        ? 'Could not load more todos.'
        : current.size < limit
          ? current.size
            ? "You're all caught up."
            : ''
          : 'More todos below';
    retry.hidden = !loadFailed;
  }

  async function loadMore() {
    if (
      busy ||
      !current ||
      tasks.status !== 'ready' ||
      current.status !== 'ready' ||
      (!loadFailed && current.size < limit)
    )
      return;
    const query = current;
    const mine = revision;
    const nextLimit = limit + pageSize;
    busy = true;
    loadFailed = false;
    render();
    try {
      await query.utils.setWindow({ offset: 0, limit: nextLimit });
      if (mine !== revision) return;
      limit = nextLimit;
    } catch (reason) {
      if (mine === revision) {
        loadFailed = true;
        showError(reason);
      }
    } finally {
      if (mine === revision) {
        busy = false;
        render();
        sentinel.unobserve(element('#sentinel', HTMLElement));
        sentinel.observe(element('#sentinel', HTMLElement));
      }
    }
  }
  const sentinel = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting) && !loadFailed) void loadMore();
    },
    { rootMargin: '0px 0px 200px 0px' },
  );
  sentinel.observe(element('#sentinel', HTMLElement));
  retry.addEventListener('click', () => {
    clearError();
    if (current?.status !== 'ready') void runQuery().catch(showError);
    else void loadMore();
  });

  async function runQuery() {
    const mine = ++revision;
    listener?.unsubscribe();
    stopQueryHealth?.();
    const old = current;
    current = undefined;
    busy = true;
    loadFailed = false;
    limit = pageSize;
    renderTasks([]);
    element('#empty', HTMLElement).hidden = true;
    loading.textContent = 'Loading todos…';
    retry.hidden = true;
    clearError();
    await old?.cleanup();
    if (mine !== revision) return;
    current = taskView(filter, limit);
    listener = current.subscribeChanges(render, { includeInitialState: true });
    stopQueryHealth = current.on('health:change', render);
    try {
      await current.preload();
    } catch (reason) {
      if (mine === revision) {
        loadFailed = true;
        showError(reason);
      }
    } finally {
      if (mine === revision) {
        busy = false;
        render();
        sentinel.unobserve(element('#sentinel', HTMLElement));
        sentinel.observe(element('#sentinel', HTMLElement));
      }
    }
  }
  for (const button of document.querySelectorAll('[data-filter]')) {
    button.addEventListener('click', () => {
      const value = button.getAttribute('data-filter');
      if (value !== 'all' && value !== 'open' && value !== 'done') return;
      filter = value;
      for (const item of document.querySelectorAll('[data-filter]')) {
        item.setAttribute('aria-pressed', String(item === button));
      }
      window.scrollTo({ top: 0 });
      void runQuery().catch(showError);
    });
  }
  const stopHealth = tasks.on('health:change', render);
  window.addEventListener('pagehide', () => {
    sentinel.disconnect();
    listener?.unsubscribe();
    stopQueryHealth?.();
    stopHealth();
    void current?.cleanup();
  });
  attachMutations(async (id, action) => {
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
    await tasks.utils.awaitTxId(result.txid);
  });
  element('#add', HTMLFormElement).addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = element('#title', HTMLInputElement);
    const submit = element('#add button', HTMLButtonElement);
    const title = input.value.trim();
    if (!title || submit.disabled) return;
    submit.disabled = true;
    const filterRevision = revision;
    clearError();
    try {
      const response = await api.api.tasks.$post({ json: { title } });
      const result = await response.json();
      if (!response.ok || !('txid' in result))
        throw new Error('Could not add your todo. Please try again.');
      await tasks.utils.awaitTxId(result.txid);
      if (input.value.trim() === title) input.value = '';
      if (filterRevision === revision) {
        if (filter === 'done') element('[data-filter="all"]', HTMLButtonElement).click();
        else window.scrollTo({ top: 0, behavior: 'smooth' });
        input.focus();
      }
    } catch (reason) {
      showError(reason);
    } finally {
      submit.disabled = false;
    }
  });
  await runQuery();
}
void start().catch((reason) => {
  showError(reason);
  element('#status', HTMLElement).textContent = 'Offline';
});
