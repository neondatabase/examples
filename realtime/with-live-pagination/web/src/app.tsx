import { useEffect, useRef, useState } from 'react';
import { pageSize, usePaginatedTasks } from './pagination';
import { api } from './transport';
import type { TodoFilter } from '../../src/schema';

const filters: { value: TodoFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'open', label: 'Active' },
  { value: 'done', label: 'Completed' },
];
const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

export function App() {
  const [filter, setFilter] = useState<TodoFilter>('all');
  const { subscription, state } = usePaginatedTasks(filter);
  const current = useRef(subscription);
  current.current = subscription;
  const [page, setPage] = useState(0);
  const [navigating, setNavigating] = useState(false);
  const [title, setTitle] = useState('');
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState(new Set<number>());
  const [mutationError, setMutationError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const busy = navigating || state.isLoadingNextPage;
  const visiblePage = Math.min(page, Math.max(0, Math.ceil(state.data.length / pageSize) - 1));
  const todos = state.data.slice(visiblePage * pageSize, (visiblePage + 1) * pageSize);
  const problem = state.nextPageError ?? state.error;

  useEffect(() => {
    if (!busy && page !== visiblePage) setPage(visiblePage);
  }, [busy, page, visiblePage]);

  function changeFilter(value: TodoFilter) {
    setFilter(value);
    setPage(0);
    setNavigating(false);
    setMutationError('');
  }

  function restoreNavigationFocus(control: HTMLButtonElement, wasFocused: boolean) {
    if (!wasFocused) return;
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body && document.activeElement !== control) return;
      const other = control === next.current ? previous.current : next.current;
      if (!control.disabled) control.focus();
      else if (other && !other.disabled) other.focus();
      else input.current?.focus();
    });
  }

  async function nextPage(control: HTMLButtonElement) {
    if (!subscription || busy) return;
    const wasFocused = document.activeElement === control;
    const target = state.data.length === 0 ? 0 : visiblePage + 1;
    setMutationError('');
    setNavigating(true);
    try {
      // Keep the current page visible until the target page has loaded.
      while (
        subscription.getSnapshot().data.length < (target + 1) * pageSize &&
        subscription.getSnapshot().hasNextPage !== false
      ) {
        await subscription.loadNextPage();
        if (subscription !== current.current) return;
      }
      if (subscription.getSnapshot().data.length > target * pageSize) setPage(target);
    } catch {
      // The SDK exposes the page error in state.nextPageError for retry.
    } finally {
      if (subscription === current.current) {
        setNavigating(false);
        restoreNavigationFocus(control, wasFocused);
      }
    }
  }

  async function confirmSave(source: NonNullable<typeof subscription>, txid: string) {
    try {
      await source.awaitTxId(txid);
    } catch (reason) {
      // A filter change disposes the old subscription after the HTTP write succeeded.
      if (source === current.current) throw reason;
    }
  }

  async function addTodo(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const savedTitle = title.trim();
    if (!subscription || !savedTitle || adding) return;
    setAdding(true);
    setMutationError('');
    try {
      const response = await api.api.tasks.$post({ json: { title: savedTitle } });
      const result = await response.json();
      if (!response.ok || !('txid' in result))
        throw new Error('Could not add your todo. Please try again.');
      await confirmSave(subscription, result.txid);
      setTitle((value) => (value.trim() === savedTitle ? '' : value));
      if (subscription === current.current) {
        if (filter === 'done') changeFilter('all');
        else setPage(0);
        input.current?.focus();
      }
    } catch (reason) {
      setMutationError(message(reason));
    } finally {
      setAdding(false);
    }
  }

  async function mutateTodo(id: number, action: 'toggle' | 'delete') {
    if (!subscription || pending.has(id)) return;
    setPending((value) => new Set(value).add(id));
    setMutationError('');
    try {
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
      await confirmSave(subscription, result.txid);
    } catch (reason) {
      setMutationError(message(reason));
    } finally {
      setPending((value) => {
        const next = new Set(value);
        next.delete(id);
        return next;
      });
    }
  }

  return (
    <main>
      <header>
        <div>
          <p className="eyebrow">Neon Realtime</p>
          <h1>Shared todos</h1>
        </div>
        <output id="status" role="status" data-state={state.status}>
          {state.error ? 'Offline' : state.status === 'live' ? 'Live' : 'Connecting…'}
        </output>
      </header>
      <p className="subtitle">Keep track of what needs doing.</p>
      <form id="add" onSubmit={addTodo}>
        <input
          ref={input}
          id="title"
          name="title"
          aria-label="Todo title"
          placeholder="What needs doing?"
          required
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <button className="primary" type="submit" disabled={adding || !subscription}>
          Add item
        </button>
      </form>
      <div className="filters" role="group" aria-label="Filter todos">
        {filters.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            data-filter={value}
            aria-pressed={filter === value}
            onClick={() => changeFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="error" id="error" role="alert">
        {mutationError || (problem ? message(problem) : '')}
      </div>
      <ul id="tasks" aria-label="Todos">
        {todos.map((todo) => (
          <li
            key={todo.id}
            className={`task${todo.completed ? ' done' : ''}`}
            data-task-id={todo.id}
          >
            <label>
              <input
                type="checkbox"
                checked={todo.completed}
                disabled={pending.has(todo.id)}
                aria-label={`Mark ${todo.title} as ${todo.completed ? 'active' : 'completed'}`}
                onChange={() => void mutateTodo(todo.id, 'toggle')}
              />
              <span className="task-title">{todo.title}</span>
            </label>
            <button
              type="button"
              className="delete"
              disabled={pending.has(todo.id)}
              aria-label={`Delete ${todo.title}`}
              onClick={() => void mutateTodo(todo.id, 'delete')}
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      <div
        id="empty"
        className="empty"
        hidden={state.data.length > 0 || state.status !== 'live' || busy || !!problem}
      >
        <strong>No todos here</strong>
        <span>Add something to get started.</span>
      </div>
      <p id="loading" role="status" aria-live="polite">
        {busy ? 'Loading todos…' : ''}
      </p>
      <nav className="pager" aria-label="Todo pages">
        <button
          ref={previous}
          id="previous"
          type="button"
          disabled={busy || visiblePage === 0}
          onClick={(event) => {
            const control = event.currentTarget;
            const wasFocused = document.activeElement === control;
            setPage(visiblePage - 1);
            setMutationError('');
            restoreNavigationFocus(control, wasFocused);
          }}
        >
          ← Previous
        </button>
        <span id="page-label" aria-live="polite">
          {state.data.length ? `Page ${visiblePage + 1}` : ''}
        </span>
        <button
          ref={next}
          id="next"
          type="button"
          disabled={
            busy ||
            state.status !== 'live' ||
            (state.hasNextPage === false && state.data.length <= (visiblePage + 1) * pageSize)
          }
          onClick={(event) => void nextPage(event.currentTarget)}
        >
          {state.nextPageError ? 'Try again' : 'Next →'}
        </button>
      </nav>
    </main>
  );
}
