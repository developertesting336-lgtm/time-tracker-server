// server/src/routes/tasksRoutes.ts
// REST endpoints for task-based time tracking and estimate-vs-actual reporting.

import { Router, Response } from 'express'
import { z } from 'zod'
import { TaskStatusSchema, UuidSchema } from '../types.js'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  createTask,
  deleteTask,
  getTaskReport,
  listMyTasks,
  listTaskSessions,
  listTasks,
  TaskServiceError,
  updateTask,
  updateTaskStatus
} from '../services/tasksService.js'

export const tasksRouter = Router()

tasksRouter.use(requireAuth)

const CreateTaskSchema = z.object({
  project_id: z.string().trim().min(1, 'project_id is required').max(64),
  assignee_id: z.string().uuid('assignee_id must be a valid UUID'),
  title: z.string().trim().min(1, 'title is required').max(200),
  description: z.string().trim().max(2000).optional().default(''),
  estimated_seconds: z.number().int().min(0).max(365 * 24 * 3600).default(0)
})

const UpdateTaskSchema = z.object({
  project_id: z.string().trim().min(1).max(64).optional(),
  assignee_id: z.string().uuid('assignee_id must be a valid UUID').optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  estimated_seconds: z.number().int().min(0).max(365 * 24 * 3600).optional()
})

const UpdateTaskStatusSchema = z.object({
  status: TaskStatusSchema
})

const ListTasksQuerySchema = z.object({
  status: TaskStatusSchema.optional(),
  project_id: z.string().trim().min(1).max(64).optional(),
  assignee_id: z.string().uuid().optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

const MyTasksQuerySchema = z.object({
  status: TaskStatusSchema.optional()
})

const TaskReportQuerySchema = z.object({
  status: TaskStatusSchema.optional(),
  project_id: z.string().trim().min(1).max(64).optional(),
  assignee_id: z.string().uuid().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  sort: z
    .enum(['variance_desc', 'variance_asc', 'variance_pct_desc', 'actual_desc', 'updated_desc'])
    .optional()
    .default('variance_desc')
})

function handleTaskError(res: Response, err: unknown, context: string): void {
  if (err instanceof TaskServiceError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  console.error(`[tasksRoutes] ${context}:`, err)
  res.status(500).json({ error: 'Internal server error' })
}

tasksRouter.get('/tasks/mine', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Tasks require PostgreSQL' })
    return
  }

  const parsed = MyTasksQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
    return
  }

  try {
    const items = await listMyTasks(req.user!.id, parsed.data.status)
    res.json({ items })
  } catch (err) {
    handleTaskError(res, err, 'GET /tasks/mine')
  }
})

tasksRouter.get(
  '/tasks/report',
  requireRole('admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const parsed = TaskReportQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid report parameters', details: parsed.error.format() })
      return
    }

    let fromDate: Date | undefined
    let toDate: Date | undefined
    if (parsed.data.from) {
      fromDate = new Date(parsed.data.from)
      if (Number.isNaN(fromDate.getTime())) {
        res.status(400).json({ error: 'Invalid "from" date' })
        return
      }
    }
    if (parsed.data.to) {
      toDate = new Date(parsed.data.to)
      if (Number.isNaN(toDate.getTime())) {
        res.status(400).json({ error: 'Invalid "to" date' })
        return
      }
    }

    try {
      const report = await getTaskReport({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        status: parsed.data.status,
        project_id: parsed.data.project_id,
        assignee_id: parsed.data.assignee_id,
        from: fromDate,
        to: toDate,
        sort: parsed.data.sort
      })
      res.json(report)
    } catch (err) {
      handleTaskError(res, err, 'GET /tasks/report')
    }
  }
)

tasksRouter.get(
  '/tasks',
  requireRole('admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const parsed = ListTasksQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
      return
    }

    try {
      const result = await listTasks({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        ...parsed.data
      })
      res.json(result)
    } catch (err) {
      handleTaskError(res, err, 'GET /tasks')
    }
  }
)

tasksRouter.post(
  '/tasks',
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const parsed = CreateTaskSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid task payload', details: parsed.error.format() })
      return
    }

    try {
      const task = await createTask({
        ...parsed.data,
        created_by: req.user!.id,
        creator_role: req.user!.role,
        creator_scope_mode: req.user!.scope_mode ?? 'all'
      })
      res.status(201).json({ task })
    } catch (err) {
      handleTaskError(res, err, 'POST /tasks')
    }
  }
)

tasksRouter.get(
  '/tasks/:id/sessions',
  requireRole('user', 'manager', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    try {
      const items = await listTaskSessions({
        taskId: idCheck.data,
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json({ items })
    } catch (err) {
      handleTaskError(res, err, 'GET /tasks/:id/sessions')
    }
  }
)

tasksRouter.patch(
  '/tasks/:id',
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    const parsed = UpdateTaskSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid task update payload', details: parsed.error.format() })
      return
    }

    try {
      const task = await updateTask({
        taskId: idCheck.data,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        actorScopeMode: req.user!.scope_mode ?? 'all',
        ...parsed.data
      })
      res.json({ task })
    } catch (err) {
      handleTaskError(res, err, 'PATCH /tasks/:id')
    }
  }
)

tasksRouter.get(
  '/tasks/:id/sessions',
  requireRole('user', 'manager', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    try {
      const items = await listTaskSessions({
        taskId: idCheck.data,
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json({ items })
    } catch (err) {
      handleTaskError(res, err, 'GET /tasks/:id/sessions')
    }
  }
)

tasksRouter.patch(
  '/tasks/:id/status',
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    const parsed = UpdateTaskStatusSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid status payload', details: parsed.error.format() })
      return
    }

    try {
      const task = await updateTaskStatus({
        taskId: idCheck.data,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        actorScopeMode: req.user!.scope_mode ?? 'all',
        status: parsed.data.status
      })
      res.json({ task })
    } catch (err) {
      handleTaskError(res, err, 'PATCH /tasks/:id/status')
    }
  }
)

tasksRouter.delete(
  '/tasks/:id',
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Tasks require PostgreSQL' })
      return
    }

    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    try {
      await deleteTask({
        taskId: idCheck.data,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        actorScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json({ success: true })
    } catch (err) {
      handleTaskError(res, err, 'DELETE /tasks/:id')
    }
  }
)
