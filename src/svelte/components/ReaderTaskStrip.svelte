<script lang="ts">
  /**
   * The tasks made from the open email, under its header: each can be ticked
   * off here, or opened on the Tasks page.
   */
  import { setTaskDone } from '../../stores/tasksStore';
  import { bucketOf, dueLabel } from '../../utils/tasks/task-dates';
  import type { TaskItem } from '../../utils/tasks/task-model';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';

  interface Props {
    tasks: TaskItem[];
    navigate: (path: string) => void;
    onError: (message: string) => void;
  }

  let { tasks, navigate, onError }: Props = $props();

  const now = new Date();

  async function toggle(task: TaskItem) {
    try {
      await setTaskDone(task.id, !task.done);
    } catch (err) {
      onError((err as Error)?.message || 'Could not change the task.');
    }
  }
</script>

{#if tasks.length}
  <div
    class="mt-3 mb-3 flex flex-col gap-2 rounded-md border border-border bg-muted/40 px-4 py-3"
    data-testid="reader-task-strip"
  >
    {#each tasks as task (task.id)}
      <div class="flex min-h-8 items-center gap-3 text-sm">
        <ListTodo class="h-4 w-4 shrink-0 text-muted-foreground" />
        <button
          type="button"
          class="fe-strip-check"
          role="checkbox"
          aria-checked={task.done}
          aria-label={task.done ? `Reopen ${task.title}` : `Complete ${task.title}`}
          data-testid="reader-task-check"
          disabled={task.id.startsWith('pending:')}
          onclick={() => void toggle(task)}
        >
          {#if task.done}<CheckCircle class="h-3.5 w-3.5" />{/if}
        </button>
        <span
          class="min-w-0 flex-1 truncate"
          class:line-through={task.done}
          class:text-muted-foreground={task.done}
        >
          {task.title}
        </span>
        {#if task.due}
          <span
            class="shrink-0 text-xs {!task.done && bucketOf(task, now) === 'overdue'
              ? 'text-destructive'
              : 'text-muted-foreground'}"
          >
            {dueLabel(task, now)}
          </span>
        {/if}
        <button
          type="button"
          class="shrink-0 text-xs text-primary hover:underline"
          data-testid="reader-task-open"
          onclick={() => navigate('/tasks')}
        >
          Open in Tasks
        </button>
      </div>
    {/each}
  </div>
{/if}

<style>
  .fe-strip-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1rem;
    height: 1rem;
    flex-shrink: 0;
    border: 1.5px solid var(--muted-foreground);
    border-radius: 9999px;
    color: var(--primary);
  }
  .fe-strip-check[aria-checked='true'] {
    border-color: transparent;
  }
</style>
