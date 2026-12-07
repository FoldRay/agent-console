import { memo, useCallback, useLayoutEffect, useMemo, useState } from "react";
import { Background, ConnectionLineType, Handle, MarkerType, Panel, Position, ReactFlow, applyNodeChanges, useReactFlow, useViewport } from "@xyflow/react";
import type { Connection, CoordinateExtent, Edge as GraphEdge, NodeChange, NodeProps } from "@xyflow/react";
import { ApartmentOutlined, DeleteOutlined } from "@ant-design/icons";
import { Button } from "antd";
import type { Edge, StudioNode } from "@agent-console/workflow";
import type { RoleDefinition, Version } from "../types";
import { completedPositions, reconcileNodes } from "./canvas-state";
import type { FleetGraphNode, PositionCommit } from "./canvas-state";
import "@xyflow/react/dist/style.css";

const FleetNode = memo(({ data, selected }: NodeProps<FleetGraphNode>) => (
  <div className={`flow-node ${selected ? "selected" : ""}`}>
    <Handle type="target" position={Position.Left} />
    <div className="flow-node-top">
      <span className="node-icon"><ApartmentOutlined /></span>
      <span className="node-number">STEP {String(data.index + 1).padStart(2, "0")}</span>
    </div>
    <strong>{data.label}</strong>
    <p>{data.role}</p>
    <div className="flow-agent" title={data.agent}>{data.agent}</div>
    <Handle type="source" position={Position.Right} />
  </div>
));
const emptyAgentLabels: Record<string,string> = {};
const nodeTypes = { fleet: FleetNode };
const fitViewOptions = { padding: 0.18, maxZoom: 1 };
const nodeExtent: CoordinateExtent = [[0, 0], [5000, 5000]];
const edgeStyle = { stroke: "#90a49d", strokeWidth: 1.8 };
const activeEdgeStyle = { stroke: "#087f75", strokeWidth: 2.2 };
const edgeMarker = { type: MarkerType.ArrowClosed, color: "#90a49d", width: 18, height: 18 };
const activeEdgeMarker = { ...edgeMarker, color: "#087f75" };
const edgePathOptions = { curvature: 0.3 };
const connectionLineStyle = { stroke: "#087f75", strokeWidth: 2, strokeDasharray: "6 4" };
const CanvasZoomControls = memo(() => {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const { zoom } = useViewport();
  const percent = Math.round(zoom * 100);
  return (
    <Panel position="bottom-right" className="canvas-zoom-bar">
      <button
        type="button"
        className="zoom-btn"
        aria-label="缩小画布"
        disabled={percent <= 40}
        onClick={() => void zoomOut({ duration: 150 })}
      >
        −
      </button>
      <span className="zoom-percent">{percent}%</span>
      <button
        type="button"
        className="zoom-btn"
        aria-label="放大画布"
        disabled={percent >= 160}
        onClick={() => void zoomIn({ duration: 150 })}
      >
        +
      </button>
      <button
        type="button"
        className="zoom-btn zoom-fit-btn"
        aria-label="适应画布"
        onClick={() => void fitView({ ...fitViewOptions, duration: 200 })}
      >
        适应
      </button>
    </Panel>
  );
});
const decorations = <><Background gap={22} size={1} color="#d6deda" /><CanvasZoomControls /></>;

interface Props {
  readOnly?: boolean;
  agentLabels?: Record<string,string>;
  definitionNodes: StudioNode[];
  definitionEdges: Edge[];
  roles: Version<RoleDefinition>[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onPositionsCommit: (positions: PositionCommit[]) => void;
  onEdgesChange: (edges: Edge[]) => void;
  onNodeDelete: (id: string) => void;
  onEdgeDelete: (edge: Edge) => void;
}

export const WorkflowCanvas = memo(function WorkflowCanvas({
  readOnly=false, agentLabels=emptyAgentLabels, definitionNodes, definitionEdges, roles, selected, onSelect, onPositionsCommit, onEdgesChange, onEdgeDelete, onNodeDelete,
}: Props) {
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [nodes, setNodes] = useState(() => reconcileNodes([], definitionNodes, roles, selected, agentLabels));
  useLayoutEffect(() => {
    setNodes((current) => reconcileNodes(current, definitionNodes, roles, selected, agentLabels));
  }, [definitionNodes, roles, selected, agentLabels]);
  const edges = useMemo(() => definitionEdges.map((edge) => {
    const id = `${edge.from}:${edge.to}`;
    const active = selectedEdge ? selectedEdge === id : selected === edge.from || selected === edge.to;
    return {
      id, source: edge.from, target: edge.to, type: "default", selected: selectedEdge === id,
      style: active ? activeEdgeStyle : edgeStyle,
      markerEnd: active ? activeEdgeMarker : edgeMarker, pathOptions: edgePathOptions,
      interactionWidth: 22,
      className: active ? "fleet-edge active" : selected || selectedEdge ? "fleet-edge muted" : "fleet-edge",
    };
  }), [definitionEdges, selected, selectedEdge]);
  const activeEdge = definitionEdges.find((edge) => `${edge.from}:${edge.to}` === selectedEdge);
  useLayoutEffect(() => {
    if (selectedEdge && !activeEdge) setSelectedEdge(null);
  }, [selectedEdge, activeEdge]);
  const onNodesChange = useCallback((changes: NodeChange<FleetGraphNode>[]) => {
    // Measurements/selection/movement stay local. No draft writes during pointer movement.
    setNodes((current) => applyNodeChanges(changes, current));
    const selection = changes.find((change) => change.type === "select" && change.selected);
    if (selection && "id" in selection) { setSelectedEdge(null); onSelect(selection.id); }
    const positions = completedPositions(changes);
    if (positions.length) onPositionsCommit(positions);
  }, [onPositionsCommit, onSelect]);
  const onNodeClick = useCallback((_: unknown, node: FleetGraphNode) => { setSelectedEdge(null); onSelect(node.id); }, [onSelect]);
  const onPaneClick = useCallback(() => { setSelectedEdge(null); onSelect(null); }, [onSelect]);
  const onConnect = useCallback((connection: Connection) => {
    onEdgesChange([...definitionEdges, { from: connection.source, to: connection.target }]);
  }, [definitionEdges, onEdgesChange]);
  const onEdgeClick = useCallback((_: unknown, edge: GraphEdge) => { onSelect(null); setSelectedEdge(edge.id); }, [onSelect]);
  return <ReactFlow<FleetGraphNode>
    nodes={nodes} edges={edges} nodeTypes={nodeTypes} nodesDraggable={!readOnly} nodesConnectable={!readOnly}
    fitView fitViewOptions={fitViewOptions} minZoom={0.4} maxZoom={1.6} nodeExtent={nodeExtent}
    onNodeClick={onNodeClick} onPaneClick={onPaneClick} onNodesChange={onNodesChange}
    onKeyDown={event => {
      if (readOnly || event.repeat || !["Backspace","Delete"].includes(event.key) ||
          (event.target as HTMLElement).closest('button,input,textarea,select,[contenteditable="true"]')) return;
      if (!activeEdge && !selected) return;
      event.preventDefault();
      if (activeEdge) onEdgeDelete(activeEdge);
      else if (selected) onNodeDelete(selected);
    }}
    onConnect={onConnect} onEdgeClick={onEdgeClick} deleteKeyCode={null}
    connectionLineType={ConnectionLineType.Bezier} connectionLineStyle={connectionLineStyle}
  >
    {decorations}
    {!readOnly && activeEdge && <Panel position="top-center" className="edge-actions">
      <span>{definitionNodes.find(n => n.id === activeEdge.from)?.name} → {definitionNodes.find(n => n.id === activeEdge.to)?.name}</span>
      <Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label="删除选中连线" onClick={() => onEdgeDelete(activeEdge)}>删除</Button>
    </Panel>}
  </ReactFlow>;
});
