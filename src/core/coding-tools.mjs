import * as z from 'zod/v4';
import { DEFAULT_SHELL, SUPPORTED_SHELLS } from '../paths.mjs';
import { applyTextPatch, listFiles, readTextFile, searchText } from './file-tools.mjs';
import { gitDiff, gitStatus, projectContext } from './project-context.mjs';

const pathString = z.string().min(1);
export function createCodingTools(jobManager) {
  const definitions = [
    { name: 'list_files', title: 'List project files', description: 'List files below a root directory with glob, ignore rules and cursor pagination.', inputSchema: {
      root: pathString, directory: z.string().default('.'), glob: z.string().default('**/*'), ignore: z.array(z.string()).max(100).default([]), cursor: z.string().optional(), page_size: z.number().int().min(1).max(1000).default(100),
    }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    { name: 'search_text', title: 'Search project text', description: 'Search UTF-8 text files below a root and return paths, line numbers and previews with pagination.', inputSchema: {
      root: pathString, directory: z.string().default('.'), glob: z.string().default('**/*'), ignore: z.array(z.string()).max(100).default([]), query: z.string().min(1).max(2000), regex: z.boolean().default(false), case_sensitive: z.boolean().default(false), cursor: z.string().optional(), page_size: z.number().int().min(1).max(500).default(100), preview_chars: z.number().int().min(40).max(2000).default(500),
    }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    { name: 'read_file', title: 'Read a text file', description: 'Read a UTF-8 text file by line range and return encoding/newline metadata plus a SHA-256 version used for conflict-safe edits.', inputSchema: {
      root: pathString, path: pathString, start_line: z.number().int().min(1).default(1), end_line: z.number().int().min(1).optional(), max_lines: z.number().int().min(1).max(5000).default(500),
    }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    { name: 'apply_patch', title: 'Apply conflict-safe text patches', description: 'Create, update or delete UTF-8 text files. Updates and deletes require the SHA-256 from read_file; conflicts are refused instead of overwritten.', inputSchema: {
      root: pathString, operations: z.array(z.object({
        path: pathString, action: z.enum(['create', 'update', 'delete']), expected_sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(), content: z.string().optional(),
        edits: z.array(z.object({ old_text: z.string(), new_text: z.string(), replace_all: z.boolean().default(false) })).max(100).optional(),
        newline: z.enum(['preserve', 'lf', 'crlf']).optional(), bom: z.boolean().optional(),
      })).min(1).max(100),
    }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
    { name: 'start_job', title: 'Start a reconnectable job', description: 'Start a non-interactive build/test command. The job continues across HTTP disconnects and can run longer than five minutes.', inputSchema: {
      shell: z.enum(SUPPORTED_SHELLS).default(DEFAULT_SHELL), command: z.string().min(1).max(20000), cwd: z.string().optional(),
      timeout_ms: z.number().int().min(1000).max(7 * 24 * 60 * 60 * 1000).default(2 * 60 * 60 * 1000),
      max_log_bytes: z.number().int().min(1024 * 1024).max(100 * 1024 * 1024).default(20 * 1024 * 1024), artifacts: z.array(z.string()).max(100).default([]),
    }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } },
    { name: 'read_job', title: 'Read job output', description: 'Read reconnectable job state and incremental persisted log events from a byte cursor.', inputSchema: {
      job_id: z.string().uuid(), cursor: z.string().optional(), max_bytes: z.number().int().min(1024).max(1024 * 1024).default(65536),
    }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    { name: 'cancel_job', title: 'Cancel a job', description: 'Cancel a managed job and terminate its owned process tree.', inputSchema: { job_id: z.string().uuid() }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
    { name: 'list_jobs', title: 'List persisted jobs', description: 'List reconnectable job records, including completed and interrupted jobs after service restart.', inputSchema: {
      status: z.enum(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'timed_out', 'interrupted']).optional(), cursor: z.string().optional(), page_size: z.number().int().min(1).max(200).default(50),
    }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    { name: 'project_context', title: 'Inspect project context', description: 'Inspect Git root/status, applicable AGENTS.md files, and discovered build/test entry points for the current directory.', inputSchema: { cwd: z.string().optional() }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    { name: 'git_status', title: 'Read structured Git status', description: 'Return repository root, branch, upstream, HEAD and structured changed paths without modifying the repository.', inputSchema: { cwd: z.string().optional() }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    { name: 'git_diff', title: 'Read paginated Git diff', description: 'Return a no-color Git diff in line pages, optionally staged or limited to pathspecs.', inputSchema: {
      cwd: z.string().optional(), staged: z.boolean().default(false), pathspec: z.array(z.string()).max(100).default([]), context_lines: z.number().int().min(0).max(20).default(3), cursor: z.string().optional(), page_size_lines: z.number().int().min(20).max(2000).default(400),
    }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
  ];
  const handlers = {
    list_files: listFiles, search_text: searchText, read_file: readTextFile, apply_patch: applyTextPatch,
    start_job: args => jobManager.start(args), read_job: args => jobManager.read(args), cancel_job: args => jobManager.cancel(args), list_jobs: args => jobManager.list(args),
    project_context: projectContext, git_status: gitStatus, git_diff: gitDiff,
  };
  return { definitions, has: name => Object.hasOwn(handlers, name), call: (name, args) => handlers[name](args) };
}