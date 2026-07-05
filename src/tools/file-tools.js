import { z } from 'zod';
import { createTool } from '@cline/sdk';
import { readFileSync } from 'node:fs';
import { readdirSync, statSync } from 'node:fs';
import { resolve, isAbsolute, relative } from 'node:path';
import { execSync } from 'node:child_process';

export const readFilesSet = new Set();

const MAX_OUTPUT_CHARS = 24000;

function limitOutput(output) {
  if (typeof output === 'string' && output.length > MAX_OUTPUT_CHARS) {
    return output.slice(0, MAX_OUTPUT_CHARS) + `\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters. ${output.length - MAX_OUTPUT_CHARS} characters omitted.]`;
  }
  return output;
}

export function createReadFileTool(options = {}) {
  const { cwd = process.cwd(), maxSize = 100000 } = options;

  return createTool({
    name: 'read_file',
    description: 'Read the content of a file. Returns file contents with line numbers.',
    inputSchema: z.object({
      path: z.string().describe('Path to the file to read (absolute or relative to cwd)'),
      from: z.number().optional().describe('Starting line number (1-based)'),
      limit: z.number().optional().describe('Maximum number of lines to return'),
      startLine: z.number().optional().describe('Starting line number (1-based, alias for from)'),
      endLine: z.number().optional().describe('Ending line number (1-based)'),
    }),
    async execute(input) {
      const filePath = isAbsolute(input.path)
        ? resolve(input.path)
        : resolve(cwd, input.path);

      try {
        const stat = statSync(filePath);
        if (!stat.isFile()) {
          return `Error: ${filePath} is not a file`;
        }
        if (stat.size > maxSize) {
          return `Error: File too large (${(stat.size / 1024).toFixed(1)}KB). Max allowed: ${(maxSize / 1024).toFixed(1)}KB`;
        }

        const content = readFileSync(filePath, 'utf-8');
        const lines = content.split('\n');
        
        const startLineNum = input.from || input.startLine;
        const start = startLineNum ? Math.max(0, startLineNum - 1) : 0;
        let end = input.endLine ? Math.min(lines.length, input.endLine) : lines.length;
        if (input.limit) {
          end = Math.min(end, start + input.limit);
        }
        
        const selectedLines = lines.slice(start, end);
        const lineNumWidth = String(end).length;
        
        const numbered = selectedLines.map((line, i) => {
          const lineNum = String(start + i + 1).padStart(lineNumWidth, ' ');
          return `  ${lineNum} | ${line}`;
        });

        readFilesSet.add(filePath);

        return limitOutput([
          `File: ${filePath} (${lines.length} lines, ${stat.size} bytes)`,
          ...(start > 0 || end < lines.length ? [`Showing lines ${start + 1}-${end}`] : []),
          '───'.repeat(20),
          ...numbered,
          '───'.repeat(20),
        ].join('\n'));
      } catch (err) {
        return `Error reading file ${filePath}: ${err.message}`;
      }
    },
  });
}

export function createListDirectoryTool(options = {}) {
  const { cwd = process.cwd() } = options;

  return createTool({
    name: 'list_directory',
    description: 'List files and directories in a given path.',
    inputSchema: z.object({
      path: z.string().describe('Directory path to list'),
      depth: z.number().optional().describe('Maximum depth to recurse (default: 1)'),
    }),
    async execute(input) {
      const dirPath = isAbsolute(input.path)
        ? resolve(input.path)
        : resolve(cwd, input.path);

      const maxDepth = input.depth ?? 1;

      function listDir(dir, depth = 0) {
        if (depth > maxDepth) return [];
        try {
          const entries = readdirSync(dir, { withFileTypes: true });
          const results = [];
          for (const entry of entries) {
            if (entry.name.startsWith('.') && entry.name !== '.') continue;
            const fullPath = resolve(dir, entry.name);
            const relPath = relative(cwd, fullPath);
            const indent = '  '.repeat(depth);
            const prefix = entry.isDirectory() ? '> ' : '- ';
            results.push(`${indent}${prefix} ${relPath}`);
            if (entry.isDirectory()) {
              results.push(...listDir(fullPath, depth + 1));
            }
          }
          return results;
        } catch (err) {
          return [`${'  '.repeat(depth)}Error: ${err.message}`];
        }
      }

      const items = listDir(dirPath);
      return limitOutput([`Directory: ${dirPath}`, ...items].join('\n'));
    },
  });
}

function parseGlobExtensions(glob) {
  const match = glob.match(/\*\*\/\*\.(?:\{([^}]+)\}|(\w+))/);
  if (match) {
    if (match[1]) return match[1].split(',').map(s => s.trim());
    if (match[2]) return [match[2]];
  }
  return ['*'];
}

export function createSearchCodebaseTool(options = {}) {
  const { cwd = process.cwd() } = options;

  return createTool({
    name: 'search_codebase',
    description: 'Search for files containing specific text. Uses ripgrep if available, falls back to manual search.',
    inputSchema: z.object({
      pattern: z.string().describe('Text to search for (case-insensitive)'),
      filePattern: z.string().optional().describe('Optional file glob to narrow search (e.g. "**/*.js")'),
      maxResults: z.number().optional().describe('Maximum number of results (default: 20)'),
    }),
    async execute(input) {
      const maxResults = input.maxResults ?? 20;
      const results = [];

      try {
        // Try ripgrep first
        try {
          execSync('rg --version', { encoding: 'utf-8', timeout: 1000, stdio: 'ignore' });
          const globFlag = input.filePattern ? `-g '${input.filePattern}'` : '';
          const cmd = `rg -l -i ${globFlag} '${input.pattern.replace(/'/g, "'\\''")}' | head -${maxResults}`;
          const rgOutput = execSync(cmd, { cwd, encoding: 'utf-8', timeout: 30000 });
          const lines = rgOutput.trim().split('\n').filter(Boolean);
          if (lines.length > 0) {
            return limitOutput(`Found ${lines.length} file(s) containing "${input.pattern}":\n${lines.map(r => `  - ${r}`).join('\n')}`);
          }
        } catch {
          // rg not available or no results, fall through
        }

        // Manual recursive walk as fallback
        const allowedExts = input.filePattern
          ? parseGlobExtensions(input.filePattern)
          : ['js', 'jsx', 'ts', 'tsx', 'json', 'md', 'yaml', 'yml', 'css', 'html'];

        function walkDir(dir) {
          if (results.length >= maxResults) return;
          try {
            const entries = readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              if (results.length >= maxResults) break;
              if (entry.name.startsWith('.') && entry.name !== '.') continue;
              const fullPath = resolve(dir, entry.name);
              if (entry.isDirectory()) {
                walkDir(fullPath);
              } else if (entry.isFile()) {
                const ext = entry.name.split('.').pop();
                if (allowedExts.includes('*') || allowedExts.includes(ext)) {
                  try {
                    const content = readFileSync(fullPath, 'utf-8');
                    if (content.toLowerCase().includes(input.pattern.toLowerCase())) {
                      results.push(relative(cwd, fullPath));
                    }
                  } catch {}
                }
              }
            }
          } catch {}
        }

        walkDir(cwd);

        if (results.length === 0) {
          return `No files found matching pattern "${input.pattern}" in "${input.filePattern || 'default extensions'}"`;
        }
        return limitOutput(`Found ${results.length} file(s) containing "${input.pattern}":\n${results.map(r => `  - ${r}`).join('\n')}`);
      } catch (err) {
        return `Error searching codebase: ${err.message}`;
      }
    },
  });
}
