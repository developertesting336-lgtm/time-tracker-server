// server/src/routes/aiRoutes.ts
// AI-powered management summary endpoints (/api/ai/*).

import { Router, Request, Response } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  AiAppClassificationError,
  classifyNewApplications
} from '../services/aiAppClassificationService.js'
import {
  AiSummaryServiceError,
  generateAiDailySummary
} from '../services/aiDailySummaryService.js'
import {
  AiAnomalyExplainError,
  explainAnomaly
} from '../services/aiAnomalyExplainService.js'
import {
  NlAnalyticsError,
  queryNlAnalytics
} from '../services/nlAnalyticsService.js'
import { AiProviderError } from '../services/aiProvider.js'
import { canAccessUserInAssignedScope } from '../services/scopeService.js'
import { ExplainAnomalyBodySchema, NlAnalyticsQuestionBodySchema } from '../types.js'

export const aiRouter = Router()

const DailySummaryBodySchema = z.object({
  user_id: z.string().uuid('Invalid user_id'),
  date: z.string().trim().min(1, 'date is required')
})

const aiDailySummaryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const authReq = req as AuthenticatedRequest
    return authReq.user?.id || ipKeyGenerator(req.ip || 'unknown')
  },
  message: { error: 'Too many AI summary requests, please try again shortly' }
})

aiRouter.post(
  '/ai/daily-summary',
  requireAuth,
  requireRole('super_admin', 'admin'),
  aiDailySummaryLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'AI daily summary requires PostgreSQL' })
      return
    }

    const parsed = DailySummaryBodySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }

    const scopeMode = req.user!.scope_mode ?? 'all'
    const allowed = await canAccessUserInAssignedScope(
      req.user!.id,
      req.user!.role,
      parsed.data.user_id,
      scopeMode
    )
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden: user is outside your admin scope' })
      return
    }

    try {
      const result = await generateAiDailySummary({
        viewerRole: req.user!.role,
        viewerScopeMode: scopeMode,
        targetUserId: parsed.data.user_id,
        date: parsed.data.date
      })
      res.json(result)
    } catch (err) {
      if (err instanceof AiSummaryServiceError || err instanceof AiProviderError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[aiRoutes] POST /ai/daily-summary error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to generate AI daily summary' })
    }
  }
)

aiRouter.post(
  '/ai/app-category-suggestions',
  requireAuth,
  requireRole('super_admin', 'admin'),
  aiDailySummaryLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'App classification requires PostgreSQL' })
      return
    }
    try {
      const result = await classifyNewApplications({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json(result)
    } catch (err) {
      if (err instanceof AiAppClassificationError || err instanceof AiProviderError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[aiRoutes] POST /ai/app-category-suggestions error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to classify applications' })
    }
  }
)

aiRouter.post(
  '/ai/anomalies/explain',
  requireAuth,
  requireRole('super_admin', 'admin'),
  aiDailySummaryLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Anomaly explanation requires PostgreSQL' })
      return
    }
    const parsed = ExplainAnomalyBodySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    const scopeMode = req.user!.scope_mode ?? 'all'
    const allowed = await canAccessUserInAssignedScope(
      req.user!.id,
      req.user!.role,
      parsed.data.user_id,
      scopeMode
    )
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden: user is outside your admin scope' })
      return
    }
    try {
      const result = await explainAnomaly({
        targetUserId: parsed.data.user_id,
        date: parsed.data.date,
        anomalyType: parsed.data.anomaly_type
      })
      res.json(result)
    } catch (err) {
      if (err instanceof AiAnomalyExplainError || err instanceof AiProviderError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[aiRoutes] POST /ai/anomalies/explain error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to explain anomaly' })
    }
  }
)

aiRouter.post(
  '/ai/analytics/query',
  requireAuth,
  requireRole('super_admin', 'admin'),
  aiDailySummaryLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Natural language analytics requires PostgreSQL' })
      return
    }
    const parsed = NlAnalyticsQuestionBodySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    try {
      const result = await queryNlAnalytics({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        question: parsed.data.question
      })
      res.json(result)
    } catch (err) {
      if (err instanceof NlAnalyticsError || err instanceof AiProviderError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[aiRoutes] POST /ai/analytics/query error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to process analytics question' })
    }
  }
)
