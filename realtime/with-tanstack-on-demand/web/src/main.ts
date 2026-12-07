import './style.css';
import clientCode from './collection.ts?raw';
import serverCode from '../../src/queries.ts?raw';
import { api } from './transport';
import { element, renderTasks, showError, clearError, attachMutations } from './ui';

element('#client-code', HTMLElement).textContent = clientCode;
element('#server-code', HTMLElement).textContent = serverCode;
async function start() {
  const { tasks, taskView } = await import('./collection');
  const category = element('#category', HTMLSelectElement);
  const completed = element('#completed', HTMLSelectElement);
  const more = element('#more', HTMLButtonElement);
  const loading = element('#loading', HTMLElement);
  let limit = 25;
  let current: ReturnType<typeof taskView> | undefined;
  let observer: { unsubscribe(): void } | undefined;
  let stopQueryHealth: (() => void) | undefined;
  let synchronizationError: string | undefined;
  let revision = 0;

  function render() {
    if (!current) return;
    renderTasks(current.toArray);
    element('#visible', HTMLElement).textContent = String(current.size);
    element('#cached', HTMLElement).textContent = String(tasks.size);
    const source = tasks.health;
    const query = current.health;
    const terminal = source.error ?? query.error;
    const problem = terminal ?? source.failureReason ?? query.failureReason;
    if (problem) showError(problem.message);
    else if (synchronizationError === element('#error', HTMLElement).textContent) clearError();
    synchronizationError = problem?.message;
    element('#status', HTMLElement).textContent = terminal
      ? 'Error · on-demand'
      : problem
        ? 'Reconnecting · on-demand'
        : tasks.status === 'ready' && current.status === 'ready'
          ? 'Live · on-demand'
          : 'Connecting · on-demand';
  }
  async function runQuery() {
    const mine = ++revision;
    observer?.unsubscribe();
    stopQueryHealth?.();
    await current?.cleanup();
    if (mine !== revision) return;
    clearError();
    loading.textContent = 'Loading query…';
    more.disabled = true;
    current = taskView(category.value, completed.value, limit);
    observer = current.subscribeChanges(render, { includeInitialState: true });
    stopQueryHealth = current.on('health:change', render);
    try {
      await current.preload();
      if (mine !== revision) return;
      render();
      loading.textContent = `Showing up to ${limit} tasks of 500 seeded tasks`;
    } catch (reason) {
      if (mine === revision) showError(reason);
    } finally {
      if (mine === revision) {
        more.disabled = limit >= 100;
      }
    }
  }
  const stopSourceHealth = tasks.on('health:change', render);
  window.addEventListener('pagehide', () => {
    observer?.unsubscribe();
    stopQueryHealth?.();
    stopSourceHealth();
  });
  category.addEventListener('change', () => {
    limit = 25;
    void runQuery();
  });
  completed.addEventListener('change', () => {
    limit = 25;
    void runQuery();
  });
  more.addEventListener('click', () => {
    limit += 25;
    void runQuery();
  });
  attachMutations(async (id, action) => {
    const response =
      action === 'delete'
        ? await api.api.tasks[':id'].$delete({ param: { id: String(id) } })
        : await api.api.tasks[':id'].$patch({
            param: { id: String(id) },
            json: { action: action === 'promote' ? 'promote' : 'toggle' },
          });
    const result = await response.json();
    if (!response.ok || !('txid' in result)) throw new Error('Could not update task');
    await tasks.utils.awaitTxId(result.txid);
    render();
  });
  element('#add', HTMLFormElement).addEventListener('submit', async (event) => {
    event.preventDefault();
    clearError();
    const input = element('#title', HTMLInputElement);
    try {
      const response = await api.api.tasks.$post({ json: { title: input.value } });
      const result = await response.json();
      if (!response.ok || !('txid' in result)) throw new Error('Could not add task');
      await tasks.utils.awaitTxId(result.txid);
      input.value = '';
      render();
    } catch (reason) {
      showError(reason);
    }
  });
  await runQuery();
}

void start().catch((reason) => {
  showError(reason);
  element('#status', HTMLElement).textContent = 'Error · on-demand';
  element('#loading', HTMLElement).textContent = 'Could not start query';
  element('#more', HTMLButtonElement).disabled = true;
});
