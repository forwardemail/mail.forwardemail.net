<script lang="ts">
  /**
   * The tasks made from the open email, under its header: each can be ticked
   * off here, or opened on the Tasks page.
   */
  import { setTaskDone } from '../../stores/tasksStore';
  import { bucketOf, dueLabel } from '../../utils/tasks/task-dates';
  import { taskKey, type TaskItem } from '../../utils/tasks/task-model';
  import { t } from '../../utils/i18n';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';

  interface Props {
    tasks: TaskItem[];
    navigate: (path: string) => void;
    onError: (message: string) => void;
  }

  let { tasks, navigate, onError }: Props = $props();

  const now = new Date();

  // "Today", "Tomorrow" and "Yesterday" in a due label, in the chosen language.
  const DUE_WORDS: Record<string, string> = {
    Today: 'time.today',
    Tomorrow: 'ui.tasks.due.tomorrow',
    Yesterday: 'time.yesterday',
  };
  const dueText = (label: string) =>
    label.replace(/^(Today|Tomorrow|Yesterday)(?=,|$)/, (word) => $t(DUE_WORDS[word]));

  async function toggle(task: TaskItem) {
    try {
      await setTaskDone(task.id, !task.done, task.calendarId);
    } catch (err) {
      onError((err as Error)?.message || $t('ui.tasksPage.strip.changeFailed'));
    }
  }
</script>

{#if tasks.length}
  <div
    class="mt-3 mb-3 flex flex-col gap-2 rounded-md border border-border bg-muted/40 px-4 py-3"
    data-testid="reader-task-strip"
  >
    {#each tasks as task (taskKey(task))}
      <div class="flex min-h-8 items-center gap-3 text-sm">
        <ListTodo class="h-4 w-4 shrink-0 text-muted-foreground" />
        <button
          type="button"
          class="fe-strip-check"
          role="checkbox"
          aria-checked={task.done}
          aria-label={$t(task.done ? 'ui.tasksPage.reopenTask' : 'ui.tasksPage.completeTask', {
            title: task.title,
          })}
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
            {dueText(dueLabel(task, now))}
          </span>
        {/if}
        <button
          type="button"
          class="shrink-0 text-xs text-primary hover:underline"
          data-testid="reader-task-open"
          onclick={() => navigate('/tasks')}
        >
          {$t('ui.tasksPage.strip.openInTasks')}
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
