export type RuntimeSetupPhase =
  | 'idle'
  | 'staging'
  | 'warming'
  | 'spawning'
  | 'waiting_for_process'
  | 'checking_health'
  | 'checking_ready'
  | 'ready'
  | 'failed';

export const RUNTIME_PROGRESS_STAGES = [
  'preparing',
  'included_files',
  'starting',
  'final_checks',
] as const;

export type RuntimeProgressStage = (typeof RUNTIME_PROGRESS_STAGES)[number];

export type RuntimeProgressModel = {
  status: 'working' | 'ready' | 'failed';
  currentStageIndex: number;
  currentStep: number;
  totalSteps: number;
  progressValue: number;
};

const PHASE_STAGE_INDEX: Record<Exclude<RuntimeSetupPhase, 'ready' | 'failed'>, number> = {
  idle: 0,
  staging: 0,
  warming: 1,
  spawning: 2,
  waiting_for_process: 2,
  checking_health: 3,
  checking_ready: 3,
};

const STAGE_PROGRESS = [13, 38, 63, 88] as const;

export function runtimeProgressModel(
  phase: RuntimeSetupPhase,
  complete: boolean,
): RuntimeProgressModel {
  const totalSteps = RUNTIME_PROGRESS_STAGES.length;
  if (complete || phase === 'ready') {
    return {
      status: 'ready',
      currentStageIndex: totalSteps,
      currentStep: totalSteps,
      totalSteps,
      progressValue: 100,
    };
  }
  if (phase === 'failed') {
    return {
      status: 'failed',
      currentStageIndex: -1,
      currentStep: 0,
      totalSteps,
      progressValue: 100,
    };
  }

  const currentStageIndex = PHASE_STAGE_INDEX[phase];
  return {
    status: 'working',
    currentStageIndex,
    currentStep: currentStageIndex + 1,
    totalSteps,
    progressValue: STAGE_PROGRESS[currentStageIndex],
  };
}
