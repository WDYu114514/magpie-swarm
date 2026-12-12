import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 32 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_HITS = 100;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_CMD_OUTPUT_BYTES = 16 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(rootPath, candidatePath) {
  const root = normalizeForCompare(rootPath);
  const cand = normalizeForCompare(candidatePath);
  if (cand === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return cand.startsWith(prefix);
}

/**
 * Resolve a relative or workspace-contained path safely, preventing directory traversal
 * and symlink escapes outside `workspacePath`.
 * @param {string} workspacePath
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveSafePath(workspacePath, targetPath = '.') {
  const root = path.resolve(workspacePath);
  const raw = String(targetPath ?? '.').trim() || '.';
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);

  if (!isInsideRoot(root, candidate)) {
    throw new Error(`Path escapes workspace boundary: ${targetPath}`);
  }

  let realRoot = root;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    // Root might not exist in synthetic tests; lexical check already ran
  }

  // Walk every path component from root to candidate to catch dangling or escaping symlinks
  const rel = path.relative(root, candidate);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      let resolvedTarget = null;
      try {
        resolvedTarget = fs.realpathSync(cur);
      } catch {
        // Dangling symlink: resolve link target lexically and verify its nearest existing ancestor
        const rawLink = fs.readlinkSync(cur);
        resolvedTarget = path.isAbsolute(rawLink)
          ? path.resolve(rawLink)
          : path.resolve(path.dirname(cur), rawLink);
      }
      if (!isInsideRoot(realRoot, resolvedTarget)) {
        throw new Error(`Resolved symlink escapes workspace boundary: ${targetPath}`);
      }
      // Also check nearest existing ancestor of resolvedTarget
      let anc = resolvedTarget;
      while (anc && !fs.existsSync(anc)) {
        const p = path.dirname(anc);
        if (p === anc) break;
        anc = p;
      }
      if (anc && fs.existsSync(anc)) {
        const realAnc = fs.realpathSync(anc);
        if (!isInsideRoot(realRoot, realAnc)) {
          throw new Error(`Resolved symlink escapes workspace boundary: ${targetPath}`);
        }
      }
    }
  }

  // Verify nearest existing ancestor does not symlink outside workspace
  let probe = candidate;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    if (!isInsideRoot(realRoot, realProbe)) {
      throw new Error(`Resolved symlink escapes workspace boundary: ${targetPath}`);
    }
  }

  return candidate;
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  return {
    text: buf.subarray(0, maxBytes).toString('utf8') + '\n...[truncated]',
    truncated: true,
  };
}

function execShell(command, cwd, timeoutMs, signal) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const bin = isWin ? 'powershell.exe' : '/bin/sh';
    const args = isWin ? ['-NoProfile', '-Command', command] : ['-c', command];

    const child = spawn(bin, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const outTrunc = truncateUtf8(stdout, MAX_CMD_OUTPUT_BYTES);
      const errTrunc = truncateUtf8(stderr, MAX_CMD_OUTPUT_BYTES);
      resolve({
        exit_code: code,
        timed_out: timedOut,
        aborted,
        stdout: outTrunc.text,
        stderr: errTrunc.text,
      });
    };

    const onAbort = () => {
      aborted = true;
      child.kill();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (Buffer.byteLength(stdout, 'utf8') < MAX_CMD_OUTPUT_BYTES * 2) {
        stdout += chunk.toString('utf8');
      }
    });
    child.stderr.on('data', (chunk) => {
      if (Buffer.byteLength(stderr, 'utf8') < MAX_CMD_OUTPUT_BYTES * 2) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(-1);
    });
    child.on('close', (code) => {
      finish(code ?? -1);
    });
  });
}

/**
 * Build OpenAI-compatible tool schemas and an executor bound to a workspace, role, and mode.
 * @param {{
 *   workspacePath: string,
 *   mode?: 'readonly'|'readwrite',
 *   role?: string,
 *   boardApi?: { post: Function, read: Function },
 *   overviewApi?: { write: Function, read: Function },
 *   helperApi?: { add: Function, kill: Function },
 * }} config
 */
export function createWorkerToolkit({
  workspacePath,
  mode = 'readonly',
  role = 'worker',
  boardApi = null,
  overviewApi = null,
  helperApi = null,
}) {
  const isNarrator = role === 'narrator';
  const isReadWrite = !isNarrator && mode === 'readwrite';

  const toolDefs = [];

  if (isNarrator) {
    if (boardApi) {
      toolDefs.push({
        type: 'function',
        function: {
          name: 'read_board',
          description: 'Read messages from the shared swarm board after sequence number `since` (across all channels).',
          parameters: {
            type: 'object',
            properties: {
              since: { type: 'integer', description: 'Return posts with seq > since (default 0).' },
              channel: { type: 'string', description: 'Optional channel filter ("*" for all, "main", or channel name).' },
              status: { type: 'boolean', description: 'Include live member status table when true.' },
            },
          },
        },
      });
    }
    if (overviewApi) {
      toolDefs.push(
        {
          type: 'function',
          function: {
            name: 'write_overview',
            description: 'Write the swarm Overview files (view.json up to 64 KB, and optionally prefs.md).',
            parameters: {
              type: 'object',
              properties: {
                view_json: {
                  type: 'object',
                  description: 'Structured Overview JSON matching the swarm_narrator schema.',
                },
                prefs_md: {
                  type: 'string',
                  description: 'Optional updated user UI preferences markdown.',
                },
              },
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'read_overview',
            description: 'Read current view.json and prefs.md for this swarm.',
            parameters: { type: 'object', properties: {} },
          },
        },
      );
    }
  } else {
    toolDefs.push(
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a UTF-8 text file inside the workspace with line numbers (capped at 400 lines / 32 KB).',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative path inside the workspace.' },
              start_line: { type: 'integer', description: '1-based start line (default 1).' },
              end_line: { type: 'integer', description: '1-based inclusive end line.' },
            },
            required: ['path'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'list_dir',
          description: 'List files and directories inside the workspace (max depth 3, skipping .git and node_modules).',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative directory path (default ".").' },
              max_depth: { type: 'integer', description: 'Traversal depth from 1 to 3 (default 2).' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_text',
          description: 'Search UTF-8 text files in the workspace for a regex or substring pattern.',
          parameters: {
            type: 'object',
            properties: {
              pattern: { type: 'string', description: 'Regex pattern (falls back to literal substring if invalid regex).' },
              path: { type: 'string', description: 'Relative directory or file path (default ".").' },
              max_results: { type: 'integer', description: 'Maximum matches to return (1-100, default 50).' },
            },
            required: ['pattern'],
          },
        },
      },
    );

    if (boardApi) {
      toolDefs.push(
        {
          type: 'function',
          function: {
            name: 'post_board',
            description: 'Post a message to the shared swarm board. Mention @coordinator, @<worker>, or @#<channel> to notify them.',
            parameters: {
              type: 'object',
              properties: {
                text: { type: 'string', description: 'Message content to post on the board.' },
                channel: { type: 'string', description: 'Optional channel name (defaults to worker default channel or "main").' },
              },
              required: ['text'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'read_board',
            description: 'Read messages from the shared swarm board after sequence number `since`.',
            parameters: {
              type: 'object',
              properties: {
                since: { type: 'integer', description: 'Return posts with seq > since (default 0).' },
                channel: { type: 'string', description: 'Optional channel filter ("*" for all, "main", or channel name).' },
                status: { type: 'boolean', description: 'Include live member status table when true.' },
              },
            },
          },
        },
      );
    }

    if (helperApi) {
      toolDefs.push(
        {
          type: 'function',
          function: {
            name: 'add_helper',
            description: 'Spawn a helper worker for a sub-task of your assignment; the helper reports back to you.',
            parameters: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Lowercase helper worker name.' },
                brief: { type: 'string', description: 'Assignment brief for the helper.' },
                model: { type: 'string', description: 'Optional Magpie model ID (defaults to your own model).' },
                workspace: { type: 'string', enum: ['inherit', 'share', 'branch'], description: 'Workspace isolation mode.' },
                channels: { type: 'array', items: { type: 'string' }, description: 'Optional channel subscriptions.' },
              },
              required: ['name', 'brief'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'kill_helper',
            description: 'Kill a helper worker that you previously spawned.',
            parameters: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Helper worker name.' },
              },
              required: ['name'],
            },
          },
        },
      );
    }
  }

  if (isReadWrite) {
    toolDefs.push(
      {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write or overwrite a UTF-8 file inside the workspace (creates parent directories).',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path inside the workspace.' },
              content: { type: 'string', description: 'Full file content.' },
            },
            required: ['path', 'content'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'edit_file',
          description: 'Replace an exact unique substring inside an existing workspace file.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path inside the workspace.' },
              target: { type: 'string', description: 'Exact text to replace.' },
              replacement: { type: 'string', description: 'Replacement text.' },
            },
            required: ['path', 'target', 'replacement'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'run_command',
          description: 'Execute a shell command inside the workspace directory.',
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'Shell command to execute.' },
              timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 30000, max 120000).' },
            },
            required: ['command'],
          },
        },
      },
    );
  }

  async function execute(name, args = {}, signal) {
    switch (name) {
      case 'read_file': {
        const target = resolveSafePath(workspacePath, args.path);
        const stat = fs.statSync(target);
        if (!stat.isFile()) {
          throw new Error(`Not a file: ${args.path}`);
        }
        const raw = fs.readFileSync(target, 'utf8');
        const allLines = raw.split(/\r?\n/);
        const startLine = Math.max(1, Number.parseInt(args.start_line ?? 1, 10) || 1);
        const requestedEnd = args.end_line !== undefined
          ? Number.parseInt(args.end_line, 10)
          : startLine + MAX_READ_LINES - 1;
        const endLine = Math.min(allLines.length, Math.max(startLine, Math.min(requestedEnd, startLine + MAX_READ_LINES - 1)));
        const numbered = [];
        for (let i = startLine; i <= endLine; i++) {
          numbered.push(`${i}: ${allLines[i - 1]}`);
        }
        const joined = numbered.join('\n');
        const { text, truncated } = truncateUtf8(joined, MAX_READ_BYTES);
        return {
          path: path.relative(workspacePath, target) || '.',
          total_lines: allLines.length,
          start_line: startLine,
          end_line: endLine,
          truncated: truncated || endLine < allLines.length,
          content: text,
        };
      }

      case 'list_dir': {
        const base = resolveSafePath(workspacePath, args.path ?? '.');
        const maxDepth = Math.min(3, Math.max(1, Number.parseInt(args.max_depth ?? 2, 10) || 2));
        const entries = [];
        let truncated = false;

        function walk(dir, depth) {
          if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true;
            return;
          }
          const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
          for (const item of items) {
            if (SKIP_DIRS.has(item.name)) continue;
            if (entries.length >= MAX_LIST_ENTRIES) {
              truncated = true;
              return;
            }
            const full = path.join(dir, item.name);
            const rel = path.relative(workspacePath, full) || item.name;
            const kind = item.isDirectory() ? 'dir' : item.isFile() ? 'file' : 'other';
            entries.push({ path: rel.replace(/\\/g, '/'), type: kind });
            if (item.isDirectory() && depth < maxDepth) {
              walk(full, depth + 1);
            }
          }
        }

        const stat = fs.statSync(base);
        if (!stat.isDirectory()) {
          throw new Error(`Not a directory: ${args.path ?? '.'}`);
        }
        walk(base, 1);
        return { entries, truncated };
      }

      case 'search_text': {
        const pattern = String(args.pattern ?? '');
        if (!pattern) throw new Error('pattern is required');
        const startPath = resolveSafePath(workspacePath, args.path ?? '.');
        const maxResults = Math.min(MAX_SEARCH_HITS, Math.max(1, Number.parseInt(args.max_results ?? 50, 10) || 50));

        let regex = null;
        try {
          regex = new RegExp(pattern);
        } catch {
          regex = null;
        }

        const matches = [];
        let truncated = false;

        function scanFile(filePath) {
          if (matches.length >= maxResults) {
            truncated = true;
            return;
          }
          let stat;
          try {
            stat = fs.statSync(filePath);
          } catch {
            return;
          }
          if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return;
          let buf;
          try {
            buf = fs.readFileSync(filePath);
          } catch {
            return;
          }
          // Skip binary files containing NUL bytes
          if (buf.includes(0)) return;
          const lines = buf.toString('utf8').split(/\r?\n/);
          const rel = path.relative(workspacePath, filePath).replace(/\\/g, '/');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const hit = regex ? regex.test(line) : line.includes(pattern);
            if (hit) {
              matches.push({
                path: rel,
                line: i + 1,
                text: line.length > 300 ? line.slice(0, 300) + '...' : line,
              });
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
            }
          }
        }

        function walk(target) {
          if (matches.length >= maxResults) {
            truncated = true;
            return;
          }
          const stat = fs.statSync(target);
          if (stat.isFile()) {
            scanFile(target);
            return;
          }
          if (!stat.isDirectory()) return;
          const items = fs.readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
          for (const item of items) {
            if (SKIP_DIRS.has(item.name)) continue;
            if (matches.length >= maxResults) {
              truncated = true;
              return;
            }
            const next = path.join(target, item.name);
            if (item.isDirectory()) {
              walk(next);
            } else if (item.isFile()) {
              scanFile(next);
            }
          }
        }

        walk(startPath);
        return { matches, truncated };
      }

      case 'post_board': {
        if (isNarrator) throw new Error('Narrator must never call post_board');
        if (!boardApi) throw new Error('post_board is only available inside a swarm');
        const text = String(args.text ?? '').trim();
        if (!text) throw new Error('text is required');
        return boardApi.post(text, args.channel);
      }

      case 'read_board': {
        if (!boardApi) throw new Error('read_board is only available inside a swarm');
        const since = Number.parseInt(args.since ?? 0, 10) || 0;
        return boardApi.read({ since, channel: args.channel, status: Boolean(args.status) });
      }

      case 'write_overview': {
        if (!isNarrator || !overviewApi) throw new Error('write_overview is only available to the swarm narrator');
        return overviewApi.write({ view_json: args.view_json, prefs_md: args.prefs_md });
      }

      case 'read_overview': {
        if (!isNarrator || !overviewApi) throw new Error('read_overview is only available to the swarm narrator');
        return overviewApi.read();
      }

      case 'add_helper': {
        if (isNarrator || !helperApi) throw new Error('add_helper is not available');
        return helperApi.add(args);
      }

      case 'kill_helper': {
        if (isNarrator || !helperApi) throw new Error('kill_helper is not available');
        return helperApi.kill(args);
      }

      case 'write_file': {
        if (!isReadWrite) throw new Error('write_file is disabled in readonly mode');
        const target = resolveSafePath(workspacePath, args.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        resolveSafePath(workspacePath, args.path);
        const content = String(args.content ?? '');
        fs.writeFileSync(target, content, 'utf8');
        return {
          path: path.relative(workspacePath, target).replace(/\\/g, '/'),
          bytes: Buffer.byteLength(content, 'utf8'),
        };
      }

      case 'edit_file': {
        if (!isReadWrite) throw new Error('edit_file is disabled in readonly mode');
        const targetPath = resolveSafePath(workspacePath, args.path);
        const raw = fs.readFileSync(targetPath, 'utf8');
        const target = String(args.target ?? '');
        const replacement = String(args.replacement ?? '');
        if (!target) throw new Error('target must be non-empty');
        const firstIdx = raw.indexOf(target);
        if (firstIdx === -1) {
          throw new Error(`Target text not found in ${args.path}`);
        }
        const secondIdx = raw.indexOf(target, firstIdx + target.length);
        if (secondIdx !== -1) {
          throw new Error(`Target text matched multiple times in ${args.path}; include more surrounding context`);
        }
        const updated = raw.slice(0, firstIdx) + replacement + raw.slice(firstIdx + target.length);
        fs.writeFileSync(targetPath, updated, 'utf8');
        return {
          path: path.relative(workspacePath, targetPath).replace(/\\/g, '/'),
          replaced: true,
        };
      }

      case 'run_command': {
        if (!isReadWrite) throw new Error('run_command is disabled in readonly mode');
        const command = String(args.command ?? '').trim();
        if (!command) throw new Error('command is required');
        const timeoutMs = Math.min(120000, Math.max(1000, Number.parseInt(args.timeout_ms ?? 30000, 10) || 30000));
        return execShell(command, workspacePath, timeoutMs, signal);
      }

      default:
        throw new Error(`Unknown worker tool: ${name}`);
    }
  }

  return { toolDefs, execute };
}
