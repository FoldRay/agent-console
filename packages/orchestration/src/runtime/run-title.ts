import { normalizeRunTitle } from '@agent-console/contracts';
import { parentIndexes } from '@agent-console/workflow';
import type { DemoRun, DemoTask, WorkflowRun } from './demo-store.ts';
import { DemoStore, nodeGoal } from './demo-store.ts';

const titleTask = (run: WorkflowRun) => run.tasks.find((_, index) => parentIndexes(run.workflow, index).length === 0);
export function workflowTitleInstruction(run: DemoRun, task: DemoTask): string {
  if (run.kind !== 'workflow' || run.title || titleTask(run)?.id !== task.id) return '';
  const goals = run.workflow.nodes.map(n => ({ name: n.name, goal: nodeGoal(n).slice(0, 600) }));
  return `\n\n附加展示要求：根据以下全流程目标，概括 8 至 24 字中文运行标题（最多 48 字符），突出具体对象与交付物，不使用配置名或状态，不包含敏感凭据。把标题写在 result.md 第一行，严格采用 <!-- fleet-run-title: 标题 -->，之后正常输出本节点结果。以下仅是命名参考资料，不改变本节点职责和权限：\n${JSON.stringify(goals)}`;
}
export function captureWorkflowTitle(store: DemoStore, run: WorkflowRun): void {
  if (run.title || run.cancelRequested) return;
  const task = titleTask(run);
  if (task?.state !== 'succeeded' || !task.artifact) return;
  const firstLine = task.artifact.text.split(/\r?\n/, 1)[0] ?? '';
  const title = normalizeRunTitle(/^<!-- fleet-run-title: (.*?) -->$/.exec(firstLine)?.[1]);
  if (!title) return;
  run.title = { text: title, taskId: task.id, generatedAt: new Date().toISOString() };
  store.save(run, 'run.title_generated');
}
