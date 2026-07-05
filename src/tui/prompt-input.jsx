import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import { MultilineInput } from 'ink-multiline-input';
import { readdirSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { config, getPersistedItem, setPersistedItem } from '../config.js';
import { getProviders, getModels } from './model-picker-data.js';

const COMMANDS = ['/bye', '/clear', '/exit', '/history', '/model', '/new', '/quit', '/redo', '/sessions', '/undo'];

// macOS hijacks Ctrl+Enter in some contexts (e.g. opens system settings) and
// Shift+Enter doesn't reach the terminal in some macOS terminals, so on macOS
// only Ctrl and Option/Alt (key.meta) trigger submit. Cmd+Enter doesn't reach
// the TTY on macOS (the OS intercepts it), so it isn't included either.
// On other platforms Shift+Enter is included as a bonus. Tooltip shows only
// what is reliably expected to work.
const IS_MAC = process.platform === 'darwin';
const isSubmit = (key) => {
  if (!key.return) return false;
  if (key.ctrl || key.meta) return true;
  if (IS_MAC) return false;
  return key.shift === true;
};
const isNewline = (key) => !isSubmit(key) && key.return;

export default function PromptInput({ onSubmit, onQuit, onNew, onUndo, onRedo, onHistory, placeholder, active = true }) {
  const [text, setText] = useState('');
  const [history, setHistory] = useState(() => {
    try { const d = getPersistedItem('pa.history'); return d || []; }
    catch { return []; }
  });
  const [histIdx, setHistIdx] = useState(-1);
  const [draftText, setDraftText] = useState('');
  const historyNavRef = useRef(false); // prevents onChange from resetting histIdx during programmatic navigation
  const [showModel, setShowModel] = useState(false);
  const [modelTab, setModelTab] = useState(0);
  const [field, setField] = useState('provider');
  const [draft, setDraft] = useState({ good: { ...config.good }, small: { ...config.small } });
  const [picker, setPicker] = useState(null);
  const [pickerQuery, setPickerQuery] = useState('');
  const [allProviders, setAllProviders] = useState([]);
  const [allModels, setAllModels] = useState([]);
  const [setupMode, setSetupMode] = useState(null);
  const cwd = config.cwd;

  // --- file picker state ---
  const readDir = useCallback((dir) => {
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      const items = [];
      const resolvedDir = resolve(dir);
      const parts = resolvedDir.split(sep).filter(Boolean);
      if (parts.length > 1 || (parts.length === 1 && resolvedDir !== `${sep}`)) {
        items.push({ name: '..', isDir: true, path: resolve(dir, '..'), label: '..' });
      }
      for (const e of entries) {
        if (e.name.startsWith('.') && e.name !== '.') continue;
        const fullPath = resolve(dir, e.name);
        items.push({ id: e.name, name: e.name, isDir: e.isDirectory(), path: fullPath, label: (e.isDirectory() ? '> ' : '- ') + e.name });
      }
      return items;
    } catch { return []; }
  }, []);

  const filePickerState = useMemo(() => {
    const atIdx = text.lastIndexOf('@');
    if (atIdx === -1) return null;
    const afterAt = text.slice(atIdx + 1).split(/\s/)[0];
    if (afterAt.startsWith('file:')) return null;
    const lastSlash = afterAt.lastIndexOf('/');
    const dirPart = lastSlash === -1 ? '' : afterAt.slice(0, lastSlash);
    const filterPart = lastSlash === -1 ? afterAt : afterAt.slice(lastSlash + 1);
    let browseDir = cwd;
    if (dirPart) {
      try { browseDir = resolve(cwd, dirPart); } catch { browseDir = cwd; }
    }
    return { atIdx, raw: afterAt, dirPart, filterPart, browseDir };
  }, [text, cwd]);

  const [filePickerSel, setFilePickerSel] = useState(0);
  const allFileItems = filePickerState?.browseDir ? readDir(filePickerState.browseDir) : [];
  const filteredFileItems = filePickerState?.filterPart
    ? allFileItems.filter(item => item.name.toLowerCase().includes(filePickerState.filterPart.toLowerCase()))
    : allFileItems;

  const prevFilterKeyRef = useRef(null);
  useEffect(() => {
    const key = filePickerState ? `${filePickerState.browseDir}|${filePickerState.filterPart}|${filteredFileItems.length}` : null;
    if (key !== prevFilterKeyRef.current) {
      setFilePickerSel(0);
      prevFilterKeyRef.current = key;
    }
  }, [filePickerState, filteredFileItems.length]);

  // --- command suggestions ---
  const suggestions = useMemo(() => {
    if (!text.startsWith('/')) return [];
    const lower = text.toLowerCase();
    return COMMANDS.filter(c => c.toLowerCase().startsWith(lower));
  }, [text]);

  const showSuggestions = text.startsWith('/') && suggestions.length > 0 && !showModel;

  // --- model config state ---
  const cur = modelTab === 0 ? draft.good : draft.small;
  const modelTabRef = useRef(modelTab);
  modelTabRef.current = modelTab;

  // Load saved config
  useEffect(() => {
    const savedGood = getPersistedItem('pa.model.good');
    const savedSmall = getPersistedItem('pa.model.small');
    if (savedGood || savedSmall) {
      setDraft({
        good: savedGood || { ...config.good },
        small: savedSmall || { ...config.small },
      });
    }
  }, []);

  useEffect(() => {
    if (!showModel) return;
    const savedGood = getPersistedItem('pa.model.good');
    const savedSmall = getPersistedItem('pa.model.small');
    if (savedGood || savedSmall) {
      setDraft({
        good: savedGood || { ...config.good },
        small: savedSmall || { ...config.small },
      });
    }
  }, [showModel]);

  useEffect(() => {
    try {
      setPersistedItem('pa.model.good', draft.good);
      setPersistedItem('pa.model.small', draft.small);
    } catch {}
  }, [draft]);

  useEffect(() => {
    let cancelled = false;
    getProviders().then(list => { if (!cancelled) setAllProviders(list); }).catch(() => {});
    getModels('').then(list => { if (!cancelled) setAllModels(list); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const filteredPickerItems = useMemo(() => {
    if (!picker) return [];
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return picker.items;
    return picker.items.filter(item => item.label.toLowerCase().includes(q));
  }, [picker, pickerQuery]);

  const [filteredSel, setFilteredSel] = useState(0);

  const openPicker = async (type) => {
    const cur = modelTab === 0 ? draft.good : draft.small;
    let items = [];
    if (type === 'provider') {
      items = allProviders.length ? allProviders : await getProviders();
      setAllProviders(items);
    } else {
      items = await getModels(cur.providerId);
    }
    if (!items.length) items = [{ id: cur[type === 'provider' ? 'providerId' : 'modelId'], label: '(none found)' }];
    setPicker({ items, type });
    setFilteredSel(0);
    setPickerQuery('');
  };

  const selectPicker = (item) => {
    if (!picker) return;
    const currentTab = modelTabRef.current;
    const key = currentTab === 0 ? 'good' : 'small';
    const attr = picker.type === 'provider' ? 'providerId' : 'modelId';
    setDraft(d => {
      const newDraft = { ...d, [key]: { ...d[key], [attr]: item.id } };
      try {
        setPersistedItem('pa.model.good', newDraft.good);
        setPersistedItem('pa.model.small', newDraft.small);
      } catch {}
      return newDraft;
    });
    if (picker.type === 'provider') {
      const currentDraft = modelTabRef.current === 0 ? draft.good : draft.small;
      const needsApiKey = item.id !== 'cline' && !currentDraft.apiKey;
      if (needsApiKey) {
        setSetupMode({ providerId: item.id });
        setPicker(null);
        setPickerQuery('');
        setFilteredSel(0);
      } else {
        getModels(item.id).then(list => {
          setAllModels(list);
          if (list.length) {
            setDraft(d => {
              const newDraft = { ...d, [key]: { ...d[key], modelId: list[0].id } };
              try {
                setPersistedItem('pa.model.good', newDraft.good);
                setPersistedItem('pa.model.small', newDraft.small);
              } catch {}
              return newDraft;
            });
          }
        }).catch(() => {});
        setPicker(null);
        setPickerQuery('');
        setFilteredSel(0);
        setField('model');
      }
    } else if (picker.type === 'model') {
      setPicker(null);
      setPickerQuery('');
      setFilteredSel(0);
    }
  };

  const handleSetupSubmit = useCallback(() => {
    if (!setupMode || !text.trim()) return;
    const key = modelTabRef.current === 0 ? 'good' : 'small';
    setDraft(d => {
      const newDraft = { ...d, [key]: { ...d[key], apiKey: text.trim() } };
      try {
        setPersistedItem('pa.model.good', newDraft.good);
        setPersistedItem('pa.model.small', newDraft.small);
      } catch {}
      return newDraft;
    });
    setTimeout(() => {
      getModels(setupMode.providerId).then(list => {
        setAllModels(list);
        if (list.length) {
          setDraft(d => {
            const newDraft = { ...d, [key]: { ...d[key], modelId: list[0].id } };
            try {
              setPersistedItem('pa.model.good', newDraft.good);
              setPersistedItem('pa.model.small', newDraft.small);
            } catch {}
            return newDraft;
          });
        }
      }).catch(() => {});
      setField('model');
    }, 0);
    setSetupMode(null);
    setText('');
  }, [setupMode, text]);

  // --- Determine if an overlay is active ---
  // When true, we hide MultilineInput and handle keys ourselves.
  const isOverlayActive = showModel || !!setupMode || !!filePickerState;

  // --- Overlay input handler (active only when overlay is shown) ---
  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') { onQuit(); return; }

    // --- Setup mode ---
    if (setupMode) {
      if (key.escape) { setSetupMode(null); setText(''); return; }
      if (key.return) { handleSetupSubmit(); return; }
      if (key.leftArrow || key.rightArrow) { return; } // single-line, ignore cursor movement
      if (key.delete) { setText(t => t.slice(0, -1)); return; }
      if (key.backspace) { setText(t => t.slice(0, -1)); return; }
      if (ch && !key.ctrl && !key.meta) { setText(t => t + ch); return; }
      return;
    }

    // --- Model config ---
    if (showModel) {
      if (picker) {
        if (key.escape) { setPicker(null); setPickerQuery(''); setFilteredSel(0); return; }
        if (key.upArrow) { setFilteredSel(s => Math.max(0, s - 1)); return; }
        if (key.downArrow) { setFilteredSel(s => Math.min(filteredPickerItems.length - 1, s + 1)); return; }
        if (key.backspace || key.delete) { setPickerQuery(q => q.slice(0, -1)); setFilteredSel(0); return; }
        if (key.return) {
          const selItem = filteredPickerItems[filteredSel];
          if (selItem) selectPicker(selItem);
          return;
        }
        if (key.tab) { setPicker(null); setPickerQuery(''); setFilteredSel(0); return; }
        if (ch && !key.ctrl && !key.meta && ch.length === 1) { setPickerQuery(q => q + ch); setFilteredSel(0); return; }
        return;
      }
      if (key.escape) { setShowModel(false); return; }
      if (key.tab) { setModelTab(t => (t === 0 ? 1 : 0)); setField('provider'); return; }
      if (key.leftArrow) { setField('provider'); return; }
      if (key.rightArrow) { setField('model'); return; }
      if (key.return || ch === ' ') { openPicker(field); return; }
      return;
    }

    // --- File picker ---
    if (filePickerState) {
      const { atIdx, raw, dirPart } = filePickerState;
      if (key.escape) {
        const prefix = text.slice(0, atIdx);
        const suffix = text.slice(atIdx + 1 + raw.length);
        setText(prefix + suffix);
        setFilePickerSel(0);
        return;
      }
      if (key.upArrow) { setFilePickerSel(s => Math.max(0, s - 1)); return; }
      if (key.downArrow) { setFilePickerSel(s => Math.min(filteredFileItems.length - 1, s + 1)); return; }
      if (key.return) {
        const picked = filteredFileItems[filePickerSel];
        if (picked) {
          const prefix = text.slice(0, atIdx);
          const suffix = text.slice(atIdx + 1 + raw.length);
          if (picked.isDir) {
            const dirPrefix = dirPart ? dirPart + '/' : '';
            const newRaw = dirPrefix + picked.name + '/';
            setText(prefix + '@' + newRaw + suffix);
            setFilePickerSel(0);
          } else {
            const refPath = relative(cwd, picked.path);
            setText(prefix + '@file:' + refPath + ' ' + suffix);
            setFilePickerSel(0);
          }
        }
        return;
      }
      // Typing to filter — append/remove characters at end of text
      if (key.backspace) { setText(t => t.length > 0 ? t.slice(0, -1) : t); return; }
      if (key.delete) { return; }
      if (ch && !key.ctrl && !key.meta) { setText(t => t + ch); return; }
      return;
    }
  }, { isActive: active && isOverlayActive });

  // --- Compute dynamic maxRows based on visual line count ---
  const { stdout } = useStdout();
  const columns = stdout?.columns || 80;
  const PREFIX_WIDTH = 2; // "> " prompt prefix
  const MAX_ROWS = 5;
  const visualRows = useMemo(() => {
    const effectiveWidth = Math.max(20, columns - PREFIX_WIDTH - 1); // -1 safety margin
    let total = 0;
    const logicalLines = text.split('\n');
    for (const line of logicalLines) {
      if (line.length === 0) { total += 1; continue; }
      total += Math.ceil(line.length / effectiveWidth);
    }
    return Math.min(MAX_ROWS, Math.max(1, total));
  }, [text, columns]);

  // --- History navigation via Ctrl+P/Ctrl+N (active during normal mode) ---
  // Uses standard readline keybindings to avoid macOS window manager conflicts.
  useInput((ch, key) => {
    if (key.ctrl && ch === 'p') {
      if (history.length === 0) return;
      if (histIdx === -1) {
        // First time navigating — save current text as draft
        setDraftText(text);
        setHistIdx(history.length - 1);
        historyNavRef.current = true;
        setText(history[history.length - 1]);
      } else if (histIdx > 0) {
        setHistIdx(histIdx - 1);
        historyNavRef.current = true;
        setText(history[histIdx - 1]);
      }
      return;
    }
    if (key.ctrl && ch === 'n') {
      if (histIdx === -1) return;
      if (histIdx < history.length - 1) {
        setHistIdx(histIdx + 1);
        historyNavRef.current = true;
        setText(history[histIdx + 1]);
      } else {
        // Past newest — restore draft
        setHistIdx(-1);
        historyNavRef.current = true;
        setText(draftText);
        setDraftText('');
      }
      return;
    }
    // Ctrl+U: clear the prompt (readline convention). MultilineInput swallows
    // Ctrl+letter events internally, so clearing via setText covers any cursor
    // position. Cursor-aware kill-to-left isn't possible without exposing
    // MultilineInput's internal cursor position.
    if (key.ctrl && ch === 'u') {
      setText('');
      setHistIdx(-1);
      setDraftText('');
      return;
    }
  }, { isActive: active && !isOverlayActive });

  // --- Submit handler for MultilineInput ---
  const handleSubmit = useCallback((val) => {
    const trimmed = val.trim();
    if (!trimmed) return;

    // When inactive (clarification mode, feedback mode, etc.), pass through
    // to the parent without handling commands locally.
    if (!active) {
      setText('');
      onSubmit(trimmed);
      return;
    }

    // Commands
    if (val.startsWith('/')) {
      const base = trimmed.toLowerCase();
      if (base === '/model') { setShowModel(true); setText(''); return; }
      if (base === '/bye' || base === '/quit' || base === '/exit') { onQuit(); return; }
      if (base === '/new' || base === '/clear') { setText(''); onNew?.(); return; }
      if (base === '/undo') { setText(''); onUndo?.(); return; }
      if (base === '/redo') { setText(''); onRedo?.(); return; }
      if (base === '/history' || base === '/sessions') { setText(''); onHistory?.(); return; }
      // Unknown command — submit as-is
    }

    setText('');
    setHistIdx(-1);
    setDraftText('');
    setHistory(prev => {
      const next = [...prev.filter(h => h !== trimmed), trimmed].slice(-50);
      try { setPersistedItem('pa.history', next); } catch {}
      return next;
    });
    onSubmit(trimmed);
  }, [active, onSubmit, onQuit, onNew, onUndo, onRedo, onHistory]);

  // Handle onChange from MultilineInput
  const handleChange = useCallback((newText) => {
    setText(newText);
    // Exit history mode on manual edits, but NOT on programmatic navigation
    // (historyNavRef is set to true by the Ctrl+Up/Down handlers before they call setText)
    if (!historyNavRef.current && histIdx !== -1) {
      setHistIdx(-1);
      setDraftText('');
    }
    historyNavRef.current = false;
  }, [histIdx]);

  return (
    <Box flexDirection="column">
      {/* === Setup Mode UI === */}
      {setupMode && (
        <Box flexDirection="column" borderStyle="round" borderColor="magenta" padding={1} marginBottom={1}>
          <Box marginBottom={1}>
            <Text bold color="magenta">Provider Setup: {setupMode.providerId}</Text>
          </Box>
          <Box marginBottom={1}>
            <Text>Enter API key for {setupMode.providerId}: </Text>
            <Text color="cyan">{text.length > 0 ? '*'.repeat(text.length) : ''}</Text>
            <Text dimColor>█</Text>
          </Box>
          <Box>
            <Text dimColor>Enter: save | Esc: cancel</Text>
          </Box>
        </Box>
      )}

      {/* === Model Config UI === */}
      {showModel && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" padding={1} marginBottom={1}>
          <Box marginBottom={1}>
            <Text bold color="yellow">Model Config</Text>
            <Text dimColor> (Esc: close | Enter/Space: pick | Tab: switch good/small | Left/Right: switch field)</Text>
          </Box>
          <Box marginBottom={1}>
            <Text color={modelTab === 0 ? 'cyan' : 'white'} bold={modelTab === 0}>[ Good ]</Text>
            <Text color={modelTab === 1 ? 'cyan' : 'white'} bold={modelTab === 1}>[ Small ]</Text>
          </Box>
          <Box marginBottom={1}>
            <Text color={field === 'provider' ? 'cyan' : 'dim'}>Provider: {cur.providerId}</Text>
            <Text color={field === 'model' ? 'cyan' : 'dim'}>   Model: {cur.modelId}</Text>
          </Box>
          {picker && (
            <Box flexDirection="column" borderStyle="round" borderColor="cyan" padding={1} marginBottom={1}>
              <Text bold color="cyan">Select {picker.type === 'provider' ? 'Provider' : 'Model'}</Text>
              {pickerQuery.trim() !== '' && <Text dimColor> filter: {pickerQuery}</Text>}
              {!filteredPickerItems.length ? (
                <Text dimColor>(no results found)</Text>
              ) : (
                <ScrollableList items={filteredPickerItems} sel={filteredSel} />
              )}
              <Text dimColor>Enter: select | Tab/Esc: back | Type to filter</Text>
            </Box>
          )}
          <Box>
            <Text dimColor>Tab: switch good/small | Enter/Space: pick | Left/Right: switch field | Esc: done</Text>
          </Box>
        </Box>
      )}

      {/* === Command Suggestions === */}
      {showSuggestions && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" padding={1} marginBottom={1}>
          <ScrollableList items={suggestions.map(s => ({ id: s, label: s }))} sel={-1} />
        </Box>
      )}

      {/* === File Picker UI === */}
      {filePickerState !== null && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" padding={1} marginBottom={1}>
          <Box marginBottom={1}>
            <Text bold color="cyan">@ </Text>
            <Text dimColor>{relative(cwd, filePickerState.browseDir) || '.'}{sep}</Text>
          </Box>
          {filteredFileItems.length === 0 ? (
            <Text dimColor>(empty)</Text>
          ) : (
            <ScrollableList items={filteredFileItems} sel={filePickerSel} />
          )}
          <Text dimColor>Enter: select | Esc: close | Type to filter</Text>
        </Box>
      )}

      {/* === Text Input Area === */}
      <Box>
        <Text bold color="green">{'>'} </Text>
        {isOverlayActive ? (
          // During overlays, show static text (editing handled by useInput above)
          <Text>{text}</Text>
        ) : (
          // Normal mode: MultilineInput handles everything
          <Box flexGrow={1}>
            <MultilineInput
              value={text}
              onChange={handleChange}
              onSubmit={handleSubmit}
              rows={1}
              maxRows={visualRows}
              keyBindings={{
                submit: isSubmit,
                newline: isNewline,
              }}
            />
          </Box>
        )}
      </Box>

      {/* === Help hint (only when empty, no overlays) === */}
      {!text && !showModel && !setupMode && (
        <Box marginTop={1}>
          <Text dimColor>{placeholder || (IS_MAC
            ? 'Opt+Enter: submit | Ctrl+P/N: history | @: files | /: commands | Esc: cancel | Ctrl+C: quit'
            : 'Ctrl/Shift+Enter: submit | Ctrl+P/N: history | @: files | /: commands | Esc: cancel | Ctrl+C: quit')}</Text>
        </Box>
      )}
    </Box>
  );
}

function ScrollableList({ items, sel }) {
  const maxVisible = 6;
  let start = Math.max(0, sel - Math.floor(maxVisible / 2));
  let end = Math.min(items.length, start + maxVisible);
  if (end - start < maxVisible) start = Math.max(0, end - maxVisible);
  const visible = items.slice(start, end);
  return (
    <Box flexDirection="column">
      {start > 0 && <Text dimColor>... {start} more above</Text>}
      {visible.map((item, i) => {
        const idx = start + i;
        return (
          <Box key={item.id || idx}>
            <Text color={idx === sel ? 'cyan' : 'white'} bold={idx === sel}>{idx === sel ? '> ' : '  '}</Text>
            <Text color={idx === sel ? 'cyan' : 'dim'}>{item.label}</Text>
          </Box>
        );
      })}
      {end < items.length && <Text dimColor>... {items.length - end} more below</Text>}
    </Box>
  );
}
