import type { MemoryNote } from '../shared/memory.ts';

export interface MemoryPrecheck {
  entities: string[];
  channels: string[];
  checkFor: string[];
}

export interface MemoryBrief {
  mode: 'personalize' | 'recall' | 'aggregate';
  facts: MemoryNote[];
  messages: Array<{
    id: string;
    role: string;
    text: string;
    at: string;
    occurredAt?: string;
    updateCheck?: boolean;
    shortened: boolean;
    chat?: string;
  }>;
  searches: Array<{
    query: string;
    totalMatches: number;
    complete: boolean;
    nextCursor: string | null;
  }>;
  precheck?: MemoryPrecheck;
  truncated?: boolean;
}
