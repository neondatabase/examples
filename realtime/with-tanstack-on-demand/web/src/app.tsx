import { useEffect, useRef, useState } from 'react';
import { useLiveInfiniteQuery } from '@tanstack/react-db';
import { eq } from '@tanstack/db';
import { tasks } from './collection';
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
  const [title, setTitle] = useState('');
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState(new Set<number>());
  const [mutationError, setMutationError] = useState('');
  const [loadError, setLoadError] = useState<{ query: object; message: string }>();
  const input = useRef<HTMLInputElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const filterRevision = useRef(0);
  const {
    data: todos,
    collection,
    isReady,
    isLoading,
    health,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  } = useLiveInfiniteQuery(
    (q) =>
      q
        .from({ task: tasks })
        .where(({ task }) => (filter === 'all' ? eq(1, 1) : eq(task.completed, filter === 'done')))
        .orderBy(({ task }) => task.id, { direction: 'desc', stringSort: 'lexical' }),
    { pageSize: 20 },
  );
  const failedLoad = loadError && loadError.query === collection ? loadError.message : undefined;
  const problem = health?.error ?? health?.failureReason;

  async function loadMore() {
    if (!collection || !isReady || isFetchingNextPage || !hasNextPage) return;
    setLoadError(undefined);
    try {
      await fetchNextPage();
    } catch (reason) {
      setLoadError({ query: collection, message: message(reason) });
    }
  }

  useEffect(() => {
    if (!isReady || isFetchingNextPage || !hasNextPage || failedLoad || problem) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: '0px 0px 800px 0px' },
    );
    if (sentinel.current) observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [
    collection,
    isReady,
    isFetchingNextPage,
    hasNextPage,
    failedLoad,
    problem,
    todos.length,
    fetchNextPage,
  ]);

  function changeFilter(value: TodoFilter) {
    filterRevision.current++;
    setFilter(value);
    setMutationError('');
    window.scrollTo({ top: 0 });
  }

  async function addTodo(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const savedTitle = title.trim();
    if (!savedTitle || adding) return;
    const revision = filterRevision.current;
    setAdding(true);
    setMutationError('');
    try {
      const response = await api.api.tasks.$post({ json: { title: savedTitle } });
      const result = await response.json();
      if (!response.ok || !('txid' in result))
        throw new Error('Could not add your todo. Please try again.');
      await tasks.utils.awaitTxId(result.txid);
      setTitle((current) => (current.trim() === savedTitle ? '' : current));
      if (revision === filterRevision.current) {
        if (filter === 'done') changeFilter('all');
        else window.scrollTo({ top: 0, behavior: 'smooth' });
        input.current?.focus();
      }
    } catch (reason) {
      setMutationError(message(reason));
    } finally {
      setAdding(false);
    }
  }

  async function mutateTodo(id: number, action: 'toggle' | 'delete') {
    if (pending.has(id)) return;
    setPending((current) => new Set(current).add(id));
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
      await tasks.utils.awaitTxId(result.txid);
    } catch (reason) {
      setMutationError(message(reason));
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  async function retry() {
    if (!collection) return;
    setLoadError(undefined);
    try {
      if (!isReady) await collection.reload();
      else await loadMore();
    } catch (reason) {
      setLoadError({ query: collection, message: message(reason) });
    }
  }

  return (
    <main>
      <header>
        <div>
          <p className="eyebrow">Neon Realtime</p>
          <h1>Shared todos</h1>
        </div>
        <output id="status" role="status" data-state={isReady && !problem ? 'live' : 'connecting'}>
          {problem ? 'Reconnecting…' : isReady ? 'Live' : 'Connecting…'}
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
        <button className="primary" type="submit" disabled={adding}>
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
        {mutationError}
      </div>
      <div className="error" id="query-error" role="alert">
        {failedLoad ?? problem?.message}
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
      <div id="empty" className="empty" hidden={!isReady || todos.length > 0}>
        <strong>No todos here</strong>
        <span>Add something to get started.</span>
      </div>
      <div ref={sentinel} id="sentinel" aria-hidden="true" />
      <div className="scroll-footer">
        <p id="loading" role="status" aria-live="polite">
          {isLoading || isFetchingNextPage
            ? 'Loading todos…'
            : failedLoad || problem
              ? 'Could not load more todos.'
              : hasNextPage
                ? 'More todos below'
                : todos.length
                  ? "You're all caught up."
                  : ''}
        </p>
        <button
          id="retry"
          type="button"
          hidden={!failedLoad && !problem}
          onClick={() => void retry()}
        >
          Try again
        </button>
      </div>
    </main>
  );
}
