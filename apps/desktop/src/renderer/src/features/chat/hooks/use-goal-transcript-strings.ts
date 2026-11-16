import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { GoalTranscriptStrings } from '../lib/goal-transcript';

/** The goal transcript rows' wording, in the reader's language. */
export function useGoalTranscriptStrings(): GoalTranscriptStrings {
  const { t } = useTranslation('chat');
  return useMemo<GoalTranscriptStrings>(() => ({
    continuing: (round) => t('goal_transcript_continuing', { round }),
    wrappingUp: (round) => t('goal_transcript_wrapping_up', { round }),
    notMetPaused: (round) => t('goal_transcript_not_met_paused', { round }),
    met: (round) => t('goal_transcript_met', { round }),
    impossible: (round) => t('goal_transcript_impossible', { round }),
    deferred: (round) => t('goal_transcript_deferred', { round }),
    retrying: (wait, attempt, max) => t('goal_transcript_retrying', { wait, attempt, max }),
    failedPause: (reason) => t('goal_transcript_failed_pause', { reason }),
    failedClear: (reason) => t('goal_transcript_failed_clear', { reason }),
    label: t('goal_transcript_label'),
    roundTitle: (round) => t('goal_transcript_round_title', { round }),
    checkInTitle: t('goal_transcript_check_in_title'),
    resumeTitle: t('goal_transcript_resume_title'),
    handover: t('goal_transcript_handover'),
    retry: t('goal_transcript_retry'),
    checkIn: t('goal_transcript_check_in'),
    resume: t('goal_transcript_resume'),
  }), [t]);
}
