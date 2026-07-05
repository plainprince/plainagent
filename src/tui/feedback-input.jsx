import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';

export default function FeedbackInput({ onSubmit, onCancel, placeholder }) {
  const [input, setInput] = useState('');

  useInput((char, key) => {
    if (key.escape) {
      onCancel();
      return;
    }
    if (key.ctrl && char === 'c') {
      onCancel();
      return;
    }
    if (key.return) {
      const trimmed = input.trim();
      if (trimmed) {
        onSubmit(trimmed);
      }
      return;
    }
    if (key.backspace || key.delete) {
      if (input.length > 0) setInput(input.slice(0, -1));
      return;
    }
    if (char && !key.ctrl && !key.meta) {
      setInput(input + char);
    }
  });

  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor="yellow" padding={1}>
      <Box>
        <Text bold color="yellow">[!] </Text>
        <Text bold>Interrupted - {placeholder || 'describe what to tell the agent:'}</Text>
      </Box>
      <Box marginTop={1}>
        <Text bold color="yellow">&gt;</Text>
        <Text> </Text>
        <Text>{input}</Text>
        <Text dimColor>█</Text>
      </Box>
      <Box marginTop={1}>
        <Text dimColor>Enter: send | Esc: cancel, let it continue</Text>
      </Box>
    </Box>
  );
}
