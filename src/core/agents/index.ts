import type { AgentId } from '../../shared/types';
import { claudeSpec } from './claude';
import { createCliDriver } from './cli';
import { codexSpec } from './codex';
import { geminiSpec } from './gemini';
import { mockDriver } from './mock';
import type { AgentDriver } from './types';

export const DRIVERS: Record<AgentId, AgentDriver> = {
  claude: createCliDriver(claudeSpec),
  codex: createCliDriver(codexSpec),
  gemini: createCliDriver(geminiSpec),
  mock: mockDriver,
};

export type { AgentDriver, AgentRunOptions, AgentRunResult } from './types';
