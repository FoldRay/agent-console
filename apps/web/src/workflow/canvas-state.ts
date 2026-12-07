import type { Node, NodeChange } from "@xyflow/react";
import type { StudioNode } from "@agent-console/workflow";
import type { RoleDefinition, Version, WorkflowDefinition } from "../types.ts";

export type FleetGraphNode = Node<
  { label: string; role: string; agent: string; index: number },
  "fleet"
>;
export interface PositionCommit {
  id: string;
  position: { x: number; y: number };
}

// Business updates must preserve React Flow's measurements and transient drag state.
export function reconcileNodes(
  current: FleetGraphNode[],
  definitions: StudioNode[],
  roles: Version<RoleDefinition>[],
  selected: string | null,
  agentLabels: Record<string,string> = {},
): FleetGraphNode[] {
  const byId = new Map(current.map((node) => [node.id, node]));
  const next = definitions.map((definition, index): FleetGraphNode => {
    const previous = byId.get(definition.id);
    const role = roles.find((r) => r.id === definition.roleId && r.revision === definition.roleRevision)?.definition.name ?? definition.roleId;
    const agent = definition.api ? `API · ${definition.api.id} · v${definition.api.revision}` : agentLabels[definition.agentId!] ?? definition.agentId!;
    const data = previous?.data.label === definition.name && previous.data.role === role &&
      previous.data.agent === agent && previous.data.index === index
      ? previous.data : { label: definition.name, role, agent, index };
    const position = previous && (previous.dragging ||
      (previous.position.x === definition.x && previous.position.y === definition.y))
      ? previous.position : { x: definition.x, y: definition.y };
    const isSelected = definition.id === selected;
    if (previous && previous.data === data && previous.position === position && previous.selected === isSelected) return previous;
    return { ...previous, id: definition.id, type: "fleet", data, position, selected: isSelected };
  });
  return next.length === current.length && next.every((node, index) => node === current[index]) ? current : next;
}

export function completedPositions(changes: NodeChange<FleetGraphNode>[]): PositionCommit[] {
  return changes.flatMap((change) => change.type === "position" && change.position && change.dragging !== true
    ? [{ id: change.id, position: change.position }] : []);
}

export function commitPositions(definition: WorkflowDefinition, positions: PositionCommit[]): WorkflowDefinition {
  const byId = new Map(positions.map((item) => [item.id, item.position]));
  let changed = false;
  const nodes = definition.nodes.map((node) => {
    const position = byId.get(node.id);
    if (!position) return node;
    const x = Math.max(0, Math.min(5000, position.x));
    const y = Math.max(0, Math.min(5000, position.y));
    if (node.x === x && node.y === y) return node;
    changed = true;
    return { ...node, x, y };
  });
  return changed ? { ...definition, nodes } : definition;
}

// Leave space for the rendered card even when earlier nodes have been dragged off-grid.
export function nextNodePosition(nodes: StudioNode[]) {
  for (let slot=0; ;slot++) {
    const x=60+(slot%3)*310, y=70+Math.floor(slot/3)*220;
    if (!nodes.some(node=>Math.abs(node.x-x)<250 && Math.abs(node.y-y)<160)) return {x,y};
  }
}
