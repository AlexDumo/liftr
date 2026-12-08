import { redirect } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { and, asc, count, desc, eq, gte, isNotNull, like, max, ne, or, isNull, sql } from 'drizzle-orm'
import { getDb } from '#/db'
import {
  dayFavorites,
  exercises,
  userExerciseCardioPrefs,
  userExerciseWeightPrefs,
  userSettings,
  workoutExercises,
  workouts,
  workoutSets,
  DEFAULT_MIN_REPS_FOR_MAX,
} from '#/db/workout.schema'
import type { WeightInputType } from '#/db/workout.schema'
import {
  DEFAULT_CARDIO_RATE_MODE,
  isCardioRateMode,
  type CardioRateMode,
} from '#/lib/cardio-rate'
import { getSession } from '#/lib/auth-session'
import { requireOwnedDay } from '#/lib/profile.server'
import {
  completionTimestampForStaleWorkout,
  isStaleWorkout,
} from '#/lib/workout-auto-complete'
import {
  DEFAULT_BAR_WEIGHT_LBS,
  defaultWeightInputType,
  isCardioInputType,
  isWeightInputType,
} from '#/lib/weight-input'
import { validateCustomExerciseName } from '#/lib/custom-exercise'

const IMAGE_BASE =
  'https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/exercises/'

export function exerciseImageUrl(imagesJson: string): string | null {
  try {
    const images = JSON.parse(imagesJson) as unknown
    if (!Array.isArray(images) || typeof images[0] !== 'string') return null
    return `${IMAGE_BASE}${images[0]}`
  } catch {
    return null
  }
}

function parseJsonArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function createId() {
  return crypto.randomUUID()
}

function firstRow<T>(rows: T[]): T | undefined {
  return rows.length > 0 ? rows[0] : undefined
}

async function requireUser() {
  const session = await getSession()
  if (!session?.user) {
    throw redirect({ to: '/login' })
  }
  return session.user
}

async function maybeAutoCompleteStaleWorkout(
  db: ReturnType<typeof getDb>,
  workout: typeof workouts.$inferSelect,
  now: Date = new Date(),
): Promise<typeof workouts.$inferSelect> {
  if (workout.status !== 'in_progress') return workout
  if (!isStaleWorkout(workout.startedAt, now)) return workout

  const updatedRows = await db
    .update(workouts)
    .set({ status: 'completed', completedAt: workout.startedAt })
    .where(
      and(eq(workouts.id, workout.id), eq(workouts.status, 'in_progress')),
    )
    .returning()

  return firstRow(updatedRows) ?? workout
}

/** Optional day id from the client; `null` means the session's day was deleted. */
function validateOptionalDayId(dayId: unknown): string | null {
  if (dayId === null) return null
  if (typeof dayId !== 'string' || !dayId) throw new Error('Invalid day')
  return dayId
}

function exerciseVisibleToUser(userId: string) {
  return or(isNull(exercises.userId), eq(exercises.userId, userId))
}

async function insertExerciseIntoWorkout(
  db: ReturnType<typeof getDb>,
  user: { id: string },
  workout: typeof workouts.$inferSelect,
  exercise: typeof exercises.$inferSelect,
) {
  const countRows = await db
    .select({ value: count() })
    .from(workoutExercises)
    .where(eq(workoutExercises.workoutId, workout.id))

  const existingCount = firstRow(countRows)?.value ?? 0

  const prefRows = await db
    .select()
    .from(userExerciseWeightPrefs)
    .where(
      and(
        eq(userExerciseWeightPrefs.userId, user.id),
        eq(userExerciseWeightPrefs.exerciseId, exercise.id),
      ),
    )
    .limit(1)

  const pref = firstRow(prefRows)
  const inputType =
    pref?.inputType ??
    (workout.isCardio
      ? 'cardio'
      : defaultWeightInputType(exercise.equipment))
  const initialSetCount = inputType === 'cardio' ? 1 : 3

  const workoutExerciseId = createId()
  await db.insert(workoutExercises).values({
    id: workoutExerciseId,
    workoutId: workout.id,
    exerciseId: exercise.id,
    sortOrder: Number(existingCount),
  })

  await db.insert(workoutSets).values(
    Array.from({ length: initialSetCount }, (_, setIndex) => ({
      id: createId(),
      workoutExerciseId,
      setIndex,
      weight: null,
      reps: null,
    })),
  )

  return { workoutExerciseId }
}

function mapExerciseRow(
  row: typeof exercises.$inferSelect,
  favorited: boolean,
) {
  const instructions = parseJsonArray(row.instructions)
  const description =
    instructions.find((step) => step.trim().length > 0)?.trim() ?? null

  return {
    id: row.id,
    name: row.name,
    force: row.force,
    level: row.level,
    mechanic: row.mechanic,
    equipment: row.equipment,
    category: row.category,
    primaryMuscles: parseJsonArray(row.primaryMuscles),
    secondaryMuscles: parseJsonArray(row.secondaryMuscles),
    imageUrl: exerciseImageUrl(row.images),
    description,
    favorited,
  }
}

export const getActiveWorkout = createServerFn({ method: 'GET' }).handler(
  async () => {
    const user = await requireUser()
    const db = getDb()
    const rows = await db
      .select()
      .from(workouts)
      .where(
        and(eq(workouts.userId, user.id), eq(workouts.status, 'in_progress')),
      )
      .orderBy(desc(workouts.startedAt))
      .limit(1)

    return firstRow(rows) ?? null
  },
)

export const startWorkout = createServerFn({ method: 'POST' })
  .validator((data: { dayId: string }) => {
    if (!data.dayId) throw new Error('dayId is required')
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const day = await requireOwnedDay(db, user.id, data.dayId)

    const existingRows = await db
      .select()
      .from(workouts)
      .where(
        and(
          eq(workouts.userId, user.id),
          eq(workouts.status, 'in_progress'),
          eq(workouts.dayId, day.id),
        ),
      )
      .limit(1)

    const existing = firstRow(existingRows)
    if (existing) {
      return existing
    }

    // One in-progress workout at a time: complete others for this user.
    const inProgressRows = await db
      .select()
      .from(workouts)
      .where(
        and(eq(workouts.userId, user.id), eq(workouts.status, 'in_progress')),
      )

    const now = new Date()
    for (const row of inProgressRows) {
      await db
        .update(workouts)
        .set({
          status: 'completed',
          completedAt: completionTimestampForStaleWorkout(row.startedAt, now),
        })
        .where(eq(workouts.id, row.id))
    }

    const id = createId()
    const createdRows = await db
      .insert(workouts)
      .values({
        id,
        userId: user.id,
        dayId: day.id,
        dayName: day.name,
        isCardio: day.isCardio,
        status: 'in_progress',
      })
      .returning()

    const created = firstRow(createdRows)
    if (!created) {
      throw new Error('Failed to create workout')
    }
    return created
  })

export const getWorkout = createServerFn({ method: 'GET' })
  .validator((data: { workoutId: string }) => {
    if (!data.workoutId) throw new Error('workoutId is required')
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const workoutRows = await db
      .select()
      .from(workouts)
      .where(and(eq(workouts.id, data.workoutId), eq(workouts.userId, user.id)))
      .limit(1)

    const workout = firstRow(workoutRows)
    if (!workout) {
      throw new Error('Workout not found')
    }

    const resolvedWorkout = await maybeAutoCompleteStaleWorkout(db, workout)

    const rows = await db
      .select({
        workoutExercise: workoutExercises,
        exercise: exercises,
        set: workoutSets,
      })
      .from(workoutExercises)
      .innerJoin(exercises, eq(workoutExercises.exerciseId, exercises.id))
      .leftJoin(
        workoutSets,
        eq(workoutSets.workoutExerciseId, workoutExercises.id),
      )
      .where(eq(workoutExercises.workoutId, resolvedWorkout.id))
      .orderBy(asc(workoutExercises.sortOrder), asc(workoutSets.setIndex))

    const byExercise = new Map<
      string,
      {
        id: string
        sortOrder: number
        exercise: ReturnType<typeof mapExerciseRow>
        sets: Array<{
          id: string
          setIndex: number
          weight: number | null
          reps: number | null
          metricValue: number | null
          durationSeconds: number | null
        }>
      }
    >()

    for (const row of rows) {
      let entry = byExercise.get(row.workoutExercise.id)
      if (!entry) {
        entry = {
          id: row.workoutExercise.id,
          sortOrder: row.workoutExercise.sortOrder,
          exercise: mapExerciseRow(row.exercise, false),
          sets: [],
        }
        byExercise.set(row.workoutExercise.id, entry)
      }
      if (row.set) {
        entry.sets.push({
          id: row.set.id,
          setIndex: row.set.setIndex,
          weight: row.set.weight,
          reps: row.set.reps,
          metricValue: row.set.metricValue,
          durationSeconds: row.set.durationSeconds,
        })
      }
    }

    return {
      workout: resolvedWorkout,
      exercises: [...byExercise.values()],
    }
  })

export const completeWorkout = createServerFn({ method: 'POST' })
  .validator((data: { workoutId: string; completedAt?: string }) => {
    if (!data.workoutId) throw new Error('workoutId is required')
    if (
      data.completedAt !== undefined &&
      Number.isNaN(new Date(data.completedAt).getTime())
    ) {
      throw new Error('Invalid completedAt')
    }
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    // Offline replays carry the time Done was tapped; never trust a future time.
    const now = new Date()
    const requested = data.completedAt ? new Date(data.completedAt) : now
    const completedAt = requested > now ? now : requested

    const updatedRows = await db
      .update(workouts)
      .set({ status: 'completed', completedAt })
      .where(
        and(
          eq(workouts.id, data.workoutId),
          eq(workouts.userId, user.id),
          eq(workouts.status, 'in_progress'),
        ),
      )
      .returning()

    const updated = firstRow(updatedRows)
    if (updated) return updated

    // Replayed from the offline outbox after an earlier attempt landed.
    const existingRows = await db
      .select()
      .from(workouts)
      .where(and(eq(workouts.id, data.workoutId), eq(workouts.userId, user.id)))
      .limit(1)

    const existing = firstRow(existingRows)
    if (!existing) {
      throw new Error('Workout not found')
    }
    return existing
  })

export const listWorkouts = createServerFn({ method: 'GET' }).handler(
  async () => {
    const user = await requireUser()
    const db = getDb()

    const rows = await db
      .select({
        id: workouts.id,
        dayName: workouts.dayName,
        status: workouts.status,
        startedAt: workouts.startedAt,
        completedAt: workouts.completedAt,
        exerciseCount: count(workoutExercises.id),
      })
      .from(workouts)
      .leftJoin(workoutExercises, eq(workoutExercises.workoutId, workouts.id))
      .where(eq(workouts.userId, user.id))
      .groupBy(
        workouts.id,
        workouts.dayName,
        workouts.status,
        workouts.startedAt,
        workouts.completedAt,
      )
      .orderBy(desc(workouts.startedAt), desc(workouts.completedAt))

    return rows
  },
)

export const deleteWorkout = createServerFn({ method: 'POST' })
  .validator((data: { workoutId: string }) => {
    if (!data.workoutId) throw new Error('workoutId is required')
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const deletedRows = await db
      .delete(workouts)
      .where(and(eq(workouts.id, data.workoutId), eq(workouts.userId, user.id)))
      .returning()

    if (!firstRow(deletedRows)) {
      throw new Error('Workout not found')
    }

    return { ok: true as const }
  })

export const listFavorites = createServerFn({ method: 'GET' })
  .validator((data: { dayId: string | null }) => ({
    dayId: validateOptionalDayId(data.dayId),
  }))
  .handler(async ({ data }) => {
    const user = await requireUser()
    if (!data.dayId) return []
    const db = getDb()

    const rows = await db
      .select({ exercise: exercises })
      .from(dayFavorites)
      .innerJoin(exercises, eq(dayFavorites.exerciseId, exercises.id))
      .where(
        and(
          eq(dayFavorites.userId, user.id),
          eq(dayFavorites.dayId, data.dayId),
        ),
      )
      .orderBy(asc(dayFavorites.sortOrder), asc(exercises.name))

    return rows.map((row) => mapExerciseRow(row.exercise, true))
  })

/** Saves the user's order for a day's favorites (first id goes first). */
export const reorderFavorites = createServerFn({ method: 'POST' })
  .validator((data: { dayId: string; exerciseIds: string[] }) => {
    if (!data.dayId) throw new Error('dayId is required')
    if (
      !Array.isArray(data.exerciseIds) ||
      data.exerciseIds.some((id) => typeof id !== 'string' || !id) ||
      new Set(data.exerciseIds).size !== data.exerciseIds.length
    ) {
      throw new Error('exerciseIds must be unique exercise ids')
    }
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    await requireOwnedDay(db, user.id, data.dayId)

    const currentRows = await db
      .select({ exerciseId: dayFavorites.exerciseId })
      .from(dayFavorites)
      .where(
        and(
          eq(dayFavorites.userId, user.id),
          eq(dayFavorites.dayId, data.dayId),
        ),
      )
    const current = new Set(currentRows.map((row) => row.exerciseId))
    if (
      current.size !== data.exerciseIds.length ||
      data.exerciseIds.some((id) => !current.has(id))
    ) {
      throw new Error('Favorites changed; reload and try again')
    }

    if (data.exerciseIds.length === 0) return { ok: true as const }

    const [first, ...rest] = data.exerciseIds.map((exerciseId, sortOrder) =>
      db
        .update(dayFavorites)
        .set({ sortOrder })
        .where(
          and(
            eq(dayFavorites.userId, user.id),
            eq(dayFavorites.dayId, data.dayId),
            eq(dayFavorites.exerciseId, exerciseId),
          ),
        ),
    )
    await db.batch([first, ...rest])

    return { ok: true as const }
  })

/** The sort order that puts a new favorite at the end of the day's list. */
async function nextFavoriteSortOrder(
  db: ReturnType<typeof getDb>,
  userId: string,
  dayId: string,
) {
  const rows = await db
    .select({ value: max(dayFavorites.sortOrder) })
    .from(dayFavorites)
    .where(and(eq(dayFavorites.userId, userId), eq(dayFavorites.dayId, dayId)))
  const highest = firstRow(rows)?.value
  return highest === null || highest === undefined ? 0 : highest + 1
}

export const listCustomExercises = createServerFn({ method: 'GET' })
  .validator((data: { dayId: string | null }) => ({
    dayId: validateOptionalDayId(data.dayId),
  }))
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const rows = await db
      .select({
        exercise: exercises,
        favoriteUserId: dayFavorites.userId,
      })
      .from(exercises)
      .leftJoin(
        dayFavorites,
        and(
          eq(dayFavorites.exerciseId, exercises.id),
          eq(dayFavorites.userId, user.id),
          eq(dayFavorites.dayId, data.dayId ?? ''),
        ),
      )
      .where(eq(exercises.userId, user.id))
      .orderBy(asc(exercises.name))

    return rows.map((row) =>
      mapExerciseRow(row.exercise, Boolean(row.favoriteUserId)),
    )
  })

export const createCustomExercise = createServerFn({ method: 'POST' })
  .validator(
    (data: { name: string; dayId: string | null; addToWorkoutId?: string }) => {
      const dayId = validateOptionalDayId(data.dayId)
      const name = validateCustomExerciseName(data.name)
      if (data.addToWorkoutId !== undefined && !data.addToWorkoutId) {
        throw new Error('addToWorkoutId is required when provided')
      }
      return {
        name,
        dayId,
        addToWorkoutId: data.addToWorkoutId,
      }
    },
  )
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    // Validate everything the request points at before creating anything.
    const day = data.dayId
      ? await requireOwnedDay(db, user.id, data.dayId)
      : null

    let workout: typeof workouts.$inferSelect | undefined
    if (data.addToWorkoutId) {
      const workoutRows = await db
        .select()
        .from(workouts)
        .where(
          and(
            eq(workouts.id, data.addToWorkoutId),
            eq(workouts.userId, user.id),
          ),
        )
        .limit(1)

      workout = firstRow(workoutRows)
      if (!workout) {
        throw new Error('Workout not found')
      }
    }

    const exerciseId = createId()
    const createdRows = await db
      .insert(exercises)
      .values({
        id: exerciseId,
        userId: user.id,
        name: data.name,
        force: null,
        level: 'beginner',
        mechanic: null,
        equipment: null,
        category: 'custom',
        primaryMuscles: '[]',
        secondaryMuscles: '[]',
        instructions: '[]',
        images: '[]',
      })
      .returning()

    const exercise = firstRow(createdRows)
    if (!exercise) {
      throw new Error('Failed to create custom exercise')
    }

    if (day) {
      await db.insert(dayFavorites).values({
        userId: user.id,
        exerciseId: exercise.id,
        dayId: day.id,
        sortOrder: await nextFavoriteSortOrder(db, user.id, day.id),
      })
    }

    let workoutExerciseId: string | undefined
    if (workout) {
      const result = await insertExerciseIntoWorkout(
        db,
        user,
        workout,
        exercise,
      )
      workoutExerciseId = result.workoutExerciseId
    }

    return {
      exercise: mapExerciseRow(exercise, Boolean(day)),
      workoutExerciseId,
    }
  })

export const searchExercises = createServerFn({ method: 'GET' })
  .validator((data: { query: string; dayId: string | null }) => ({
    query: data.query.trim(),
    dayId: validateOptionalDayId(data.dayId),
  }))
  .handler(async ({ data }) => {
    const user = await requireUser()
    if (!data.query) return []

    const db = getDb()
    const pattern = `%${data.query.replaceAll('%', '').replaceAll('_', '')}%`

    const rows = await db
      .select({
        exercise: exercises,
        favoriteUserId: dayFavorites.userId,
      })
      .from(exercises)
      .leftJoin(
        dayFavorites,
        and(
          eq(dayFavorites.exerciseId, exercises.id),
          eq(dayFavorites.userId, user.id),
          eq(dayFavorites.dayId, data.dayId ?? ''),
        ),
      )
      .where(and(like(exercises.name, pattern), exerciseVisibleToUser(user.id)))
      .orderBy(asc(exercises.name))
      .limit(40)

    return rows.map((row) =>
      mapExerciseRow(row.exercise, Boolean(row.favoriteUserId)),
    )
  })

export const toggleFavorite = createServerFn({ method: 'POST' })
  .validator((data: { exerciseId: string; dayId: string }) => {
    if (!data.exerciseId) throw new Error('exerciseId is required')
    if (!data.dayId) throw new Error('dayId is required')
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    await requireOwnedDay(db, user.id, data.dayId)

    const visibleRows = await db
      .select({ id: exercises.id })
      .from(exercises)
      .where(
        and(
          eq(exercises.id, data.exerciseId),
          exerciseVisibleToUser(user.id),
        ),
      )
      .limit(1)
    if (!firstRow(visibleRows)) {
      throw new Error('Exercise not found')
    }

    const existingRows = await db
      .select()
      .from(dayFavorites)
      .where(
        and(
          eq(dayFavorites.userId, user.id),
          eq(dayFavorites.exerciseId, data.exerciseId),
          eq(dayFavorites.dayId, data.dayId),
        ),
      )
      .limit(1)

    if (firstRow(existingRows)) {
      await db
        .delete(dayFavorites)
        .where(
          and(
            eq(dayFavorites.userId, user.id),
            eq(dayFavorites.exerciseId, data.exerciseId),
            eq(dayFavorites.dayId, data.dayId),
          ),
        )
      return { favorited: false }
    }

    await db.insert(dayFavorites).values({
      userId: user.id,
      exerciseId: data.exerciseId,
      dayId: data.dayId,
      sortOrder: await nextFavoriteSortOrder(db, user.id, data.dayId),
    })
    return { favorited: true }
  })

export const addExerciseToWorkout = createServerFn({ method: 'POST' })
  .validator((data: { workoutId: string; exerciseId: string }) => {
    if (!data.workoutId || !data.exerciseId) {
      throw new Error('workoutId and exerciseId are required')
    }
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const workoutRows = await db
      .select()
      .from(workouts)
      .where(and(eq(workouts.id, data.workoutId), eq(workouts.userId, user.id)))
      .limit(1)

    const workout = firstRow(workoutRows)
    if (!workout) {
      throw new Error('Workout not found')
    }

    const exerciseRows = await db
      .select()
      .from(exercises)
      .where(
        and(
          eq(exercises.id, data.exerciseId),
          exerciseVisibleToUser(user.id),
        ),
      )
      .limit(1)

    const exercise = firstRow(exerciseRows)
    if (!exercise) {
      throw new Error('Exercise not found')
    }

    return insertExerciseIntoWorkout(db, user, workout, exercise)
  })

export const removeExerciseFromWorkout = createServerFn({ method: 'POST' })
  .validator((data: { workoutExerciseId: string }) => {
    if (!data.workoutExerciseId) {
      throw new Error('workoutExerciseId is required')
    }
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const ownedRows = await db
      .select({ workoutExercise: workoutExercises })
      .from(workoutExercises)
      .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
      .where(
        and(
          eq(workoutExercises.id, data.workoutExerciseId),
          eq(workouts.userId, user.id),
        ),
      )
      .limit(1)

    // Already gone: an offline replay of a removal that previously landed.
    if (!firstRow(ownedRows)) {
      return { ok: true as const }
    }

    await db
      .delete(workoutExercises)
      .where(eq(workoutExercises.id, data.workoutExerciseId))

    return { ok: true as const }
  })

export const getWorkoutExercise = createServerFn({ method: 'GET' })
  .validator((data: { workoutExerciseId: string }) => {
    if (!data.workoutExerciseId) {
      throw new Error('workoutExerciseId is required')
    }
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const rows = await db
      .select({
        workoutExercise: workoutExercises,
        exercise: exercises,
        workout: workouts,
      })
      .from(workoutExercises)
      .innerJoin(exercises, eq(workoutExercises.exerciseId, exercises.id))
      .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
      .where(
        and(
          eq(workoutExercises.id, data.workoutExerciseId),
          eq(workouts.userId, user.id),
        ),
      )
      .limit(1)

    const row = firstRow(rows)
    if (!row) {
      throw new Error('Workout exercise not found')
    }

    const workout = await maybeAutoCompleteStaleWorkout(db, row.workout)

    const sets = await db
      .select()
      .from(workoutSets)
      .where(eq(workoutSets.workoutExerciseId, row.workoutExercise.id))
      .orderBy(asc(workoutSets.setIndex))

    const [prefRows, cardioPrefRows, settingsRows] = await Promise.all([
      db
        .select()
        .from(userExerciseWeightPrefs)
        .where(
          and(
            eq(userExerciseWeightPrefs.userId, user.id),
            eq(userExerciseWeightPrefs.exerciseId, row.exercise.id),
          ),
        )
        .limit(1),
      db
        .select()
        .from(userExerciseCardioPrefs)
        .where(
          and(
            eq(userExerciseCardioPrefs.userId, user.id),
            eq(userExerciseCardioPrefs.exerciseId, row.exercise.id),
          ),
        )
        .limit(1),
      db
        .select()
        .from(userSettings)
        .where(eq(userSettings.userId, user.id))
        .limit(1),
    ])

    const pref = firstRow(prefRows)
    const cardioPref = firstRow(cardioPrefRows)
    const settings = firstRow(settingsRows)
    const weightInputType =
      pref?.inputType ??
      (workout.isCardio
        ? 'cardio'
        : defaultWeightInputType(row.exercise.equipment))
    const barWeightLbs = pref?.barWeightLbs ?? DEFAULT_BAR_WEIGHT_LBS
    const minRepsForMax = settings?.minRepsForMax ?? DEFAULT_MIN_REPS_FOR_MAX

    let weightHistory: Array<{
      workoutId: string
      date: Date
      maxWeight: number
    }> = []
    let historicalRepMax: number | null = null

    if (!isCardioInputType(weightInputType)) {
      const sessionDate = sql<number>`coalesce(${workouts.completedAt}, ${workouts.startedAt})`

      const historyRows = await db
        .select({
          workoutId: workouts.id,
          sessionDate,
          maxWeight: max(workoutSets.weight),
        })
        .from(workoutSets)
        .innerJoin(
          workoutExercises,
          eq(workoutSets.workoutExerciseId, workoutExercises.id),
        )
        .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
        .where(
          and(
            eq(workouts.userId, user.id),
            eq(workoutExercises.exerciseId, row.exercise.id),
            isNotNull(workoutSets.weight),
            isNotNull(workoutSets.reps),
            gte(workoutSets.reps, minRepsForMax),
            ne(workouts.id, workout.id),
          ),
        )
        .groupBy(workouts.id)
        .orderBy(asc(sessionDate))

      weightHistory = historyRows
        .filter(
          (entry): entry is typeof entry & { maxWeight: number } =>
            entry.maxWeight !== null,
        )
        .map((entry) => ({
          workoutId: entry.workoutId,
          date: new Date(entry.sessionDate),
          maxWeight: entry.maxWeight,
        }))

      if (weightHistory.length > 0) {
        historicalRepMax = Math.max(...weightHistory.map((point) => point.maxWeight))
      }
    }

    return {
      workout,
      bodyWeightLbs: settings?.bodyWeightLbs ?? null,
      minRepsForMax,
      weightHistory,
      historicalRepMax,
      weightInputType,
      barWeightLbs,
      cardioUnitLabel: cardioPref?.unitLabel ?? '',
      cardioRateMode: cardioPref?.rateMode ?? DEFAULT_CARDIO_RATE_MODE,
      workoutExercise: {
        id: row.workoutExercise.id,
        sortOrder: row.workoutExercise.sortOrder,
        exercise: mapExerciseRow(row.exercise, false),
        sets: sets.map((set) => ({
          id: set.id,
          setIndex: set.setIndex,
          weight: set.weight,
          reps: set.reps,
          metricValue: set.metricValue,
          durationSeconds: set.durationSeconds,
        })),
      },
    }
  })

export const updateExerciseWeightPref = createServerFn({ method: 'POST' })
  .validator(
    (data: {
      exerciseId: string
      inputType: WeightInputType
      barWeightLbs?: number | null
    }) => {
      if (!data.exerciseId) throw new Error('exerciseId is required')
      if (!isWeightInputType(data.inputType)) {
        throw new Error('Invalid weight input type')
      }
      if (
        data.barWeightLbs !== undefined &&
        data.barWeightLbs !== null &&
        (typeof data.barWeightLbs !== 'number' ||
          !Number.isFinite(data.barWeightLbs) ||
          data.barWeightLbs < 0)
      ) {
        throw new Error('Invalid bar weight')
      }
      return data
    },
  )
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const exerciseRows = await db
      .select({ id: exercises.id })
      .from(exercises)
      .where(eq(exercises.id, data.exerciseId))
      .limit(1)

    if (!firstRow(exerciseRows)) {
      throw new Error('Exercise not found')
    }

    const existingRows = await db
      .select()
      .from(userExerciseWeightPrefs)
      .where(
        and(
          eq(userExerciseWeightPrefs.userId, user.id),
          eq(userExerciseWeightPrefs.exerciseId, data.exerciseId),
        ),
      )
      .limit(1)

    const existing = firstRow(existingRows)
    const barWeightLbs =
      data.barWeightLbs === undefined
        ? (existing?.barWeightLbs ?? null)
        : data.barWeightLbs

    if (existing) {
      const updatedRows = await db
        .update(userExerciseWeightPrefs)
        .set({
          inputType: data.inputType,
          barWeightLbs,
        })
        .where(
          and(
            eq(userExerciseWeightPrefs.userId, user.id),
            eq(userExerciseWeightPrefs.exerciseId, data.exerciseId),
          ),
        )
        .returning()

      const updated = firstRow(updatedRows)
      if (!updated) throw new Error('Failed to update weight preference')
      return {
        inputType: updated.inputType,
        barWeightLbs: updated.barWeightLbs ?? DEFAULT_BAR_WEIGHT_LBS,
      }
    }

    const insertedRows = await db
      .insert(userExerciseWeightPrefs)
      .values({
        userId: user.id,
        exerciseId: data.exerciseId,
        inputType: data.inputType,
        barWeightLbs,
      })
      .returning()

    const inserted = firstRow(insertedRows)
    if (!inserted) throw new Error('Failed to create weight preference')
    return {
      inputType: inserted.inputType,
      barWeightLbs: inserted.barWeightLbs ?? DEFAULT_BAR_WEIGHT_LBS,
    }
  })

export const updateExerciseCardioPref = createServerFn({ method: 'POST' })
  .validator(
    (data: {
      exerciseId: string
      unitLabel?: string
      rateMode?: CardioRateMode
    }) => {
      if (!data.exerciseId) throw new Error('exerciseId is required')

      const hasUnitLabel = data.unitLabel !== undefined
      const hasRateMode = data.rateMode !== undefined
      if (!hasUnitLabel && !hasRateMode) {
        throw new Error('unitLabel or rateMode is required')
      }

      let unitLabel: string | undefined
      if (hasUnitLabel) {
        if (typeof data.unitLabel !== 'string') {
          throw new Error('Invalid unit label')
        }
        unitLabel = data.unitLabel.trim()
        if (!unitLabel) throw new Error('Unit label is required')
      }

      let rateMode: CardioRateMode | undefined
      if (hasRateMode) {
        if (!isCardioRateMode(data.rateMode)) {
          throw new Error('Invalid rate mode')
        }
        rateMode = data.rateMode
      }

      return { exerciseId: data.exerciseId, unitLabel, rateMode }
    },
  )
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const exerciseRows = await db
      .select({ id: exercises.id })
      .from(exercises)
      .where(eq(exercises.id, data.exerciseId))
      .limit(1)

    if (!firstRow(exerciseRows)) {
      throw new Error('Exercise not found')
    }

    const existingRows = await db
      .select()
      .from(userExerciseCardioPrefs)
      .where(
        and(
          eq(userExerciseCardioPrefs.userId, user.id),
          eq(userExerciseCardioPrefs.exerciseId, data.exerciseId),
        ),
      )
      .limit(1)

    const existing = firstRow(existingRows)
    const unitLabel =
      data.unitLabel ?? existing?.unitLabel ?? ''
    if (!unitLabel) {
      throw new Error('Unit label is required')
    }
    const rateMode =
      data.rateMode ?? existing?.rateMode ?? DEFAULT_CARDIO_RATE_MODE

    if (existing) {
      const updatedRows = await db
        .update(userExerciseCardioPrefs)
        .set({ unitLabel, rateMode })
        .where(
          and(
            eq(userExerciseCardioPrefs.userId, user.id),
            eq(userExerciseCardioPrefs.exerciseId, data.exerciseId),
          ),
        )
        .returning()

      const updated = firstRow(updatedRows)
      if (!updated) throw new Error('Failed to update cardio preference')
      return {
        unitLabel: updated.unitLabel,
        rateMode: updated.rateMode,
      }
    }

    const insertedRows = await db
      .insert(userExerciseCardioPrefs)
      .values({
        userId: user.id,
        exerciseId: data.exerciseId,
        unitLabel,
        rateMode,
      })
      .returning()

    const inserted = firstRow(insertedRows)
    if (!inserted) throw new Error('Failed to create cardio preference')
    return {
      unitLabel: inserted.unitLabel,
      rateMode: inserted.rateMode,
    }
  })

export const updateSet = createServerFn({ method: 'POST' })
  .validator(
    (
      data:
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
          },
    ) => {
      if (!data.setId) throw new Error('setId is required')
      if (data.mode !== 'strength' && data.mode !== 'cardio') {
        throw new Error('Invalid set mode')
      }

      if (data.mode === 'strength') {
        if (
          data.weight !== null &&
          (typeof data.weight !== 'number' ||
            !Number.isFinite(data.weight) ||
            data.weight < 0)
        ) {
          throw new Error('Invalid weight')
        }
        if (
          data.reps !== null &&
          (typeof data.reps !== 'number' ||
            !Number.isInteger(data.reps) ||
            data.reps < 0)
        ) {
          throw new Error('Invalid reps')
        }
        return data
      }

      if (
        data.metricValue !== null &&
        (typeof data.metricValue !== 'number' ||
          !Number.isFinite(data.metricValue) ||
          data.metricValue < 0)
      ) {
        throw new Error('Invalid metric value')
      }
      if (
        data.durationSeconds !== null &&
        (typeof data.durationSeconds !== 'number' ||
          !Number.isInteger(data.durationSeconds) ||
          data.durationSeconds < 0)
      ) {
        throw new Error('Invalid duration')
      }
      return data
    },
  )
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const ownedRows = await db
      .select({ set: workoutSets })
      .from(workoutSets)
      .innerJoin(
        workoutExercises,
        eq(workoutSets.workoutExerciseId, workoutExercises.id),
      )
      .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
      .where(and(eq(workoutSets.id, data.setId), eq(workouts.userId, user.id)))
      .limit(1)

    if (!firstRow(ownedRows)) {
      throw new Error('Set not found')
    }

    const patch =
      data.mode === 'strength'
        ? {
            weight: data.weight,
            reps: data.reps,
            metricValue: null,
            durationSeconds: null,
          }
        : {
            weight: null,
            reps: null,
            metricValue: data.metricValue,
            durationSeconds: data.durationSeconds,
          }

    const updatedRows = await db
      .update(workoutSets)
      .set(patch)
      .where(eq(workoutSets.id, data.setId))
      .returning()

    const updated = firstRow(updatedRows)
    if (!updated) {
      throw new Error('Failed to update set')
    }
    return updated
  })

type NewSetValues = {
  weight: number | null
  reps: number | null
  metricValue: number | null
  durationSeconds: number | null
}

function isOptionalNonNegative(value: unknown, integer: boolean) {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0 &&
      (!integer || Number.isInteger(value)))
  )
}

export const addSet = createServerFn({ method: 'POST' })
  .validator(
    (data: {
      workoutExerciseId: string
      /** Client-generated id so offline replays don't create duplicates. */
      setId?: string
      values?: NewSetValues
    }) => {
      if (!data.workoutExerciseId) {
        throw new Error('workoutExerciseId is required')
      }
      if (data.setId !== undefined && (typeof data.setId !== 'string' || !data.setId)) {
        throw new Error('Invalid setId')
      }
      if (data.values) {
        const { weight, reps, metricValue, durationSeconds } = data.values
        if (
          !isOptionalNonNegative(weight, false) ||
          !isOptionalNonNegative(reps, true) ||
          !isOptionalNonNegative(metricValue, false) ||
          !isOptionalNonNegative(durationSeconds, true)
        ) {
          throw new Error('Invalid set values')
        }
      }
      return data
    },
  )
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const ownedRows = await db
      .select({ workoutExercise: workoutExercises })
      .from(workoutExercises)
      .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
      .where(
        and(
          eq(workoutExercises.id, data.workoutExerciseId),
          eq(workouts.userId, user.id),
        ),
      )
      .limit(1)

    if (!firstRow(ownedRows)) {
      throw new Error('Workout exercise not found')
    }

    if (data.setId) {
      const existingRows = await db
        .select()
        .from(workoutSets)
        .where(eq(workoutSets.id, data.setId))
        .limit(1)
      const existing = firstRow(existingRows)
      if (existing) {
        if (existing.workoutExerciseId !== data.workoutExerciseId) {
          throw new Error('Set id already in use')
        }
        return existing
      }
    }

    const countRows = await db
      .select({ value: count() })
      .from(workoutSets)
      .where(eq(workoutSets.workoutExerciseId, data.workoutExerciseId))

    const setCount = firstRow(countRows)?.value ?? 0

    const lastSetRows = await db
      .select()
      .from(workoutSets)
      .where(eq(workoutSets.workoutExerciseId, data.workoutExerciseId))
      .orderBy(desc(workoutSets.setIndex))
      .limit(1)

    const lastSet = firstRow(lastSetRows)

    const createdRows = await db
      .insert(workoutSets)
      .values({
        id: data.setId ?? createId(),
        workoutExerciseId: data.workoutExerciseId,
        setIndex: Number(setCount),
        ...(data.values ?? {
          weight: lastSet?.weight ?? null,
          reps: lastSet?.reps ?? null,
          metricValue: lastSet?.metricValue ?? null,
          durationSeconds: lastSet?.durationSeconds ?? null,
        }),
      })
      .returning()

    const created = firstRow(createdRows)
    if (!created) {
      throw new Error('Failed to add set')
    }
    return created
  })

export const removeSet = createServerFn({ method: 'POST' })
  .validator((data: { setId: string }) => {
    if (!data.setId) throw new Error('setId is required')
    return data
  })
  .handler(async ({ data }) => {
    const user = await requireUser()
    const db = getDb()

    const ownedRows = await db
      .select({
        set: workoutSets,
        workoutExerciseId: workoutExercises.id,
      })
      .from(workoutSets)
      .innerJoin(
        workoutExercises,
        eq(workoutSets.workoutExerciseId, workoutExercises.id),
      )
      .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
      .where(and(eq(workoutSets.id, data.setId), eq(workouts.userId, user.id)))
      .limit(1)

    const owned = firstRow(ownedRows)
    // Already gone: an offline replay of a removal that previously landed.
    if (!owned) {
      return { ok: true as const }
    }

    const countRows = await db
      .select({ value: count() })
      .from(workoutSets)
      .where(eq(workoutSets.workoutExerciseId, owned.workoutExerciseId))

    const setCount = firstRow(countRows)?.value ?? 0

    if (Number(setCount) <= 1) {
      throw new Error('At least one set is required')
    }

    await db.delete(workoutSets).where(eq(workoutSets.id, data.setId))

    const remaining = await db
      .select()
      .from(workoutSets)
      .where(eq(workoutSets.workoutExerciseId, owned.workoutExerciseId))
      .orderBy(asc(workoutSets.setIndex))

    for (let i = 0; i < remaining.length; i++) {
      const row = remaining[i]
      if (row.setIndex !== i) {
        await db
          .update(workoutSets)
          .set({ setIndex: i })
          .where(eq(workoutSets.id, row.id))
      }
    }

    return { ok: true as const }
  })
