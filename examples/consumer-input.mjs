import { readFileSync, writeSync } from 'node:fs';

export function requireInput(condition, diagnostic) {
  if (condition) return;
  writeSync(2, `${diagnostic}\n`);
  process.exit(1);
}

export function readJsonInput() {
  const input = readFileSync(0, 'utf8');
  try {
    return JSON.parse(input);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    requireInput(false, 'Expected JSON on stdin');
  }
}
