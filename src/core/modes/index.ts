import type { ModeId } from '../../shared/types';
import type { RunContext } from '../engine/context';
import { runArena } from './arena';
import { runCouncil } from './council';
import { runDebate } from './debate';
import { runLead } from './lead';
import { runPipeline } from './pipeline';
import { runReview } from './review';
import { runRoundtable } from './roundtable';
import { runTdd } from './tdd';

export const MODE_RUNNERS: Record<ModeId, (ctx: RunContext) => Promise<void>> = {
  pipeline: runPipeline,
  lead: runLead,
  roundtable: runRoundtable,
  arena: runArena,
  council: runCouncil,
  debate: runDebate,
  tdd: runTdd,
  review: runReview,
};
