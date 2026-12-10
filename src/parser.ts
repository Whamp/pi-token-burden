/**
 * Parse the assembled system prompt into measurable sections.
 *
 * The system prompt built by pi follows a predictable structure:
 *   1. Base prompt (preamble, tools, rules, pi docs reference)
 *   2. Optional `<addendum>` (SYSTEM.md / APPEND_SYSTEM.md content)
 *   3. Project Context (`<project_context>` or a `# Project Context` heading,
 *      with AGENTS.md files under `## <path>` or `<project_instructions path="...">`)
 *   4. `<skills>` wrapper holding the preamble and `<available_skills>` block
 *   5. `<cwd>` section, or the legacy `Current date:` footer
 */

import { encode } from 'gpt-tokenizer/encoding/o200k_base';

import { ToolEnvelope } from './enums.js';
import type { ParsedPrompt, PromptSection, SkillEntry, ToolEntry } from './types.js';
import { getRequiredItem, isRecord } from './utils.js';

/** Public result shape returned by the Token Budget Pipeline parser. */
export type { ParsedPrompt };

/** Token count using BPE tokenization (o200k_base encoding). */
export function estimateTokens(text: string): number {
  return encode(text).length;
}

interface ChildRow {
  label: string;
  chars: number;
  tokens: number;
  content?: string;
}

interface ContextFileSpan {
  path: string;
  start: number;
  end: number;
}

interface ParsedSkillEntry extends SkillEntry {
  start: number;
  end: number;
}

// ---------------------------------------------------------------------------
// Internal helpers (defined before use to satisfy no-use-before-define)
// ---------------------------------------------------------------------------

function measureSpan(label: string, prompt: string, start: number, end: number): PromptSection {
  const text = prompt.slice(start, end);
  return {
    label,
    chars: text.length,
    tokens: estimateTokens(prompt.slice(0, end)) - estimateTokens(prompt.slice(0, start)),
    content: text,
  };
}

/** Return the smallest positive value, or -1 if none are positive. */
function firstPositive(...values: number[]): number {
  let min = -1;
  for (const v of values) {
    if (v >= 0 && (min < 0 || v < min)) {
      min = v;
    }
  }
  return min;
}

/**
 * Find where the base system prompt ends.
 *
 * The base prompt ends after the pi docs reference block. We look for
 * "- Always read pi .md files" or "- When working on pi" as the terminal
 * marker and absorb the closing `</docs>` wrapper that follows it. Falls back
 * to the first major section boundary.
 */
function findBasePromptEnd(prompt: string, fallbackBoundary: number): number {
  const searchEnd = fallbackBoundary >= 0 ? fallbackBoundary : prompt.length;
  const baseRegion = prompt.slice(0, searchEnd);
  const piDocsMarker = /^- (?:Always read pi|When working on pi).+$/gm;
  let lastPiDocsEnd = -1;
  for (const match of baseRegion.matchAll(piDocsMarker)) {
    lastPiDocsEnd = match.index + match[0].length;
  }

  if (lastPiDocsEnd !== -1) {
    return findDocsWrapperEnd(prompt, lastPiDocsEnd, searchEnd);
  }

  return fallbackBoundary;
}

/** Absorb a `</docs>` wrapper that directly follows the docs marker. */
function findDocsWrapperEnd(prompt: string, markerEnd: number, limit: number): number {
  const closeTag = '</docs>';
  const closeIdx = prompt.indexOf(closeTag, markerEnd);
  if (closeIdx === -1 || closeIdx >= limit) {
    return markerEnd;
  }
  if (prompt.slice(markerEnd, closeIdx).trim() !== '') {
    return markerEnd;
  }
  return closeIdx + closeTag.length;
}

/** Move an index back over the blank lines that separate system prompt sections. */
function backUpToSectionBoundary(prompt: string, index: number): number {
  let boundary = index;
  while (boundary > 0 && prompt[boundary - 1] === '\n') {
    boundary -= 1;
  }
  return boundary;
}

/**
 * Find the start of the last standalone `<tag>` section, backed up over its
 * leading blank lines so neighbouring sections tile the prompt exactly.
 */
function findWrappedSectionStart(prompt: string, tag: string): number {
  const openPattern = new RegExp(`^<${tag}>$`, 'gm');
  let openIndex = -1;
  for (const match of prompt.matchAll(openPattern)) {
    openIndex = match.index;
  }
  return openIndex === -1 ? -1 : backUpToSectionBoundary(prompt, openIndex);
}

/** Return the smallest candidate that comes after `start`, or -1 if none do. */
function firstAfter(start: number, ...candidates: number[]): number {
  let min = -1;
  for (const candidate of candidates) {
    if (candidate > start && (min < 0 || candidate < min)) {
      min = candidate;
    }
  }
  return min;
}

function findMetadataStart(prompt: string): number {
  const cwdSectionStart = findWrappedSectionStart(prompt, 'cwd');
  const currentDateIdx = prompt.lastIndexOf('\nCurrent date:');
  const legacyDateTimeIdx = prompt.lastIndexOf('\nCurrent date and time:');
  return firstPositive(cwdSectionStart, currentDateIdx, legacyDateTimeIdx);
}

function findProjectContextStart(prompt: string): number {
  return firstPositive(
    prompt.indexOf('\n\n# Project Context\n'),
    prompt.indexOf('\n\n<project_context>'),
    findWrappedSectionStart(prompt, 'project_context'),
  );
}

function isPiContextFilePath(filePath: string): boolean {
  return /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(filePath);
}

/** Parse pi context-file entries inside the Project Context section. */
function parseContextFileSpans(contextBlock: string): ContextFileSpan[] {
  const headingPattern = /^## (\/[^\r\n]+)$/gm;
  const headingMatches = [...contextBlock.matchAll(headingPattern)].filter((match) =>
    isPiContextFilePath(getRequiredItem(match, 1)),
  );
  const headingSpans = headingMatches.map((match, index) => ({
    path: getRequiredItem(match, 1),
    start: match.index,
    end:
      index + 1 < headingMatches.length
        ? getRequiredItem(headingMatches, index + 1).index
        : contextBlock.length,
  }));

  const projectInstructionsPattern =
    /<project_instructions\s+path=(["'])([^"']+)\1>[\s\S]*?<\/project_instructions>/g;
  const projectInstructionSpans = [...contextBlock.matchAll(projectInstructionsPattern)]
    .filter((match) => isPiContextFilePath(getRequiredItem(match, 2)))
    .map((match) => ({
      path: getRequiredItem(match, 2),
      start: match.index,
      end: match.index + getRequiredItem(match, 0).length,
    }));

  return [...headingSpans, ...projectInstructionSpans].toSorted((a, b) => a.start - b.start);
}

/** Parse `<skill>` entries from the `<available_skills>` XML block. */
function parseSkillEntries(xmlBlock: string): ParsedSkillEntry[] {
  const entries: ParsedSkillEntry[] = [];
  const skillPattern = /<skill>([\s\S]*?)<\/skill>/g;
  const namePattern = /<name>([\s\S]*?)<\/name>/;
  const descPattern = /<description>([\s\S]*?)<\/description>/;
  const locPattern = /<location>([\s\S]*?)<\/location>/;

  for (const match of xmlBlock.matchAll(skillPattern)) {
    const fullEntry = getRequiredItem(match, 0);
    const inner = getRequiredItem(match, 1);
    const name = inner.match(namePattern)?.[1]?.trim() ?? 'unknown';
    const description = inner.match(descPattern)?.[1]?.trim() ?? '';
    const location = inner.match(locPattern)?.[1]?.trim() ?? '';

    entries.push({
      name,
      description,
      location,
      chars: fullEntry.length,
      tokens: estimateTokens(fullEntry),
      start: match.index,
      end: match.index + fullEntry.length,
    });
  }

  return entries;
}

function appendReconciliationChild(
  children: ChildRow[],
  parent: PromptSection,
  label: string,
): ChildRow[] {
  const childTokens = children.reduce((sum, child) => sum + child.tokens, 0);
  const childChars = children.reduce((sum, child) => sum + child.chars, 0);
  const overheadTokens = parent.tokens - childTokens;
  const overheadChars = Math.max(0, parent.chars - childChars);

  if (overheadTokens === 0 && overheadChars === 0) {
    return children;
  }

  return [
    ...children,
    {
      label,
      chars: overheadChars,
      tokens: overheadTokens,
    },
  ];
}

/**
 * Locate the skills catalog section: the `<skills>` wrapper pi emits today,
 * the legacy `The following skills provide ...` preamble, or a bare
 * `<available_skills>` block. Returns null when the prompt has no skills.
 */
function findSkillsSectionSpan(
  prompt: string,
  metadataIdx: number,
): { start: number; end: number } | null {
  let start = findWrappedSectionStart(prompt, 'skills');

  if (start === -1) {
    start = prompt.indexOf('\n\nThe following skills provide specialized instructions');
  }

  if (start === -1) {
    const availableSkillsIdx = prompt.indexOf('<available_skills>');
    if (availableSkillsIdx === -1) {
      return null;
    }
    start = backUpToSectionBoundary(prompt, availableSkillsIdx);
  }

  const nextSectionIdx = firstAfter(start, metadataIdx);
  return { start, end: nextSectionIdx === -1 ? prompt.length : nextSectionIdx };
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

/**
 * Parse a system prompt string into sections with token estimates.
 *
 * Uses known structural markers emitted by `buildSystemPrompt()`:
 *   - `# Project Context` heading or `<project_context>` wrapper
 *   - `<skills>` wrapper around the preamble and `<available_skills>` block
 *   - `The following skills provide specialized instructions` preamble (legacy)
 *   - `<cwd>` section, or the `Current date:` / `Current date and time:` footer
 *   - `<addendum>` wrapper for SYSTEM.md / APPEND_SYSTEM.md content
 */
export function parseSystemPrompt(prompt: string): ParsedPrompt {
  const sections: PromptSection[] = [];
  const skills: SkillEntry[] = [];

  const metadataIdx = findMetadataStart(prompt);
  const addendumIdx = findWrappedSectionStart(prompt, 'addendum');
  const projectCtxIdx = findProjectContextStart(prompt);
  const skillsSectionSpan = findSkillsSectionSpan(prompt, metadataIdx);
  const skillsStartIdx = skillsSectionSpan?.start ?? -1;

  const availableSkillsStart = prompt.indexOf('<available_skills>');
  const availableSkillsEnd = prompt.indexOf('</available_skills>');

  // 1. Base system prompt
  const baseBoundary = firstPositive(addendumIdx, projectCtxIdx, skillsStartIdx, metadataIdx);
  const baseEnd = findBasePromptEnd(prompt, baseBoundary);

  let baseSectionEnd = baseEnd >= 0 ? baseEnd : prompt.length;
  let legacyAppendStart = -1;
  let legacyAppendEnd = -1;

  if (baseEnd >= 0 && baseBoundary > baseEnd) {
    const gap = prompt.slice(baseEnd, baseBoundary);
    if (gap.trim().length > 0) {
      legacyAppendStart = baseEnd;
      legacyAppendEnd = baseBoundary;
    } else {
      baseSectionEnd = baseBoundary;
    }
  }

  sections.push(measureSpan('Base prompt', prompt, 0, baseSectionEnd));

  if (legacyAppendStart >= 0 && legacyAppendEnd >= 0) {
    sections.push(
      measureSpan('SYSTEM.md / APPEND_SYSTEM.md', prompt, legacyAppendStart, legacyAppendEnd),
    );
  }

  // 2. APPEND_SYSTEM.md content rendered as its own section
  if (addendumIdx !== -1) {
    const addendumEndIdx = firstAfter(addendumIdx, projectCtxIdx, skillsStartIdx, metadataIdx);
    sections.push(
      measureSpan(
        'SYSTEM.md / APPEND_SYSTEM.md',
        prompt,
        addendumIdx,
        addendumEndIdx === -1 ? prompt.length : addendumEndIdx,
      ),
    );
  }

  // 3. Project Context / AGENTS.md and CLAUDE.md files
  if (projectCtxIdx !== -1) {
    const contextStart = projectCtxIdx;
    const contextEndIdx = firstAfter(contextStart, skillsStartIdx, metadataIdx);
    const contextEnd = contextEndIdx === -1 ? prompt.length : contextEndIdx;
    const contextBlock = prompt.slice(contextStart, contextEnd);
    const contextSection = measureSpan(
      'Context files (AGENTS.md / CLAUDE.md)',
      prompt,
      contextStart,
      contextEnd,
    );

    const contextFiles = parseContextFileSpans(contextBlock);
    const children = contextFiles.map((file): ChildRow => {
      const child = measureSpan(
        file.path,
        prompt,
        contextStart + file.start,
        contextStart + file.end,
      );
      return {
        label: child.label,
        chars: child.chars,
        tokens: child.tokens,
        content: child.content,
      };
    });

    sections.push({
      ...contextSection,
      children: appendReconciliationChild(children, contextSection, 'Context wrapper / overhead'),
    });
  }

  // 4. Skills section
  if (skillsSectionSpan) {
    const skillsSectionStart = skillsSectionSpan.start;
    const parsedSkillEntries: ParsedSkillEntry[] = [];
    if (availableSkillsStart !== -1 && availableSkillsEnd !== -1) {
      const xmlBlock = prompt.slice(
        availableSkillsStart,
        availableSkillsEnd + '</available_skills>'.length,
      );
      parsedSkillEntries.push(...parseSkillEntries(xmlBlock));
      skills.push(
        ...parsedSkillEntries.map((entry) => ({
          name: entry.name,
          description: entry.description,
          location: entry.location,
          chars: entry.chars,
          tokens: entry.tokens,
        })),
      );
    }

    const skillsSection = measureSpan(
      `Skills (${String(skills.length)})`,
      prompt,
      skillsSectionStart,
      skillsSectionSpan.end,
    );
    const children = parsedSkillEntries.map((entry): ChildRow => {
      const child = measureSpan(
        entry.name,
        prompt,
        availableSkillsStart + entry.start,
        availableSkillsStart + entry.end,
      );
      const promptSkill = skills.find((skill) => skill.name === entry.name);
      if (promptSkill) {
        promptSkill.tokens = child.tokens;
      }
      return {
        label: child.label,
        chars: child.chars,
        tokens: child.tokens,
        content: child.content,
      };
    });

    sections.push({
      ...skillsSection,
      children: appendReconciliationChild(
        children,
        skillsSection,
        'Skills preamble / XML overhead',
      ),
    });
  }

  // 5. Metadata footer
  if (metadataIdx !== -1) {
    sections.push(measureSpan('Metadata (date/time, cwd)', prompt, metadataIdx, prompt.length));
  }

  const totalChars = prompt.length;
  const totalTokens = estimateTokens(prompt);

  return { sections, totalChars, totalTokens, skills };
}

// ---------------------------------------------------------------------------
// Tool definitions section
// ---------------------------------------------------------------------------

interface ToolDefinitionInput {
  name: string;
  description: string;
  parameters: unknown;
}

interface ToolSchemaPayload {
  name: string;
  description: string;
  parameters: unknown;
}

interface ToolEnvelopeVariantPayload {
  name: ToolEnvelope;
  payload: unknown;
}

function createToolSchemaPayload(tool: ToolDefinitionInput): ToolSchemaPayload {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

function toolParametersObject(parameters: unknown): Record<string, unknown> {
  return isRecord(parameters) ? parameters : {};
}

function buildToolEnvelopeChildPayload(tool: ToolDefinitionInput, envelope: ToolEnvelope): unknown {
  if (envelope === ToolEnvelope.COMPACT) {
    return createToolSchemaPayload(tool);
  }

  if (envelope === ToolEnvelope.OPEN_AI_RESPONSES) {
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    };
  }

  if (envelope === ToolEnvelope.OPEN_AI_CHAT || envelope === ToolEnvelope.MISTRAL) {
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: false,
      },
    };
  }

  if (envelope === ToolEnvelope.ANTHROPIC) {
    const parameters = toolParametersObject(tool.parameters);
    return {
      name: tool.name,
      description: tool.description,
      input_schema: {
        type: 'object',
        properties: parameters.properties ?? {},
        required: parameters.required ?? [],
      },
    };
  }

  if (envelope === ToolEnvelope.BEDROCK) {
    return {
      toolSpec: {
        name: tool.name,
        description: tool.description,
        inputSchema: { json: tool.parameters },
      },
    };
  }

  return {
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parameters,
  };
}

function buildToolEnvelopePayload(tools: ToolDefinitionInput[], envelope: ToolEnvelope): unknown {
  const childPayloads = tools.map((tool) => buildToolEnvelopeChildPayload(tool, envelope));

  if (envelope === ToolEnvelope.BEDROCK) {
    return {
      tools: childPayloads,
    };
  }

  if (envelope === ToolEnvelope.GOOGLE) {
    return [
      {
        functionDeclarations: childPayloads,
      },
    ];
  }

  return childPayloads;
}

/** Select the default tool envelope for a provider identifier. */
export function toolEnvelopeForProvider(provider?: string): ToolEnvelope {
  const normalizedProvider = provider?.toLowerCase() ?? '';
  if (normalizedProvider.includes('anthropic')) {
    return ToolEnvelope.ANTHROPIC;
  }
  if (normalizedProvider.includes('bedrock') || normalizedProvider.includes('amazon')) {
    return ToolEnvelope.BEDROCK;
  }
  if (
    normalizedProvider.includes('google') ||
    normalizedProvider.includes('gemini') ||
    normalizedProvider.includes('vertex')
  ) {
    return ToolEnvelope.GOOGLE;
  }
  if (normalizedProvider.includes('mistral')) {
    return ToolEnvelope.MISTRAL;
  }
  return ToolEnvelope.OPEN_AI_RESPONSES;
}

/** Select the tool envelope from Pi's API identifier with provider fallback. */
export function toolEnvelopeForModel(api?: string, provider?: string): ToolEnvelope {
  switch (api) {
    case 'anthropic-messages': {
      return ToolEnvelope.ANTHROPIC;
    }
    case 'bedrock-converse-stream': {
      return ToolEnvelope.BEDROCK;
    }
    case 'google-generative-ai':
    case 'google-vertex': {
      return ToolEnvelope.GOOGLE;
    }
    case 'mistral-conversations': {
      return ToolEnvelope.MISTRAL;
    }
    case 'openai-completions': {
      return ToolEnvelope.OPEN_AI_CHAT;
    }
    case 'azure-openai-responses':
    case 'openai-codex-responses':
    case 'openai-responses': {
      return ToolEnvelope.OPEN_AI_RESPONSES;
    }
    default: {
      return toolEnvelopeForProvider(provider);
    }
  }
}

function buildToolEnvelopeVariants(tools: ToolDefinitionInput[]): ToolEnvelopeVariantPayload[] {
  return [
    ToolEnvelope.COMPACT,
    ToolEnvelope.OPEN_AI_RESPONSES,
    ToolEnvelope.OPEN_AI_CHAT,
    ToolEnvelope.ANTHROPIC,
    ToolEnvelope.BEDROCK,
    ToolEnvelope.GOOGLE,
    ToolEnvelope.MISTRAL,
  ].map((name) => ({
    name,
    payload: buildToolEnvelopePayload(tools, name),
  }));
}

/**
 * Build a PromptSection for tool definitions (function schemas sent to the LLM).
 *
 * Tool definitions are not part of the system prompt text — they're sent via
 * the function-calling API — but they consume context window tokens. This
 * builds a section to make that cost visible.
 *
 * Returns null if there are no tools.
 */
export function buildToolDefinitionsSection(
  tools: ToolDefinitionInput[],
  activeToolNames?: string[],
  countedEnvelope: ToolEnvelope = ToolEnvelope.COMPACT,
): PromptSection | null {
  if (tools.length === 0) {
    return null;
  }

  const activeSet = activeToolNames ? new Set(activeToolNames) : null;
  const countedTools = activeSet ? tools.filter((tool) => activeSet.has(tool.name)) : tools;
  const inactiveTools = activeSet ? tools.filter((tool) => !activeSet.has(tool.name)) : [];

  function serializeTools(input: ToolDefinitionInput[]): ToolEntry[] {
    return input.map((tool) => {
      const payload = buildToolEnvelopeChildPayload(tool, countedEnvelope);
      const content = JSON.stringify(payload, null, 2);
      const countedPayload = JSON.stringify(payload);
      return {
        name: tool.name,
        chars: content.length,
        tokens: estimateTokens(countedPayload),
        content,
      };
    });
  }

  const activeEnvelopePayload = buildToolEnvelopePayload(countedTools, countedEnvelope);
  const activeEntries = serializeTools(countedTools);
  const inactiveEntries = serializeTools(inactiveTools);
  const variants = buildToolEnvelopeVariants(countedTools).map((variant) => {
    const content = JSON.stringify(variant.payload, null, 2);
    return {
      name: variant.name,
      chars: content.length,
      tokens: estimateTokens(JSON.stringify(variant.payload)),
      content,
    };
  });

  const children: {
    label: string;
    chars: number;
    tokens: number;
    content?: string;
  }[] = [];
  const totalContent = JSON.stringify(activeEnvelopePayload, null, 2);
  const totalTokens = estimateTokens(JSON.stringify(activeEnvelopePayload));
  const totalChars = totalContent.length;

  for (const tool of activeEntries) {
    children.push({
      label: tool.name,
      chars: tool.chars,
      tokens: tool.tokens,
      content: tool.content,
    });
  }

  const reconciledChildren = appendReconciliationChild(
    children,
    {
      label: 'Tool definitions',
      chars: totalChars,
      tokens: totalTokens,
    },
    'Tool envelope overhead',
  );

  const label = activeSet
    ? `Tool definitions (${String(countedTools.length)} active, ${String(tools.length)} total)`
    : `Tool definitions (${String(tools.length)})`;

  return {
    label,
    chars: totalChars,
    tokens: totalTokens,
    tools: {
      active: activeEntries,
      inactive: inactiveEntries,
      variants,
      countedEnvelope,
    },
    children: reconciledChildren,
  };
}
