import {
  createFileRoute,
  redirect,
  useNavigate,
  useRouter,
} from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import {
  ArrowDown,
  ArrowUp,
  MagnifyingGlass,
  Trash,
} from '@phosphor-icons/react'
import { useEffect, useState, useTransition } from 'react'
import {
  loadOfflineFirst,
  loadSessionUser,
  refreshSavedCopy,
} from '#/lib/offline/load'
import { needsConnectionMessage } from '#/lib/offline/network'
import { applyOpToWorkoutPage, cacheKeys } from '#/lib/offline/ops'
import { enqueue } from '#/lib/offline/outbox'
import { readCache, writeCache } from '#/lib/offline/storage'
import {
  addExerciseToWorkout,
  createCustomExercise,
  getWorkout,
  getWorkoutExercise,
  listCustomExercises,
  listFavorites,
  reorderFavorites,
  searchExercises,
  toggleFavorite,
} from '#/lib/workout.functions'
import { ExerciseListItem } from '@/components/exercise-list-item'
import type { ExerciseListItemData } from '@/components/exercise-list-item'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export const Route = createFileRoute('/workout/$workoutId/')({
  // Client-only so the page can load from the device when offline.
  ssr: false,
  beforeLoad: async () => {
    const user = await loadSessionUser()
    if (!user) {
      throw redirect({ to: '/login' })
    }
  },
  loader: async ({ params }) => {
    return loadOfflineFirst(workoutPageSource(params.workoutId))
  },
  component: WorkoutSelectionPage,
})

async function fetchWorkoutPage(workoutId: string) {
  const detail = await getWorkout({ data: { workoutId } })
  const [favorites, customExercises] = await Promise.all([
    listFavorites({
      data: { dayId: detail.workout.dayId },
    }),
    listCustomExercises({
      data: { dayId: detail.workout.dayId },
    }),
  ])
  return { detail, favorites, customExercises }
}

function workoutPageSource(workoutId: string) {
  return {
    key: cacheKeys.workout(workoutId),
    fetch: () => fetchWorkoutPage(workoutId),
    apply: applyOpToWorkoutPage<Awaited<ReturnType<typeof fetchWorkoutPage>>>,
  }
}

/**
 * Saves each exercise in the session that isn't on the device yet, so it can
 * still be opened if the signal drops mid-workout.
 */
function saveExercisesForOffline(workoutExerciseIds: string[]) {
  if (!navigator.onLine) return
  for (const workoutExerciseId of workoutExerciseIds) {
    const key = cacheKeys.exercise(workoutExerciseId)
    if (readCache(key) !== undefined) continue
    void getWorkoutExercise({ data: { workoutExerciseId } })
      .then((data) => writeCache(key, data))
      .catch(() => {})
  }
}

function WorkoutSelectionPage() {
  const { workoutId } = Route.useParams()
  const {
    detail,
    favorites: initialFavorites,
    customExercises: initialCustomExercises,
  } = Route.useLoaderData()
  const navigate = useNavigate()
  const router = useRouter()

  const searchExercisesFn = useServerFn(searchExercises)
  const toggleFavoriteFn = useServerFn(toggleFavorite)
  const reorderFavoritesFn = useServerFn(reorderFavorites)
  const addExerciseFn = useServerFn(addExerciseToWorkout)
  const createCustomExerciseFn = useServerFn(createCustomExercise)

  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [results, setResults] = useState<ExerciseListItemData[]>([])
  const [favorites, setFavorites] =
    useState<ExerciseListItemData[]>(initialFavorites)
  const [customExercises, setCustomExercises] = useState<
    ExerciseListItemData[]
  >(initialCustomExercises)
  // While reordering, the favorites as they were before, to cancel back to.
  const [orderBeforeEdit, setOrderBeforeEdit] = useState<
    ExerciseListItemData[] | null
  >(null)
  const reordering = orderBeforeEdit !== null
  const [showAddCustom, setShowAddCustom] = useState(false)
  const [customName, setCustomName] = useState('')
  const [isPending, startTransition] = useTransition()
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setFavorites(initialFavorites)
  }, [initialFavorites])

  const sessionExerciseIds = detail.exercises.map((item) => item.id).join(',')
  useEffect(() => {
    if (detail.workout.status !== 'in_progress') return
    saveExercisesForOffline(sessionExerciseIds.split(',').filter(Boolean))
  }, [sessionExerciseIds, detail.workout.status])

  useEffect(() => {
    setCustomExercises(initialCustomExercises)
  }, [initialCustomExercises])

  useEffect(() => {
    const handle = window.setTimeout(() => {
      setDebouncedQuery(query.trim())
    }, 250)
    return () => window.clearTimeout(handle)
  }, [query])

  useEffect(() => {
    if (!debouncedQuery) {
      setResults([])
      setSearching(false)
      return
    }

    let cancelled = false
    setSearching(true)
    void searchExercisesFn({
      data: { query: debouncedQuery, dayId: detail.workout.dayId },
    })
      .then((rows) => {
        if (!cancelled) setResults(rows)
      })
      .catch(() => {
        if (!cancelled) setError(needsConnectionMessage('Search failed'))
      })
      .finally(() => {
        if (!cancelled) setSearching(false)
      })

    return () => {
      cancelled = true
    }
  }, [debouncedQuery, detail.workout.dayId, searchExercisesFn])

  const onToggleFavorite = (exercise: ExerciseListItemData) => {
    const { dayId } = detail.workout
    if (!dayId) {
      setError('This day was deleted, so favorites are unavailable')
      return
    }

    startTransition(async () => {
      setError(null)
      try {
        const { favorited } = await toggleFavoriteFn({
          data: { exerciseId: exercise.id, dayId },
        })

        setFavorites((prev) => {
          if (favorited) {
            if (prev.some((item) => item.id === exercise.id)) return prev
            // New favorites join the end of the day's routine.
            return [...prev, { ...exercise, favorited: true }]
          }
          return prev.filter((item) => item.id !== exercise.id)
        })

        setResults((prev) =>
          prev.map((item) =>
            item.id === exercise.id ? { ...item, favorited } : item,
          ),
        )

        setCustomExercises((prev) =>
          prev.map((item) =>
            item.id === exercise.id ? { ...item, favorited } : item,
          ),
        )
      } catch {
        setError(needsConnectionMessage('Could not update favorite'))
      }
    })
  }

  const isCompleted = detail.workout.status === 'completed'

  const moveFavorite = (index: number, offset: -1 | 1) => {
    setFavorites((prev) => {
      const target = index + offset
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      return next
    })
  }

  const onStartReorder = () => {
    setError(null)
    setOrderBeforeEdit(favorites)
  }

  const onCancelReorder = () => {
    if (orderBeforeEdit) setFavorites(orderBeforeEdit)
    setOrderBeforeEdit(null)
  }

  const onSaveReorder = () => {
    const { dayId } = detail.workout
    const before = orderBeforeEdit
    if (!dayId || !before) return
    const exerciseIds = favorites.map((item) => item.id)
    if (exerciseIds.every((id, index) => before[index]?.id === id)) {
      setOrderBeforeEdit(null)
      return
    }

    startTransition(async () => {
      setError(null)
      try {
        await reorderFavoritesFn({ data: { dayId, exerciseIds } })
        setOrderBeforeEdit(null)
        // Keep the saved copy in the new order for offline loads.
        refreshSavedCopy(workoutPageSource(workoutId))
      } catch {
        setError(needsConnectionMessage('Could not save the new order'))
      }
    })
  }

  const loggedExerciseIds = new Set(
    detail.exercises.map((item) => item.exercise.id),
  )

  const onCreateCustomExercise = (
    name: string,
    options?: { addToSession?: boolean; clearSearch?: boolean },
  ) => {
    const trimmedName = name.trim()
    if (!trimmedName) return

    startTransition(async () => {
      setError(null)
      try {
        const { exercise, workoutExerciseId } = await createCustomExerciseFn({
          data: {
            name: trimmedName,
            dayId: detail.workout.dayId,
            addToWorkoutId:
              options?.addToSession && !isCompleted ? workoutId : undefined,
          },
        })

        setCustomExercises((prev) => {
          if (prev.some((item) => item.id === exercise.id)) return prev
          return [...prev, exercise].sort((a, b) =>
            a.name.localeCompare(b.name),
          )
        })

        if (
          exercise.favorited &&
          !favorites.some((item) => item.id === exercise.id)
        ) {
          setFavorites((prev) => [...prev, exercise])
        }

        setCustomName('')
        setShowAddCustom(false)
        if (options?.clearSearch) {
          setQuery('')
          setDebouncedQuery('')
        }

        if (workoutExerciseId) {
          refreshSavedCopy(workoutPageSource(workoutId))
          await navigate({
            to: '/workout/$workoutId/exercise/$workoutExerciseId',
            params: { workoutId, workoutExerciseId },
          })
          return
        }

        await router.invalidate()
      } catch {
        setError(needsConnectionMessage('Could not create custom exercise'))
      }
    })
  }

  const onSelectExercise = (exerciseId: string) => {
    startTransition(async () => {
      setError(null)
      try {
        const { workoutExerciseId } = await addExerciseFn({
          data: { workoutId, exerciseId },
        })
        // The saved copy predates this exercise; refresh it in case the
        // signal drops before the user comes back to this page.
        refreshSavedCopy(workoutPageSource(workoutId))
        await navigate({
          to: '/workout/$workoutId/exercise/$workoutExerciseId',
          params: { workoutId, workoutExerciseId },
        })
      } catch {
        setError(needsConnectionMessage('Could not add exercise'))
      }
    })
  }

  const onRemoveExercise = (workoutExerciseId: string, name: string) => {
    if (!window.confirm(`Remove ${name} from this session?`)) return

    setError(null)
    try {
      enqueue({ kind: 'removeExercise', data: { workoutExerciseId } })
    } catch {
      setError('Could not remove exercise')
      return
    }
    void router.invalidate()
  }

  const sessionExercises = detail.exercises

  const onDone = () => {
    if (!window.confirm('Finish this workout day?')) return

    setError(null)
    try {
      enqueue({
        kind: 'completeWorkout',
        data: {
          workoutId,
          dayId: detail.workout.dayId,
          completedAt: new Date().toISOString(),
        },
      })
    } catch {
      setError('Could not finish workout')
      return
    }
    void navigate({ to: '/' })
  }

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-lg flex-col px-4 py-6">
      <header className="mb-5 flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold tracking-[0.18em] text-[var(--kicker)] uppercase">
            {detail.workout.dayName || 'Workout'}
          </p>
          <h1 className="mt-1 font-heading text-2xl font-medium text-[var(--sea-ink)]">
            Exercises
          </h1>
        </div>
        {isCompleted ? (
          <Button
            variant="secondary"
            size="lg"
            onClick={() => {
              void navigate({ to: '/sessions' })
            }}
            className="min-w-20"
          >
            Back
          </Button>
        ) : (
          <Button
            size="lg"
            disabled={isPending}
            onClick={onDone}
            className="min-w-20"
          >
            Done
          </Button>
        )}
      </header>

      {sessionExercises.length > 0 ? (
        <section className="mb-6">
          <h2 className="mb-2 text-xs font-semibold tracking-wide text-[var(--sea-ink-soft)] uppercase">
            This session
          </h2>
          <ul className="border border-[var(--line)] bg-[var(--surface)]">
            {sessionExercises.map((item) => (
              <li
                key={item.id}
                className="flex items-stretch border-b border-[var(--line)] last:border-b-0"
              >
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() =>
                    void navigate({
                      to: '/workout/$workoutId/exercise/$workoutExerciseId',
                      params: {
                        workoutId,
                        workoutExerciseId: item.id,
                      },
                    })
                  }
                  className="flex min-w-0 flex-1 items-center justify-between gap-3 px-3 py-3 text-left hover:bg-[var(--surface-strong)] disabled:opacity-50"
                >
                  <span className="font-medium text-[var(--sea-ink)]">
                    {item.exercise.name}
                  </span>
                  <span className="text-xs text-[var(--sea-ink-soft)]">
                    {item.sets.length} sets
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${item.exercise.name}`}
                  disabled={isPending}
                  onClick={() => onRemoveExercise(item.id, item.exercise.name)}
                  className="flex w-12 shrink-0 items-center justify-center text-[var(--sea-ink-soft)] transition-colors hover:text-destructive disabled:opacity-50"
                >
                  <Trash className="size-4" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="relative mb-5">
        <MagnifyingGlass className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--sea-ink-soft)]" />
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search exercises…"
          className="h-11 pl-9 text-sm"
          autoComplete="off"
          autoCorrect="off"
        />
      </div>

      {error ? (
        <p className="mb-3 text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      {debouncedQuery ? (
        <section>
          <h2 className="mb-2 text-xs font-semibold tracking-wide text-[var(--sea-ink-soft)] uppercase">
            {searching ? 'Searching…' : `Results`}
          </h2>
          <div className="border border-[var(--line)] bg-[var(--surface)]">
            {results.length === 0 && !searching ? (
              <div className="px-3 py-6">
                <p className="text-sm text-[var(--sea-ink-soft)]">
                  No exercises match “{debouncedQuery}”.
                </p>
                {!isCompleted ? (
                  <Button
                    type="button"
                    disabled={isPending}
                    onClick={() =>
                      onCreateCustomExercise(debouncedQuery, {
                        addToSession: true,
                        clearSearch: true,
                      })
                    }
                    className="mt-4 w-full"
                  >
                    Add “{debouncedQuery}” as custom exercise
                  </Button>
                ) : null}
              </div>
            ) : (
              results.map((exercise) => (
                <ExerciseListItem
                  key={exercise.id}
                  exercise={exercise}
                  busy={isPending}
                  onSelect={() => onSelectExercise(exercise.id)}
                  onToggleFavorite={() => onToggleFavorite(exercise)}
                />
              ))
            )}
          </div>
        </section>
      ) : (
        <>
          <section className="mb-6">
            <div className="mb-2 flex items-center justify-between gap-3">
              <h2 className="text-xs font-semibold tracking-wide text-[var(--sea-ink-soft)] uppercase">
                Favorites for {detail.workout.dayName || 'this day'}
              </h2>
              {reordering ? (
                <div className="flex shrink-0 gap-3">
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={onCancelReorder}
                    className="text-xs font-semibold text-[var(--sea-ink-soft)] hover:text-[var(--sea-ink)] disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={onSaveReorder}
                    className="text-xs font-semibold text-[var(--lagoon-deep)] disabled:opacity-50"
                  >
                    Save order
                  </button>
                </div>
              ) : favorites.length > 1 && detail.workout.dayId ? (
                <button
                  type="button"
                  disabled={isPending}
                  onClick={onStartReorder}
                  className="shrink-0 text-xs font-semibold text-[var(--lagoon-deep)] disabled:opacity-50"
                >
                  Reorder
                </button>
              ) : null}
            </div>
            <div className="border border-[var(--line)] bg-[var(--surface)]">
              {favorites.length === 0 ? (
                <p className="px-3 py-6 text-sm text-[var(--sea-ink-soft)]">
                  No favorites yet. Search for an exercise and tap the star to
                  bookmark it for this day.
                </p>
              ) : reordering ? (
                <ol>
                  {favorites.map((exercise, index) => (
                    <li
                      key={exercise.id}
                      className="flex items-center gap-3 border-b border-[var(--line)] py-1 pl-1 last:border-b-0"
                    >
                      <span className="w-5 shrink-0 text-center font-mono text-sm text-[var(--sea-ink-soft)]">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium text-[var(--sea-ink)]">
                        {exercise.name}
                      </span>
                      <button
                        type="button"
                        aria-label={`Move ${exercise.name} up`}
                        disabled={isPending || index === 0}
                        onClick={() => moveFavorite(index, -1)}
                        className="flex size-11 shrink-0 items-center justify-center text-[var(--sea-ink-soft)] hover:text-[var(--lagoon-deep)] disabled:opacity-30"
                      >
                        <ArrowUp className="size-5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move ${exercise.name} down`}
                        disabled={isPending || index === favorites.length - 1}
                        onClick={() => moveFavorite(index, 1)}
                        className="flex size-11 shrink-0 items-center justify-center text-[var(--sea-ink-soft)] hover:text-[var(--lagoon-deep)] disabled:opacity-30"
                      >
                        <ArrowDown className="size-5" />
                      </button>
                    </li>
                  ))}
                </ol>
              ) : (
                favorites.map((exercise, index) => (
                  <ExerciseListItem
                    key={exercise.id}
                    exercise={exercise}
                    busy={isPending}
                    position={index + 1}
                    logged={loggedExerciseIds.has(exercise.id)}
                    onSelect={() => onSelectExercise(exercise.id)}
                    onToggleFavorite={() => onToggleFavorite(exercise)}
                  />
                ))
              )}
            </div>
          </section>

          <section>
            <h2 className="mb-2 text-xs font-semibold tracking-wide text-[var(--sea-ink-soft)] uppercase">
              Your custom exercises
            </h2>
            <div className="border border-[var(--line)] bg-[var(--surface)]">
              {customExercises.length === 0 ? (
                <p className="px-3 py-6 text-sm text-[var(--sea-ink-soft)]">
                  Can&apos;t find a movement? Search for it, or add a custom
                  exercise below.
                </p>
              ) : (
                customExercises.map((exercise) => (
                  <ExerciseListItem
                    key={exercise.id}
                    exercise={exercise}
                    busy={isPending}
                    onSelect={() => onSelectExercise(exercise.id)}
                    onToggleFavorite={() => onToggleFavorite(exercise)}
                  />
                ))
              )}
            </div>
            {!isCompleted ? (
              showAddCustom ? (
                <form
                  className="mt-3 flex gap-2"
                  onSubmit={(event) => {
                    event.preventDefault()
                    onCreateCustomExercise(customName, { addToSession: true })
                  }}
                >
                  <Input
                    value={customName}
                    onChange={(event) => setCustomName(event.target.value)}
                    placeholder="Exercise name"
                    className="h-10 flex-1 text-sm"
                    autoComplete="off"
                    autoCorrect="off"
                    autoFocus
                  />
                  <Button
                    type="submit"
                    disabled={isPending || !customName.trim()}
                  >
                    Add
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={isPending}
                    onClick={() => {
                      setShowAddCustom(false)
                      setCustomName('')
                    }}
                  >
                    Cancel
                  </Button>
                </form>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={isPending}
                  onClick={() => setShowAddCustom(true)}
                  className="mt-3 w-full"
                >
                  Add custom exercise
                </Button>
              )
            ) : null}
          </section>
        </>
      )}
    </main>
  )
}
