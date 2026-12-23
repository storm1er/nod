export const requestDataHeader = 'Request data (JSON):\n';

export function ownerInstruction(prompt: string): string {
  const header = `\n${prompt}`.indexOf(`\n${requestDataHeader}`);
  if (header < 0) return '';
  try {
    const data = JSON.parse(prompt.slice(header + requestDataHeader.length).split('\n', 1)[0]!);
    return data.currentInstructionFrom === 'owner' && typeof data.currentInstruction === 'string'
      ? data.currentInstruction
      : '';
  } catch {
    return '';
  }
}
