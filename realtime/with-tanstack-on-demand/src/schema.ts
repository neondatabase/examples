export interface Task {
  id: number;
  title: string;
  category: string;
  completed: boolean;
}

export type TodoFilter = 'all' | 'open' | 'done';
