import { describe, expect, it } from 'vitest'
import {
  appendOp,
  applyOpToCached,
  applyOpToExercisePage,
  applyOpToHomePage,
  applyOpToSets,
  applyOpToWorkoutPage,
  cacheKeys,
} from './ops'
import type { OutboxEntry, OutboxOp } from './ops'

function set(id: string, setIndex: number, weight: number | null = null) {
  return {
    id,
    setIndex,
    weight,
    reps: null,
    metricValue: null,
    durationSeconds: null,
  }
}

const update = (setId: string, weight: number): OutboxOp => ({
  kind: 'updateSet',
  data: { setId, mode: 'strength', weight, reps: 5 },
})

function entry(id: string, op: OutboxOp): OutboxEntry {
  return { id, op, attempts: 0 }
}

describe('appendOp', () => {
  it('replaces a queued edit to the same set', () => {
    const queue = [entry('a', update('s1', 100)), entry('b', update('s2', 50))]
    const result = appendOp(queue, entry('c', update('s1', 110)), null)
    expect(result.map((item) => item.id)).toEqual(['b', 'c'])
  })

  it('keeps the edit that is being sent', () => {
    const queue = [entry('a', update('s1', 100))]
    const result = appendOp(queue, entry('b', update('s1', 110)), 'a')
    expect(result.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('never coalesces structural ops', () => {
    const add: OutboxOp = {
      kind: 'addSet',
      data: {
        workoutExerciseId: 'we1',
        setId: 's1',
        values: set('s1', 0),
      },
    }
    const queue = [entry('a', add)]
    const result = appendOp(queue, entry('b', update('s1', 100)), null)
    expect(result.map((item) => item.id)).toEqual(['a', 'b'])
  })
})

describe('applyOpToSets', () => {
  const sets = [set('s1', 0), set('s2', 1)]

  it('updates a set and clears the other mode', () => {
    const cardio: OutboxOp = {
      kind: 'updateSet',
      data: {
        setId: 's2',
        mode: 'cardio',
        metricValue: 2,
        durationSeconds: 600,
      },
    }
    const result = applyOpToSets(
      'we1',
      [set('s1', 0), set('s2', 1, 135)],
      cardio,
    )
    expect(result[1]).toMatchObject({
      weight: null,
      metricValue: 2,
      durationSeconds: 600,
    })
  })

  it('adds a set once, only to its own exercise', () => {
    const add: OutboxOp = {
      kind: 'addSet',
      data: {
        workoutExerciseId: 'we1',
        setId: 's3',
        values: {
          weight: 95,
          reps: 8,
          metricValue: null,
          durationSeconds: null,
        },
      },
    }
    const once = applyOpToSets('we1', sets, add)
    expect(once).toHaveLength(3)
    expect(once[2]).toMatchObject({ id: 's3', setIndex: 2, weight: 95 })
    expect(applyOpToSets('we1', once, add)).toBe(once)
    expect(applyOpToSets('we2', sets, add)).toBe(sets)
  })

  it('removes a set and reindexes, but never the last one', () => {
    const remove: OutboxOp = { kind: 'removeSet', data: { setId: 's1' } }
    const result = applyOpToSets('we1', sets, remove)
    expect(result).toEqual([set('s2', 0)])
    expect(
      applyOpToSets('we1', result, {
        kind: 'removeSet',
        data: { setId: 's2' },
      }),
    ).toBe(result)
  })
})

const workout = {
  id: 'w1',
  status: 'in_progress',
  completedAt: null as Date | null,
}

const complete: OutboxOp = {
  kind: 'completeWorkout',
  data: {
    workoutId: 'w1',
    dayId: 'd1',
    completedAt: '2026-11-03T12:00:00.000Z',
  },
}

describe('applyOpToExercisePage', () => {
  const page = {
    workout,
    weightInputType: 'single' as const,
    barWeightLbs: 45,
    cardioUnitLabel: '',
    cardioRateMode: 'per_minute' as never,
    workoutExercise: {
      id: 'we1',
      exercise: { id: 'e1' },
      sets: [set('s1', 0)],
    },
  }

  it('applies weight prefs for the same exercise only', () => {
    const pref: OutboxOp = {
      kind: 'updateWeightPref',
      data: { exerciseId: 'e1', inputType: 'barbell', barWeightLbs: 35 },
    }
    expect(applyOpToExercisePage(page, pref)).toMatchObject({
      weightInputType: 'barbell',
      barWeightLbs: 35,
    })
    expect(
      applyOpToExercisePage(page, {
        ...pref,
        data: { ...pref.data, exerciseId: 'e2' },
      }),
    ).toBe(page)
  })

  it('keeps the bar weight when the pref leaves it out', () => {
    const result = applyOpToExercisePage(
      { ...page, barWeightLbs: 35 },
      {
        kind: 'updateWeightPref',
        data: { exerciseId: 'e1', inputType: 'dumbbell' },
      },
    )
    expect(result.barWeightLbs).toBe(35)
  })

  it('marks the workout completed', () => {
    const result = applyOpToExercisePage(page, complete)
    expect(result.workout.status).toBe('completed')
    expect(result.workout.completedAt).toEqual(
      new Date(complete.data.completedAt),
    )
  })
})

describe('applyOpToWorkoutPage', () => {
  const page = {
    detail: {
      workout,
      exercises: [
        { id: 'we1', sets: [set('s1', 0)] },
        { id: 'we2', sets: [set('s2', 0)] },
      ],
    },
    favorites: [],
  }

  it('removes an exercise', () => {
    const result = applyOpToWorkoutPage(page, {
      kind: 'removeExercise',
      data: { workoutExerciseId: 'we1' },
    })
    expect(result.detail.exercises.map((item) => item.id)).toEqual(['we2'])
  })

  it('counts sets added offline', () => {
    const result = applyOpToWorkoutPage(page, {
      kind: 'addSet',
      data: { workoutExerciseId: 'we2', setId: 's3', values: set('s3', 1) },
    })
    expect(result.detail.exercises[1]?.sets).toHaveLength(2)
    expect(result.detail.exercises[0]).toBe(page.detail.exercises[0])
  })
})

describe('applyOpToHomePage', () => {
  it('clears the active workout and records the day as done', () => {
    const result = applyOpToHomePage(
      { active: { id: 'w1' }, lastCompletedByDayId: {}, days: [] },
      complete,
    )
    expect(result.active).toBeNull()
    expect(result.lastCompletedByDayId).toEqual({
      d1: complete.data.completedAt,
    })
  })
})

describe('applyOpToCached', () => {
  it('routes by cache key and leaves unknown keys alone', () => {
    const home = { active: { id: 'w1' }, lastCompletedByDayId: {} }
    expect(applyOpToCached(cacheKeys.home, home, complete)).toMatchObject({
      active: null,
    })
    expect(applyOpToCached('session', home, complete)).toBe(home)
  })
})
