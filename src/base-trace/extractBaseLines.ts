import type { BaseLines } from './types.js';

/**
 * Extract tool and guideline bullet lines from Base prompt text.
 *
 * Handles both prompt layouts pi emits:
 *   - legacy headers: "Available tools:" / "Guidelines:" followed by bullets
 *     until a blank line or the next header
 *   - wrapped sections: `<tools>` / `<rules>` blocks holding the same bullets
 */
export function extractBaseLines(baseText: string): BaseLines {
  const lines = baseText.split('\n');
  const toolLines: string[] = [];
  const guidelineLines: string[] = [];

  let section: 'none' | 'tools' | 'guidelines' = 'none';

  for (const line of lines) {
    if (line.startsWith('Available tools:') || line === '<tools>') {
      section = 'tools';
      continue;
    }

    if (line.startsWith('Guidelines:') || line === '<rules>') {
      section = 'guidelines';
      continue;
    }

    if (
      line.startsWith('In addition to the tools above') ||
      line === '</tools>' ||
      line === '</rules>'
    ) {
      section = 'none';
      continue;
    }

    if (line.startsWith('Pi documentation')) {
      section = 'none';
      continue;
    }

    if (section === 'tools') {
      if (line.startsWith('- ')) {
        toolLines.push(line);
      } else if (line.trim() === '') {
        if (toolLines.length > 0) {
          section = 'none';
        }
      }
    }

    if (section === 'guidelines') {
      if (line.startsWith('- ')) {
        guidelineLines.push(line);
      } else if (line.trim() === '') {
        if (guidelineLines.length > 0) {
          section = 'none';
        }
      }
    }
  }

  return { toolLines, guidelineLines };
}
