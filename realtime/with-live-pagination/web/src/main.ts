import './style.css';
import clientCode from './pagination.ts?raw';
import serverCode from '../../src/queries.ts?raw';
import { paginated, loadNextPage } from './pagination';
import { api } from './transport';
import { element, renderTasks, showError, clearError, attachMutations } from './ui';

element('#client-code', HTMLElement).textContent = clientCode;
element('#server-code', HTMLElement).textContent = serverCode;
const more = element('#more', HTMLButtonElement);
const loading = element('#loading', HTMLElement);
const boundary = element('#delete-boundary', HTMLButtonElement);
function render() {
  const state = paginated.getSnapshot();
  element('#columns', HTMLElement).textContent =
    JSON.stringify(paginated.getColumns(), null, 2) ?? 'Waiting for admission.';
  renderTasks(state.data, true);
  element('#visible', HTMLElement).textContent = String(state.data.length);
  element('#status', HTMLElement).textContent = `${state.status} · one live range`;
  more.disabled = state.isLoadingNextPage || state.hasNextPage === false;
  boundary.disabled = !state.data.length || state.isLoadingNextPage;
  loading.textContent = state.isLoadingNextPage
    ? 'Loading next page…'
    : state.hasNextPage === false
      ? 'All tasks loaded'
      : '25 original rows per page';
  if (state.nextPageError) showError(state.nextPageError);
  if (state.error) showError(state.error);
  // A reset clears the loaded range; reacquire its first page.
  if (
    state.status === 'live' &&
    state.hasNextPage === undefined &&
    !state.isLoadingNextPage &&
    !state.nextPageError
  ) {
    void loadNextPage().catch(showError);
  }
}
paginated.onChange(render);
async function refreshTotal() {
  const response = await api.api.config.$get();
  const info = await response.json();
  element('#total', HTMLElement).textContent = String(info.total);
}
async function mutate(id: number, action: string) {
  const response =
    action === 'delete'
      ? await api.api.tasks[':id'].$delete({ param: { id: String(id) } })
      : await api.api.tasks[':id'].$patch({
          param: { id: String(id) },
          json: { action: action === 'promote' ? 'promote' : 'toggle' },
        });
  const result = await response.json();
  if (!response.ok || !('txid' in result)) throw new Error('Could not update task');
  await paginated.awaitTxId(result.txid);
  await refreshTotal();
}
attachMutations(mutate);
more.addEventListener('click', async () => {
  clearError();
  try {
    await loadNextPage();
  } catch (reason) {
    showError(reason);
  }
});
boundary.addEventListener('click', async () => {
  const tasks = paginated.getSnapshot().data;
  const task = tasks[tasks.length - 1];
  if (task) {
    try {
      await mutate(task.id, 'delete');
    } catch (reason) {
      showError(reason);
    }
  }
});
element('#add', HTMLFormElement).addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();
  const input = element('#title', HTMLInputElement);
  try {
    const response = await api.api.tasks.$post({ json: { title: input.value } });
    const result = await response.json();
    if (!response.ok || !('txid' in result)) throw new Error('Could not add task');
    await paginated.awaitTxId(result.txid);
    input.value = '';
    await refreshTotal();
  } catch (reason) {
    showError(reason);
  }
});
render();
try {
  await refreshTotal();
} catch (reason) {
  showError(reason);
}
