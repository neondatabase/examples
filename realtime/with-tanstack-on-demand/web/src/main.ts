import './style.css';
import clientCode from './collection.ts?raw';
import serverCode from '../../src/queries.ts?raw';
import { tasks, taskView } from './collection';
import { api } from './transport';
import { element, renderTasks, showError, clearError, attachMutations } from './ui';

element('#client-code', HTMLElement).textContent = clientCode;
element('#server-code', HTMLElement).textContent = serverCode;
const category = element('#category', HTMLSelectElement);
const completed = element('#completed', HTMLSelectElement);
const more = element('#more', HTMLButtonElement);
const loading = element('#loading', HTMLElement);
let limit = 25;
let current: ReturnType<typeof taskView> | undefined;
let observer: { unsubscribe(): void } | undefined;
let revision = 0;

function render() {
  if (!current) return;
  renderTasks(current.toArray);
  element('#visible', HTMLElement).textContent = String(current.size);
  element('#cached', HTMLElement).textContent = String(tasks.size);
}
async function runQuery() {
  const mine = ++revision;
  observer?.unsubscribe();
  await current?.cleanup();
  if (mine !== revision) return;
  clearError();
  loading.textContent = 'Loading query…';
  more.disabled = true;
  current = taskView(category.value, completed.value, limit);
  observer = current.subscribeChanges(render, { includeInitialState: true });
  try {
    await current.preload();
    if (mine !== revision) return;
    render();
    loading.textContent = `Showing up to ${limit} tasks of 500 seeded tasks`;
    element('#status', HTMLElement).textContent = 'Live · on-demand';
  } catch (reason) {
    if (mine === revision) showError(reason);
  } finally {
    if (mine === revision) {
      more.disabled = limit >= 100;
    }
  }
}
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
