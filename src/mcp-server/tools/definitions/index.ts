/**
 * @fileoverview Barrel export for all tool definitions.
 * @module mcp-server/tools/definitions
 */

import { arxivGetCitations } from './arxiv-get-citations.tool.js';
import { arxivGetMetadata } from './arxiv-get-metadata.tool.js';
import { arxivListCategories } from './arxiv-list-categories.tool.js';
import { arxivReadPaper } from './arxiv-read-paper.tool.js';
import { arxivSavePaper } from './arxiv-save-paper.tool.js';
import { arxivSearchFullText } from './arxiv-search-full-text.tool.js';
import { arxivSearchPapers } from './arxiv-search-papers.tool.js';

export const allToolDefinitions = [
  arxivSearchPapers,
  arxivSearchFullText,
  arxivGetMetadata,
  arxivGetCitations,
  arxivReadPaper,
  arxivSavePaper,
  arxivListCategories,
];
