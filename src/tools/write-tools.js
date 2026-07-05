import { z } from 'zod';
import { createTool } from '@cline/sdk';
import { writeFileSync, mkdirSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { resolve, isAbsolute, dirname, relative } from 'node:path';
import { execSync } from 'node:child_process';
import { readFilesSet } from './file-tools.js';
import { undoTracker } from './undo-tracker.js';

const MAX_OUTPUT_CHARS = 24000;

function limitOutput(output) {
  if (typeof output === 'string' && output.length > MAX_OUTPUT_CHARS) {
    return output.slice(0, MAX_OUTPUT_CHARS) + `\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters. ${output.length - MAX_OUTPUT_CHARS} characters omitted.]`;
  }
  return output;
}

export function createWriteFileTool(options = {}) {
  const { cwd = process.cwd(), tracker = undoTracker } = options;

  return createTool({
    name: 'write_file',
    description: 'Write content to a file. Creates parent directories if needed.',
    inputSchema: z.object({
      path: z.string().describe('Path to write to (absolute or relative)'),
      content: z.string().describe('Content to write'),
      overwrite: z.boolean().optional().describe('Overwrite if exists (default: true)'),
    }),
    async execute(input) {
      const filePath = isAbsolute(input.path)
        ? resolve(input.path)
        : resolve(cwd, input.path);

      const before = tracker.snapshotFileContent(filePath);

      if (existsSync(filePath) && input.overwrite === false) {
        return `Error: File already exists at ${filePath} and overwrite=false`;
      }

      if (existsSync(filePath) && !readFilesSet.has(filePath)) {
        return `Error: Must read "${input.path}" before writing. Use read_file("${input.path}") first, then write_file.`;
      }

      try {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, input.content, 'utf-8');
        readFilesSet.add(filePath);
        const preview = input.content.split('\n').slice(0, 3).map(l => `  | ${l.slice(0, 100)}`).join('\n');
        const after = tracker.snapshotFileContent(filePath);
        const relPath = relative(cwd, filePath) || input.path;
        tracker.recordOperation({
          label: `write ${relPath}`,
          cwd,
          changes: [{
            path: relPath,
            action: before.exists ? 'modify' : 'create',
            beforeContent: before.content,
            afterContent: after.content,
          }],
        });
        return [`Written ${Buffer.byteLength(input.content, 'utf-8')} bytes to ${filePath}`, preview].filter(Boolean).join('\n');
      } catch (err) {
        return `Error writing file ${filePath}: ${err.message}`;
      }
    },
  });
}

export function createEditFileTool(options = {}) {
  const { cwd = process.cwd(), tracker = undoTracker } = options;

  return createTool({
    name: 'edit_file',
    description: 'Edit a file by replacing exact text. The old_text must match exactly once in the file.',
    inputSchema: z.object({
      path: z.string().describe('Path to the file to edit'),
      old_text: z.string().describe('The exact text to replace (must exist exactly once)'),
      new_text: z.string().describe('The new text to insert'),
    }),
    async execute(input) {
      const filePath = isAbsolute(input.path)
        ? resolve(input.path)
        : resolve(cwd, input.path);

      const before = tracker.snapshotFileContent(filePath);

      if (!readFilesSet.has(filePath)) {
        return `Error: Must read "${input.path}" before editing. Use read_file("${input.path}") first, then edit_file.`;
      }

      try {
        const content = readFileSync(filePath, 'utf-8');
        if (input.old_text === input.new_text) {
          return `Error: old_text and new_text are identical — no change would be made. Provide different text to replace.`;
        }
        const idx = content.indexOf(input.old_text);

        if (idx === -1) {
          return `Error: Could not find the specified text in ${filePath}`;
        }

        const newContent = content.slice(0, idx) + input.new_text + content.slice(idx + input.old_text.length);
        writeFileSync(filePath, newContent, 'utf-8');

        const relPath = relative(cwd, filePath) || input.path;
        tracker.recordOperation({
          label: `edit ${relPath}`,
          cwd,
          changes: [{
            path: relPath,
            action: 'modify',
            beforeContent: before.content,
            afterContent: newContent,
          }],
        });

        const diffLines = [
          `Edited ${filePath} (replaced ${input.old_text.length} chars with ${input.new_text.length} chars)`,
          ...input.old_text.split('\n').map(l => `- ${l}`),
          ...input.new_text.split('\n').map(l => `+ ${l}`),
        ];
        return limitOutput(diffLines.join('\n'));
      } catch (err) {
        return `Error editing file ${filePath}: ${err.message}`;
      }
    },
  });
}

export function createDeleteFileTool(options = {}) {
  const { cwd = process.cwd(), tracker = undoTracker } = options;

  return createTool({
    name: 'delete_file',
    description: 'Delete a file or empty directory.',
    inputSchema: z.object({
      path: z.string().describe('Path to delete'),
    }),
    async execute(input) {
      const filePath = isAbsolute(input.path)
        ? resolve(input.path)
        : resolve(cwd, input.path);

      const before = tracker.snapshotFileContent(filePath);

      if (!readFilesSet.has(filePath)) {
        return `Error: Must read "${input.path}" before deleting. Use read_file("${input.path}") first, then delete_file.`;
      }

      try {
        unlinkSync(filePath);
        readFilesSet.delete(filePath);
        const relPath = relative(cwd, filePath) || input.path;
        tracker.recordOperation({
          label: `delete ${relPath}`,
          cwd,
          changes: [{
            path: relPath,
            action: 'delete',
            beforeContent: before.content,
            afterContent: null,
          }],
        });
        return `Deleted ${filePath}`;
      } catch (err) {
        return `Error deleting ${filePath}: ${err.message}`;
      }
    },
  });
}

export function createRunCommandTool(options = {}) {
  const { cwd = process.cwd(), timeout = 60000, tracker = undoTracker } = options;

  return createTool({
    name: 'run_command',
    description: 'Execute a shell command. Returns stdout and stderr output.',
    inputSchema: z.object({
      command: z.string().describe('The command to execute'),
      description: z.string().optional().describe('Brief description of what the command does'),
    }),
    async execute(input) {
      const beforeState = tracker.snapshotDir(cwd);
      let result;
      let exitCode = 0;
      try {
        result = execSync(input.command, {
          cwd,
          timeout,
          maxBuffer: 1024 * 1024,
          encoding: 'utf-8',
          env: { ...process.env },
        });
        const afterState = tracker.snapshotDir(cwd);
        const changes = tracker.diffSnapshots(beforeState, afterState, cwd);
        if (changes.length) {
          tracker.recordOperation({
            label: `run: ${(input.description || input.command).slice(0, 80)}`,
            cwd,
            changes,
          });
        }
        return limitOutput(result || '[Command completed with no output]');
      } catch (err) {
        exitCode = err.status ?? -1;
        const afterState = tracker.snapshotDir(cwd);
        const changes = tracker.diffSnapshots(beforeState, afterState, cwd);
        if (changes.length) {
          tracker.recordOperation({
            label: `run (exit ${exitCode}): ${(input.description || input.command).slice(0, 80)}`,
            cwd,
            changes,
          });
        }
        const output = [];
        if (err.stdout) output.push(`[stdout]\n${err.stdout}`);
        if (err.stderr) output.push(`[stderr]\n${err.stderr}`);
        output.push(`[Exit code: ${exitCode}]`);
        if (!err.stdout && !err.stderr) {
          output.push(err.message);
        }
        return limitOutput(output.join('\n'));
      }
    },
  });
}
