import type { Task } from '../../src/schema';

export function element<T extends HTMLElement>(selector: string, kind: { new (): T }): T {
  const found = document.querySelector(selector);
  if (!(found instanceof kind)) throw new Error(`Missing ${selector}`);
  return found;
}

const list = element('#tasks', HTMLUListElement);
const error = element('#error', HTMLDivElement);
const rows = new Map<
  number,
  {
    node: HTMLLIElement;
    checkbox: HTMLInputElement;
    title: HTMLSpanElement;
    remove: HTMLButtonElement;
    completed: boolean;
  }
>();
const pending = new Set<number>();

export function showError(reason: unknown) {
  error.textContent = reason instanceof Error ? reason.message : String(reason);
}
export function clearError() {
  error.textContent = '';
}

export function renderTasks(todos: readonly Task[]) {
  const ids = new Set(todos.map((todo) => todo.id));
  for (const [id, row] of rows) {
    if (!ids.has(id)) {
      row.node.remove();
      rows.delete(id);
    }
  }
  let before = list.firstChild;
  for (const todo of todos) {
    let row = rows.get(todo.id);
    if (!row) {
      const node = document.createElement('li');
      node.className = 'task';
      node.dataset.taskId = String(todo.id);
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.id = String(todo.id);
      const title = document.createElement('span');
      title.className = 'task-title';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'delete';
      remove.textContent = 'Delete';
      remove.dataset.id = String(todo.id);
      label.append(checkbox, title);
      node.append(label, remove);
      row = { node, checkbox, title, remove, completed: todo.completed };
      rows.set(todo.id, row);
    }
    row.completed = todo.completed;
    row.node.classList.toggle('done', todo.completed);
    row.checkbox.checked = todo.completed;
    row.checkbox.disabled = row.remove.disabled = pending.has(todo.id);
    row.checkbox.setAttribute(
      'aria-label',
      `Mark ${todo.title} as ${todo.completed ? 'active' : 'completed'}`,
    );
    row.remove.setAttribute('aria-label', `Delete ${todo.title}`);
    row.title.textContent = todo.title;
    if (row.node !== before) list.insertBefore(row.node, before);
    before = row.node.nextSibling;
  }
}

export function attachMutations(
  mutate: (id: number, action: 'toggle' | 'delete') => Promise<void>,
) {
  async function save(control: HTMLInputElement | HTMLButtonElement, action: 'toggle' | 'delete') {
    const id = Number(control.dataset.id);
    if (pending.has(id)) return;
    pending.add(id);
    const row = rows.get(id);
    if (row) row.checkbox.disabled = row.remove.disabled = true;
    clearError();
    try {
      await mutate(id, action);
    } catch (reason) {
      showError(reason);
      const currentRow = rows.get(id);
      if (currentRow) currentRow.checkbox.checked = currentRow.completed;
    } finally {
      pending.delete(id);
      const currentRow = rows.get(id);
      if (currentRow) currentRow.checkbox.disabled = currentRow.remove.disabled = false;
    }
  }
  list.addEventListener('change', (event) => {
    if (event.target instanceof HTMLInputElement) void save(event.target, 'toggle');
  });
  list.addEventListener('click', (event) => {
    if (event.target instanceof HTMLButtonElement) void save(event.target, 'delete');
  });
}
