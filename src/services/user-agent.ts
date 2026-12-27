/**
 * @fileoverview The User-Agent this server names itself with to every upstream a tool call asks.
 * @module services/user-agent
 */

/**
 * arXiv's API guidance asks for a descriptive one, so its operators can identify
 * a misbehaving client and reach whoever maintains it.
 */
export const USER_AGENT = 'arxiv-mcp-server (+https://github.com/cyanheads/arxiv-mcp-server)';
