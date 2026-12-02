import { createHash } from 'node:crypto';
import { parseHttpFile, type ParsedRequest } from './parser.js';
import { planDeleteRequest } from './deleteRequest.js';

/** Swap one named HTTP section with its adjacent named section in an undoable text edit. */
export function planMoveRequest(
  source: string,
  selected: ParsedRequest,
  sectionHash: string | undefined,
  direction: 'up' | 'down',
  neighborHash?: string | undefined,
): { offset: number; length: number; text: string } | null {
  if (source.length > 1_048_576 || source.includes('\0') || !selected.name ||
      !/^[0-9a-f]{64}$/.test(sectionHash ?? '') ||
      !/^[0-9a-f]{64}$/.test(neighborHash ?? '') ||
      (direction !== 'up' && direction !== 'down')) return null;
  const requests = parseHttpFile(source).requests;
  const currentIndex = requests.findIndex((r) => r.requestLineIndex === selected.requestLineIndex);
  const current = requests[currentIndex];
  if (!current || current.name !== selected.name || current.method !== selected.method ||
      current.url !== selected.url || current.httpVersion !== selected.httpVersion ||
      current.startLine !== selected.startLine || current.endLine !== selected.endLine ||
      current.body !== selected.body ||
      JSON.stringify(current.headers) !== JSON.stringify(selected.headers) ||
      JSON.stringify(current.directives) !== JSON.stringify(selected.directives) ||
      JSON.stringify(current.tests) !== JSON.stringify(selected.tests) ||
      JSON.stringify(current.captures) !== JSON.stringify(selected.captures)) return null;

  const separators = [...source.matchAll(/^###[^\r\n]*(?:\r\n|\n|$)/gm)];
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1);
  const sectionIndex = separators.findIndex((match) => match.index === lineStarts[current.startLine - 1]);
  const neighborIndex = sectionIndex + (direction === 'up' ? -1 : 1);
  if (sectionIndex < 0 || neighborIndex < 0 || neighborIndex >= separators.length ||
      separators[sectionIndex][0].slice(3).trim() !== current.name) return null;
  const neighbor = requests.find((r) => lineStarts[r.startLine - 1] === separators[neighborIndex].index);
  if (!neighbor?.name || neighbor.name !== separators[neighborIndex][0].slice(3).trim()) return null;
  const selectedStart = separators[sectionIndex].index;
  const selectedEnd = separators[sectionIndex + 1]?.index ?? source.length;
  const selectedBytes = source.slice(selectedStart, selectedEnd);
  if (!selectedBytes.endsWith('\n') || createHash('sha256').update(selectedBytes).digest('hex') !== sectionHash) return null;
  const neighborStart = separators[neighborIndex].index;
  const neighborEnd = separators[neighborIndex + 1]?.index ?? source.length;
  const neighborBytes = source.slice(neighborStart, neighborEnd);
  if (!neighborBytes.endsWith('\n') || createHash('sha256').update(neighborBytes).digest('hex') !== neighborHash) return null;
  const offset = Math.min(selectedStart, neighborStart);
  const length = Math.max(selectedEnd, neighborEnd) - offset;
  // ponytail: only adjacent named sections; cross-file moves need a conflict-safe multi-file transaction.
  return { offset, length, text: direction === 'up' ? selectedBytes + neighborBytes : neighborBytes + selectedBytes };
}

/**
 * Plan a named request move from one HTTP file to another. The source edit
 * deletes only the selected section and the destination edit appends the
 * complete section, preserving reviewable canonical file bytes.
 */
export function planMoveRequestToFile(
  source: string,
  destination: string,
  selected: ParsedRequest,
  sectionHash: string | undefined,
): { sourceOffset: number; sourceLength: number; destinationOffset: number; destinationText: string } | null {
  if (
    source.length > 1_048_576 ||
    destination.length > 1_048_576 ||
    source.includes('\0') ||
    destination.includes('\0') ||
    !selected.name ||
    !/^[0-9a-f]{64}$/.test(sectionHash ?? '')
  ) return null;

  const selectedSource = planDeleteRequest(source, selected, sectionHash);
  if (!selectedSource) return null;
  const requests = parseHttpFile(source).requests;
  const current = requests.find((request) => request.requestLineIndex === selected.requestLineIndex);
  if (!current || current.name !== selected.name ||
      current.method !== selected.method || current.url !== selected.url ||
      current.body !== selected.body ||
      JSON.stringify(current.headers) !== JSON.stringify(selected.headers)) return null;

  const separators = [...source.matchAll(/^###[^\r\n]*(?:\r\n|\n|$)/gm)];
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1);
  const sectionIndex = separators.findIndex((match) =>
    match.index === lineStarts[selected.startLine - 1]);
  if (sectionIndex < 0) return null;
  const sectionStart = separators[sectionIndex].index;
  const sectionEnd = separators[sectionIndex + 1]?.index ?? source.length;
  const sectionBytes = source.slice(sectionStart, sectionEnd);
  if (!sectionBytes.endsWith('\n') ||
      createHash('sha256').update(sectionBytes).digest('hex') !== sectionHash) return null;

  let destinationText = sectionBytes;
  if (destination.length > 0 && !destination.endsWith('\n')) destinationText = `\n${destinationText}`;
  if (destination.length > 0 && destination.endsWith('\n') && !destination.endsWith('\n\n')) {
    destinationText = `\n${destinationText}`;
  }
  if (!destinationText.endsWith('\n')) destinationText += '\n';
  return {
    sourceOffset: selectedSource.offset,
    sourceLength: selectedSource.length,
    destinationOffset: destination.length,
    destinationText,
  };
}
