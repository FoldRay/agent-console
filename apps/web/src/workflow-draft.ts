import { parseDemoWorkflow } from "@agent-console/workflow";
import type { WorkflowDefinition } from "@agent-console/workflow";
export function migrateLegacyWorkflow(
  value: unknown,
  roleRevision: number,
): WorkflowDefinition | null {
  if (!value) return null;
  try {
    const legacy = parseDemoWorkflow(value);
    const idMap = new Map<string, string>();
    const nodes = legacy.nodes.map((node, index) => {
      const id = crypto.randomUUID();
      if (node.id) idMap.set(node.id, id);
      return {
        id,
        name: node.name,
        ...(node.api?{api:{id:node.api.id,revision:node.api.revision,parameters:node.api.parameters}}:{agentId:node.agentId!}),
        roleId: node.role?.id ?? "writer",
        roleRevision: node.role?.revision ?? roleRevision,
        ...(node.skills?.length ? { skills: node.skills.map((s) => ({ id: s.id, revision: s.revision })) } : {}),
        ...(node.outputs?.length ? { outputs: node.outputs } : {}),
        prompt: [node.description, node.prompt].filter(Boolean).join("\n\n").slice(0, 16000),
        x: 60 + (index % 3) * 310,
        y: 70 + Math.floor(index / 3) * 220,
      };
    });
    const edges = legacy.edges
      ? legacy.edges
          .map((e) => ({ from: idMap.get(e.from) ?? "", to: idMap.get(e.to) ?? "" }))
          .filter((e) => e.from && e.to)
      : nodes
          .slice(1)
          .map((node, index) => ({ from: nodes[index]!.id, to: node.id }));
    return {
      name: legacy.name,
      nodes,
      edges,
    };
  } catch {
    return null;
  }
}
