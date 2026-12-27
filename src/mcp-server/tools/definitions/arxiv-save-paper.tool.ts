/**
 * @fileoverview arxiv_save_paper tool — download a paper's PDF into the operator's folder.
 * Listed only over stdio with `ARXIV_SAVE_DIR` set. See issue #162.
 * @module mcp-server/tools/definitions/arxiv-save-paper
 */

import { disabledTool, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { savePaperEnabled } from '@/config/import-time-switches.js';
import { getServerConfig } from '@/config/server-config.js';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';
import { PAPER_SEARCH_HINT, paperIdForms, paperIdFromInput } from '@/services/arxiv/paper-id.js';
import { MetadataSourceSchema, MIRROR_HARVEST_TIME } from '@/services/arxiv/types.js';

const savePaper = tool('arxiv_save_paper', {
  description:
    "Save one arXiv paper's PDF as a file in the folder the user set up for this server, and return the file's path. Use it when the user wants to keep the file; to read or quote a paper, use arxiv_read_paper, which saves nothing. A file already in the folder is never replaced.",
  // A repeat is refused with the path of the file already there, so it adds nothing.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },

  errors: [
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'paper_id is not an arXiv identifier in an accepted form.',
      recovery: `Send an ID like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); a citation like "arXiv:2401.12345v2 [cs.CL] 1 Jan 2024" or an arxiv.org abs, pdf, or html URL also works. ${PAPER_SEARCH_HINT}`,
    },
    {
      reason: 'invalid_filename',
      code: JsonRpcErrorCode.ValidationError,
      when: 'filename holds a character or takes a form that a file name cannot have on every system, or is too long.',
      recovery:
        'Send filename again with the changes the message lists, or leave it out to name the file by its arXiv ID.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'file_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The save folder already holds something under this name.',
      recovery:
        'If error.data.path is the paper already saved, use that file; otherwise save under another filename.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'folder_unusable',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The save folder cannot be created or written to, or is not a folder.',
      recovery:
        'Ask the user to fix the folder in error.data.path, or to set ARXIV_SAVE_DIR to another folder and restart the server.',
      thrownBy: 'service',
    },
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'arXiv has no paper with this ID, or no such version when the ID pins one.',
      recovery:
        'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'content_unavailable',
      code: JsonRpcErrorCode.NotFound,
      when: 'This version of the paper exists, but arXiv serves no PDF for it (for example, a withdrawn version).',
      recovery:
        'Another version may have a PDF: call arxiv_get_metadata with include_versions for the version list, then save one by its pinned ID.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'not_a_pdf',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'arXiv answered the PDF request with something other than a PDF, such as an error page.',
      retryable: true,
      recovery: 'Wait a minute and retry; if it fails again, give the user error.data.pdfUrl.',
      thrownBy: 'service',
    },
    {
      reason: 'version_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'A version-pinned paper_id was requested, arXiv is unreachable, and the local mirror holds only a different version — a version the mirror does not hold needs the live API.',
      retryable: true,
      recovery:
        'Retry once arXiv is reachable, or request the version reported in error.data.mirrorVersion.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'arXiv has throttled requests (HTTP 429 or "Rate exceeded." body).',
      retryable: true,
      recovery:
        'Wait error.data.cooldownAppliedMs milliseconds before retrying, and lower concurrent arXiv calls.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'arXiv rejected the metadata lookup (HTTP 4xx other than 403 and 429).',
      recovery: 'Verify the paper ID format (e.g., "2401.12345" or "2401.12345v2") and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'access_denied',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "arXiv refused this server's metadata lookup or PDF download (HTTP 403 Forbidden), whatever the paper ID.",
      recovery:
        "arXiv is refusing this server's requests, so changing the paper ID will not help; retry later.",
      thrownBy: 'service',
    },
  ],

  input: z.object({
    paper_id: z
      .string()
      .trim()
      .min(1, 'Paper ID cannot be empty. Provide an arXiv ID (e.g., "2401.12345").')
      // A getter, so the DOI and ar5iv forms are advertised only while accepted (#122).
      .meta({
        get description() {
          return `arXiv paper ID: ${paperIdForms()}. Without a version, the latest is saved.`;
        },
      }),
    filename: z
      .string()
      .trim()
      .optional()
      .describe(
        'Name for the file, e.g. "Attention Is All You Need [1706.03762v7].pdf"; .pdf is added when missing. It cannot hold / \\ : * ? " < > |, which paper titles often do: write " - " for a colon and "-" for a slash, and leave out the others. Also refused: a folder path, a leading dot, control characters, a Windows device name such as CON or COM1, and more than 255 UTF-8 bytes. Omitted or blank, the file is named by its versioned ID: 2401.12345v2.pdf, or hep-th_9901001v3.pdf for a pre-2007 ID.',
      ),
  }),

  // The spellings arxiv_read_paper takes.
  inputAliases: { arxiv_id: 'paper_id', id: 'paper_id' },

  output: z.object({
    paper_id: z.string().describe('arXiv ID of the version saved.'),
    title: z
      .string()
      .optional()
      .describe(
        "Paper title. Absent for a superseded version of a pre-2007 paper whose metadata arXiv's API will not return.",
      ),
    path: z.string().describe('Absolute path of the saved PDF.'),
    filename: z.string().describe('Name of the saved PDF, the last part of path.'),
    size_bytes: z.number().int().describe('Size of the saved PDF in bytes.'),
    abstract_url: z.string().describe('arXiv abstract page URL for attribution.'),
    metadata_source: MetadataSourceSchema.describe(
      "Where paper_id, title, and abstract_url came from: arxiv_api is arXiv's live API, mirror is this server's local copy of arXiv's metadata. The PDF itself always comes from arXiv.",
    ),
    mirror_harvested_at: z
      .string()
      .optional()
      .describe(`${MIRROR_HARVEST_TIME} Present only when metadata_source is mirror.`),
    mirror_fallback: z
      .literal(true)
      .optional()
      .describe(
        "Present, true, when the mirror supplied the metadata because the live arXiv lookup failed or had not answered in time, so the version saved may be older than arXiv's latest. Absent otherwise.",
      ),
  }),

  async handler(input, ctx) {
    const paperId = paperIdFromInput(input.paper_id, ctx);
    if (!paperId) {
      throw ctx.fail(
        'invalid_id',
        `'${input.paper_id}' is not an arXiv ID. Use ${paperIdForms()}.`,
        { paperId: input.paper_id },
      );
    }
    const { saveDir } = getServerConfig();
    if (saveDir === undefined) {
      throw ctx.fail('folder_unusable', 'ARXIV_SAVE_DIR is not set, so there is no save folder.');
    }
    // The framework reads a blank optional input as unset on read-only tools alone.
    const filename = input.filename || undefined;
    const saved = await getArxivService().savePaper(paperId, { filename, folder: saveDir }, ctx);
    ctx.log.info('Paper saved', {
      paperId: saved.paper_id,
      sizeBytes: saved.size_bytes,
      metadataSource: saved.metadata_source,
    });
    return saved;
  },

  format: (result) => {
    const code = (text: string) => markdown().inlineCode(text).build();
    const lines = [
      // A code span keeps the title's TeX, and a path's backslashes and
      // underscores, byte-for-byte (#91).
      ...(result.title ? [`# ${code(result.title)}`] : []),
      `arXiv:${escapeMarkdownInline(result.paper_id)} | Saved: ${result.size_bytes} bytes`,
      `Path: ${code(result.path)}`,
      `File name: ${code(result.filename)}`,
      `Abstract: ${markdownLink(result.abstract_url, result.abstract_url)}`,
      [
        `Metadata source (not the PDF): ${result.metadata_source}`,
        result.mirror_harvested_at &&
          `, whose last harvest completed ${escapeMarkdownInline(result.mirror_harvested_at)}`,
        result.mirror_fallback &&
          '; used as a fallback because the live arXiv lookup failed or was too slow, so this may not be the latest version',
      ]
        .filter(Boolean)
        .join(''),
    ];
    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});

export const arxivSavePaper = savePaperEnabled()
  ? savePaper
  : disabledTool(savePaper, {
      reason:
        'Saves a file on the machine the server runs on, so it is offered only over stdio, with a save folder set.',
      hint: 'Run the server over stdio with ARXIV_SAVE_DIR set to a folder.',
    });
