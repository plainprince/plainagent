import { useState, useEffect, useMemo, useRef } from 'react';
import { Box, Text, useStdout } from 'ink';
import { render as ohMyLogoRender } from 'oh-my-logo';

const FONT = 'ANSI Shadow';
const PALETTE_A = 'sunset';
const PALETTE_B = 'ocean';

// --- ANSI parser with 24-bit, 8-bit, and basic SGR color support ---

const BASIC_FG = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
];
const BRIGHT_FG = [
  'gray', 'redBright', 'greenBright', 'yellowBright',
  'blueBright', 'magentaBright', 'cyanBright', 'whiteBright',
];

function ansi256ToHex(n) {
  if (n < 16) {
    const map = [
      '#000000', '#800000', '#008000', '#808000', '#000080', '#800080',
      '#008080', '#c0c0c0', '#808080', '#ff0000', '#00ff00', '#ffff00',
      '#0000ff', '#ff00ff', '#00ffff', '#ffffff',
    ];
    return map[n] || '#c0c0c0';
  }
  if (n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36) * 51;
    const g = Math.floor((idx % 36) / 6) * 51;
    const b = (idx % 6) * 51;
    return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  }
  const g = (n - 232) * 10 + 8;
  const v = g.toString(16).padStart(2, '0');
  return '#' + v + v + v;
}

/** Parse an ANSI-colored string into a grid of {row, col, char, fg}.
 *  maxCol is the visual column count (last non-space column per line, tracked
 *  via `col`, NOT the raw string length which includes ANSI escapes). */
function parseAnsiToGrid(ansiStr) {
  const lines = ansiStr.split('\n');
  const chars = [];
  let maxCol = 0;

  for (let row = 0; row < lines.length; row++) {
    const line = lines[row];

    let i = 0;
    let currentFg = null;
    let col = 0;
    let lastNonSpaceCol = 0;

    while (i < line.length) {
      if (line[i] === '\x1b' && line[i + 1] === '[') {
        const end = line.indexOf('m', i);
        if (end === -1) break;
        const code = line.slice(i + 2, end);
        const parts = code.split(';').map(Number);

        let pi = 0;
        while (pi < parts.length) {
          const p = parts[pi];
          if (p === 0) {
            currentFg = null;
          } else if (p === 38) {
            if (parts[pi + 1] === 2) {
              const r = parts[pi + 2], g = parts[pi + 3], b = parts[pi + 4];
              currentFg =
                '#' +
                [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
              pi += 4;
            } else if (parts[pi + 1] === 5) {
              currentFg = ansi256ToHex(parts[pi + 2]);
              pi += 2;
            }
          } else if (p === 48) {
            if (parts[pi + 1] === 2) pi += 4;
            else if (parts[pi + 1] === 5) pi += 2;
          } else if (p >= 30 && p <= 37) {
            currentFg = BASIC_FG[p - 30];
          } else if (p >= 90 && p <= 97) {
            currentFg = BRIGHT_FG[p - 90];
          }
          pi++;
        }

        i = end + 1;
      } else {
        if (line[i] !== ' ') {
          chars.push({ row, col, char: line[i], fg: currentFg });
          lastNonSpaceCol = col + 1;
        }
        col++;
        i++;
      }
    }
    if (lastNonSpaceCol > maxCol) maxCol = lastNonSpaceCol;
  }

  return { chars, maxRow: lines.length - 1, maxCol };
}

export default function Logo() {
  const { stdout } = useStdout();
  const columns = stdout?.columns || 80;

  const [logoText, setLogoText] = useState('PLAINAGENT');
  const triedFallback = useRef(false);

  const [gridA, setGridA] = useState(null);
  const [gridB, setGridB] = useState(null);
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    let cancelled = false;

    if (logoText === 'PA' && triedFallback.current && columns - 2 >= 73) {
      triedFallback.current = false;
      setLogoText('PLAINAGENT');
      return;
    }

    Promise.all([
      ohMyLogoRender(logoText, { palette: PALETTE_A, font: FONT }),
      ohMyLogoRender(logoText, { palette: PALETTE_B, font: FONT }),
    ])
      .then(([rawA, rawB]) => {
        if (cancelled) return;
        const a = parseAnsiToGrid(rawA);
        const b = parseAnsiToGrid(rawB);

        if (
          logoText === 'PLAINAGENT' &&
          !triedFallback.current &&
          a.maxCol > columns - 2
        ) {
          triedFallback.current = true;
          setLogoText('PA');
          return;
        }

        setGridA(a);
        setGridB(b);
      })
      .catch((err) => {
        console.error('oh-my-logo render failed:', err.message);
      });

    return () => {
      cancelled = true;
    };
  }, [logoText, columns]);

  // Pre-group chars by row once
  const rowsByRow = useMemo(() => {
    if (!gridA) return [];
    const { chars, maxRow } = gridA;
    const rows = [];
    for (let row = 0; row <= maxRow; row++) {
      const rowChars = chars
        .filter((c) => c.row === row)
        .sort((a, b) => a.col - b.col);
      if (rowChars.length > 0) {
        rows.push({ row, chars: rowChars });
      }
    }
    return rows;
  }, [gridA]);

  // Quick lookup: (row,col) → gridB (ocean) color
  const colorBMap = useMemo(() => {
    if (!gridB) return new Map();
    const map = new Map();
    for (const c of gridB.chars) {
      map.set(`${c.row},${c.col}`, c.fg);
    }
    return map;
  }, [gridB]);

  // Animation loop
  useEffect(() => {
    if (!gridA) return;
    const interval = setInterval(() => setFrame((f) => f + 1), 60);
    return () => clearInterval(interval);
  }, [gridA]);

  if (!gridA) return null;

  const { maxRow, maxCol } = gridA;

  // Two sequential forward sweeps, both from top-left → bottom-right.
  // Sweep 1: behind = A (sunset), ahead = B (ocean).
  // Sweep 2: behind = B (ocean), ahead = A (sunset) — colors swapped.
  const totalSteps = maxRow + maxCol + 4;
  const cycleLen = totalSteps * 2;
  const pos = frame % cycleLen;
  const linePos = pos < totalSteps ? pos : pos - totalSteps;
  const isFirstSweep = pos < totalSteps;

  const colorBehind = (c) => {
    const a = c.fg || '#ff9966';
    const b = colorBMap.get(`${c.row},${c.col}`) || '#667eea';
    return isFirstSweep ? a : b;
  };
  const colorAhead = (c) => {
    const a = c.fg || '#ff9966';
    const b = colorBMap.get(`${c.row},${c.col}`) || '#667eea';
    return isFirstSweep ? b : a;
  };

  // Build render rows
  const renderRows = rowsByRow.map(({ row, chars: rowChars }) => {
    const elements = [];
    let lastCol = -1;

    for (const c of rowChars) {
      const gap = c.col - lastCol - 1;
      if (gap > 0) {
        elements.push({
          text: ' '.repeat(gap),
          key: `g${row}-${lastCol}`,
        });
      }

      const isBehind = c.row + c.col <= linePos;
      elements.push({
        text: c.char,
        color: isBehind ? colorBehind(c) : colorAhead(c),
        key: `c${row}-${c.col}`,
        bold: isBehind,
      });
      lastCol = c.col;
    }
    return { row, elements };
  });

  return (
    <Box flexDirection="column" marginBottom={1}>
      {renderRows.map((r) => (
        <Box key={r.row} flexDirection="row">
          {r.elements.map((el) =>
            el.color ? (
              <Text key={el.key} color={el.color} bold={el.bold}>
                {el.text}
              </Text>
            ) : (
              <Text key={el.key}>{el.text}</Text>
            ),
          )}
        </Box>
      ))}
    </Box>
  );
}
