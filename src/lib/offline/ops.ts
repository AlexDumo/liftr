import type { CardioRateMode } from '#/lib/cardio-rate'
import { DEFAULT_BAR_WEIGHT_LBS } from '#/lib/weight-input'
import type { WeightInputType } from '#/lib/weight-input'

/**
 * Workout changes that can be made without a connection. Each one is queued
 * in the outbox, replayed against the server in order, and layered on top of
 * cached loader data until the server confirms it. Every op must be safe to
 * apply twice: the server may already have it when the cache is re-read.
 */

export type SetValues = {
  weight: number | null
  reps: number | null
  metricValue: number | null
  durationSeconds: number | null
}

export type SetPatch =
  | {
      setId: string
      mode: 'strength'
      weight: number | null
      reps: number | null
    }
  | {
      setId: string
      mode: 'cardio'
      metricValue: number | null
      durationSeconds: number | null
    }

export type OutboxOp =
  | { kind: 'updateSet'; data: SetPatch }
  | {
      kind: 'addSet'
      data: { workoutExerciseId: string; setId: string; values: SetValues }
    }
  | { kind: 'removeSet'; data: { setId: string } }
  | {
      kind: 'updateWeightPref'
      data: {
        exerciseId: string
        inputType: WeightInputType
        barWeightLbs?: number | null
      }
    }
  | {
      kind: 'updateCardioPref'
      data: { exerciseId: string; unitLabel: string; rateMode: CardioRateMode }
    }
  | { kind: 'removeExercise'; data: { workoutExerciseId: string } }
  | {
      kind: 'completeWorkout'
      data: { workoutId: string; dayId: string | null; completedAt: string }
    }

export type OutboxEntry = {
  id: string
  op: OutboxOp
  attempts: number
}

/**
 * Appends an op, dropping earlier queued edits to the same set that it fully
 * overwrites. The entry currently being sent is never touched.
 */
export function appendOp(
  queue: OutboxEntry[],
  entry: OutboxEntry,
  inFlightId: string | null,
): OutboxEntry[] {
  const { op } = entry
  if (op.kind !== 'updateSet') return [...queue, entry]

  return [
    ...queue.filter(
      (item) =>
        item.id === inFlightId ||
        item.op.kind !== 'updateSet' ||
        item.op.data.setId !== op.data.setId,
    ),
    entry,
  ]
}

type SetRow = {
  id: string
  setIndex: number
} & SetValues

function patchToValues(patch: SetPatch): SetValues {
  return patch.mode === 'strength'
    ? {
        weight: patch.weight,
        reps: patch.reps,
        metricValue: null,
        durationSeconds: null,
      }
    : {
        weight: null,
        reps: null,
        metricValue: patch.metricValue,
        durationSeconds: patch.durationSeconds,
      }
}

function reindex<T extends SetRow>(sets: T[]): T[] {
  return sets.map((set, setIndex) =>
    set.setIndex === setIndex ? set : { ...set, setIndex },
  )
}

/** Applies set-level ops to one workout exercise's sets. */
export function applyOpToSets<T extends SetRow>(
  workoutExerciseId: string,
  sets: T[],
  op: OutboxOp,
): T[] {
  switch (op.kind) {
    case 'updateSet': {
      if (!sets.some((set) => set.id === op.data.setId)) return sets
      const values = patchToValues(op.data)
      return sets.map((set) =>
        set.id === op.data.setId ? { ...set, ...values } : set,
      )
    }
    case 'addSet': {
      if (op.data.workoutExerciseId !== workoutExerciseId) return sets
      if (sets.some((set) => set.id === op.data.setId)) return sets
      return [
        ...sets,
        { id: op.data.setId, setIndex: sets.length, ...op.data.values } as T,
      ]
    }
    case 'removeSet': {
      if (sets.length <= 1) return sets
      if (!sets.some((set) => set.id === op.data.setId)) return sets
      return reindex(sets.filter((set) => set.id !== op.data.setId))
    }
    default:
      return sets
  }
}

type WorkoutRow = {
  id: string
  status: string
  completedAt: Date | null
}

function applyOpToWorkout<TWorkout extends WorkoutRow>(
  workout: TWorkout,
  op: OutboxOp,
): TWorkout {
  if (op.kind !== 'completeWorkout' || op.data.workoutId !== workout.id) {
    return workout
  }
  if (workout.status === 'completed') return workout
  return {
    ...workout,
    status: 'completed',
    completedAt: new Date(op.data.completedAt),
  }
}

type ExercisePageData = {
  workout: WorkoutRow
  weightInputType: WeightInputType
  barWeightLbs: number
  cardioUnitLabel: string
  cardioRateMode: CardioRateMode
  workoutExercise: {
    id: string
    exercise: { id: string }
    sets: SetRow[]
  }
}

/** Layers a pending op onto cached `getWorkoutExercise` data. */
export function applyOpToExercisePage<T extends ExercisePageData>(
  data: T,
  op: OutboxOp,
): T {
  const exerciseId = data.workoutExercise.exercise.id

  switch (op.kind) {
    case 'updateWeightPref':
      if (op.data.exerciseId !== exerciseId) return data
      return {
        ...data,
        weightInputType: op.data.inputType,
        barWeightLbs:
          op.data.barWeightLbs === undefined
            ? data.barWeightLbs
            : (op.data.barWeightLbs ?? DEFAULT_BAR_WEIGHT_LBS),
      }
    case 'updateCardioPref':
      if (op.data.exerciseId !== exerciseId) return data
      return {
        ...data,
        cardioUnitLabel: op.data.unitLabel,
        cardioRateMode: op.data.rateMode,
      }
    case 'completeWorkout':
      return { ...data, workout: applyOpToWorkout(data.workout, op) }
    default: {
      const sets = applyOpToSets(
        data.workoutExercise.id,
        data.workoutExercise.sets,
        op,
      )
      if (sets === data.workoutExercise.sets) return data
      return { ...data, workoutExercise: { ...data.workoutExercise, sets } }
    }
  }
}

type WorkoutPageData = {
  detail: {
    workout: WorkoutRow
    exercises: Array<{ id: string; sets: SetRow[] }>
  }
}

/** Layers a pending op onto cached workout page data (`getWorkout` + lists). */
export function applyOpToWorkoutPage<T extends WorkoutPageData>(
  data: T,
  op: OutboxOp,
): T {
  const { detail } = data

  switch (op.kind) {
    case 'completeWorkout':
      return {
        ...data,
        detail: { ...detail, workout: applyOpToWorkout(detail.workout, op) },
      }
    case 'removeExercise':
      return {
        ...data,
        detail: {
          ...detail,
          exercises: detail.exercises.filter(
            (item) => item.id !== op.data.workoutExerciseId,
          ),
        },
      }
    default:
      return {
        ...data,
        detail: {
          ...detail,
          exercises: detail.exercises.map((item) => {
            const sets = applyOpToSets(item.id, item.sets, op)
            return sets === item.sets ? item : { ...item, sets }
          }),
        },
      }
  }
}

type HomePageData = {
  active: { id: string } | null
  lastCompletedByDayId: Record<string, string>
}

/** Layers a pending op onto cached home page data. */
export function applyOpToHomePage<T extends HomePageData>(
  data: T,
  op: OutboxOp,
): T {
  if (op.kind !== 'completeWorkout') return data
  const { workoutId, dayId, completedAt } = op.data
  return {
    ...data,
    active: data.active?.id === workoutId ? null : data.active,
    lastCompletedByDayId: dayId
      ? { ...data.lastCompletedByDayId, [dayId]: completedAt }
      : data.lastCompletedByDayId,
  }
}

export const cacheKeys = {
  home: 'home',
  workout: (workoutId: string) => `workout:${workoutId}`,
  exercise: (workoutExerciseId: string) => `exercise:${workoutExerciseId}`,
}

/** Applies an op to a cached snapshot, chosen by its cache key. */
export function applyOpToCached(key: string, data: unknown, op: OutboxOp) {
  if (key === cacheKeys.home) {
    return applyOpToHomePage(data as HomePageData, op)
  }
  if (key.startsWith(cacheKeys.workout(''))) {
    return applyOpToWorkoutPage(data as WorkoutPageData, op)
  }
  if (key.startsWith(cacheKeys.exercise(''))) {
    return applyOpToExercisePage(data as ExercisePageData, op)
  }
  return data
}
