export type SubmissionProgress = {
  published?: boolean;
  txHash?: string;
  status?: 'unsent' | 'uncertain' | 'pending' | 'confirmed';
};
export type BatchRelease = { id: string; status: string; txHash?: string; usable?: boolean };

export function batchResult(releases: BatchRelease[], skipped: number, failed = 0, unattempted = 0) {
  const counts = { deployed: 0, unchanged: 0, pending: 0, uncertain: 0, failed, skipped, unattempted };
  for (const release of releases) {
    if (release.status === 'uncertain') counts.uncertain++;
    else if ((release.status === 'confirmed' || release.status === 'unchanged') && release.usable === false)
      counts.failed++;
    else if (release.status === 'confirmed') counts.deployed++;
    else if (release.status === 'unchanged') counts.unchanged++;
    else if (release.status === 'pending') counts.pending++;
    else counts.failed++;
  }
  return { releases, counts };
}

export class BatchFailure extends Error {
  constructor(
    cause: unknown,
    readonly details: ReturnType<typeof batchResult> & {
      network: string;
      stoppedAt?: string;
      cleanupErrors?: string[];
    },
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}
