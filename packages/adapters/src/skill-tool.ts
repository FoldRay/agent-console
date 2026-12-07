export const SKILL_TOOL_NAME = 'fleet_read_skill';
export const CLAUDE_SKILL_TOOL_NAME = 'mcp__fleet_permission__read_skill';
export const SKILL_TOOL_DESCRIPTION = 'Read a UTF-8 text attachment from this task\'s frozen skill bundles. Path is relative to .fleet-skills (skill-<id>/v<revision>/<file>). No script execution or arbitrary filesystem access. Use offset from nextOffset for additional pages.';
export const SKILL_TOOL_SCHEMA = {
  type: 'object', properties: {
    path: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 16000 },
  }, required: ['path'], additionalProperties: false,
};
