import type { TerminalTopic } from '@agent-console/contracts';

export function TerminalCaption({label,topic}:{label:string; topic?:TerminalTopic | undefined}) {
  const headline = topic?.title || topic?.summary;
  const detail = topic?.summary !== headline ? topic?.summary : undefined;
  return <span className="terminal-caption">
    <span className="terminal-caption-line">
      <strong title={headline}>{headline || label}</strong>
      {headline && <small>{label}</small>}
    </span>
    {detail && <span className="terminal-caption-detail" title={detail}>{detail}</span>}
  </span>;
}
