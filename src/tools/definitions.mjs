// Static MCP tool schema definitions and permission-mode mappings for the built-in workspace kernel.

export const TOOL_DEFS = [
  {
    name: 'list_dir',
    title: 'List Directory',
    description:
      'List files and directories inside the sandboxed workspace. Skips .git and node_modules, caps at 300 entries.',
    annotations: { title: 'List Directory', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or workspace-contained directory path (default ".").' },
        depth: { type: 'integer', minimum: 1, maximum: 4, description: 'Maximum recursion depth (default 2, max 4).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    title: 'Search Files',
    description:
      'Search UTF-8 text files inside the workspace using a regex or literal substring pattern (runs in a worker thread with a timeout, default 3000ms). Supports include/exclude path globs, caseSensitive, literal, filesOnly, and contextLines (0-5 surrounding lines). Skips binary files, files >1MB, .git, node_modules and protected sensitive paths.',
    annotations: { title: 'Search Files', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, description: 'Regular expression (or literal substring fallback) to search for.' },
        path: { type: 'string', description: 'Optional relative directory or file path to search within (default ".").' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum matching lines to return (default 50, max 200).' },
        include: { type: 'array', items: { type: 'string' }, description: 'Optional glob filters on relative paths to include (e.g. ["src/**/*.js", "*.md"]).' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'Optional glob filters on relative paths to exclude (e.g. ["dist/**", "*.lock"]).' },
        caseSensitive: { type: 'boolean', description: 'Case-sensitive matching (default true).' },
        literal: { type: 'boolean', description: 'Treat pattern as a literal string instead of a regular expression.' },
        filesOnly: { type: 'boolean', description: 'Return only matching file paths instead of line matches.' },
        contextLines: { type: 'integer', minimum: 0, maximum: 5, description: 'Include up to N lines of before/after context for each match (default 0).' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 15000, description: 'Search time budget in ms (default 3000, max 15000).' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_files',
    title: 'Find Files',
    description:
      'Find files by path glob or substring (case-insensitive) in a worker thread with a timeout. Supports *, ** and ?. A pattern without "/" matches basenames at any depth ("*.md" == "**/*.md"); use "src/*.js" for a specific directory. Supports exclude/maxDepth, skips .git, node_modules and protected sensitive paths. Returns up to 500 matches.',
    annotations: { title: 'Find Files', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, description: 'Path glob (e.g. "src/**/*.js", "*.md") or plain substring when no wildcard is present.' },
        path: { type: 'string', description: 'Optional directory to search within (default ".").' },
        maxResults: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum number of file paths to return (default 100, max 500).' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'Optional globs on relative paths to exclude (patterns without "/" match basenames at any depth).' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 32, description: 'Maximum directory depth to traverse (default 32, max 32).' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 15000, description: 'Find timeout budget in ms (default 3000, max 15000).' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    title: 'Read File',
    description:
      'Read lines from a text file inside the workspace (1-based inclusive line numbers, capped at 800 lines or 64KB; lines longer than 2000 characters are truncated with a marker). Returns raw-byte sha256, byteSize and validUtf8; feed sha256 into expectedSha256 before writing. truncated=true covers line/byte/range truncation and reports truncatedReason(s).',
    annotations: { title: 'Read File', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        startLine: { type: 'integer', minimum: 1, description: '1-based start line number (default 1).' },
        endLine: { type: 'integer', minimum: 1, description: '1-based inclusive end line number.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_many_files',
    title: 'Read Multiple Files',
    description:
      'Batch-read up to 20 workspace text files in a single round-trip with a shared byte budget (default 128KB, max 192KB). Returns per-file line-numbered content and raw-byte sha256; individual errors do not fail the rest of the batch. Prefer this over repeated read_file calls when inspecting multiple files.',
    annotations: { title: 'Read Multiple Files', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'List of files (with optional line ranges) to read.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
              startLine: { type: 'integer', minimum: 1, description: 'Optional 1-based start line.' },
              endLine: { type: 'integer', minimum: 1, description: 'Optional 1-based inclusive end line.' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        maxTotalBytes: { type: 'integer', minimum: 4096, maximum: 196608, description: 'Shared byte budget across all files (default 131072, max 196608).' },
      },
      required: ['files'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_media',
    title: 'Read Image / Media',
    description:
      'Read a local image/visual asset (.png, .jpg, .jpeg, .webp, .gif, .svg, up to 4MB) inside the workspace and return it as a multimodal image block (or UTF-8 XML for SVG) so Web AI can inspect screenshots, diagrams, and UI assets directly.',
    annotations: { title: 'Read Image / Media', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Image file path inside the workspace.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_file_info',
    title: 'Get File Info',
    description:
      'Return metadata for a workspace path: type (file/directory), size, mtime, and SHA-256 for files up to 20MB. Use the SHA-256 as expectedSha256 for replace/delete changes in apply_patch.',
    annotations: { title: 'Get File Info', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File or directory path inside the workspace.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'git_inspect',
    title: 'Inspect Git Repository',
    description:
      'Safely inspect Git repository state in readonly/write/full mode without exposing .git internals or requiring shell access. Supports fixed read-only actions: status (branch & modified files), diff (unstaged/staged diff), log (recent commits), and show (commit details). Sensitive file paths and their diffs are automatically redacted.',
    annotations: { title: 'Inspect Git Repository', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'show'], description: 'Read-only Git operation to run.' },
        staged: { type: 'boolean', description: 'For diff: inspect staged (--staged) changes instead of working tree changes.' },
        statOnly: { type: 'boolean', description: 'For diff/show: return compact --stat summary instead of full patch.' },
        ref: { type: 'string', description: 'Optional git ref/commit/range (e.g. "HEAD~1", "main..HEAD") for log, diff, or show.' },
        path: { type: 'string', description: 'Optional workspace-relative path to scope the inspection.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'For log: number of recent commits to return (default 15, max 50).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    title: 'Write File',
    description:
      'Create or overwrite a UTF-8 file inside the workspace (automatically creates parent directories). Only available in write/full mode. expectedSha256 is the raw-byte SHA-256 from read_file/get_file_info; overwriting an existing non-UTF-8/binary file requires it.',
    annotations: { title: 'Write File', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        content: { type: 'string', description: 'Full UTF-8 file content to write.' },
        expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file (from read_file/get_file_info) to guard against overwriting newer changes.' },
        dryRun: { type: 'boolean', description: 'Validate and preview diff without writing to disk.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    title: 'Edit File',
    description:
      'Perform one or more exact string replacements in a valid UTF-8 file inside the workspace (non-UTF-8 files are refused with NOT_VALID_UTF8). Supply either target+replacement OR edits:[{target,replacement,replaceAll?}] (up to 30 sequential hunks applied atomically). Each target must match EXACTLY ONCE by default; set replaceAll: true for every occurrence. LF targets match CRLF files while preserving each untouched line ending. dryRun:true validates/diffs without writing. Only available in write/full mode.',
    annotations: { title: 'Edit File', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
        target: { type: 'string', minLength: 1, description: 'Exact existing text to replace (for single-hunk edit).' },
        replacement: { type: 'string', description: 'Replacement text (for single-hunk edit).' },
        replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default false).' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          description: 'Multiple sequential replacements in the same file (use instead of target/replacement).',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string', minLength: 1, description: 'Exact existing text to replace.' },
              replacement: { type: 'string', description: 'Replacement text.' },
              replaceAll: { type: 'boolean', description: 'Replace every occurrence of this hunk (default false).' },
            },
            required: ['target', 'replacement'],
            additionalProperties: false,
          },
        },
        expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file (from read_file/get_file_info) to guard against stale edits.' },
        dryRun: { type: 'boolean', description: 'Validate and return diff/hashes without writing to disk.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'apply_patch',
    title: 'Apply Multi-File Patch',
    description:
      'Apply a structured multi-file patch in write/full mode: up to 50 create/replace/delete/move changes. All changes are validated first; replace supports single oldText/newText OR edits:[{oldText,newText}] for multiple non-adjacent hunks in one file; move renames/relocates text or binary files atomically via toPath; optional raw-byte expectedSha256 prevents stale writes (not allowed for create); failed applies are rolled back automatically. dryRun:true validates without writing. Prefer this over many edit_file calls for multi-file edits.',
    annotations: { title: 'Apply Multi-File Patch', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        changes: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['create', 'replace', 'delete', 'move'] },
              path: { type: 'string', minLength: 1, description: 'File path inside the workspace.' },
              toPath: { type: 'string', minLength: 1, description: 'Destination path inside the workspace (required for move).' },
              content: { type: 'string', description: 'Full content for create.' },
              oldText: { type: 'string', minLength: 1, description: 'Exact text to replace (must occur exactly once) for replace.' },
              newText: { type: 'string', description: 'Replacement text for replace.' },
              edits: {
                type: 'array',
                minItems: 1,
                maxItems: 30,
                description: 'Multiple sequential {oldText, newText} hunks for a single replace entry.',
                items: {
                  type: 'object',
                  properties: {
                    oldText: { type: 'string', minLength: 1 },
                    newText: { type: 'string' },
                  },
                  required: ['oldText', 'newText'],
                  additionalProperties: false,
                },
              },
              expectedSha256: { type: 'string', description: 'Optional raw-byte SHA-256 of the current file for replace/delete/move (not allowed for create).' },
            },
            required: ['type', 'path'],
            additionalProperties: false,
          },
        },
        dryRun: { type: 'boolean', description: 'Validate all changes and return planned hashes/diff preview without touching disk.' },
      },
      required: ['changes'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_command',
    title: 'Run Shell Command',
    description:
      'Execute a shell command with the workspace as working directory (default timeout 30s, max 120s). Output shows at most 16KB head + 16KB tail per stream; when truncated, pass the returned outputId to read_command_output to inspect or search the full log (up to 2MB per stream). On timeout the whole process tree is terminated. Only available in full mode. Commands run with your user privileges: the working directory is constrained, the process is NOT sandboxed.',
    annotations: { title: 'Run Shell Command', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1, description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Optional working directory inside the workspace (default ".").' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Command timeout in milliseconds (default 30000, max 120000).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_command_output',
    title: 'Read Command Output',
    description:
      'Read or search the full spilled stdout/stderr log saved by a previous run_command call using its outputId. Solves sandbox restrictions on reading state-directory log paths directly. Only available in full mode.',
    annotations: { title: 'Read Command Output', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        outputId: { type: 'string', minLength: 8, description: 'The outputId returned by run_command.' },
        stream: { type: 'string', enum: ['stdout', 'stderr'], description: 'Which stream log to inspect (default "stdout").' },
        startLine: { type: 'integer', minimum: 1, description: '1-based start line (when reading a range).' },
        endLine: { type: 'integer', minimum: 1, description: '1-based inclusive end line.' },
        pattern: { type: 'string', description: 'Optional regex/text filter to search matching lines inside the full output.' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum matching lines when pattern is specified (default 50).' },
      },
      required: ['outputId'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_info',
    title: 'Get Workspace Info',
    description: 'Return the workspace root, current permission mode, and available tools.',
    annotations: { title: 'Get Workspace Info', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export const TOOL_NAMES_BY_MODE = {
  readonly: ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'workspace_info'],
  write: ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'workspace_info'],
  full: ['list_dir', 'search_files', 'find_files', 'read_file', 'read_many_files', 'read_media', 'get_file_info', 'git_inspect', 'write_file', 'edit_file', 'apply_patch', 'run_command', 'read_command_output', 'workspace_info'],
};
