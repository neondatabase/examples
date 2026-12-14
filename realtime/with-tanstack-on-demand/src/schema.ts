export interface Task {
  id: number;
  title: string;
  category: string;
  completed: boolean;
  priority: number;
}

export type TodoFilter = 'all' | 'open' | 'done';
