import { readFileSync, existsSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';

/**
 * Parse @file references in a prompt string.
 * Supported formats:
 *   @file:path
 *   @file:path:line
 *   @file:path:line:character
 *   @file:path:line1-line2
 *   @file:path:line1:character1-line2:character2
 *   @file:"path with spaces"
 */

const FILE_REF_REGEX = /@file:(?:"([^"]+)"|([^\s:]+(?:\s*:\s*[^\s:]+)*(?=\s|$)))/g;

function parseFileReference(match, quoted, unquoted) {
  const raw = quoted || unquoted || '';
  const parts = raw.split(':').map(s => s.trim());

  let path = parts[0];
  let lineStart, charStart, lineEnd, charEnd;

  if (parts.length >= 3) {
    // Could be line:char-line:char or line:char or line-line
    const rest = parts.slice(1).join(':');
    const rangeMatch = rest.match(/^(\d+):(\d+)-(\d+):(\d+)$/);
    if (rangeMatch) {
      lineStart = parseInt(rangeMatch[1], 10);
      charStart = parseInt(rangeMatch[2], 10);
      lineEnd = parseInt(rangeMatch[3], 10);
      charEnd = parseInt(rangeMatch[4], 10);
    } else {
      lineStart = parseInt(parts[1], 10);
      charStart = parseInt(parts[2], 10);
    }
  } else if (parts.length === 2) {
    const second = parts[1];
    const rangeMatch = second.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      lineStart = parseInt(rangeMatch[1], 10);
      lineEnd = parseInt(rangeMatch[2], 10);
    } else {
      lineStart = parseInt(second, 10);
    }
  }

  return { path, lineStart, charStart, lineEnd, charEnd };
}

export function parseFileReferences(prompt) {
  const refs = [];
  let match;
  FILE_REF_REGEX.lastIndex = 0;
  while ((match = FILE_REF_REGEX.exec(prompt)) !== null) {
    const ref = parseFileReference(match, match[1], match[2]);
    refs.push(ref);
  }
  return refs;
}

export function resolveFilePath(path, cwd = process.cwd()) {
  if (isAbsolute(path)) return resolve(path);
  return resolve(cwd, path);
}

export function readFileRange(filePath, lineStart, charStart, lineEnd, charEnd) {
  if (!existsSync(filePath)) {
    return { content: null, error: `File not found: ${filePath}` };
  }
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split('\n');

  if (!lineStart && !lineEnd) {
    return { content, lines, totalLines: lines.length, error: null };
  }

  const start = Math.max(0, (lineStart || 1) - 1);
  const end = lineEnd ? Math.min(lines.length, lineEnd) : start + 1;

  let extracted = lines.slice(start, end);
  
  if (charStart && extracted.length > 0) {
    extracted[0] = extracted[0].slice(Math.max(0, (charStart || 1) - 1));
  }
  if (charEnd && extracted.length > 0) {
    const lastIdx = extracted.length - 1;
    extracted[lastIdx] = extracted[lastIdx].slice(0, charEnd);
  }

  return {
    content: extracted.join('\n'),
    lines: extracted,
    totalLines: lines.length,
    startLine: lineStart || 1,
    endLine: lineEnd || lines.length,
    error: null,
  };
}

export function formatFileContext(filePath, content, startLine) {
  if (!content) return `[Empty file: ${filePath}]`;
  const lines = content.split('\n');
  const lineNumWidth = String(startLine + lines.length - 1).length;
  const numbered = lines.map((line, i) => {
    const lineNum = String((startLine || 1) + i).padStart(lineNumWidth, ' ');
    return `  ${lineNum} | ${line}`;
  });
  return `File: ${filePath}\n${numbered.join('\n')}`;
}

export function resolveReferences(prompt, cwd = process.cwd()) {
  const refs = parseFileReferences(prompt);
  const contexts = [];

  for (const ref of refs) {
    const absPath = resolveFilePath(ref.path, cwd);
    const result = readFileRange(absPath, ref.lineStart, ref.charStart, ref.lineEnd, ref.charEnd);
    if (result.error) {
      contexts.push(`[Error: ${result.error}]`);
    } else {
      contexts.push(formatFileContext(absPath, result.content, result.startLine || 1));
    }
  }

  // Replace @file references with inline content markers
  let improved = prompt.replace(FILE_REF_REGEX, (match) => {
    return `[FILE_REF:${match}]`;
  });

  return { prompt: improved, contexts, refs };
}
