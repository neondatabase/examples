import type { Task } from '../../src/schema';

export function element<T extends HTMLElement>(selector: string, kind: { new (): T }): T {
  const found = document.querySelector(selector);
  if (!(found instanceof kind)) throw new Error(`Missing ${selector}`);
  return found;
}

const tasks = element('#tasks', HTMLDivElement);
const error = element('#error', HTMLDivElement);
export function showError(reason: unknown) {
  error.textContent = reason instanceof Error ? reason.message : String(reason);
}
export function clearError() {
  error.textContent = '';
}
export function renderTasks(items: readonly Task[], promote = false) {
  tasks.innerHTML = items.length
    ? items
        .map(
          (task) => `
    <article class="task ${task.completed ? 'done' : ''}" data-task-id="${task.id}">
      <div><div class="task-title">${escape(task.title)}</div>
      <div class="meta"><span>#${task.id}</span><span>${escape(task.category)}</span><span>Priority ${task.priority}</span><span>${task.completed ? 'Done' : 'Open'}</span></div></div>
      <div class="actions"><button data-action="toggle" data-id="${task.id}">${task.completed ? 'Reopen' : 'Complete'}</button>
      ${promote ? `<button data-action="promote" data-id="${task.id}">Promote</button>` : ''}
      <button data-action="delete" data-id="${task.id}" aria-label="Delete task ${task.id}">Delete</button></div>
    </article>`,
        )
        .join('')
    : '<div class="empty">No tasks in this view.</div>';
}
function escape(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
export function showRequest(count: number, demand: unknown) {
  element('#requests', HTMLElement).textContent = String(count);
  element('#demand', HTMLElement).textContent = JSON.stringify(demand, null, 2);
}
export function attachMutations(mutate: (id: number, action: string) => Promise<void>) {
  tasks.addEventListener('click', async (event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const button = event.target.closest('button');
    if (!(button instanceof HTMLButtonElement) || !button.dataset.id || !button.dataset.action)
      return;
    button.disabled = true;
    clearError();
    try {
      await mutate(Number(button.dataset.id), button.dataset.action);
    } catch (reason) {
      showError(reason);
      button.disabled = false;
    }
  });
}
