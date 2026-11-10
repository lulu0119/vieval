import type { ComparisonRun } from '../shared/compare'
import type { ComparisonResponse } from '../shared/contract'
import type { RunHandle } from './store'

import { compareAttempts as attempts, compareExperiments as experiments, compareRuns as runs } from '../shared/compare'
import { toRunListItem } from './store'

export { buildMatrix } from '../shared/compare'

/** Compares attempts using the shared server/browser projection. */
export function compareAttempts(handles: readonly RunHandle[], filter: { experiment: string, project: string, workspace: string }, now: number): ComparisonResponse {
  return attempts(projectRuns(handles, now), filter)
}

/** Compares experiments using the shared server/browser projection. */
export function compareExperiments(handles: readonly RunHandle[], filter: { project: string, workspace: string }, now: number): ComparisonResponse {
  return experiments(projectRuns(handles, now), filter)
}

/** Compares selected runs in their requested order. */
export function compareRuns(handles: readonly RunHandle[], now: number): ComparisonResponse {
  return runs(projectRuns(handles, now))
}

function projectRuns(handles: readonly RunHandle[], now: number): ComparisonRun[] {
  return handles.map(handle => ({ item: toRunListItem(handle, now), reducer: handle.reducer }))
}
